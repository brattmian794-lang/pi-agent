import { describe, expect, it } from 'bun:test'
import { UNPAIRED_TOOL_CALLS_PATTERN, classifyUpstreamError } from '../error-patterns'
import { createUnpairedToolCallsError, findUnpairedToolCalls } from './pi-agent-adapter'
import {
  classifyDeterministicRetryStop,
  createPiDeterministicRetryController,
  createPiRetryStopUpdate,
  mapPiNativeRetryEvent,
} from './pi-retry-control'

const RUN_STARTED_AT = 1_760_000_000_000
const STOP_TIMESTAMP = 1_760_000_000_500

/** #41 实测文案：MiniMax-M4 走 Responses 兼容入口时网关回 500 + 确定性错误码。 */
const REQUEST_CONVERSION_MESSAGE =
  'OpenAI API error (500): {"error":{"code":"convert_request_failed","message":"not implemented","type":"new_api_error","request_id":"req_9f2c8a1b4d"}}'
/** #6 实测文案：分组下模型没有可用渠道。 */
const MODEL_NO_CHANNEL_MESSAGE = '503: 分组 default 下模型 gemini-4-argon 无可用渠道'
/** #6 另一种形态：上游显式 model_not_found。 */
const MODEL_NOT_FOUND_MESSAGE = '404: {"error":{"code":"model_not_found","message":"model not found"}}'
/** #2 余额/额度不足。 */
const INSUFFICIENT_BALANCE_MESSAGE = '403: 账户余额不足，请充值后再试'
/** #39 网关后端基础设施故障（瞬时，必须保留重试）。 */
const GATEWAY_BACKEND_MESSAGES = [
  '500: {"error":{"code":"query_data_error","message":"new_api_error"}}',
  'lookup postgres: i/o timeout',
  'tls error: server refused TLS connection',
]
const REQUEST_ID = 'req_9f2c8a1b4d'

function retryStart(errorMessage: string) {
  return { type: 'auto_retry_start' as const, attempt: 1, maxAttempts: 14, delayMs: 1_000, errorMessage }
}

function retryEnd(success = false, finalError: string | undefined = 'Retry cancelled') {
  return { type: 'auto_retry_end' as const, success, attempt: 1, maxAttempts: 14, delayMs: 1_000, finalError }
}

describe('确定性错误的重试停止（#41 / #6 / #9）', () => {
  it('请求转换未实现：停止重试并标注 agent_provider_not_supported', () => {
    const stop = classifyDeterministicRetryStop(REQUEST_CONVERSION_MESSAGE)

    expect(stop?.errorCategory).toBe('agent_provider_not_supported')
    expect(stop?.label).toContain('请求转换未实现')
    // request ID 只在网关显式返回时记录。
    expect(stop?.requestId).toBe(REQUEST_ID)
  })

  it('当前分组没有可用渠道：停止重试并标注 model_no_channel', () => {
    const stop = classifyDeterministicRetryStop(MODEL_NO_CHANNEL_MESSAGE)

    expect(stop?.errorCategory).toBe('model_no_channel')
    // 上游没有返回 request ID 时绝不伪造。
    expect(stop?.requestId).toBeUndefined()
  })

  it('model_not_found：停止重试并标注 invalid_model（category 与 ErrorCode 不同名）', () => {
    const stop = classifyDeterministicRetryStop(MODEL_NOT_FOUND_MESSAGE)

    expect(stop?.errorCategory).toBe('invalid_model')
  })

  it('余额或额度不足：停止重试并标注 insufficient_balance', () => {
    const stop = classifyDeterministicRetryStop(INSUFFICIENT_BALANCE_MESSAGE)

    expect(stop?.errorCategory).toBe('insufficient_balance')
  })

  it('网关后端不可用（#39）：判定为瞬时故障，不停止重试', () => {
    for (const message of GATEWAY_BACKEND_MESSAGES) {
      expect(classifyDeterministicRetryStop(message)).toBeUndefined()
    }
  })

  it('普通瞬时网络错误与泛化 5xx：不停止重试', () => {
    expect(classifyDeterministicRetryStop('fetch failed: ETIMEDOUT')).toBeUndefined()
    expect(classifyDeterministicRetryStop('502: {"error":{"message":"bad gateway"}}')).toBeUndefined()
    expect(classifyDeterministicRetryStop('429: rate limit exceeded')).toBeUndefined()
    // 空消息（SDK 未提供错误文本）不能判定为确定性错误。
    expect(classifyDeterministicRetryStop(undefined)).toBeUndefined()
    expect(classifyDeterministicRetryStop('')).toBeUndefined()
  })

  it('停止信息进入 retry 诊断：状态、类别、request ID 与停止原因', () => {
    const update = createPiRetryStopUpdate(
      retryEnd(),
      { runStartedAt: RUN_STARTED_AT },
      { errorCategory: 'invalid_model', requestId: REQUEST_ID, label: '模型不可用' },
      STOP_TIMESTAMP,
    )

    expect(update.status).toBe('failed')
    if (update.status !== 'failed') throw new Error('停止事件必须是 failed 终态')
    expect(update.attemptData.errorCategory).toBe('invalid_model')
    expect(update.attemptData.requestId).toBe(REQUEST_ID)
    expect(update.attemptData.reason).toContain('确定性错误')
    // 上游没有提供错误原文时回落到停止原因，避免诊断字段为空。
    expect(update.attemptData.errorMessage).toContain('模型不可用')
    expect(update.attemptData.delaySeconds).toBe(1)
    expect(update.attempt).toBe(1)
    expect(update.maxAttempts).toBe(14)
    expect(update.runStartedAt).toBe(RUN_STARTED_AT)
  })

  it('上游原文存在时保留原文，停止原因单独记录在 reason 上', () => {
    const update = createPiRetryStopUpdate(
      { ...retryEnd(), errorMessage: MODEL_NOT_FOUND_MESSAGE },
      { runStartedAt: RUN_STARTED_AT },
      { errorCategory: 'invalid_model', label: '模型不可用' },
      STOP_TIMESTAMP,
    )

    if (update.status !== 'failed') throw new Error('停止事件必须是 failed 终态')
    expect(update.attemptData.errorMessage).toBe(MODEL_NOT_FOUND_MESSAGE)
    expect(update.attemptData.reason).toContain('已停止自动重试')
  })

  it('未取得 request ID 时诊断字段保持 undefined（不伪造）', () => {
    const update = createPiRetryStopUpdate(
      retryEnd(),
      { runStartedAt: RUN_STARTED_AT },
      { errorCategory: 'model_no_channel', label: '当前分组没有可用渠道' },
      STOP_TIMESTAMP,
    )

    if (update.status !== 'failed') throw new Error('停止事件必须是 failed 终态')
    expect(update.attemptData.requestId).toBeUndefined()
    expect(update.attemptData.errorCategory).toBe('model_no_channel')
  })

  it('abortRetry 只在退避真正开始后调度，重复的 start 事件不重复中止', () => {
    const scheduled: Array<() => void> = []
    const aborts: string[] = []
    const controller = createPiDeterministicRetryController({
      abortRetry: () => aborts.push('abort'),
      schedule: (task) => scheduled.push(task),
    })

    const first = controller.handleRetryStart(retryStart(REQUEST_CONVERSION_MESSAGE))
    const duplicated = controller.handleRetryStart(retryStart(REQUEST_CONVERSION_MESSAGE))

    expect(first?.errorCategory).toBe('agent_provider_not_supported')
    // 重复事件返回同一停止信息，且不重复调度中止。
    expect(duplicated).toBe(first)
    expect(scheduled).toHaveLength(1)
    expect(aborts).toHaveLength(0)

    scheduled[0]?.()
    expect(aborts).toEqual(['abort'])

    // 停止信息只交付一次，避免污染下一轮。
    expect(controller.takeStoppedRetry()).toBe(first)
    expect(controller.takeStoppedRetry()).toBeUndefined()
  })

  it('abortRetry 抛异常：不向 SDK 事件冒泡，改走告警出口', () => {
    const warnings: string[] = []
    const controller = createPiDeterministicRetryController({
      abortRetry: () => {
        throw new Error('abort 失败')
      },
      warn: (message) => warnings.push(message),
      schedule: (task) => task(),
    })

    expect(() => controller.handleRetryStart(retryStart(MODEL_NOT_FOUND_MESSAGE))).not.toThrow()
    expect(warnings).toHaveLength(1)
    expect(controller.takeStoppedRetry()?.errorCategory).toBe('invalid_model')
  })

  it('瞬时故障（#39）不触发中止：没有停止信息，也不会调度 abortRetry', () => {
    const controller = createPiDeterministicRetryController({
      abortRetry: () => {
        throw new Error('瞬时故障不应中止重试')
      },
      schedule: () => {
        throw new Error('瞬时故障不应调度中止')
      },
    })

    for (const message of GATEWAY_BACKEND_MESSAGES) {
      expect(controller.handleRetryStart(retryStart(message))).toBeUndefined()
    }
    expect(controller.takeStoppedRetry()).toBeUndefined()
  })

  it('既有可见性门控不受影响：前五次重试仍不打扰 UI', () => {
    expect(mapPiNativeRetryEvent(retryStart('query_data_error'), { runStartedAt: RUN_STARTED_AT })).toEqual([])
    expect(
      mapPiNativeRetryEvent(
        { ...retryStart('query_data_error'), attempt: 6 },
        { runStartedAt: RUN_STARTED_AT },
      )[0]?.status,
    ).toBe('starting')
  })
})

/**
 * 停止清单必须与 UI 侧的 `classifyUpstreamError` 保持一致：
 * UI 已告知用户「不可重试」的类别，SDK 不得在背后重放到 14 次上限。
 */
describe('上游拒绝类别（#1–#10）全部停止 native retry', () => {
  const UPSTREAM_CASES: Array<{ category: string; message: string }> = [
    { category: 'group_access_denied', message: '403: 当前 API Key 无权访问分组「default」' },
    { category: 'group_disabled', message: '403: 分组已停用' },
    { category: 'model_rejected_request', message: '400: the request could not be processed by the model' },
    { category: 'content_filtered', message: '400: {"error":{"code":"content_filter"}}' },
    { category: 'unpaired_tool_calls', message: '400: tool_calls must be followed by tool messages' },
    { category: 'upstream_invalid_request', message: '400: {"error":{"type":"invalid_request_error"}}' },
    { category: 'upstream_rejected_unknown', message: '500: Upstream rejected the request' },
  ]

  for (const { category, message } of UPSTREAM_CASES) {
    it(`${category}：停止重试并与 classifyUpstreamError 类别一致`, () => {
      const stop = classifyDeterministicRetryStop(message)

      expect(stop?.errorCategory).toBe(category)
      // 与 UI 侧判定保持同一类别来源，避免两份清单漂移。
      expect(stop?.errorCategory).toBe(classifyUpstreamError(message) ?? undefined)
      expect(stop?.label.length).toBeGreaterThan(0)
    })
  }

  it('思考签名不兼容：UI 侧可重试，不得被更宽的类别误吞', () => {
    expect(classifyDeterministicRetryStop('Invalid signature in thinking block')).toBeUndefined()
  })

  it('流截断（#40）：由独立控制器治理，这里不得中止', () => {
    expect(
      classifyDeterministicRetryStop('OpenAI Responses stream ended before a terminal response event'),
    ).toBeUndefined()
  })

  it('判定顺序：model_not_found 不得抢占更具体的上游拒绝类别', () => {
    // 同时命中 model_no_channel 与 model_not_found 时，必须落在更具体的 model_no_channel。
    const stop = classifyDeterministicRetryStop('503: 分组 default 下模型 gemini-4-argon 无可用渠道 (model_not_found)')

    expect(stop?.errorCategory).toBe('model_no_channel')
  })
})

/** 构造 Pi transcript 里的 assistant 工具调用消息。 */
function assistantToolCall(toolCallId: string, toolName = 'Read') {
  return { role: 'assistant', content: [{ type: 'toolCall', id: toolCallId, name: toolName, arguments: {} }] }
}

/** 构造 Pi transcript 里的工具结果消息。 */
function toolResult(toolCallId: string, toolName = 'Read') {
  return { role: 'toolResult', toolCallId, toolName, content: [], isError: false }
}

describe('发送前工具调用配对校验（#9）', () => {
  it('全部工具调用都有配对结果：不拦截', () => {
    const messages = [
      { role: 'user', content: [{ type: 'text', text: '读一下文件' }] },
      assistantToolCall('call_1'),
      toolResult('call_1'),
      { role: 'assistant', content: [{ type: 'text', text: '读完了' }] },
    ]

    expect(findUnpairedToolCalls(messages)).toEqual([])
  })

  it('适配器补写的合成终态同样算作配对：不误判 t13 的补写', () => {
    // 合成终态与 Pi 自己产出的结果在 transcript 上形态一致，只按 toolCallId 判定。
    const messages = [assistantToolCall('call_aborted', 'Bash'), toolResult('call_aborted', 'Bash')]

    expect(findUnpairedToolCalls(messages)).toEqual([])
  })

  it('缺少工具结果：定位到具体调用并产出可恢复的类别化错误', () => {
    const messages = [{ role: 'user', content: [{ type: 'text', text: '继续' }] }, assistantToolCall('call_missing')]

    const unpaired = findUnpairedToolCalls(messages)
    expect(unpaired).toEqual(['Read(call_missing)'])

    const error = createUnpairedToolCallsError(unpaired)
    // 文案必须命中既有分类，才能映射成「压缩上下文 / 新会话重试」而不是泛化执行错误。
    expect(UNPAIRED_TOOL_CALLS_PATTERN.test(error.message)).toBe(true)
    expect(classifyUpstreamError(error.message)).toBe('unpaired_tool_calls')
  })

  it('多条缺失与结果乱序：逐条报告且不误判已配对项', () => {
    const messages = [
      assistantToolCall('call_a', 'Bash'),
      assistantToolCall('call_b', 'Read'),
      toolResult('call_b', 'Read'),
      assistantToolCall('call_c', 'Grep'),
    ]

    expect(findUnpairedToolCalls(messages)).toEqual(['Bash(call_a)', 'Grep(call_c)'])
  })

  it('空历史与纯文本消息：不产生误报', () => {
    expect(findUnpairedToolCalls([])).toEqual([])
    expect(findUnpairedToolCalls([{ role: 'assistant', content: [{ type: 'text', text: '你好' }] }])).toEqual([])
  })

  it('#47 aborted/error 的 assistant 会被上游丢弃：其 toolCall 不计为未配对', () => {
    // 语义变化：stopReason 为 aborted/error 的 assistant 整条不会发给上游
    // （pi-ai transformMessages 第二遍直接 continue），因此缺 toolResult 也不阻断。
    const messages = [
      { ...assistantToolCall('call_aborted', 'Bash'), stopReason: 'aborted' },
      { ...assistantToolCall('call_failed', 'Grep'), stopReason: 'error' },
      assistantToolCall('call_live', 'Read'),
      toolResult('call_live', 'Read'),
    ]

    expect(findUnpairedToolCalls(messages)).toEqual([])
  })
})
