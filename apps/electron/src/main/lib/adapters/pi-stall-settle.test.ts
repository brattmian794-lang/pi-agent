import { describe, expect, it } from 'bun:test'
import {
  findUnpairedToolCalls,
  settleInFlightToolCalls,
  settleUnexecutedToolCalls,
} from './pi-agent-adapter'
import type { SDKMessage } from '@proma/shared'

/** 构造「已请求但未执行」的 assistant 消息（toolCall 块）。 */
function assistantToolCalls(...calls: Array<{ id: string; name: string }>) {
  return {
    role: 'assistant',
    content: calls.map((call) => ({ type: 'toolCall', id: call.id, name: call.name })),
  }
}

function toolResult(toolCallId: string, toolName = 'Read') {
  return { role: 'toolResult', toolCallId, toolName, content: [], isError: false }
}

/** 模拟 abortForStall 的收集器：eventQueue 只有 push 能力。 */
function createCollector() {
  const pushed: SDKMessage[] = []
  return { pushed, queue: { push: (value: SDKMessage) => { pushed.push(value) } } }
}

describe('停滞收束：两批工具调用都必须有终态', () => {
  it('已执行（in-flight）的调用由 settleInFlightToolCalls 补写', () => {
    const collector = createCollector()
    const active = {
      inFlightToolCalls: new Map([['call_running', 'Bash']]),
      settledToolCallIds: new Set<string>(),
      sdkSessionId: 'pi-session-1',
      eventQueue: collector.queue,
    }

    expect(settleInFlightToolCalls(active, 'aborted')).toEqual(['call_running'])
    expect(collector.pushed).toHaveLength(1)
    // 补写后 in-flight 记录被清空，且终态已登记，重复调用不会补第二条。
    expect(active.inFlightToolCalls.size).toBe(0)
    expect(settleInFlightToolCalls(active, 'aborted')).toEqual([])
    expect(collector.pushed).toHaveLength(1)
  })

  it('已请求未执行的调用由 settleUnexecutedToolCalls 补写（abort() 覆盖不到的那批）', () => {
    const collector = createCollector()
    const active = {
      inFlightToolCalls: new Map<string, string>(),
      settledToolCallIds: new Set<string>(),
      sdkSessionId: 'pi-session-1',
      eventQueue: collector.queue,
    }

    const settled = settleUnexecutedToolCalls(
      active,
      assistantToolCalls({ id: 'call_waiting', name: 'Write' }) as never,
    )

    expect(settled).toEqual(['call_waiting'])
    expect(collector.pushed).toHaveLength(1)
  })

  it('两批共存时各补一条，且不重复补写同一 toolCallId', () => {
    const collector = createCollector()
    const active = {
      inFlightToolCalls: new Map([['call_running', 'Bash']]),
      settledToolCallIds: new Set<string>(),
      sdkSessionId: 'pi-session-1',
      eventQueue: collector.queue,
    }

    settleInFlightToolCalls(active, 'aborted')
    settleUnexecutedToolCalls(
      active,
      assistantToolCalls({ id: 'call_running', name: 'Bash' }, { id: 'call_waiting', name: 'Write' }) as never,
    )

    // call_running 已由 in-flight 路径补过，未执行路径必须跳过，只剩 call_waiting。
    expect(collector.pushed).toHaveLength(2)
    expect(active.settledToolCallIds.has('call_running')).toBe(true)
    expect(active.settledToolCallIds.has('call_waiting')).toBe(true)
  })

  it('收束后的历史不再有未配对 tool_calls（下一轮 resume 不会被 transformContext 拦下）', () => {
    const collector = createCollector()
    const active = {
      inFlightToolCalls: new Map([['call_running', 'Bash']]),
      settledToolCallIds: new Set<string>(),
      sdkSessionId: 'pi-session-1',
      eventQueue: collector.queue,
    }
    const lastAssistant = assistantToolCalls({ id: 'call_running', name: 'Bash' }, { id: 'call_waiting', name: 'Write' })

    settleInFlightToolCalls(active, 'aborted')
    settleUnexecutedToolCalls(active, lastAssistant as never)

    // 补写的终态与 Pi 原生结果在 transcript 上同形态，findUnpairedToolCalls 按 toolCallId 判定。
    const terminalToolResultIds = collector.pushed.map((message) => {
      const content = (message as unknown as { message: { content: Array<{ tool_use_id: string }> } }).message.content
      return content[0]!.tool_use_id
    })
    expect(terminalToolResultIds.sort()).toEqual(['call_running', 'call_waiting'])

    const transcript = [
      lastAssistant,
      ...terminalToolResultIds.map((id) => toolResult(id, id === 'call_running' ? 'Bash' : 'Write')),
    ]
    expect(findUnpairedToolCalls(transcript)).toEqual([])
  })

  it('没有 assistant 消息或没有待补调用时：不产生多余终态', () => {
    const collector = createCollector()
    const active = {
      inFlightToolCalls: new Map<string, string>(),
      settledToolCallIds: new Set<string>(),
      sdkSessionId: 'pi-session-1',
      eventQueue: collector.queue,
    }

    expect(settleInFlightToolCalls(active, 'aborted')).toEqual([])
    expect(settleUnexecutedToolCalls(active, { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } as never))
      .toEqual([])
    expect(collector.pushed).toHaveLength(0)
  })

  it('缺少队列或会话 ID 时：只清空 in-flight 记录，不补写半截消息', () => {
    const active = {
      inFlightToolCalls: new Map([['call_running', 'Bash']]),
      settledToolCallIds: new Set<string>(),
      sdkSessionId: undefined,
      eventQueue: undefined,
    }

    expect(settleInFlightToolCalls(active, 'aborted')).toEqual([])
    expect(active.inFlightToolCalls.size).toBe(0)
  })
})
