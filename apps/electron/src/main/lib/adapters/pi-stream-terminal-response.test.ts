import { describe, expect, it } from 'bun:test'
import type { AssistantMessage } from '@earendil-works/pi-ai/compat'
import {
  PI_REQUEST_ID_HEADERS,
  PI_RESPONSES_TERMINAL_EVENT_TYPES,
  buildPiStreamTruncationDiagnostics,
  createPiStreamDiagnosticsTracker,
  createPiStreamTruncationController,
  decidePiStreamTruncationRetry,
  extractPiRequestId,
  isPiResponsesTerminalEventType,
  readPiProviderStreamEventType,
  recordPiProviderStreamEvent,
  settleUnexecutedToolCalls,
  type PiStreamEventTrace,
} from './pi-agent-adapter'
import {
  PI_STREAM_DIAGNOSTICS_MARKER,
  PI_STREAM_TRUNCATION_MAX_RETRIES,
  PI_STREAM_TRUNCATION_RETRY_DELAYS_MS,
  formatPiStreamTruncationDiagnostics,
  isPiStreamTruncationError,
} from '../agent-error-utils'

/** 测试用的 stream options 形状：只需 onResponse / onProviderStreamEvent 两个观测口。 */
interface TestStreamOptions {
  onResponse?: (response: unknown, model: unknown) => unknown
  onProviderStreamEvent?: (data: unknown, model: unknown) => unknown
}

function createTrace(): PiStreamEventTrace {
  return {
    eventTypes: [],
    sawTerminalResponseEvent: false,
    partialOutput: false,
    requestedToolCall: false,
  }
}

/** 构造一条 assistant 消息（只填被测字段）。 */
function assistantWithToolCalls(...ids: Array<[string, string]>): AssistantMessage {
  return {
    role: 'assistant',
    content: ids.map(([id, name]) => ({ type: 'toolCall', id, name, arguments: {} })),
    api: 'openai-responses',
    provider: 'openai',
    model: 'test-model',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'error',
    timestamp: Date.now(),
  } as unknown as AssistantMessage
}

describe('#40 Pi Agent 流事件观测', () => {
  it('正常完整流：收到 terminal response 事件后被标记为已收尾', () => {
    const tracker = createPiStreamDiagnosticsTracker()
    let originalResponseCalls = 0
    let originalEventCalls = 0
    const options = tracker.wrapOptions<TestStreamOptions>({
      onResponse: () => {
        originalResponseCalls++
      },
      onProviderStreamEvent: () => {
        originalEventCalls++
      },
    })
    options.onResponse?.({ status: 200, headers: { 'X-Request-Id': 'req-complete-1' } }, undefined)
    options.onProviderStreamEvent?.({ type: 'response.output_text.delta', delta: 'hello' }, undefined)
    options.onProviderStreamEvent?.({ type: 'response.completed', response: { id: 'resp_1' } }, undefined)

    const trace = tracker.getLastAttempt()
    expect(trace?.httpStatus).toBe(200)
    expect(trace?.requestId).toBe('req-complete-1')
    expect(trace?.sawTerminalResponseEvent).toBe(true)
    expect(trace?.lastEventType).toBe('response.completed')
    expect(trace?.partialOutput).toBe(true)
    // 观测必须透传，不能吞掉 SDK 自己的回调
    expect(originalResponseCalls).toBe(1)
    expect(originalEventCalls).toBe(2)
    expect([...PI_RESPONSES_TERMINAL_EVENT_TYPES].sort()).toEqual([
      'response.completed',
      'response.failed',
      'response.incomplete',
    ])
    expect(isPiResponsesTerminalEventType('response.completed')).toBe(true)
    expect(isPiResponsesTerminalEventType('response.output_text.delta')).toBe(false)
  })

  it('缺 terminal response：识别为流截断，诊断保留 request ID、事件序列与最后有效事件', () => {
    const tracker = createPiStreamDiagnosticsTracker()
    const options = tracker.wrapOptions<TestStreamOptions>({})
    options.onResponse?.({ status: 200, headers: { 'x-request-id': ' req-truncated ' } }, undefined)
    options.onProviderStreamEvent?.({ type: 'response.created' }, undefined)
    options.onProviderStreamEvent?.({ type: 'response.output_text.delta', delta: '半截' }, undefined)
    // 注意：没有 response.completed，流就结束了

    const trace = tracker.getLastAttempt()
    expect(trace?.sawTerminalResponseEvent).toBe(false)
    expect(trace?.lastEventType).toBe('response.output_text.delta')

    const diagnostics = buildPiStreamTruncationDiagnostics({
      trace,
      attempt: 1,
      executedTool: false,
      stopReason: 'retry_limit_reached',
    })
    expect(diagnostics.requestId).toBe('req-truncated')
    expect(diagnostics.eventTypes).toEqual(['response.created', 'response.output_text.delta'])
    const text = formatPiStreamTruncationDiagnostics(diagnostics)
    expect(text).toContain('request ID: req-truncated')
    expect(text).toContain('terminal response: 未收到')
    expect(text).toContain('最后有效事件: response.output_text.delta')
    expect(text).toContain(`上限 ${PI_STREAM_TRUNCATION_MAX_RETRIES} 次`)
  })

  it('上游未返回 request ID 时诊断明确写「未返回」，绝不编造', () => {
    const diagnostics = buildPiStreamTruncationDiagnostics({
      trace: createTrace(),
      attempt: 1,
      executedTool: false,
    })
    expect(diagnostics.requestId).toBeUndefined()
    expect(formatPiStreamTruncationDiagnostics(diagnostics)).toContain('request ID: 未返回')
  })

  it('request ID 采集大小写不敏感，并优先按固定头顺序取值', () => {
    expect(extractPiRequestId({ 'X-Request-Id': 'a' })).toBe('a')
    expect(extractPiRequestId({ 'x-trace-id': 'trace-only' })).toBe('trace-only')
    expect(extractPiRequestId({ 'x-request-id': 'first', 'x-trace-id': 'second' })).toBe('first')
    expect(extractPiRequestId(undefined)).toBeUndefined()
    expect(extractPiRequestId({})).toBeUndefined()
    expect(PI_REQUEST_ID_HEADERS[0]).toBe('x-request-id')
  })

  it('事件类型读取兼容网关的不同字段命名，未知事件不污染最后有效事件', () => {
    expect(readPiProviderStreamEventType({ type: 'response.completed' })).toBe('response.completed')
    expect(readPiProviderStreamEventType({ event: 'message_start' })).toBe('message_start')
    expect(readPiProviderStreamEventType({ event_type: 'response.failed' })).toBe('response.failed')
    expect(readPiProviderStreamEventType('not-an-object')).toBeUndefined()

    const trace = createTrace()
    recordPiProviderStreamEvent(trace, 'not-an-object')
    expect(trace.lastEventType).toBeUndefined()
    expect(trace.eventTypes).toEqual([])
  })
})

describe('#40 有上限的安全重试判定', () => {
  it('无部分输出、无工具副作用时允许重试，退避与常量逐档一致', () => {
    expect(PI_STREAM_TRUNCATION_MAX_RETRIES).toBe(2)
    expect([...PI_STREAM_TRUNCATION_RETRY_DELAYS_MS]).toEqual([1_000, 2_000])

    const first = decidePiStreamTruncationRetry({ attempt: 1, executedTool: false, trace: createTrace() })
    expect(first).toEqual({ retry: true, delayMs: 1_000 })
    const second = decidePiStreamTruncationRetry({ attempt: 2, executedTool: false, trace: createTrace() })
    expect(second).toEqual({ retry: true, delayMs: 2_000 })
    // 超过上限即停止，不会无界连发
    const third = decidePiStreamTruncationRetry({ attempt: 3, executedTool: false, trace: createTrace() })
    expect(third).toEqual({ retry: false, reason: 'retry_limit_reached' })
  })

  it('已收到部分输出时禁止重试（避免重复内容）', () => {
    const trace = createTrace()
    recordPiProviderStreamEvent(trace, { type: 'response.output_text.delta', delta: '已经说了一半' })
    expect(decidePiStreamTruncationRetry({ attempt: 1, executedTool: false, trace }))
      .toEqual({ retry: false, reason: 'partial_output' })
  })

  it('工具已执行时禁止重试（避免重复副作用），且优先级高于上限判定', () => {
    const decision = decidePiStreamTruncationRetry({ attempt: 99, executedTool: true, trace: createTrace() })
    expect(decision).toEqual({ retry: false, reason: 'tool_side_effect' })
  })

  it('中途断连（已收到 delta 但无 terminal）判定为截断并停止重试', () => {
    const tracker = createPiStreamDiagnosticsTracker()
    const options = tracker.wrapOptions<TestStreamOptions>({})
    options.onResponse?.({ status: 200, headers: {} }, undefined)
    options.onProviderStreamEvent?.({ type: 'response.output_text.delta', delta: 'x' }, undefined)
    // 连接中途断开：没有 terminal response
    const trace = tracker.getLastAttempt()
    expect(trace?.sawTerminalResponseEvent).toBe(false)
    expect(decidePiStreamTruncationRetry({ attempt: 1, executedTool: false, trace }))
      .toEqual({ retry: false, reason: 'partial_output' })
  })
})

describe('#40 重试控制器：命中不可重试即中止重试链', () => {
  it('无部分输出时放行，超过上限时调度一次中止且幂等', () => {
    const scheduled: Array<() => void> = []
    let aborts = 0
    const trace = createTrace()
    const controller = createPiStreamTruncationController({
      abortRetry: () => {
        aborts++
      },
      getTrace: () => trace,
      hasExecutedTool: () => false,
      schedule: (task) => {
        scheduled.push(task)
      },
    })

    expect(controller.handleRetryStart({ attempt: 1 })).toBe('allowed')
    expect(controller.handleRetryStart({ attempt: 2 })).toBe('allowed')
    expect(controller.getAllowedRetries()).toBe(2)
    expect(scheduled).toHaveLength(0)

    expect(controller.handleRetryStart({ attempt: 3 })).toBe('stopped')
    expect(scheduled).toHaveLength(1)
    // 重复事件不再重复中止（幂等）
    expect(controller.handleRetryStart({ attempt: 3 })).toBe('ignored')
    expect(scheduled).toHaveLength(1)

    const stop = controller.takeStopped()
    expect(stop?.decision.reason).toBe('retry_limit_reached')
    expect(stop?.diagnostics.retryLimit).toBe(PI_STREAM_TRUNCATION_MAX_RETRIES)
    expect(stop?.diagnostics.retryAttempt).toBe(2)
    // 一次性消费
    expect(controller.takeStopped()).toBeUndefined()

    scheduled[0]?.()
    expect(aborts).toBe(1)
  })

  it('工具已执行时立刻停止重试，且 abort 失败不影响收尾', () => {
    const scheduled: Array<() => void> = []
    const warnings: string[] = []
    const controller = createPiStreamTruncationController({
      abortRetry: () => {
        throw new Error('abort 爆炸')
      },
      getTrace: () => createTrace(),
      hasExecutedTool: () => true,
      schedule: (task) => {
        scheduled.push(task)
      },
      warn: (message) => {
        warnings.push(message)
      },
    })
    expect(controller.handleRetryStart({ attempt: 1 })).toBe('stopped')
    const stop = controller.takeStopped()
    expect(stop?.decision.reason).toBe('tool_side_effect')
    expect(stop?.diagnostics.executedTool).toBe(true)
    expect(() => scheduled[0]?.()).not.toThrow()
    expect(warnings[0]).toContain('中止流截断重试失败')
  })

  it('非法 attempt 视为无关事件，不改变控制器状态', () => {
    const controller = createPiStreamTruncationController({
      abortRetry: () => {},
      getTrace: () => createTrace(),
      hasExecutedTool: () => false,
      schedule: () => {},
    })
    expect(controller.handleRetryStart({})).toBe('ignored')
    expect(controller.handleRetryStart({ attempt: 0 })).toBe('ignored')
    expect(controller.takeStopped()).toBeUndefined()
  })
})

describe('#40 未完成工具调用的终态收敛（复用 #36 机制）', () => {
  it('只给未执行的调用补 toolResult，已执行与已补写的跳过', () => {
    const pushed: Array<Record<string, unknown>> = []
    const active = {
      // inFlightToolCalls 里有记录 = 已经进入执行（有副作用）
      inFlightToolCalls: new Map([['call-executed', 'Bash']]),
      settledToolCallIds: new Set<string>(),
      sdkSessionId: 'session-1',
      eventQueue: {
        push: (value: unknown) => {
          pushed.push(value as Record<string, unknown>)
        },
      },
    }
    const message = assistantWithToolCalls(['call-executed', 'Bash'], ['call-pending', 'Read'])

    expect(settleUnexecutedToolCalls(active, message)).toEqual(['call-pending'])
    expect(pushed).toHaveLength(1)
    const toolResult = pushed[0] as {
      type: string
      message: {
        content: Array<{
          type: string
          tool_use_id: string
          is_error: boolean
          content: Array<{ text: string }>
        }>
      }
      tool_use_result: { terminalReason: string }
    }
    expect(toolResult.type).toBe('user')
    expect(toolResult.message.content[0]?.tool_use_id).toBe('call-pending')
    expect(toolResult.message.content[0]?.is_error).toBe(true)
    expect(toolResult.message.content[0]?.content[0]?.text).toContain('未被执行')
    expect(toolResult.tool_use_result.terminalReason).toBe('stream_truncated')

    // 重复结算不会重复补写（不产生重复 toolResult，也不会破坏配对）
    expect(settleUnexecutedToolCalls(active, message)).toEqual([])
    expect(pushed).toHaveLength(1)
  })

  it('没有未执行调用时不产生任何消息', () => {
    const pushed: unknown[] = []
    const active = {
      inFlightToolCalls: new Map([['call-executed', 'Bash']]),
      settledToolCallIds: new Set<string>(),
      sdkSessionId: 'session-1',
      eventQueue: {
        push: (value: unknown) => {
          pushed.push(value)
        },
      },
    }
    expect(settleUnexecutedToolCalls(active, assistantWithToolCalls(['call-executed', 'Bash']))).toEqual([])
    expect(pushed).toHaveLength(0)
  })
})

describe('#40 截断文案识别（与错误分类共用的强信号）', () => {
  it('识别 SDK 的两条截断强信号，不误伤普通网络错误', () => {
    expect(isPiStreamTruncationError('OpenAI Responses stream ended before a terminal response event')).toBe(true)
    expect(isPiStreamTruncationError('Responses stream completed with an unfinished tool call: Bash (call-1)')).toBe(true)
    expect(isPiStreamTruncationError('socket hang up')).toBe(false)
    expect(isPiStreamTruncationError('terminated')).toBe(false)
    expect(isPiStreamTruncationError(undefined)).toBe(false)
    expect(PI_STREAM_DIAGNOSTICS_MARKER).toBe('[流截断诊断]')
  })
})
