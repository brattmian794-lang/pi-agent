/**
 * #47：Responses 流在终止事件前断开后，aborted assistant 的 toolCall 与 toolResult 必须成对进出。
 *
 * 这些用例离线走 pi-ai 的 `transformMessages` + `convertResponsesMessages`，不发真实上游请求。
 * 断言的是最终发给上游的 `function_call` 与 `function_call_output` 的 call_id 集合严格相等。
 */
import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@proma/shared'
import type { AssistantMessage, Message, Model, ToolResultMessage } from '@earendil-works/pi-ai/compat'
import { transformMessages } from '@earendil-works/pi-ai/api/transform-messages'
import { convertResponsesMessages } from '@earendil-works/pi-ai/api/openai-responses-shared'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import {
  appendMissingTerminalToolResults,
  findUnpairedToolCalls,
  reconcileAbortedToolCalls,
  settleUnexecutedToolCalls,
  shouldTrackUnsettledTerminalAssistant,
} from './pi-agent-adapter'

const RESPONSES_MODEL: Model<'openai-responses'> = {
  id: 'gpt-test',
  name: 'gpt-test',
  api: 'openai-responses',
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  input: ['text'],
  reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 4096,
}

const USAGE: AssistantMessage['usage'] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

/** 构造流异常终止的 assistant：thinking + text + 若干参数完整的 toolCall。 */
function abortedAssistant(toolCallIds: readonly string[], stopReason: 'aborted' | 'error' = 'aborted'): AssistantMessage {
  return {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: '先看一下再决定' },
      { type: 'text', text: '我来执行这些工具' },
      ...toolCallIds.map((id) => ({
        type: 'toolCall' as const,
        id,
        name: 'execute_terminal_command',
        arguments: { command: 'ls' },
      })),
    ],
    api: 'openai-responses',
    provider: 'openai',
    model: 'gpt-test',
    usage: USAGE,
    stopReason,
    errorMessage: 'OpenAI Responses stream ended before a terminal response event',
    timestamp: 1,
  }
}

function toolResult(toolCallId: string, isError = false): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId,
    toolName: 'execute_terminal_command',
    content: [{ type: 'text', text: isError ? '未产生结果' : 'ok' }],
    isError,
    timestamp: 2,
  }
}

interface ResponsesItem {
  type?: string
  call_id?: string
}

/** 复现 transformContext 钩子：先成对移除，再按最终序列做配对校验。 */
function transformContext(messages: readonly Message[]): Message[] {
  const reconciled = reconcileAbortedToolCalls(messages)
  const unpaired = findUnpairedToolCalls(reconciled)
  if (unpaired.length > 0) {
    throw new Error(`预检阻断: ${unpaired.join('、')}`)
  }
  return reconciled
}

/** 走 pi-ai 的真实转换链，取出最终发给上游的 input。 */
function toResponsesInput(messages: readonly Message[]): ResponsesItem[] {
  const transformed = transformMessages(transformContext(messages), RESPONSES_MODEL)
  return convertResponsesMessages(RESPONSES_MODEL, normalizeContext({ messages: transformed }), new Set(['openai'])) as ResponsesItem[]
}

function callIds(input: readonly ResponsesItem[], type: 'function_call' | 'function_call_output'): string[] {
  return input.filter((item) => item.type === type).map((item) => item.call_id ?? '')
}

describe('#47 aborted 工具调用的上下文修复（离线 Responses 转换）', () => {
  const liveCall = 'mcp__intellij_idea__execute_terminal_command_1_aaaa1111|fc_live'
  const abortedCall = 'mcp__intellij_idea__execute_terminal_command_54_a72c58f8|fc_aborted'
  const secondCall = 'mcp__intellij_idea__execute_terminal_command_55_b83d69g9|fc_second'

  test('Given 0 个 toolCall 的 aborted assistant When 转换 Then 不产生任何 function_call 且预检不阻断', () => {
    const input = toResponsesInput([abortedAssistant([])])

    expect(callIds(input, 'function_call')).toEqual(callIds(input, 'function_call_output'))
    expect(callIds(input, 'function_call')).toEqual([])
  })

  test('Given 1 个 toolCall 且完全没有 toolResult When 转换 Then 两侧 call_id 都为空', () => {
    const input = toResponsesInput([abortedAssistant([abortedCall])])

    expect(callIds(input, 'function_call')).toEqual([])
    expect(callIds(input, 'function_call_output')).toEqual([])
  })

  test('Given N 个 toolCall 且全部补了占位 toolResult When 转换 Then 不残留孤儿 function_call_output', () => {
    const input = toResponsesInput([
      abortedAssistant([abortedCall, secondCall]),
      toolResult(abortedCall, true),
      toolResult(secondCall, true),
    ])

    expect(callIds(input, 'function_call')).toEqual(callIds(input, 'function_call_output'))
    expect(callIds(input, 'function_call_output')).toEqual([])
  })

  test('Given 只补了部分 toolResult When 转换 Then 已补与未补的都不发给上游', () => {
    const input = toResponsesInput([
      abortedAssistant([abortedCall, secondCall]),
      toolResult(abortedCall, true),
    ])

    expect(callIds(input, 'function_call')).toEqual(callIds(input, 'function_call_output'))
  })

  test('Given 孤儿 toolResult（没有对应 assistant toolCall） When 转换 Then 不发给上游', () => {
    const orphan = 'mcp__intellij_idea__execute_terminal_command_99_deadbeef|fc_orphan'
    const input = toResponsesInput([
      abortedAssistant([abortedCall]),
      toolResult(abortedCall, true),
      toolResult(orphan, true),
    ])

    expect(callIds(input, 'function_call_output')).not.toContain('mcp__intellij_idea__execute_terminal_command_99_deadbeef')
    expect(callIds(input, 'function_call')).toEqual(callIds(input, 'function_call_output'))
  })

  test('Given 正常 toolUse 轮次夹着 aborted 轮次 When 转换 Then 正常配对保留且集合严格相等', () => {
    const input = toResponsesInput([
      { ...abortedAssistant([liveCall]), stopReason: 'toolUse' },
      toolResult(liveCall),
      abortedAssistant([abortedCall, secondCall], 'error'),
      toolResult(abortedCall, true),
    ])

    expect(callIds(input, 'function_call')).toEqual([
      'mcp__intellij_idea__execute_terminal_command_1_aaaa1111',
    ])
    expect(callIds(input, 'function_call')).toEqual(callIds(input, 'function_call_output'))
  })

  test('Given 修复只作用于内存副本 When 处理 Then 原始消息对象不被改写', () => {
    const assistant = abortedAssistant([abortedCall])
    const original = [assistant, toolResult(abortedCall, true)]

    const reconciled = reconcileAbortedToolCalls(original)

    expect(original).toHaveLength(2)
    expect(original[0]).toBe(assistant)
    expect(assistant.content.some((block) => block.type === 'toolCall')).toBe(true)
    expect(reconciled.some((message) => message.role === 'toolResult')).toBe(false)
  })

  test('Given 重发前补齐缺失的终态 When 转换 Then 预检不阻断且两侧 call_id 仍相等', () => {
    const assistant = abortedAssistant([abortedCall, secondCall])
    const transcript = [assistant]

    const repaired: Message[] = appendMissingTerminalToolResults(transcript, assistant)
    const input = toResponsesInput(repaired)

    expect(repaired.filter((message) => message.role === 'toolResult')).toHaveLength(2)
    expect(findUnpairedToolCalls(reconcileAbortedToolCalls(repaired))).toEqual([])
    expect(callIds(input, 'function_call')).toEqual(callIds(input, 'function_call_output'))
  })

  test('Given 压缩/投影替换数组导致锚点丢失 When 重发补齐 Then 不往末尾追加占位句也不误配同名 id', () => {
    const assistant = abortedAssistant([abortedCall])
    // 模拟压缩投影：消息内容相同但 assistant 对象身份已替换，且后面已有新一轮消息。
    const projected: Message[] = [
      { ...assistant },
      { ...abortedAssistant([abortedCall]), stopReason: 'toolUse' },
      toolResult(abortedCall),
    ]

    const repaired = appendMissingTerminalToolResults(projected, assistant)

    expect(repaired).toEqual(projected)
    expect(JSON.stringify(repaired)).not.toContain('响应流在结束事件前中断')
  })

  test('Given 指针生命周期 Then 只跟踪 aborted/error 且有未执行 toolCall 的 assistant', () => {
    const pending = abortedAssistant([abortedCall])
    expect(shouldTrackUnsettledTerminalAssistant(pending, [pending])).toBe(true)
    expect(shouldTrackUnsettledTerminalAssistant(abortedAssistant([]), [])).toBe(false)
    expect(shouldTrackUnsettledTerminalAssistant({ ...pending, stopReason: 'toolUse' }, [pending])).toBe(false)
    expect(shouldTrackUnsettledTerminalAssistant({ ...pending, stopReason: 'stop' }, [pending])).toBe(false)
    expect(shouldTrackUnsettledTerminalAssistant(pending, [pending, toolResult(abortedCall)])).toBe(false)
    expect(shouldTrackUnsettledTerminalAssistant(undefined, [])).toBe(false)

    // 指针清空后 transformContext 不追加任何占位 toolResult。
    const afterClear = appendMissingTerminalToolResults([pending], undefined)
    expect(afterClear).toHaveLength(1)
  })

  test('Given 同一 aborted assistant 上部分工具已执行 When 方案 B 对账 Then 已执行结果随残缺 toolCall 成对移除', () => {
    const input = toResponsesInput([
      abortedAssistant([abortedCall, secondCall]),
      toolResult(abortedCall),
    ])

    expect(callIds(input, 'function_call')).toEqual([])
    expect(callIds(input, 'function_call_output')).toEqual([])
  })

  test('Given 结算队列推入终态 toolResult When 走 transformContext → Responses 转换 Then 两侧 call_id 集合严格相等', () => {
    const assistant = abortedAssistant([abortedCall, secondCall])
    const queue: SDKMessage[] = []
    const active: Parameters<typeof settleUnexecutedToolCalls>[0] = {
      inFlightToolCalls: new Map(),
      settledToolCallIds: new Set<string>(),
      sdkSessionId: 'session-offline',
      eventQueue: { push: (value) => queue.push(value) },
    }

    const settledIds = settleUnexecutedToolCalls(active, assistant, [assistant])
    expect(settledIds).toEqual([abortedCall, secondCall])
    expect(queue).toHaveLength(2)

    // 模拟下一轮 transformContext：结算队列的消息写入 transcript 后进入发送前转换。
    const persistedResults: ToolResultMessage[] = []
    for (const sdkMessage of queue) {
      const envelope = sdkMessage as { type?: unknown; message?: { content?: unknown } }
      if (envelope.type !== 'user' || !Array.isArray(envelope.message?.content)) continue
      for (const block of envelope.message.content as Array<{ type?: unknown; tool_use_id?: unknown }>) {
        if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          persistedResults.push({
            role: 'toolResult',
            toolCallId: block.tool_use_id,
            toolName: 'execute_terminal_command',
            content: [{ type: 'text', text: 'settled' }],
            isError: true,
            timestamp: 3,
          })
        }
      }
    }
    expect(persistedResults).toHaveLength(2)

    const nextTurnTranscript: Message[] = [assistant, ...persistedResults]
    const fullTransform = (messages: Message[]): Message[] => {
      const withTerminal = appendMissingTerminalToolResults(messages, assistant)
      const reconciled = reconcileAbortedToolCalls(withTerminal)
      expect(findUnpairedToolCalls(reconciled)).toEqual([])
      return reconciled
    }
    const transformed = transformMessages(fullTransform(nextTurnTranscript), RESPONSES_MODEL)
    const input = convertResponsesMessages(
      RESPONSES_MODEL,
      normalizeContext({ messages: transformed }),
      new Set(['openai']),
    ) as ResponsesItem[]

    expect(callIds(input, 'function_call')).toEqual(callIds(input, 'function_call_output'))
  })
})
