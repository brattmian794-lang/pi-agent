import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_STALL_WATCHDOG_THRESHOLDS,
  STALL_ERROR_CODE,
  collectToolCallTransition,
  describeStall,
  resolveStallPhase,
  resolveStallTimeoutMs,
} from './agent-stall-watchdog'

describe('resolveStallPhase', () => {
  test('没有任何事件时处于首字节等待', () => {
    expect(resolveStallPhase({ sawAnyEvent: false, inFlightToolCallCount: 0, retryActive: false }))
      .toBe('awaiting_first_byte')
  })

  test('已有事件且无工具在执行时处于流中', () => {
    expect(resolveStallPhase({ sawAnyEvent: true, inFlightToolCallCount: 0, retryActive: false }))
      .toBe('streaming')
  })

  test('工具执行优先于流中，长命令不会被短超时误杀', () => {
    expect(resolveStallPhase({ sawAnyEvent: true, inFlightToolCallCount: 2, retryActive: false }))
      .toBe('tool_running')
  })

  test('retry 退避优先于其它阶段', () => {
    expect(resolveStallPhase({ sawAnyEvent: false, inFlightToolCallCount: 3, retryActive: true }))
      .toBe('retry_backoff')
  })
})

describe('resolveStallTimeoutMs', () => {
  test('各阶段使用各自阈值', () => {
    expect(resolveStallTimeoutMs('awaiting_first_byte')).toBe(DEFAULT_STALL_WATCHDOG_THRESHOLDS.firstByteMs)
    expect(resolveStallTimeoutMs('streaming')).toBe(DEFAULT_STALL_WATCHDOG_THRESHOLDS.idleMs)
    expect(resolveStallTimeoutMs('tool_running')).toBe(DEFAULT_STALL_WATCHDOG_THRESHOLDS.toolMs)
    expect(resolveStallTimeoutMs('retry_backoff')).toBe(DEFAULT_STALL_WATCHDOG_THRESHOLDS.retryMs)
  })

  test('工具执行阈值必须显著大于流中空闲阈值', () => {
    expect(DEFAULT_STALL_WATCHDOG_THRESHOLDS.toolMs).toBeGreaterThan(DEFAULT_STALL_WATCHDOG_THRESHOLDS.idleMs * 5)
  })

  test('重试退避阈值覆盖单次 60s 退避上限', () => {
    expect(DEFAULT_STALL_WATCHDOG_THRESHOLDS.retryMs).toBeGreaterThan(60_000)
  })

  test('支持覆盖阈值', () => {
    expect(resolveStallTimeoutMs('streaming', {
      firstByteMs: 1,
      idleMs: 2,
      toolMs: 3,
      retryMs: 4,
    })).toBe(2)
  })
})

describe('collectToolCallTransition', () => {
  test('assistant 的 tool_use 记为开始执行', () => {
    const result = collectToolCallTransition({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash' }] },
    })
    expect(result.started).toEqual(['tool-1'])
    expect(result.finished).toEqual([])
  })

  test('user 的 tool_result 记为已收束', () => {
    const result = collectToolCallTransition({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1' }] },
    })
    expect(result.started).toEqual([])
    expect(result.finished).toEqual(['tool-1'])
  })

  test('同一消息内混合块时分别归类', () => {
    const result = collectToolCallTransition({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'hi' },
          { type: 'tool_use', id: 'tool-a' },
          { type: 'tool_use', id: 'tool-b' },
        ],
      },
    })
    expect(result.started).toEqual(['tool-a', 'tool-b'])
  })

  test('忽略非工具块、缺失 id 与非法输入', () => {
    expect(collectToolCallTransition({ type: 'assistant', message: { content: [{ type: 'text' }] } }))
      .toEqual({ started: [], finished: [] })
    expect(collectToolCallTransition({ type: 'assistant', message: { content: [{ type: 'tool_use' }] } }))
      .toEqual({ started: [], finished: [] })
    expect(collectToolCallTransition({ type: 'assistant' })).toEqual({ started: [], finished: [] })
    expect(collectToolCallTransition(null)).toEqual({ started: [], finished: [] })
    expect(collectToolCallTransition('not-an-object')).toEqual({ started: [], finished: [] })
  })
})

describe('describeStall', () => {
  test('四类阶段都给出可读文案并说明消息已保留或已执行工具', () => {
    expect(describeStall('awaiting_first_byte', 180_000)).toContain('没有返回任何响应')
    expect(describeStall('streaming', 120_000)).toContain('没有任何进展')
    expect(describeStall('retry_backoff', 180_000)).toContain('重试')
    expect(describeStall('tool_running', 1_800_000)).toContain('工具执行')
  })

  test('文案包含秒数，便于用户判断等待时长', () => {
    expect(describeStall('streaming', 120_000)).toContain('120 秒')
  })

  test('错误码稳定，供 renderer 区分展示', () => {
    expect(STALL_ERROR_CODE).toBe('model_stalled')
  })
})
