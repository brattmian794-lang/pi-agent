/**
 * 会话耗时统计快照（issue #43）的 BDD 测试
 *
 * 数据来源是落盘的 JSONL 消息，但快照函数把「读取」做成可注入，因此这里直接喂
 * 构造好的消息数组，覆盖正常、未知、fork、读取失败与空会话五种路径，不碰用户主目录。
 */

import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@proma/shared'
import { getSessionTimingSnapshot } from './agent-session-usage'

/** 构造真实用户输入消息（`extractUserText` 只认数组形式的 text 块） */
function userInput(createdAt: number): SDKMessage {
  return {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: '开始工作' }] },
    _createdAt: createdAt,
  } as unknown as SDKMessage
}

/** 构造带 tool_use 的 assistant 消息 */
function assistantWithTool(createdAt: number, toolUseId: string, name: string): SDKMessage {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: toolUseId, name, input: {} }],
    },
    _createdAt: createdAt,
  } as unknown as SDKMessage
}

/** 构造带 tool_result 的 user 消息（`_toolDurationMs` 是 Pi 上报的精确耗时） */
function toolResult(createdAt: number, toolUseId: string, durationMs?: number): SDKMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }],
    },
    _createdAt: createdAt,
    ...(durationMs === undefined ? {} : { _toolDurationMs: durationMs }),
  } as unknown as SDKMessage
}

/** 构造一轮 result 消息（`_durationMs` 是本轮 Agent 活跃耗时） */
function resultMessage(createdAt: number, durationMs?: number): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    _createdAt: createdAt,
    ...(durationMs === undefined ? {} : { _durationMs: durationMs }),
  } as unknown as SDKMessage
}

/** fork 继承标记 */
function markedInherited(message: SDKMessage, parentSessionId: string): SDKMessage {
  return { ...message, _inheritedFromSessionId: parentSessionId } as unknown as SDKMessage
}

describe('getSessionTimingSnapshot 正常路径', () => {
  test('两轮执行：主口径是活跃执行时间，自然时长单独作为辅助信息', () => {
    const messages: SDKMessage[] = [
      userInput(1_000),
      assistantWithTool(1_500, 'tool-a', 'Read'),
      toolResult(2_500, 'tool-a', 1_000),
      resultMessage(6_000, 5_000),
      userInput(10_000),
      resultMessage(13_000, 3_000),
    ]

    const snapshot = getSessionTimingSnapshot('session-1', () => messages)

    expect(snapshot.status).toBe('ready')
    if (snapshot.status !== 'ready') throw new Error('unreachable')
    const { primary, auxiliary, detail } = snapshot.report

    // 主指标 = Σ result._durationMs；自然时长不被当成执行耗时
    expect(primary.label).toBe('Agent 活跃执行时间')
    expect(primary.value.ms).toBe(8_000)
    expect(primary.value.estimated).toBe(false)
    expect(auxiliary.label).toBe('自然时长')
    expect(auxiliary.value.ms).toBe(12_000)
    expect(auxiliary.value.ms).not.toBe(primary.value.ms)

    expect(detail.turnCount).toBe(2)
    // 用户等待 = 第一条 result(6000) 到第二条用户输入(10000) 的间隔
    expect(detail.userWait.ms).toBe(4_000)
    // 工具耗时来自 Pi 上报的精确值
    expect(detail.tool.ms).toBe(1_000)
    expect(detail.tool.estimated).toBe(false)
    expect(detail.toolTimings[0]?.toolUseId).toBe('tool-a')
    expect(detail.toolTimings[0]?.durationSource).toBe('sdk-reported')
    // 无法从落盘数据得到的口径必须写明原因，不能补 0
    expect(detail.model.ms).toBeUndefined()
    expect(detail.model.unavailableReason).toBeTruthy()
    expect(detail.externalWait.ms).toBeUndefined()
    expect(detail.externalWait.unavailableReason).toBeTruthy()
  })

  test('工具耗时缺少上报值时退化为落盘时间戳配对并标记估算', () => {
    const messages: SDKMessage[] = [
      userInput(0),
      assistantWithTool(1_000, 'tool-b', 'Bash'),
      toolResult(3_500, 'tool-b'),
      resultMessage(4_000, 4_000),
    ]

    const snapshot = getSessionTimingSnapshot('session-2', () => messages)
    if (snapshot.status !== 'ready') throw new Error('unreachable')

    const timing = snapshot.report.detail.toolTimings[0]
    expect(timing?.durationSource).toBe('persisted-pair')
    expect(timing?.durationMs).toBe(2_500)
    expect(timing?.estimated).toBe(true)
    expect(snapshot.report.detail.tool.estimated).toBe(true)
  })
})

describe('getSessionTimingSnapshot 边界与空态', () => {
  test('没有任何消息 → no-data 且给出可读原因（不是错误）', () => {
    const snapshot = getSessionTimingSnapshot('session-empty', () => [])
    expect(snapshot.status).toBe('no-data')
    if (snapshot.status !== 'no-data') throw new Error('unreachable')
    expect(snapshot.reason).toContain('还没有可统计的消息')
  })

  test('读不到会话文件 → no-data（undefined 与空数组语义一致）', () => {
    const snapshot = getSessionTimingSnapshot('session-missing', () => undefined)
    expect(snapshot.status).toBe('no-data')
  })

  test('有消息但没有任何 result → no-data 并说明还没有完成任何一轮', () => {
    const snapshot = getSessionTimingSnapshot('session-running', () => [userInput(0)])
    expect(snapshot.status).toBe('no-data')
    if (snapshot.status !== 'no-data') throw new Error('unreachable')
    expect(snapshot.reason).toContain('还没有完成任何一轮执行')
  })

  test('读取抛错 → error 且带原始错误信息', () => {
    const snapshot = getSessionTimingSnapshot('session-broken', () => {
      throw new Error('JSONL 损坏')
    })
    expect(snapshot.status).toBe('error')
    if (snapshot.status !== 'error') throw new Error('unreachable')
    expect(snapshot.reason).toBe('JSONL 损坏')
  })

  test('缺少会话 ID → error，不发起读取', () => {
    let read = false
    const snapshot = getSessionTimingSnapshot('', () => {
      read = true
      return []
    })
    expect(read).toBe(false)
    expect(snapshot.status).toBe('error')
  })
})

describe('getSessionTimingSnapshot 与 fork 继承', () => {
  test('默认跳过继承消息，并如实报告父会话与继承区间', () => {
    const inherited: SDKMessage[] = [
      markedInherited(userInput(0), 'parent-session'),
      markedInherited(resultMessage(1_000, 60_000), 'parent-session'),
    ]
    const ownMessages: SDKMessage[] = [
      userInput(100_000),
      resultMessage(104_000, 4_000),
    ]

    const snapshot = getSessionTimingSnapshot('session-fork', () => [...inherited, ...ownMessages])
    if (snapshot.status !== 'ready') throw new Error('unreachable')

    const { detail } = snapshot.report
    // 继承的 60 秒不进入活跃执行时间
    expect(detail.active.ms).toBe(4_000)
    expect(detail.turnCount).toBe(1)
    expect(detail.inheritedFromSessionId).toBe('parent-session')
    expect(detail.inheritedMessageCount).toBe(2)
    expect(detail.inheritedRange).toEqual({ from: 0, to: 1_000 })
    // 自然时长也不跨越继承区间
    expect(detail.wallClock.ms).toBe(4_000)
  })
})
