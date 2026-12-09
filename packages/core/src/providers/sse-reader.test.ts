import { describe, expect, test } from 'bun:test'
import type { ProviderAdapter, ProviderRequest, StreamEvent } from './types.ts'
import {
  DeterministicProviderError,
  MAX_SSE_RETRIES,
  MAX_SSE_RETRY_WAIT_MS,
  MAX_STREAM_TRUNCATION_RETRIES,
  SSE_RETRY_MAX_DELAY_MS,
  StreamTruncatedError,
  streamSSE,
} from './sse-reader.ts'
import { OpenAIResponsesAdapter } from './openai-responses-adapter.ts'

/**
 * #40 契约测试：流在 terminal response 事件前结束。
 *
 * 线上表现为 `OpenAI Responses stream ended before a terminal response event`。
 * 三条路径必须被区分对待：
 * 1. 正常完整流（收到 terminal response）→ 正常返回；
 * 2. terminal response 前截断 → 抛流截断错误并保留诊断信息；
 * 3. 截断可重试，但次数与退避都有上限（不会无界连发）。
 */

const adapter = new OpenAIResponsesAdapter()

function buildRequest(): ProviderRequest {
  return {
    url: 'https://gateway.example.com/v1/responses',
    headers: { Authorization: 'Bearer sk-test', 'content-type': 'application/json' },
    body: '{}',
  }
}

interface SequencedResponseBatch {
  /** 本次尝试要下发的事件（空数组 = 立即关闭，模拟首事件前断连） */
  events: unknown[]
  /** 响应头，用于验证 request ID 采集 */
  headers?: Record<string, string>
  /** 非 2xx 状态码，用于验证 HTTP 错误路径 */
  status?: number
  /** 非 2xx 响应体文本（默认 'gateway error body'） */
  bodyText?: string
}

/**
 * 构造「按调用次序返回不同响应」的 fetch 桩。
 *
 * 超出批次数量后重复最后一批——用于验证「上游持续截断时不会无界重试」。
 */
function createSequencedFetch(batches: SequencedResponseBatch[]): {
  fetchFn: typeof fetch
  calls: () => number
} {
  let calls = 0
  const fetchFn = (async () => {
    const batch = batches[Math.min(calls, batches.length - 1)]
    calls++
    const headers = batch.headers ?? {}
    if (batch.status !== undefined && (batch.status < 200 || batch.status >= 300)) {
      return new Response(batch.bodyText ?? 'gateway error body', { status: batch.status, headers })
    }
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder()
        for (const event of batch.events) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
        }
        controller.close()
      },
    })
    return new Response(body, { status: 200, headers })
  }) as unknown as typeof fetch
  return { fetchFn, calls: () => calls }
}

/** 记录退避延迟的 sleep 桩：避免真实等待，同时保留可断言的退避序列 */
function createSleepRecorder(): { delays: number[]; sleepFn: (ms: number) => Promise<void> } {
  const delays: number[] = []
  return {
    delays,
    sleepFn: async (ms: number) => {
      delays.push(ms)
    },
  }
}

describe('streamSSE 流终态校验（#40）', () => {
  test('Given 正常完整流 When streamSSE Then 收到 terminal response 后正常返回', async () => {
    const { fetchFn, calls } = createSequencedFetch([{
      events: [
        { type: 'response.output_text.delta', delta: '完整' },
        { type: 'response.output_text.delta', delta: '响应' },
        { type: 'response.completed', response: { status: 'completed' } },
      ],
    }])

    const result = await streamSSE({ request: buildRequest(), adapter, fetchFn, onEvent: () => {} })

    expect(result.content).toBe('完整响应')
    expect(calls()).toBe(1)
  })

  test('Given 上游每次都在 terminal response 前截断 When streamSSE Then 重试次数受 MAX_STREAM_TRUNCATION_RETRIES 上限约束且退避有界', async () => {
    // 空流 = 连首事件都没收到就断连，属于「可安全重试」的截断
    const { fetchFn, calls } = createSequencedFetch([{ events: [] }])
    const { delays, sleepFn } = createSleepRecorder()

    let thrown: unknown
    try {
      await streamSSE({ request: buildRequest(), adapter, fetchFn, onEvent: () => {}, sleepFn })
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(StreamTruncatedError)
    // 1 次首发 + 上限次重试：不会无界连发
    expect(calls()).toBe(1 + MAX_STREAM_TRUNCATION_RETRIES)
    expect(delays).toHaveLength(MAX_STREAM_TRUNCATION_RETRIES)
    // 退避必须是有上限的指数退避：单次不超过上限常量，累计不超过预算常量
    for (const delay of delays) {
      expect(delay).toBeGreaterThan(0)
      expect(delay).toBeLessThanOrEqual(SSE_RETRY_MAX_DELAY_MS)
    }
    expect(delays[1]).toBeGreaterThan(delays[0])
    expect(delays.reduce((total, delay) => total + delay, 0)).toBeLessThanOrEqual(MAX_SSE_RETRY_WAIT_MS)
    // 上限常量本身是收紧的（截断比普通瞬时错误更保守）
    expect(MAX_STREAM_TRUNCATION_RETRIES).toBeLessThan(MAX_SSE_RETRIES)
  })

  test('Given 首次尝试截断第二次完整 When streamSSE Then 重试成功且内容不重复', async () => {
    const { fetchFn, calls } = createSequencedFetch([
      { events: [] },
      {
        events: [
          { type: 'response.output_text.delta', delta: '重试成功' },
          { type: 'response.completed', response: { status: 'completed' } },
        ],
      },
    ])
    const { delays, sleepFn } = createSleepRecorder()

    const result = await streamSSE({ request: buildRequest(), adapter, fetchFn, onEvent: () => {}, sleepFn })

    expect(calls()).toBe(2)
    expect(delays).toHaveLength(1)
    expect(result.content).toBe('重试成功')
  })

  test('Given 已产出部分输出后流截断 When streamSSE Then 不重试并标记 emittedPartialOutput', async () => {
    // 第二次响应本可成功，但既然第一次已经向 UI 发出过内容，就不允许重试（会重复输出）
    const { fetchFn, calls } = createSequencedFetch([
      { events: [{ type: 'response.output_text.delta', delta: '部分输出' }], headers: { 'x-request-id': 'req_partial_001' } },
      {
        events: [
          { type: 'response.output_text.delta', delta: '不该出现' },
          { type: 'response.completed', response: { status: 'completed' } },
        ],
      },
    ])
    const { delays, sleepFn } = createSleepRecorder()

    let thrown: unknown
    try {
      await streamSSE({ request: buildRequest(), adapter, fetchFn, onEvent: () => {}, sleepFn })
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(StreamTruncatedError)
    const truncated = thrown as StreamTruncatedError
    expect(calls()).toBe(1)
    expect(delays).toHaveLength(0)
    expect(truncated.diagnostics.emittedPartialOutput).toBe(true)
    expect(truncated.diagnostics.lastEventType).toBe('response.output_text.delta')
    expect(truncated.diagnostics.sawTerminalEvent).toBe(false)
    expect(truncated.diagnostics.requestId).toBe('req_partial_001')
    expect(truncated.diagnostics.attempt).toBe(1)
    expect(truncated.message).toContain('已产出部分输出，不重试')
  })

  test('Given 未声明终态事件的适配器 When 流里没有终态事件 Then 保持原有行为不误判截断', async () => {
    // 向后兼容：只有实现了 isTerminalStreamEvent 的协议才做终态校验
    const legacyAdapter = createLegacyAdapter()
    const { fetchFn } = createSequencedFetch([{
      events: [{ kind: 'text', text: '旧协议' }],
    }])

    const result = await streamSSE({ request: buildRequest(), adapter: legacyAdapter, fetchFn, onEvent: () => {} })

    expect(result.content).toBe('旧协议')
  })

  test('Given HTTP 4xx When streamSSE Then 保留 request ID 且不重试', async () => {
    const { fetchFn, calls } = createSequencedFetch([{
      events: [],
      status: 401,
      headers: { 'x-request-id': 'req_unauthorized_001' },
    }])
    const { delays, sleepFn } = createSleepRecorder()

    let thrown: unknown
    try {
      await streamSSE({ request: buildRequest(), adapter, fetchFn, onEvent: () => {}, sleepFn })
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(Error)
    expect(calls()).toBe(1)
    expect(delays).toHaveLength(0)
    expect((thrown as Error).message).toContain('401')
    // #40：request ID 必须随错误一起保留，便于和网关日志关联
    expect((thrown as Error).message).toContain('req_unauthorized_001')
  })
})

/**
 * 最小化「未声明终态事件」的适配器桩：只解析一种自定义事件，用来验证
 * sse-reader 的终态校验是可选能力，不会改变其它协议适配器的行为。
 */
function createLegacyAdapter(): ProviderAdapter {
  return {
    providerType: 'openai',
    buildStreamRequest: () => buildRequest(),
    parseSSELine: (jsonLine: string): StreamEvent[] => {
      try {
        const parsed = JSON.parse(jsonLine) as { kind?: string; text?: string }
        if (parsed.kind !== 'text' || typeof parsed.text !== 'string') return []
        return [{ type: 'chunk', delta: parsed.text }]
      } catch {
        return []
      }
    },
    buildTitleRequest: () => buildRequest(),
    parseTitleResponse: () => null,
  }
}

/**
 * #41 契约测试：网关未实现的协议转换（`convert_request_failed`）是确定性失败。
 *
 * 线上实测（会话 00b8a3a5）：MiniMax-M4 走 Responses 兼容入口连续 8 次返回
 * `HTTP 500 {"error":{"code":"convert_request_failed","message":"not implemented","type":"new_api_error"}}`，
 * 客户端约 2 分钟内反复重发。修复后该形态必须**只发一次**请求并抛出不可重试的确定性错误；
 * 普通 500（含 #39 的网关数据库故障文案）仍按既有有上限退避重试。
 */
describe('streamSSE 确定性失败分类（#41 convert_request_failed）', () => {
  const CONVERSION_FAILURE_BODY = JSON.stringify({
    error: { code: 'convert_request_failed', message: 'not implemented', type: 'new_api_error' },
  })

  test('Given HTTP 500 且响应体为 convert_request_failed When streamSSE Then 只请求一次并抛确定性错误', async () => {
    const { fetchFn, calls } = createSequencedFetch([{
      events: [],
      status: 500,
      headers: { 'x-request-id': 'req_convert_500' },
      bodyText: CONVERSION_FAILURE_BODY,
    }])
    const { delays, sleepFn } = createSleepRecorder()

    let thrown: unknown
    try {
      await streamSSE({ request: buildRequest(), adapter, fetchFn, onEvent: () => {}, sleepFn })
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(DeterministicProviderError)
    const deterministic = thrown as DeterministicProviderError
    // 关键回归点：不再重发（修复前实测 fetch calls = 5、sleeps ≈ [807,1702,3434,8359]）
    expect(calls()).toBe(1)
    expect(delays).toHaveLength(0)
    // 诊断：HTTP 状态 / request ID / 上游 code + message 全部保留
    expect(deterministic.code).toBe('convert_request_failed')
    expect(deterministic.diagnostics).toEqual({
      code: 'convert_request_failed',
      httpStatus: 500,
      requestId: 'req_convert_500',
      upstreamMessage: 'not implemented',
    })
    expect(deterministic.message).toContain('convert_request_failed')
    expect(deterministic.message).toContain('not implemented')
    expect(deterministic.message).toContain('500')
    expect(deterministic.message).toContain('req_convert_500')
    expect(deterministic.message).toContain('确定性')
  })

  test('Given 响应体含密钥等无关字段 When 抛出确定性错误 Then 只保留 code/message 不泄露原始正文', async () => {
    const { fetchFn } = createSequencedFetch([{
      events: [],
      status: 500,
      bodyText: JSON.stringify({
        error: { code: 'convert_request_failed', message: 'not implemented' },
        api_key: 'sk-should-not-leak',
        request: { headers: { Authorization: 'Bearer sk-should-not-leak' } },
      }),
    }])

    let thrown: unknown
    try {
      await streamSSE({ request: buildRequest(), adapter, fetchFn, onEvent: () => {}, sleepFn: async () => {} })
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(DeterministicProviderError)
    const deterministic = thrown as DeterministicProviderError
    expect(deterministic.message).not.toContain('sk-should-not-leak')
    expect(JSON.stringify(deterministic.diagnostics)).not.toContain('sk-should-not-leak')
    expect(deterministic.diagnostics.upstreamMessage).toBe('not implemented')
  })

  test('Given 普通 HTTP 500 When streamSSE Then 仍按既有上限退避重试', async () => {
    const { fetchFn, calls } = createSequencedFetch([{
      events: [],
      status: 500,
      bodyText: '{"error":{"message":"upstream internal error"}}',
    }])
    const { delays, sleepFn } = createSleepRecorder()

    let thrown: unknown
    try {
      await streamSSE({ request: buildRequest(), adapter, fetchFn, onEvent: () => {}, sleepFn })
    } catch (error) {
      thrown = error
    }

    expect((thrown as Error).name).toBe('HTTPError')
    expect(calls()).toBe(MAX_SSE_RETRIES)
    expect(delays).toHaveLength(MAX_SSE_RETRIES - 1)
    // 既有退避策略不变：base 为 min(1000·2^(n-1), 8s)，再叠加 ±20% jitter（jitter 在封顶之后施加）
    for (const delay of delays) expect(delay).toBeLessThanOrEqual(SSE_RETRY_MAX_DELAY_MS * 1.2)
    expect(delays.reduce((total, delay) => total + delay, 0)).toBeLessThanOrEqual(MAX_SSE_RETRY_WAIT_MS)
  })

  test('Given #39 网关数据库 500 且文案含 not implemented When streamSSE Then 不误判为确定性失败', async () => {
    // 关键防误伤：`not implemented` 单独出现不构成强信号，必须带 convert_request_failed 上下文
    const { fetchFn, calls } = createSequencedFetch([{
      events: [],
      status: 500,
      bodyText: JSON.stringify({
        error: { code: 'query_data_error', message: 'lookup postgres failed: not implemented', type: 'new_api_error' },
      }),
    }])
    const { delays, sleepFn } = createSleepRecorder()

    let thrown: unknown
    try {
      await streamSSE({ request: buildRequest(), adapter, fetchFn, onEvent: () => {}, sleepFn })
    } catch (error) {
      thrown = error
    }

    expect((thrown as Error).name).toBe('HTTPError')
    expect(calls()).toBe(MAX_SSE_RETRIES)
    expect(delays).toHaveLength(MAX_SSE_RETRIES - 1)
  })

  test('Given 200 流内 error 事件（convert_request_failed）When streamSSE Then 只请求一次（既有行为不回归）', async () => {
    const { fetchFn, calls } = createSequencedFetch([{
      events: [{ type: 'error', error: { code: 'convert_request_failed', message: 'not implemented', type: 'new_api_error' } }],
    }])
    const { delays, sleepFn } = createSleepRecorder()

    let thrown: unknown
    try {
      await streamSSE({ request: buildRequest(), adapter, fetchFn, onEvent: () => {}, sleepFn })
    } catch (error) {
      thrown = error
    }

    expect((thrown as Error).name).toBe('ProviderStreamError')
    expect(calls()).toBe(1)
    expect(delays).toHaveLength(0)
    expect((thrown as Error).message).toContain('convert_request_failed')
  })

  test('Given 非 2xx 纯文本响应体含 convert_request_failed When streamSSE Then 仍判确定性失败且不猜测 message', async () => {
    const { fetchFn, calls } = createSequencedFetch([{
      events: [],
      status: 502,
      bodyText: 'gateway error: convert_request_failed',
    }])
    const { delays, sleepFn } = createSleepRecorder()

    let thrown: unknown
    try {
      await streamSSE({ request: buildRequest(), adapter, fetchFn, onEvent: () => {}, sleepFn })
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(DeterministicProviderError)
    const deterministic = thrown as DeterministicProviderError
    expect(deterministic.diagnostics.httpStatus).toBe(502)
    expect(deterministic.diagnostics.upstreamMessage).toBeUndefined()
    expect(calls()).toBe(1)
    expect(delays).toHaveLength(0)
  })
})
