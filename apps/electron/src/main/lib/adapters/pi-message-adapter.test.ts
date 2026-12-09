import { describe, expect, test } from 'bun:test'
import type { AssistantMessage, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai/compat'
import type { SDKAssistantMessage, SDKMessage } from '@proma/shared'
import {
  attachPiStreamTruncationDiagnostics,
  collectUnexecutedToolCalls,
  convertPiMessage,
  convertResultMessage,
  getPiAssistantErrorDetails,
  hasPiAssistantTextContent,
  stampPersistedTimestamps,
  stripPiAssistantError,
} from './pi-message-adapter'
import {
  PI_STREAM_TRUNCATION_MAX_RETRIES,
  PI_STREAM_TRUNCATION_RETRY_DELAYS_MS,
  type PiStreamTruncationDiagnostics,
} from '../agent-error-utils'

function writeToolCall(content: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [{
      type: 'toolCall',
      id: 'tool-call-1',
      name: 'write',
      arguments: {
        path: 'C:\\Users\\WNI10\\.proma\\agent-workspaces\\moneybull\\workspace-files\\large.md',
        content,
      },
    }],
  } as unknown as AssistantMessage
}

describe('convertPiMessage', () => {
  test('keeps complete write input in the final tool-call frame', () => {
    const content = 'x'.repeat(10_240)
    const message = convertPiMessage(writeToolCall(content), 'session-1', undefined, {
      uuid: 'assistant-1',
    }) as { message: { content: Array<{ input?: Record<string, unknown> }> } }

    expect(message.message.content[0]?.input).toEqual({
      path: 'C:\\Users\\WNI10\\.proma\\agent-workspaces\\moneybull\\workspace-files\\large.md',
      file_path: 'C:\\Users\\WNI10\\.proma\\agent-workspaces\\moneybull\\workspace-files\\large.md',
      content,
    })
    expect(JSON.stringify(message).length).toBeGreaterThan(content.length)
  })

  test('only exposes terminal Pi errors', () => {
    const providerError = 'Connection error. Failed to fetch'
    const nonTerminal = convertPiMessage({
      role: 'assistant', content: [], stopReason: 'stop', errorMessage: providerError,
    } as unknown as AssistantMessage, 'session-1') as { error?: unknown }
    const terminalError = convertPiMessage({
      role: 'assistant', content: [], stopReason: 'error', errorMessage: providerError,
    } as unknown as AssistantMessage, 'session-1') as { error?: { message?: string; errorType?: string } }

    expect(nonTerminal.error).toBeUndefined()
    expect(terminalError.error).toEqual({
      message: providerError,
      errorType: 'network_error',
    })
  })

  test('classifies a malformed upstream JSON response as service_error', () => {
    const errorMessage = 'Unexpected non-whitespace character after JSON at position 199 (line 2 column 1)'
    const terminalError = convertPiMessage({
      role: 'assistant', content: [], stopReason: 'error', errorMessage,
    } as unknown as AssistantMessage, 'session-1') as { error?: { message?: string; errorType?: string } }

    expect(terminalError.error).toEqual({ message: errorMessage, errorType: 'service_error' })
  })

  test('keeps non-network terminal Pi errors as provider_error', () => {
    const terminalError = convertPiMessage({
      role: 'assistant', content: [], stopReason: 'error', errorMessage: '529 overloaded',
    } as unknown as AssistantMessage, 'session-1') as { error?: { message?: string; errorType?: string } }

    expect(terminalError.error).toEqual({ message: '529 overloaded', errorType: 'provider_error' })
  })

  test.each([
    'peer closed connection',
    'incomplete chunked read',
    'peer closed connection without sending complete message body (incomplete chunked read)',
  ])('classifies terminal Pi transport error "%s" as network_error', (errorMessage) => {
    const terminalError = convertPiMessage({
      role: 'assistant', content: [], stopReason: 'error', errorMessage,
    } as unknown as AssistantMessage, 'session-1') as { error?: { message?: string; errorType?: string } }

    expect(terminalError.error).toEqual({ message: errorMessage, errorType: 'network_error' })
  })

  test('keeps generated text separate from a terminal transport error', () => {
    const body = 'Generated assistant output must not appear inside the error card.'
    const transportError = 'peer closed connection without sending complete message body (incomplete chunked read)'
    const terminalError = convertPiMessage({
      role: 'assistant',
      content: [{ type: 'text', text: body }],
      stopReason: 'error',
      errorMessage: transportError,
    } as unknown as AssistantMessage, 'session-1') as SDKAssistantMessage

    expect(getPiAssistantErrorDetails(terminalError)).toEqual({
      detailedMessage: transportError,
      originalError: transportError,
    })
    expect(hasPiAssistantTextContent(terminalError)).toBe(true)
    expect(stripPiAssistantError(terminalError).error).toBeUndefined()
    expect(terminalError.message.content).toEqual([{ type: 'text', text: body }])
    expect(terminalError.error).toEqual({ message: transportError, errorType: 'network_error' })
  })

  test('only reports result errors for terminal Pi failures', () => {
    const providerError = 'stream ended before a terminal response event'
    const partialStop = convertResultMessage([{
      role: 'assistant', content: [], stopReason: 'stop', errorMessage: providerError,
    } as unknown as AssistantMessage], 'session-1') as { subtype?: string; errors?: string[] }
    const terminalError = convertResultMessage([{
      role: 'assistant', content: [], stopReason: 'error', errorMessage: providerError,
    } as unknown as AssistantMessage], 'session-1') as { subtype?: string; errors?: string[] }

    expect(partialStop.subtype).toBe('success')
    expect(partialStop.errors).toBeUndefined()
    expect(terminalError.subtype).toBe('error_during_execution')
    expect(terminalError.errors).toEqual([providerError])
  })
})

describe('上游错误分类（#1–#10）', () => {
  const CASES: Array<{ issue: string; errorMessage: string; errorType: string }> = [
    { issue: '#1', errorMessage: 'Upstream rejected the request', errorType: 'upstream_rejected_unknown' },
    {
      issue: '#2',
      errorMessage: '403: {"error":{"message":"Wallet balance exhausted."}}',
      errorType: 'insufficient_balance',
    },
    { issue: '#3', errorMessage: '403: 无权访问 Gemini-Vercel 分组', errorType: 'group_access_denied' },
    { issue: '#4', errorMessage: '403: API Key 所属分组已停用', errorType: 'group_disabled' },
    {
      issue: '#5',
      errorMessage: '400: The request could not be processed by the model.',
      errorType: 'model_rejected_request',
    },
    {
      issue: '#6',
      errorMessage: '503: {"error":{"message":"分组 default 下模型 gemini-4-argon 无可用渠道"}}',
      errorType: 'model_no_channel',
    },
    { issue: '#7', errorMessage: 'Response incomplete: content_filter', errorType: 'content_filtered' },
    {
      issue: '#9',
      errorMessage:
        "400: an assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'",
      errorType: 'unpaired_tool_calls',
    },
    {
      issue: '#10',
      errorMessage: '400: {"error":{"message":"Invalid request Error","type":"invalid_request_error"}}',
      errorType: 'upstream_invalid_request',
    },
  ]

  function convertAssistant(errorMessage?: string): SDKAssistantMessage {
    return convertPiMessage({
      role: 'assistant',
      content: [],
      stopReason: 'error',
      errorMessage,
    } as unknown as AssistantMessage, 'session-1') as SDKAssistantMessage
  }

  for (const { issue, errorMessage, errorType } of CASES) {
    test(`Given ${issue} 上游错误文案 When 转换 Then errorType 为 ${errorType} 而非 provider_error`, () => {
      const message = convertAssistant(errorMessage)

      expect(message.error).toEqual({ message: errorMessage, errorType })
    })
  }

  test('Given 网关后端故障文案 When 转换 Then 保持 gateway_backend_unavailable（不破坏 #39）', () => {
    const errorMessage = '500: {"error":{"message":"query_data_error"}}'

    expect(convertAssistant(errorMessage).error).toEqual({
      message: errorMessage,
      errorType: 'gateway_backend_unavailable',
    })
  })

  test('Given 请求转换失败文案 When 转换 Then 保持 agent_provider_not_supported（不破坏 #41）', () => {
    const errorMessage = '500: {"error":{"code":"convert_request_failed"}}'

    expect(convertAssistant(errorMessage).error).toEqual({
      message: errorMessage,
      errorType: 'agent_provider_not_supported',
    })
  })

  test('Given 模型不存在文案 When 转换 Then 保持既有 model_not_found 语义', () => {
    const errorMessage = 'model_not_found: gpt-6.1-terra 在当前渠道不可用'

    expect(convertAssistant(errorMessage).error).toEqual({
      message: errorMessage,
      errorType: 'model_not_found',
    })
  })

  test('Given 普通上游 500 文案 When 转换 Then 仍为 provider_error（不误吞）', () => {
    const errorMessage = '500: internal server error'

    expect(convertAssistant(errorMessage).error).toEqual({
      message: errorMessage,
      errorType: 'provider_error',
    })
  })

  test('Given 没有 errorMessage When 转换 Then 仍为 provider_error', () => {
    expect(convertAssistant().error).toBeUndefined()
  })
})

/** #44：Pi 原始事件时间与精确工具耗时的端到端透传。 */
const TIMESTAMP_BASE = 1_700_000_000_000

function asRecord(message: SDKMessage | null | undefined): Record<string, unknown> {
  return (message ?? {}) as unknown as Record<string, unknown>
}

describe('#44 落盘端原始时间戳与精确工具耗时', () => {
  test('Given Pi user 消息带 timestamp When 转换 Then _createdAt 为该原始时间并标记 pi-event', () => {
    const converted = convertPiMessage({
      role: 'user',
      content: '把日志导出一下',
      timestamp: TIMESTAMP_BASE + 1_000,
    } as unknown as UserMessage, 'session-1')

    expect(asRecord(converted)._createdAt).toBe(TIMESTAMP_BASE + 1_000)
    expect(asRecord(converted)._createdAtSource).toBe('pi-event')
  })

  test('Given assistant 消息带 timestamp When 转换 Then 使用请求开始时间而不是整轮起点', () => {
    const converted = convertPiMessage({
      role: 'assistant',
      content: [{ type: 'text', text: '开始排查' }],
      stopReason: 'stop',
      timestamp: TIMESTAMP_BASE + 120_000,
    } as unknown as AssistantMessage, 'session-1')

    expect(asRecord(converted)._createdAt).toBe(TIMESTAMP_BASE + 120_000)
    expect(asRecord(converted)._createdAtSource).toBe('pi-event')
  })

  test('Given toolResult 带 timestamp 与 durationMs When 转换 Then 同时透传原始时间与精确工具耗时', () => {
    const converted = convertPiMessage({
      role: 'toolResult',
      toolCallId: 'tool-call-1',
      toolName: 'write',
      content: [{ type: 'text', text: '已写入' }],
      isError: false,
      timestamp: TIMESTAMP_BASE + 121_200,
      durationMs: 30,
    } as unknown as ToolResultMessage, 'session-1')
    const record = asRecord(converted)

    expect(record._createdAt).toBe(TIMESTAMP_BASE + 121_200)
    expect(record._createdAtSource).toBe('pi-event')
    expect(record._toolDurationMs).toBe(30)
  })

  test('Given 同一轮三条消息 When 一次落盘 Then 各条保留自己的原始时间，只有无原始时间的 result 用落盘时刻', () => {
    const assistant = convertPiMessage({
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tool-call-1', name: 'write', arguments: { path: 'a.md', content: 'x' } }],
      stopReason: 'toolUse',
      timestamp: TIMESTAMP_BASE + 120_000,
    } as unknown as AssistantMessage, 'session-1')
    const toolResult = convertPiMessage({
      role: 'toolResult',
      toolCallId: 'tool-call-1',
      toolName: 'write',
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
      timestamp: TIMESTAMP_BASE + 121_200,
      durationMs: 30,
    } as unknown as ToolResultMessage, 'session-1')
    const result = convertResultMessage([], 'session-1')
    const persistNow = TIMESTAMP_BASE + 305_400

    const stamped = stampPersistedTimestamps(
      [assistant, toolResult, result].filter((message): message is SDKMessage => message !== null),
      { now: persistNow, durationMs: 5_400 },
    )

    expect(asRecord(stamped[0]!)._createdAt).toBe(TIMESTAMP_BASE + 120_000)
    expect(asRecord(stamped[1]!)._createdAt).toBe(TIMESTAMP_BASE + 121_200)
    expect(asRecord(stamped[2]!)._createdAt).toBe(persistNow)
    expect(asRecord(stamped[2]!)._createdAtSource).toBe('persist-time')
    expect(asRecord(stamped[2]!)._durationMs).toBe(5_400)
    // result 的活跃耗时与工具耗时是两件事，不能互相顶替。
    expect(asRecord(stamped[2]!)._toolDurationMs).toBeUndefined()
  })

  test('Given 历史消息没有 Pi timestamp When 转换并落盘 Then 标 persist-time 且绝不虚构上游时间', () => {
    const converted = convertPiMessage({
      role: 'user',
      content: '继续',
    } as unknown as UserMessage, 'session-1')
    expect(asRecord(converted)._createdAt).toBeUndefined()

    const stamped = stampPersistedTimestamps([converted!], { now: TIMESTAMP_BASE })
    expect(asRecord(stamped[0])._createdAt).toBe(TIMESTAMP_BASE)
    expect(asRecord(stamped[0])._createdAtSource).toBe('persist-time')
  })

  test('Given durationMs 非法 When 转换 Then 不写 _toolDurationMs，不伪造 0ms', () => {
    const negative = convertPiMessage({
      role: 'toolResult', toolCallId: 'call-1', toolName: 'read', content: [], isError: false,
      timestamp: TIMESTAMP_BASE, durationMs: -5,
    } as unknown as ToolResultMessage, 'session-1')
    const notANumber = convertPiMessage({
      role: 'toolResult', toolCallId: 'call-2', toolName: 'read', content: [], isError: false,
      timestamp: TIMESTAMP_BASE, durationMs: Number.NaN,
    } as unknown as ToolResultMessage, 'session-1')

    expect(asRecord(negative)._toolDurationMs).toBeUndefined()
    expect(asRecord(notANumber)._toolDurationMs).toBeUndefined()
  })

  test('Given 消息已有 _createdAt When 再次落盘 Then 幂等改写不改时间', () => {
    const original = { type: 'user', message: { content: [] }, _createdAt: TIMESTAMP_BASE + 7 } as unknown as SDKMessage
    const stamped = stampPersistedTimestamps([original], { now: TIMESTAMP_BASE + 999_999 })

    expect(asRecord(stamped[0])._createdAt).toBe(TIMESTAMP_BASE + 7)
    expect(asRecord(stamped[0])._createdAtSource).toBeUndefined()
  })
})

describe('#40 流截断：分类、诊断内联与未执行工具调用', () => {
  const TRUNCATION_TEXT = 'OpenAI Responses stream ended before a terminal response event'

  function diagnostics(overrides: Partial<PiStreamTruncationDiagnostics> = {}): PiStreamTruncationDiagnostics {
    return {
      httpStatus: 200,
      requestId: 'req-minimax-42',
      eventTypes: ['response.created', 'response.output_item.added'],
      lastEventType: 'response.output_item.added',
      sawTerminalResponseEvent: false,
      partialOutput: false,
      requestedToolCall: true,
      executedTool: false,
      retryAttempt: 2,
      retryLimit: PI_STREAM_TRUNCATION_MAX_RETRIES,
      retryStopReason: 'retry_limit_reached',
      retryDelaysMs: PI_STREAM_TRUNCATION_RETRY_DELAYS_MS,
      ...overrides,
    }
  }

  function assistantErrorText(message: SDKMessage): string | undefined {
    const record = message as unknown as { error?: { message?: string } }
    return record.error?.message
  }

  test('Given 截断错误消息 When 转换为 SDK 消息 Then errorType 为 stream_truncated 而非 provider_error', () => {
    const converted = convertPiMessage({
      role: 'assistant',
      content: [],
      stopReason: 'error',
      errorMessage: TRUNCATION_TEXT,
    } as unknown as AssistantMessage, 'session-1')
    const record = converted as unknown as { error?: { message: string; errorType: string } }

    expect(record.error?.errorType).toBe('stream_truncated')
    // 原始文案必须原样保留，便于后续重试判定与用户看到真实原因
    expect(record.error?.message).toBe(TRUNCATION_TEXT)
  })

  test('Given 截断的 assistant 消息 When 附加诊断 Then 文案内联诊断块且 request ID 落盘可查', () => {
    const converted = convertPiMessage({
      role: 'assistant',
      content: [],
      stopReason: 'error',
      errorMessage: TRUNCATION_TEXT,
    } as unknown as AssistantMessage, 'session-1')
    const enriched = attachPiStreamTruncationDiagnostics(converted!, TRUNCATION_TEXT, diagnostics())

    const text = assistantErrorText(enriched) ?? ''
    expect(text.startsWith(TRUNCATION_TEXT)).toBe(true)
    expect(text).toContain('[流截断诊断]')
    expect(text).toContain('request ID: req-minimax-42')
    expect(text).toContain('terminal response: 未收到')
    // 其余字段（uuid / session）不被改写
    expect(asRecord(enriched).uuid).toBe(asRecord(converted).uuid)
    expect(asRecord(enriched).session_id).toBe('session-1')
  })

  test('Given 已含诊断的消息 When 再次附加 Then 幂等（不叠加第二个诊断块）', () => {
    const converted = convertPiMessage({
      role: 'assistant',
      content: [],
      stopReason: 'error',
      errorMessage: TRUNCATION_TEXT,
    } as unknown as AssistantMessage, 'session-1')
    const once = attachPiStreamTruncationDiagnostics(converted!, TRUNCATION_TEXT, diagnostics())
    const twice = attachPiStreamTruncationDiagnostics(once, TRUNCATION_TEXT, diagnostics({ requestId: 'req-other' }))

    const text = assistantErrorText(twice) ?? ''
    expect(text).toBe(assistantErrorText(once) ?? '')
    expect(text.match(/\[流截断诊断\]/g)).toHaveLength(1)
    expect(text).toContain('req-minimax-42')
    expect(text).not.toContain('req-other')
  })

  test('Given result 消息 When 附加诊断 Then errors[0] 内联诊断且 subtype 不变', () => {
    const result = {
      type: 'result',
      subtype: 'error_during_execution',
      errors: [TRUNCATION_TEXT],
      session_id: 'session-1',
    } as unknown as SDKMessage
    const enriched = attachPiStreamTruncationDiagnostics(result, TRUNCATION_TEXT, diagnostics())
    const record = enriched as unknown as { subtype: string; errors: string[] }

    expect(record.subtype).toBe('error_during_execution')
    expect(record.errors).toHaveLength(1)
    expect(record.errors[0]).toContain('[流截断诊断]')
    expect(record.errors[0]).toContain('最后有效事件: response.output_item.added')
  })

  test('Given 无 error 字段的 assistant 消息 When 附加诊断 Then 原样返回不改写', () => {
    const plain = { type: 'assistant', message: { content: [] } } as unknown as SDKMessage

    expect(attachPiStreamTruncationDiagnostics(plain, TRUNCATION_TEXT, diagnostics())).toBe(plain)
  })

  test('Given 混合已执行/未执行工具调用 When 收集 Then 只返回未执行的那些（含工具名兜底）', () => {
    const message = {
      role: 'assistant',
      content: [
        { type: 'text', text: 'hello' },
        { type: 'toolCall', id: 'call-executed', name: 'read', arguments: {} },
        { type: 'toolCall', id: 'call-pending', name: 'bash', arguments: {} },
        { type: 'toolCall', id: 'call-noname', arguments: {} },
        { type: 'toolCall', name: 'bash', arguments: {} },
      ],
    } as unknown as AssistantMessage

    expect(collectUnexecutedToolCalls(message, new Set(['call-executed']))).toEqual([
      { toolCallId: 'call-pending', toolName: 'bash' },
      { toolCallId: 'call-noname', toolName: 'tool' },
    ])
  })

  test('Given 全部工具调用已执行 When 收集 Then 返回空数组（不得补写终态）', () => {
    const message = {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: {} }],
    } as unknown as AssistantMessage

    expect(collectUnexecutedToolCalls(message, new Set(['call-1']))).toEqual([])
    expect(collectUnexecutedToolCalls(message, new Set())).toHaveLength(1)
  })
})
