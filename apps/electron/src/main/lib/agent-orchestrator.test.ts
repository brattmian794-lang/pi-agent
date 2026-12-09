import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { AssistantMessage, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai/compat'
import type { SDKMessage } from '@proma/shared'
import {
  convertPiMessage,
  convertResultMessage,
  stampPersistedTimestamps,
} from './adapters/pi-message-adapter'

/**
 * #44 落盘端契约：persistSDKMessages 不得用整轮/整批时间冒充原始事件时间。
 *
 * 说明：agent-orchestrator.ts 的模块图会拉入 electron 主进程依赖（net/WebContentsView 等），
 * 在 bun test 里无法直接 import，因此这里做两件事：
 * 1）读源码断言落盘路径的契约（不引入运行时依赖，稳定且可回归）；
 * 2）直接覆盖它调用的纯函数 stampPersistedTimestamps 的行为。
 */
const ORCHESTRATOR_SOURCE = readFileSync(resolve(import.meta.dir, 'agent-orchestrator.ts'), 'utf8')

const TIMESTAMP_BASE = 1_700_000_000_000

function asRecord(message: SDKMessage | null | undefined): Record<string, unknown> {
  return (message ?? {}) as unknown as Record<string, unknown>
}

function persistBatch(messages: SDKMessage[], now: number, durationMs?: number): SDKMessage[] {
  return stampPersistedTimestamps(messages, { now, durationMs })
}

describe('#44 落盘端时间戳保真（agent-orchestrator 契约）', () => {
  test('Given persistSDKMessages 的实现 When 检查源码 Then 交给 stampPersistedTimestamps 且不再整批补同一个 now', () => {
    expect(ORCHESTRATOR_SOURCE).toContain('stampPersistedTimestamps(toPersist, { durationMs })')
    // 旧的整批兜底（同一批消息共享一个 now 且覆盖全部缺失时间）必须消失。
    expect(ORCHESTRATOR_SOURCE).not.toContain('const withTimestamps = toPersist.map')
  })

  test('Given assistant 消息在累积时缺少时间 When 检查源码 Then 记录落盘时刻而不是整轮起点', () => {
    // streamStartedAt 是本轮起点，用它冒充 assistant 事件时间就是 #44 的虚假耗时来源。
    expect(ORCHESTRATOR_SOURCE).not.toContain('_createdAt = streamStartedAt')
    expect(ORCHESTRATOR_SOURCE).toContain("assistantRecord._createdAtSource = 'persist-time'")
    expect(ORCHESTRATOR_SOURCE).toContain("partialRecord._createdAtSource = 'persist-time'")
  })

  test('Given 同一轮三条 Pi 消息 When 一次落盘 Then 各条保留自己的时间而不是同一个 now', () => {
    const assistant = convertPiMessage({
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'call-1', name: 'Bash', arguments: { command: 'ls' } }],
      stopReason: 'toolUse',
      timestamp: TIMESTAMP_BASE + 3_000,
    } as unknown as AssistantMessage, 'session-1')
    const toolResult = convertPiMessage({
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'Bash',
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
      timestamp: TIMESTAMP_BASE + 3_400,
      durationMs: 380,
    } as unknown as ToolResultMessage, 'session-1')
    const result = convertResultMessage([], 'session-1')

    const stamped = persistBatch(
      [assistant, toolResult, result].filter((message): message is SDKMessage => message !== null),
      TIMESTAMP_BASE + 90_000,
      1_000,
    )
    const createdAt = stamped.map((message) => asRecord(message)._createdAt)

    // 三条各不相同：两条 Pi 原始时间 + 一条落盘时刻。
    expect(createdAt).toEqual([TIMESTAMP_BASE + 3_000, TIMESTAMP_BASE + 3_400, TIMESTAMP_BASE + 90_000])
    expect(new Set(createdAt).size).toBe(3)
    expect(stamped.map((message) => asRecord(message)._createdAtSource)).toEqual([
      'pi-event',
      'pi-event',
      'persist-time',
    ])
    expect(asRecord(stamped[1])._toolDurationMs).toBe(380)
  })

  test('Given result 消息 When 落盘 Then 补活跃耗时但不带工具耗时', () => {
    const result = convertResultMessage([], 'session-1')
    const [stamped] = persistBatch([result], TIMESTAMP_BASE, 4_321)

    expect(asRecord(stamped!)._durationMs).toBe(4_321)
    expect(asRecord(stamped!)._createdAtSource).toBe('persist-time')
    // 活跃耗时是整轮口径，不是某个工具的耗时。
    expect(asRecord(stamped!)._toolDurationMs).toBeUndefined()
  })

  test('Given 历史消息没有原始时间 When 落盘 Then 标为落盘时刻而非上游时间', () => {
    const legacyUser = convertPiMessage({ role: 'user', content: '老会话里的消息' } as unknown as UserMessage, 'session-1')
    expect(asRecord(legacyUser)._createdAt).toBeUndefined()

    const stamped = persistBatch([legacyUser!], TIMESTAMP_BASE + 5)
    expect(asRecord(stamped[0])._createdAt).toBe(TIMESTAMP_BASE + 5)
    // 绝不把落盘时刻伪装成 pi-event。
    expect(asRecord(stamped[0])._createdAtSource).toBe('persist-time')
  })
})
