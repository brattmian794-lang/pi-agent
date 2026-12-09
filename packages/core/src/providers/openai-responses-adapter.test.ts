import { describe, expect, test } from 'bun:test'
import {
  OpenAIResponsesAdapter,
  assertResponsesConversionSupported,
  detectResponsesConversionGap,
  isResponsesTerminalEventType,
} from './openai-responses-adapter.ts'
import { DeterministicProviderError, StreamTruncatedError, streamSSE } from './sse-reader.ts'

const adapter = new OpenAIResponsesAdapter()

function createSSEFetch(events: unknown[]): typeof fetch {
  return (async () => new Response(new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder()
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
      }
      controller.close()
    },
  }), { status: 200 })) as unknown as typeof fetch
}

function buildRequest() {
  return {
    url: 'https://api.openai.com/v1/responses',
    headers: { Authorization: 'Bearer sk-test', 'content-type': 'application/json' },
    body: '{}',
  }
}

describe('OpenAIResponsesAdapter', () => {
  test('Given 基础输入 When buildStreamRequest Then 使用 /responses 和 input 格式', () => {
    const request = adapter.buildStreamRequest({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      modelId: 'gpt-5.1',
      history: [{ id: 'm1', role: 'assistant', content: '历史回复', createdAt: 1 }],
      userMessage: '你好',
      systemMessage: '你是 Proma',
      readImageAttachments: () => [],
    })

    expect(request.url).toBe('https://api.openai.com/v1/responses')
    expect(request.headers.Authorization).toBe('Bearer sk-test')
    const body = JSON.parse(request.body) as { model: string; stream: boolean; input: unknown[] }
    expect(body.model).toBe('gpt-5.1')
    expect(body.stream).toBe(true)
    expect(body.input).toEqual([
      { role: 'system', content: '你是 Proma' },
      { role: 'assistant', content: '历史回复' },
      { role: 'user', content: '你好' },
    ])
  })

  test('Given Responses 文本 delta When parseSSELine Then 输出 chunk', () => {
    expect(adapter.parseSSELine(JSON.stringify({ type: 'response.output_text.delta', delta: 'hi' }))).toEqual([
      { type: 'chunk', delta: 'hi' },
    ])
  })

  test('Given Responses 工具调用事件 When parseSSELine Then 输出工具事件', () => {
    const start = adapter.parseSSELine(JSON.stringify({
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search' },
    }))
    const delta = adapter.parseSSELine(JSON.stringify({
      type: 'response.function_call_arguments.delta',
      output_index: 0,
      delta: '{"query":"Proma"}',
    }))

    expect(start).toEqual([{
      type: 'tool_call_start',
      toolCallId: 'call_1|fc_1',
      toolName: 'search',
      metadata: { itemId: 'fc_1', outputIndex: 0 },
    }])
    expect(delta).toEqual([{
      type: 'tool_call_delta',
      toolCallId: '',
      argumentsDelta: '{"query":"Proma"}',
      metadata: { outputIndex: 0 },
    }])
  })

  test('Given 多个工具调用参数交错 When streamSSE Then 按 output_index 分别累积参数', async () => {
    const result = await streamSSE({
      request: buildRequest(),
      adapter,
      fetchFn: createSSEFetch([
        { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search' } },
        { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'read' } },
        { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"query"' },
        { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"path"' },
        { type: 'response.function_call_arguments.delta', output_index: 0, delta: ':"Proma"}' },
        { type: 'response.function_call_arguments.delta', output_index: 1, delta: ':"README.md"}' },
        { type: 'response.completed', response: { status: 'completed' } },
      ]),
      onEvent: () => {},
    })

    expect(result.stopReason).toBe('tool_use')
    expect(result.toolCalls).toEqual([
      { id: 'call_1|fc_1', name: 'search', arguments: { query: 'Proma' }, metadata: { itemId: 'fc_1', outputIndex: 0 } },
      { id: 'call_2|fc_2', name: 'read', arguments: { path: 'README.md' }, metadata: { itemId: 'fc_2', outputIndex: 1 } },
    ])
  })

  test('Given done 事件携带完整参数 When streamSSE Then 使用 finalArguments 替换增量兜底', async () => {
    const result = await streamSSE({
      request: buildRequest(),
      adapter,
      fetchFn: createSSEFetch([
        { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search' } },
        { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"query":"partial"' },
        { type: 'response.function_call_arguments.done', output_index: 0, arguments: '{"query":"Proma"}' },
        { type: 'response.completed', response: { status: 'completed' } },
      ]),
      onEvent: () => {},
    })

    expect(result.toolCalls).toEqual([
      { id: 'call_1|fc_1', name: 'search', arguments: { query: 'Proma' }, metadata: { itemId: 'fc_1', outputIndex: 0 } },
    ])
  })

  test('Given 仅 output_item.done 携带工具调用 When streamSSE Then 仍可恢复工具参数', async () => {
    const result = await streamSSE({
      request: buildRequest(),
      adapter,
      fetchFn: createSSEFetch([
        { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search', arguments: '{"query":"Proma"}' } },
        { type: 'response.completed', response: { status: 'completed' } },
      ]),
      onEvent: () => {},
    })

    expect(result.toolCalls).toEqual([
      { id: 'call_1|fc_1', name: 'search', arguments: { query: 'Proma' }, metadata: { itemId: 'fc_1', outputIndex: 0 } },
    ])
  })

  test('Given completed 事件 When parseSSELine Then 不提前固定 stopReason 以允许工具调用推断', () => {
    expect(adapter.parseSSELine(JSON.stringify({
      type: 'response.completed',
      response: { status: 'completed' },
    }))).toEqual([])
  })

  test('Given 标题响应 When parseTitleResponse Then 提取 output_text', () => {
    expect(adapter.parseTitleResponse({ output_text: ' 简短标题 ' })).toBe('简短标题')
  })
})

/**
 * #41 契约测试：MiniMax-M4 走 OpenAI Responses 兼容入口时的请求转换。
 *
 * 线上实测（会话 00b8a3a5）该组合连续 8 次返回
 * `HTTP 500 {"error":{"message":"not implemented","type":"new_api_error","code":"convert_request_failed"}}`。
 * 这些用例锁定两件事：
 * 1. 客户端实际发往网关的 Responses 请求形状（网关要转换的就是这份 body）；
 * 2. 转换失败错误码必须原样透出到 StreamEvent，不能被适配器吞成泛化文案
 *    —— 分类层（error-patterns.ts / agent-error-utils.ts）依赖 convert_request_failed 做不可重试判定。
 */
describe('OpenAIResponsesAdapter（#41 MiniMax-M4 请求转换契约）', () => {
  test('Given 支持 Responses 的模型 When buildStreamRequest Then 产出可被网关转换的 Responses 请求体', () => {
    const request = adapter.buildStreamRequest({
      baseUrl: 'https://gateway.example.com/v1',
      apiKey: 'sk-test',
      modelId: 'gpt-5.1',
      history: [{ id: 'm1', role: 'assistant', content: '历史回复', createdAt: 1 }],
      userMessage: '你好',
      systemMessage: '你是 Proma',
      tools: [{
        name: 'search',
        description: '搜索',
        parameters: { type: 'object', properties: { query: { type: 'string', description: '关键词' } } },
      }],
      readImageAttachments: () => [],
    })

    expect(request.url).toBe('https://gateway.example.com/v1/responses')
    const body = JSON.parse(request.body) as {
      model: string
      stream: boolean
      input: unknown[]
      tools: Array<{ type: string; name: string }>
    }
    // 契约：网关收到的必须是标准 Responses 形状（model / input / stream / tools），
    // 客户端不能擅自夹带网关未实现的协议字段。
    expect(Object.keys(body).sort()).toEqual(['input', 'model', 'stream', 'tools'])
    expect(body.model).toBe('gpt-5.1')
    expect(body.stream).toBe(true)
    expect(body.tools[0]).toMatchObject({ type: 'function', name: 'search' })
  })

  test('Given MiniMax-M4 走 Responses 入口 When buildStreamRequest Then 发送前直接拦下（拿不到 request 对象）', () => {
    // 闸门在 buildStreamRequest 内抛出：调用方连 ProviderRequest 都拿不到，
    // 因此 streamSSE 的 fetch 永远不会被触发（不会产生任何 HTTP 请求）。
    expect(() => adapter.buildStreamRequest({
      baseUrl: 'https://gateway.example.com/v1',
      apiKey: 'sk-test',
      modelId: 'MiniMax-M4',
      history: [],
      userMessage: '你好',
      readImageAttachments: () => [],
    })).toThrow('OpenAI Responses → MiniMax 请求转换')
  })

  test('Given MiniMax-M4 被闸门拦下 When 读取错误文案 Then 指出具体未实现的转换能力而非笼统 HTTP 500', () => {
    let message = ''
    try {
      assertResponsesConversionSupported('MiniMax-M4')
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }

    expect(message).toContain('MiniMax-M4')
    expect(message).toContain('OpenAI Responses → MiniMax 请求转换')
    expect(message).toContain('convert_request_failed')
    expect(message).toContain('not implemented')
    expect(message).not.toMatch(/HTTP 500/)
  })

  test('Given MiniMax 家族的大小写与旧命名 When 检测能力缺口 Then 均命中', () => {
    for (const modelId of ['MiniMax-M4', 'minimax-m2', 'MINIMAX-M3', 'abab6.5s-chat']) {
      expect(detectResponsesConversionGap(modelId)).toMatchObject({
        modelId,
        missingCapability: 'OpenAI Responses → MiniMax 请求转换',
      })
    }
  })

  test('Given 非 MiniMax 模型 When 检测能力缺口 Then 不误杀', () => {
    for (const modelId of ['gpt-5.1', 'gpt-4.1', 'o3', 'deepseek-v4', 'qwen3-max', '']) {
      expect(detectResponsesConversionGap(modelId)).toBeNull()
      expect(() => assertResponsesConversionSupported(modelId)).not.toThrow()
    }
  })

  test('Given 网关在 200 流内下发嵌套 convert_request_failed When parseSSELine Then 错误码原样透出', () => {
    const events = adapter.parseSSELine(JSON.stringify({
      type: 'error',
      error: { code: 'convert_request_failed', message: 'not implemented', type: 'new_api_error' },
    }))

    expect(events).toEqual([
      { type: 'error', error: 'convert_request_failed: not implemented' },
      { type: 'done', stopReason: 'error' },
    ])
  })

  test('Given 网关下发顶层 error 字段 When parseSSELine Then 仍保留错误码（不回归为泛化文案）', () => {
    const events = adapter.parseSSELine(JSON.stringify({
      type: 'error',
      code: 'convert_request_failed',
      message: 'not implemented',
    }))

    expect(events[0]).toEqual({ type: 'error', error: 'convert_request_failed: not implemented' })
  })

  test('Given 网关 error 事件缺 code 与 message When parseSSELine Then 回退到默认文案', () => {
    const events = adapter.parseSSELine(JSON.stringify({ type: 'error' }))

    expect(events[0]).toEqual({ type: 'error', error: 'OpenAI Responses 流式错误' })
  })

  test('Given 转换失败经 streamSSE 抛出 When 读取错误 Then 错误文本含 convert_request_failed 可供分类层识别', async () => {
    let thrown: unknown
    try {
      await streamSSE({
        request: buildRequest(),
        adapter,
        fetchFn: createSSEFetch([
          { type: 'error', error: { code: 'convert_request_failed', message: 'not implemented', type: 'new_api_error' } },
        ]),
        onEvent: () => {},
      })
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toContain('convert_request_failed')
    expect((thrown as Error).message).toContain('not implemented')
  })
})

/**
 * #40 契约测试：流在 terminal response 事件前结束。
 *
 * 线上原始报错 `OpenAI Responses stream ended before a terminal response event`（12-04 16:55、
 * 12-07 10:27）。这里用受控 mock 流在正常终态事件前关闭连接来复现，锁定三件事：
 * 1. 收到 terminal response 的完整流不被误判；
 * 2. 截断被识别为独立的流截断错误，而不是笼统的「服务繁忙」；
 * 3. 诊断信息（最后事件类型 / 是否见过 terminal response / request ID）随错误保留。
 */
describe('OpenAIResponsesAdapter（#40 流截断识别）', () => {
  function createSSEFetchWithHeaders(
    events: unknown[],
    headers: Record<string, string> = {},
  ): typeof fetch {
    return (async () => new Response(new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder()
        for (const event of events) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
        }
        controller.close()
      },
    }), { status: 200, headers })) as unknown as typeof fetch
  }

  test('Given 完整流以 response.completed 收尾 When streamSSE Then 正常返回不误判截断', async () => {
    const result = await streamSSE({
      request: buildRequest(),
      adapter,
      fetchFn: createSSEFetchWithHeaders([
        { type: 'response.created' },
        { type: 'response.output_text.delta', delta: '完整响应' },
        { type: 'response.completed', response: { status: 'completed' } },
      ]),
      onEvent: () => {},
    })

    expect(result.content).toBe('完整响应')
  })

  test('Given 流在 terminal response 前关闭 When streamSSE Then 识别为流截断并保留诊断信息', async () => {
    let thrown: unknown
    try {
      await streamSSE({
        request: buildRequest(),
        adapter,
        fetchFn: createSSEFetchWithHeaders([
          { type: 'response.created' },
          { type: 'response.output_text.delta', delta: '部分输出' },
          { type: 'response.output_text.delta', delta: '被截断' },
        ], { 'x-request-id': 'req_truncated_001' }),
        onEvent: () => {},
      })
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(StreamTruncatedError)
    const truncated = thrown as StreamTruncatedError
    // 诊断三项：最后事件类型 / 是否见过 terminal response / request ID
    expect(truncated.code).toBe('stream_truncated')
    expect(truncated.diagnostics.lastEventType).toBe('response.output_text.delta')
    expect(truncated.diagnostics.sawTerminalEvent).toBe(false)
    expect(truncated.diagnostics.requestId).toBe('req_truncated_001')
    // 已产出部分输出 → 不允许盲目重试（否则会重复输出/重复工具副作用）
    expect(truncated.diagnostics.emittedPartialOutput).toBe(true)
    // 用户可见文案必须点明「截断」而非泛化的服务错误
    expect(truncated.message).toContain('stream_truncated')
    expect(truncated.message).toContain('未收到 terminal response')
    expect(truncated.message).toContain('response.output_text.delta')
    expect(truncated.message).toContain('req_truncated_001')
  })

  test('Given 首事件前断连 When streamSSE Then 仍保留 request ID 并报告未收到任何事件', async () => {
    let thrown: unknown
    try {
      await streamSSE({
        request: buildRequest(),
        adapter,
        fetchFn: createSSEFetchWithHeaders([], { 'request-id': 'req_empty_stream' }),
        onEvent: () => {},
        // 注入 sleep 桩：截断会真实重试，避免测试真的等 1s + 2s
        sleepFn: async () => {},
      })
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(StreamTruncatedError)
    const truncated = thrown as StreamTruncatedError
    expect(truncated.diagnostics.lastEventType).toBeUndefined()
    expect(truncated.diagnostics.requestId).toBe('req_empty_stream')
    expect(truncated.diagnostics.emittedPartialOutput).toBe(false)
    expect(truncated.message).toContain('无（未收到任何事件）')
  })

  test('Given Responses 事件类型 When isTerminalStreamEvent Then 仅三个终态事件命中', () => {
    for (const type of ['response.completed', 'response.incomplete', 'response.failed']) {
      expect(isResponsesTerminalEventType(type)).toBe(true)
      expect(adapter.isTerminalStreamEvent(JSON.stringify({ type }))).toBe(true)
    }
    for (const type of ['response.created', 'response.output_text.delta', 'response.output_item.done', 'error']) {
      expect(isResponsesTerminalEventType(type)).toBe(false)
      expect(adapter.isTerminalStreamEvent(JSON.stringify({ type }))).toBe(false)
    }
    // 非法 JSON / 缺 type 字段不视为终态，避免把脏数据当成正常收尾
    expect(adapter.isTerminalStreamEvent('not-json')).toBe(false)
    expect(adapter.isTerminalStreamEvent(JSON.stringify({ delta: 'x' }))).toBe(false)
  })
})

/**
 * #41 Chat 路径回归：**HTTP 500** + convert_request_failed 必须只发一次请求。
 *
 * 与上面「200 流内 nested error」用例互补——线上原始记录是 HTTP 500（不是 200 流内错误）。
 * 修复前实测 fetch 被调用 5 次、退避约 [807,1702,3434,8359]ms（约 14s 白等）。
 */
describe('OpenAIResponsesAdapter（#41 Chat 路径 HTTP 500 不重试）', () => {
  test('Given 网关返回 HTTP 500 convert_request_failed When streamSSE Then 只请求一次且错误码保留', async () => {
    let calls = 0
    const fetchFn = (async () => {
      calls++
      return new Response(JSON.stringify({
        error: { code: 'convert_request_failed', message: 'not implemented', type: 'new_api_error' },
      }), { status: 500, headers: { 'x-request-id': 'req_chat_conv_500' } })
    }) as unknown as typeof fetch

    let thrown: unknown
    try {
      await streamSSE({ request: buildRequest(), adapter, fetchFn, onEvent: () => {}, sleepFn: async () => {} })
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(DeterministicProviderError)
    expect(calls).toBe(1)
    const deterministic = thrown as DeterministicProviderError
    expect(deterministic.diagnostics.httpStatus).toBe(500)
    expect(deterministic.diagnostics.requestId).toBe('req_chat_conv_500')
    expect(deterministic.message).toContain('convert_request_failed')
    expect(deterministic.message).toContain('not implemented')
  })
})
