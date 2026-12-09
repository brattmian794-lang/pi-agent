import { test, expect, describe } from 'bun:test'
import {
  readSessionMessagesFromString,
  groupIntoTurns,
  getGroupPreview,
  toTranscript,
  searchTurns,
  selectTurns,
  renderTranscriptMarkdown,
  collapseToolSummaries,
  summarizeToolInput,
  computeSessionTiming,
  toSessionTimingReport,
  isInheritedMessage,
  getMessageCreatedAt,
  collectCompactionBoundaries,
  summarizeTranscriptSource,
} from './index'

/** 把对象数组序列化为 JSONL（每行一个 JSON）。 */
function jsonl(rows: unknown[]): string {
  return rows.map((r) => JSON.stringify(r)).join('\n')
}

describe('快照去重（格式 B）', () => {
  // 同一 assistant 回合的 3 行递增快照，共享 message.id='m1'
  const raw = jsonl([
    { type: 'user', message: { content: [{ type: 'text', text: '读取文件' }] }, parent_tool_use_id: null },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Hel' }] }, parent_tool_use_id: null },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Hello' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a' } }] }, parent_tool_use_id: null },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'thinking', thinking: '想一下' }, { type: 'text', text: 'Hello world' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a' } }] }, parent_tool_use_id: null },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'data' }] }, parent_tool_use_id: null },
    { type: 'result', subtype: 'success' },
  ])

  const turns = toTranscript(groupIntoTurns(readSessionMessagesFromString(raw)))

  test('合并为 user + assistant 两个 turn，下标稳定', () => {
    expect(turns.map((t) => t.role)).toEqual(['user', 'assistant'])
    expect(turns.map((t) => t.index)).toEqual([0, 1])
  })

  test('assistant 只取最完整快照，无拼接重复', () => {
    const a = turns[1]!
    expect(a.text).toBe('Hello world')
    expect(a.text).not.toContain('Hel\n')
  })

  test('thinking 块被丢弃', () => {
    expect(turns[1]!.text).not.toContain('想一下')
  })

  test('tool_use 压缩为单行摘要；tool_result 不进正文', () => {
    expect(turns[1]!.toolSummaries).toEqual(['Read file_path=/a'])
    expect(turns[1]!.text).not.toContain('data')
  })

  test('纯 tool_result 的 user 行不产生用户 turn', () => {
    expect(turns.filter((t) => t.role === 'user')).toHaveLength(1)
  })
})

describe('工具折叠 ×N', () => {
  test('连续相同工具摘要折叠计数', () => {
    expect(collapseToolSummaries(['OCR p=1', 'OCR p=1', 'OCR p=1', 'Read f=a'])).toEqual(['OCR p=1 ×3', 'Read f=a'])
  })

  test('summarizeToolInput 跳过空值并截断长值', () => {
    expect(summarizeToolInput('Read', { file_path: '/a', limit: 0, empty: '' })).toBe('Read file_path=/a limit=0')
    const long = 'x'.repeat(200)
    expect(summarizeToolInput('Bash', { command: long }).length).toBeLessThan(100)
  })
})

describe('SDK 压缩状态分组', () => {
  test('Given 压缩从进行中变为失败 When 分组 Then 原位更新同一个状态组', () => {
    const raw = jsonl([
      { type: 'user', message: { content: [{ type: 'text', text: '压缩测试' }] }, parent_tool_use_id: null },
      { type: 'assistant', message: { id: 'a1', content: [{ type: 'text', text: '准备压缩' }] }, parent_tool_use_id: null },
      { type: 'system', subtype: 'status', status: 'compacting' },
      { type: 'system', subtype: 'status', compact_result: 'failed', compact_error: 'token budget exhausted' },
    ])

    const groups = groupIntoTurns(readSessionMessagesFromString(raw))

    expect(groups.map((g) => g.type)).toEqual(['user', 'assistant-turn', 'system'])
    expect(getGroupPreview(groups[2]!)).toBe('上下文压缩失败')
    expect(groups[2]).toMatchObject({
      type: 'system',
      identityMessage: { status: 'compacting' },
      message: { compact_result: 'failed' },
    })
  })

  test('Given 压缩无需执行 When 分组 Then 用 no-op 终态替换进行中状态', () => {
    const raw = jsonl([
      { type: 'user', message: { content: [{ type: 'text', text: '/compact' }] }, parent_tool_use_id: null },
      { type: 'system', subtype: 'compacting' },
      { type: 'system', subtype: 'status', compact_result: 'noop', message: '当前上下文较小，暂时无需压缩。' },
      { type: 'result', subtype: 'success' },
    ])

    const groups = groupIntoTurns(readSessionMessagesFromString(raw))

    expect(groups.map((g) => g.type)).toEqual(['user', 'system'])
    expect(getGroupPreview(groups[1]!)).toBe('当前上下文较小，暂时无需压缩。')
    expect(groups[1]).toMatchObject({
      type: 'system',
      identityMessage: { subtype: 'compacting' },
      message: { compact_result: 'noop' },
    })
  })

  test('Given 压缩产生多个成功事件 When 分组 Then 只保留一条已完成分界线', () => {
    const raw = jsonl([
      { type: 'user', message: { content: [{ type: 'text', text: '/compact' }] }, parent_tool_use_id: null },
      { type: 'system', subtype: 'compacting' },
      { type: 'system', subtype: 'status', compact_result: 'success' },
      { type: 'system', subtype: 'compact_boundary' },
      { type: 'result', subtype: 'success' },
    ])

    const groups = groupIntoTurns(readSessionMessagesFromString(raw))

    expect(groups.map((g) => g.type)).toEqual(['user', 'system'])
    expect(getGroupPreview(groups[1]!)).toBe('上下文已压缩')
    expect(groups[1]).toMatchObject({
      type: 'system',
      identityMessage: { subtype: 'compacting' },
      message: { subtype: 'compact_boundary' },
    })
  })

  test('Given 自动压缩发生在最终回答和 result 之间 When 分组 Then result 仍归属最终回答', () => {
    const raw = jsonl([
      { type: 'user', message: { content: [{ type: 'text', text: '完成任务' }] }, parent_tool_use_id: null },
      { type: 'assistant', message: { id: 'a1', content: [{ type: 'text', text: '任务已完成' }] }, parent_tool_use_id: null },
      { type: 'system', subtype: 'compacting' },
      { type: 'system', subtype: 'compact_boundary' },
      { type: 'result', subtype: 'success', _durationMs: 2_413_169 },
    ])

    const groups = groupIntoTurns(readSessionMessagesFromString(raw))
    const assistantTurn = groups.find((group) => group.type === 'assistant-turn')

    expect(groups.map((group) => group.type)).toEqual(['user', 'assistant-turn', 'system'])
    expect(assistantTurn).toBeDefined()
    expect(assistantTurn).toMatchObject({
      type: 'assistant-turn',
      turnMessages: [{ type: 'assistant' }, { type: 'result', _durationMs: 2_413_169 }],
    })
  })

  test('Given 上一次压缩已结束且下一次立即开始 When 分组 Then 保留两个压缩周期', () => {
    const raw = jsonl([
      { type: 'system', subtype: 'compacting' },
      { type: 'system', subtype: 'compact_boundary' },
      { type: 'system', subtype: 'compacting' },
    ])

    const groups = groupIntoTurns(readSessionMessagesFromString(raw))

    expect(groups).toHaveLength(2)
    expect(getGroupPreview(groups[0]!)).toBe('上下文已压缩')
    expect(getGroupPreview(groups[1]!)).toBe('正在压缩上下文...')
  })
})

describe('旧扁平格式（格式 A）归一', () => {
  const raw = jsonl([
    { id: '1', role: 'user', content: '你好', createdAt: 1 },
    { id: '2', role: 'assistant', content: '旧版回复', createdAt: 2 },
    { id: '3', role: 'assistant', content: '', createdAt: 3 },
  ])
  const turns = toTranscript(groupIntoTurns(readSessionMessagesFromString(raw)))

  test('role 字段被识别并转换为 SDKMessage', () => {
    expect(turns[0]).toMatchObject({ role: 'user', text: '你好' })
    expect(turns[1]).toMatchObject({ role: 'assistant', text: '旧版回复' })
  })
})

describe('容错与渐进式读取原语', () => {
  const raw = jsonl([
    { type: 'user', message: { content: [{ type: 'text', text: '问题甲' }] }, parent_tool_use_id: null },
    { type: 'assistant', message: { id: 'a1', content: [{ type: 'text', text: '答案含关键词 needle' }] }, parent_tool_use_id: null },
    { type: 'user', message: { content: [{ type: 'text', text: '问题乙' }] }, parent_tool_use_id: null },
    { type: 'assistant', message: { id: 'a2', content: [{ type: 'text', text: '无关回答' }] }, parent_tool_use_id: null },
  ])

  test('损坏行被静默跳过', () => {
    const withBad = raw + '\n{ 坏行不是 json\n'
    const msgs = readSessionMessagesFromString(withBad)
    expect(msgs.length).toBe(4)
  })

  const turns = toTranscript(groupIntoTurns(readSessionMessagesFromString(raw)))

  test('searchTurns 返回命中 turn 下标', () => {
    const hits = searchTurns(turns, 'needle')
    expect(hits).toHaveLength(1)
    expect(hits[0]!.index).toBe(1)
    expect(hits[0]!.snippet).toContain('needle')
  })

  test('selectTurns 按 range 截取', () => {
    expect(selectTurns(turns, { range: [2, 3] }).map((t) => t.index)).toEqual([2, 3])
    expect(selectTurns(turns, { head: 1 }).map((t) => t.index)).toEqual([0])
    expect(selectTurns(turns, { tail: 1 }).map((t) => t.index)).toEqual([3])
  })

  test('renderTranscriptMarkdown 按角色分段', () => {
    const md = renderTranscriptMarkdown(turns, { sessionId: 'demo' })
    expect(md).toContain('# Session: demo')
    expect(md).toContain('## 用户')
    expect(md).toContain('## 助手')
    expect(md).toContain('答案含关键词 needle')
  })
})

describe('会话耗时分口径统计（issue #43）', () => {
  const HOUR = 3_600_000

  /** 构造一条带时间戳的真实用户输入。 */
  function userInput(text: string, createdAt: number): unknown {
    return { type: 'user', message: { content: [{ type: 'text', text }] }, parent_tool_use_id: null, _createdAt: createdAt }
  }

  test('Given 离线数小时后继续 When 统计 Then 用户等待吸收间隔且活跃时长不受影响', () => {
    const raw = jsonl([
      userInput('第一问', 1_000),
      { type: 'assistant', message: { id: 'a1', content: [{ type: 'text', text: '答一' }] }, parent_tool_use_id: null, _createdAt: 2_000 },
      { type: 'result', subtype: 'success', _createdAt: 3_000, _durationMs: 2_000 },
      // 用户离线 4 小时后才继续
      userInput('第二问', 3_000 + 4 * HOUR),
      { type: 'assistant', message: { id: 'a2', content: [{ type: 'text', text: '答二' }] }, parent_tool_use_id: null, _createdAt: 3_000 + 4 * HOUR + 500 },
      { type: 'result', subtype: 'success', _createdAt: 3_000 + 4 * HOUR + 1_000, _durationMs: 1_000 },
    ])

    const timing = computeSessionTiming(readSessionMessagesFromString(raw))

    // 自然时长包含 4 小时离线（首条 1_000 → 末条 3_000 + 4h + 1_000）；
    // 活跃时长只含两轮 _durationMs 之和。
    expect(timing.wallClock.ms).toBe(4 * HOUR + 3_000)
    expect(timing.active.ms).toBe(3_000)
    expect(timing.userWait.ms).toBe(4 * HOUR)
    expect(timing.turnCount).toBe(2)
    // 模型时间与外部确认时间在当前落盘数据下无法精确计算，必须显式不可用。
    expect(timing.model.ms).toBeUndefined()
    expect(timing.model.unavailableReason).toContain('无法精确计算')
    expect(timing.externalWait.ms).toBeUndefined()
    expect(timing.externalWait.unavailableReason).toBeTruthy()
    expect(timing.interruptedTail).toBeUndefined()
  })

  test('Given 性能报告 When 生成 Then 默认主口径是活跃执行时间、自然时长作辅助', () => {
    const raw = jsonl([
      userInput('第一问', 1_000),
      { type: 'result', subtype: 'success', _createdAt: 2_000, _durationMs: 1_000 },
      userInput('第二问', 2_000 + 6 * HOUR),
      { type: 'result', subtype: 'success', _createdAt: 2_000 + 6 * HOUR + 500, _durationMs: 500 },
    ])

    const report = toSessionTimingReport(computeSessionTiming(readSessionMessagesFromString(raw)))

    expect(report.primary.label).toBe('Agent 活跃执行时间')
    expect(report.primary.value.ms).toBe(1_500)
    expect(report.auxiliary.label).toBe('自然时长')
    expect(report.auxiliary.value.ms).toBe(6 * HOUR + 1_500)
    expect(report.detail.userWait.ms).toBe(6 * HOUR)
  })

  test('Given fork 继承消息 When 统计 Then 继承区间被跳过且不重复计时', () => {
    const inheritedUser = {
      ...(userInput('父会话问题', 1_000) as Record<string, unknown>),
      _inheritedFromSessionId: 'parent-session',
      _inheritedFromMessageUuid: 'u-parent-1',
    }
    const raw = jsonl([
      inheritedUser,
      { type: 'result', subtype: 'success', _createdAt: 2_000, _durationMs: 9_000, _inheritedFromSessionId: 'parent-session' },
      userInput('子会话新问题', 2_000 + 2 * HOUR),
      { type: 'assistant', message: { id: 'a1', content: [{ type: 'text', text: '新答' }] }, parent_tool_use_id: null, _createdAt: 2_000 + 2 * HOUR + 100 },
      { type: 'result', subtype: 'success', _createdAt: 2_000 + 2 * HOUR + 200, _durationMs: 300 },
    ])

    const messages = readSessionMessagesFromString(raw)
    expect(isInheritedMessage(messages[0]!)).toBe(true)

    const timing = computeSessionTiming(messages)

    // 继承的 9 秒不得计入子会话活跃时长。
    expect(timing.active.ms).toBe(300)
    expect(timing.turnCount).toBe(1)
    expect(timing.inheritedFromSessionId).toBe('parent-session')
    expect(timing.inheritedMessageCount).toBe(2)
    expect(timing.inheritedRange).toEqual({ from: 1_000, to: 2_000 })
    // 自然时长只看子会话自身消息，不含继承区间（首条即子会话用户输入）。
    expect(timing.wallClock.ms).toBe(200)

    // 显式要求保留继承区间时，父会话耗时才会计入（用于父会话视角）。
    const withInherited = computeSessionTiming(messages, { skipInherited: false })
    expect(withInherited.active.ms).toBe(9_300)
  })

  test('Given 存在未回传工具调用 When 统计 Then 单独列出且标记末尾状态未知', () => {
    const raw = jsonl([
      userInput('跑工具', 1_000),
      {
        type: 'assistant',
        message: {
          id: 'a1',
          content: [
            { type: 'tool_use', id: 't-ok', name: 'Read', input: { file_path: '/a' } },
            { type: 'tool_use', id: 't-missing', name: 'TaskCreate', input: {} },
          ],
        },
        parent_tool_use_id: null,
        _createdAt: 1_100,
      },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't-ok', content: 'data' }] }, parent_tool_use_id: null, _createdAt: 1_200 },
    ])

    const timing = computeSessionTiming(readSessionMessagesFromString(raw))

    // 已配对的工具调用给出估算耗时，并显式标 estimated。
    expect(timing.toolTimings).toHaveLength(1)
    expect(timing.toolTimings[0]).toMatchObject({ toolUseId: 't-ok', name: 'Read', estimated: true })
    expect(timing.toolTimings[0]!.durationMs).toBe(100)
    expect(timing.tool.estimated).toBe(true)
    // 未回传的调用单独列出，并给出中断后的未知状态。
    expect(timing.unreturnedToolUses).toEqual([{ toolUseId: 't-missing', name: 'TaskCreate', startedAt: 1_100 }])
    expect(timing.interruptedTail).toContain('未回传')
    // 没有 result，活跃时长必须不可用而不是 0。
    expect(timing.active.ms).toBeUndefined()
    expect(timing.active.unavailableReason).toBeTruthy()
  })

  test('Given 消息没有时间戳 When 统计 Then 各口径显式不可用而非伪造 0', () => {
    const raw = jsonl([
      { type: 'user', message: { content: [{ type: 'text', text: '无时间戳' }] }, parent_tool_use_id: null },
      { type: 'assistant', message: { id: 'a1', content: [{ type: 'text', text: '无时间戳回答' }] }, parent_tool_use_id: null },
    ])

    const timing = computeSessionTiming(readSessionMessagesFromString(raw))

    expect(timing.wallClock.ms).toBeUndefined()
    expect(timing.wallClock.unavailableReason).toBeTruthy()
    expect(timing.userWait.ms).toBeUndefined()
    expect(timing.tool.ms).toBeUndefined()
    expect(timing.turnCount).toBe(0)
    expect(timing.interruptedTail).toBe('最后一条用户输入之后没有 result 消息，本轮可能已中断')
  })
})

describe('压缩导出时间戳保真与工具 ID 配对计时（issue #44）', () => {
  /** 构造 assistant 行；createdAt 省略时模拟「落盘时丢失时间戳」。 */
  function assistantRow(
    uuid: string,
    id: string,
    content: unknown[],
    createdAt?: number,
  ): Record<string, unknown> {
    return {
      type: 'assistant',
      uuid,
      message: { id, content },
      parent_tool_use_id: null,
      ...(createdAt === undefined ? {} : { _createdAt: createdAt }),
    }
  }

  test('Given 并行工具乱序回传 When 导出 Then 耗时按 tool_use.id 配对而不是相邻消息间隔', () => {
    const raw = jsonl([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: '并行跑两个工具' }] }, parent_tool_use_id: null, _createdAt: 1_000 },
      assistantRow('a1', 'm1', [
        { type: 'tool_use', id: 't-a', name: 'Read', input: { file_path: '/a' } },
        { type: 'tool_use', id: 't-b', name: 'Grep', input: { pattern: 'x' } },
      ], 1_100),
      // 先回 t-b、再回 t-a：按相邻消息间隔推断会把 300ms 记到 t-a 头上。
      { type: 'user', uuid: 'u2', message: { content: [{ type: 'tool_result', tool_use_id: 't-b', content: 'b' }] }, parent_tool_use_id: null, _createdAt: 1_400 },
      { type: 'user', uuid: 'u3', message: { content: [{ type: 'tool_result', tool_use_id: 't-a', content: 'a' }] }, parent_tool_use_id: null, _createdAt: 1_500 },
      { type: 'result', uuid: 'r1', subtype: 'success', _createdAt: 1_600, _durationMs: 600 },
    ])

    const turns = toTranscript(groupIntoTurns(readSessionMessagesFromString(raw)))
    const calls = turns[1]!.toolCalls ?? []
    // 顺序跟随 tool_result 到达顺序，id 与耗时都来自原始配对。
    expect(calls.map((c) => c.id)).toEqual(['t-b', 't-a'])

    const byId = new Map(calls.map((c) => [c.id, c]))
    expect(byId.get('t-b')).toMatchObject({ name: 'Grep', durationMs: 300, startedAt: 1_100, endedAt: 1_400 })
    expect(byId.get('t-a')).toMatchObject({ name: 'Read', durationMs: 400, startedAt: 1_100, endedAt: 1_500 })
    expect(byId.get('t-a')!.source).toBe('persisted-pair')
    // 落盘时间戳是「消息落盘时刻」，只能算估算值。
    expect(byId.get('t-a')!.estimated).toBe(true)
    expect(byId.get('t-a')!.status).toBe('paired')

    const timing = computeSessionTiming(readSessionMessagesFromString(raw))
    expect(timing.toolTimings.map((t) => [t.toolUseId, t.durationMs])).toEqual([['t-b', 300], ['t-a', 400]])
    expect(timing.tool.estimated).toBe(true)
  })

  test('Given SDK 上报 tool_progress 耗时 When 导出 Then 采用精确值且不标估算', () => {
    const raw = jsonl([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: '跑工具' }] }, parent_tool_use_id: null, _createdAt: 1_000 },
      assistantRow('a1', 'm1', [{ type: 'tool_use', id: 't1', name: 'TaskCreate', input: { subject: 'x' } }], 1_100),
      { type: 'tool_progress', uuid: 'p1', tool_use_id: 't1', tool_name: 'TaskCreate', elapsed_time_seconds: 0.009 },
      { type: 'user', uuid: 'u2', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }, parent_tool_use_id: null, _createdAt: 1_500 },
      { type: 'result', uuid: 'r1', subtype: 'success', _createdAt: 1_600, _durationMs: 600 },
    ])

    const turns = toTranscript(groupIntoTurns(readSessionMessagesFromString(raw)))
    const call = (turns[1]!.toolCalls ?? [])[0]!
    expect(call.id).toBe('t1')
    expect(call.source).toBe('sdk-reported')
    expect(call.durationMs).toBe(9)
    expect(call.estimated).toBe(false)

    const timing = computeSessionTiming(readSessionMessagesFromString(raw))
    expect(timing.tool.ms).toBe(9)
    expect(timing.tool.estimated).toBe(false)
    expect(timing.toolTimings[0]!.durationSource).toBe('sdk-reported')
  })

  test('Given 消息缺少时间戳 When 导出 Then 时间与耗时都显式不可用而非伪造 0', () => {
    const raw = jsonl([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: '无时间戳' }] }, parent_tool_use_id: null },
      assistantRow('a1', 'm1', [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a' } }]),
      { type: 'user', uuid: 'u2', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a' }] }, parent_tool_use_id: null },
    ])

    const turns = toTranscript(groupIntoTurns(readSessionMessagesFromString(raw)))
    expect(turns[0]!.createdAtQuality).toBe('unavailable')
    expect(turns[1]!.createdAtQuality).toBe('unavailable')

    const call = (turns[1]!.toolCalls ?? [])[0]!
    // 配对仍然成立（ID 保留），但两端时间缺失 → 耗时不可用。
    expect(call).toMatchObject({ id: 't1', status: 'paired', source: 'unavailable' })
    expect(call.durationMs).toBeUndefined()
    expect(call.estimated).toBe(false)

    const md = renderTranscriptMarkdown(turns, { sessionId: 'demo' })
    expect(md).toContain('时间不可用')
    expect(md).toContain('耗时不可用（配对消息缺少时间戳）')
    // 不可用时不得输出 0ms。
    expect(md).not.toContain('耗时 0ms')
  })

  test('Given 会话中途压缩 When 导出 Then 记录压缩边界与原始 SDK 来源', () => {
    const raw = jsonl([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: '第一问' }] }, parent_tool_use_id: null, _createdAt: 1_000 },
      assistantRow('a1', 'm1', [{ type: 'text', text: '答一' }], 1_100),
      { type: 'result', uuid: 'r1', subtype: 'success', _createdAt: 1_200, _durationMs: 200 },
      {
        type: 'system',
        uuid: 's1',
        subtype: 'compact_boundary',
        compact_result: 'success',
        compact_metadata: { trigger: 'auto', pre_tokens: 180_000 },
        compactionEstimatedTokensAfter: 12_000,
        _createdAt: 1_300,
      },
      { type: 'user', uuid: 'u2', message: { content: [{ type: 'text', text: '压缩后继续' }] }, parent_tool_use_id: null, _createdAt: 1_400 },
      assistantRow('a2', 'm2', [{ type: 'text', text: '答二' }], 1_500),
      { type: 'result', uuid: 'r2', subtype: 'success', _createdAt: 1_600, _durationMs: 100 },
    ])

    const messages = readSessionMessagesFromString(raw)
    const turns = toTranscript(groupIntoTurns(messages))

    const boundaries = collectCompactionBoundaries(turns)
    expect(boundaries).toHaveLength(1)
    expect(boundaries[0]).toMatchObject({
      status: 'success',
      subtype: 'compact_boundary',
      at: 1_300,
      atQuality: 'available',
      estimatedTokensAfter: 12_000,
    })

    const source = summarizeTranscriptSource(messages, { filePath: 'C:/sessions/demo.jsonl' })
    expect(source).toMatchObject({
      filePath: 'C:/sessions/demo.jsonl',
      messageCount: 7,
      timestampedMessageCount: 7,
      inheritedMessageCount: 0,
      compactionMessageCount: 1,
      firstMessageUuid: 'u1',
      lastMessageUuid: 'r2',
    })

    const md = renderTranscriptMarkdown(turns, { sessionId: 'demo', source })
    expect(md).toContain('> 原始 SDK 来源: 文件 C:/sessions/demo.jsonl')
    expect(md).toContain('原始消息 7 条')
    expect(md).toContain('其中带 _createdAt 7 条')
    expect(md).toContain('> 压缩边界: 1 处（原始 JSONL 命中 1 条压缩状态消息）')
    expect(md).toContain('压缩边界: success')
    expect(md).toContain('压缩后约 12000 tokens')
    expect(md).toContain('首条 uuid=u1')
    expect(md).toContain('末条 uuid=r2')
  })

  test('Given 压缩边界前后 When 导出 Then 每个 turn 的时间戳与原始 JSONL 逐条一致', () => {
    const raw = jsonl([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: '第一问' }] }, parent_tool_use_id: null, _createdAt: 1_000 },
      assistantRow('a1', 'm1', [{ type: 'text', text: '答一' }], 1_100),
      { type: 'result', uuid: 'r1', subtype: 'success', _createdAt: 1_200, _durationMs: 200 },
      {
        type: 'system',
        uuid: 's1',
        subtype: 'compact_boundary',
        compact_result: 'success',
        compactionEstimatedTokensAfter: 12_000,
        _createdAt: 1_300,
      },
      { type: 'user', uuid: 'u2', message: { content: [{ type: 'text', text: '压缩后继续' }] }, parent_tool_use_id: null, _createdAt: 1_400 },
      assistantRow('a2', 'm2', [{ type: 'text', text: '答二' }], 1_500),
      { type: 'result', uuid: 'r2', subtype: 'success', _createdAt: 1_600, _durationMs: 100 },
    ])

    // 期望值直接来自原始 JSONL 文本，不经过 session-core 的读取实现。
    const rawTimestamps = raw
      .split('\n')
      .map((line) => (JSON.parse(line) as { _createdAt?: number })._createdAt)

    const messages = readSessionMessagesFromString(raw)
    // 读取/分组/导出全程不得改写原始事件时间。
    expect(messages.map((m) => getMessageCreatedAt(m))).toEqual(rawTimestamps)

    const turns = toTranscript(groupIntoTurns(messages))
    // result 不单独成 turn（挂到当前 turn），因此时间戳序列为 user/assistant/system/…
    expect(turns.map((t) => t.createdAt)).toEqual([1_000, 1_100, 1_300, 1_400, 1_500])
    expect(turns.every((t) => t.createdAtQuality === 'available')).toBe(true)

    // 窗口截取同样不改写时间戳（压缩边界位于窗口之外时也不影响）。
    const windowed = selectTurns(turns, { range: [3, 4] })
    expect(windowed.map((t) => t.createdAt)).toEqual([1_400, 1_500])
    expect(windowed.every((t) => t.createdAtQuality === 'available')).toBe(true)
  })

  test('Given 极端截断的占位消息 When 导出 Then 仍按保留的 ID 配对而不是判成未回传', () => {
    const raw = jsonl([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: '跑工具' }] }, parent_tool_use_id: null, _createdAt: 1_000 },
      {
        type: 'assistant',
        uuid: 'a1',
        message: { id: 'm1', content: [] },
        parent_tool_use_id: null,
        _createdAt: 1_100,
        _truncated: true,
        _toolUses: [{ id: 't1', name: 'Read' }],
      },
      {
        type: 'user',
        uuid: 'u2',
        message: { content: [] },
        parent_tool_use_id: null,
        _createdAt: 1_200,
        _truncated: true,
        _toolResultIds: ['t1'],
      },
    ])

    const turns = toTranscript(groupIntoTurns(readSessionMessagesFromString(raw)))
    const calls = turns[1]!.toolCalls ?? []
    expect(calls.map((c) => ({ id: c.id, name: c.name, status: c.status, durationMs: c.durationMs }))).toEqual([
      { id: 't1', name: 'Read', status: 'paired', durationMs: 100 },
    ])
  })

  test('Given tool_result 带 Pi 精确耗时 When 导出 Then 采用精确值而不是配对差值且不标估算', () => {
    const raw = jsonl([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: '写文件' }] }, parent_tool_use_id: null, _createdAt: 10_000 },
      assistantRow('a1', 'm1', [{ type: 'tool_use', id: 't1', name: 'Write', input: { path: '/a' } }], 10_080),
      {
        type: 'user',
        uuid: 'u2',
        message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
        parent_tool_use_id: null,
        _createdAt: 10_120,
        _createdAtSource: 'pi-event',
        // Pi ToolResultMessage.durationMs：工具执行的精确耗时，与落盘时间差（40ms）故意不同。
        _toolDurationMs: 30,
      },
      { type: 'result', uuid: 'r1', subtype: 'success', _createdAt: 10_200, _durationMs: 200 },
    ])

    const turns = toTranscript(groupIntoTurns(readSessionMessagesFromString(raw)))
    const call = (turns[1]!.toolCalls ?? [])[0]!
    expect(call).toMatchObject({ id: 't1', status: 'paired', durationMs: 30, source: 'sdk-reported', estimated: false })

    const timing = computeSessionTiming(readSessionMessagesFromString(raw))
    expect(timing.tool.ms).toBe(30)
    // 有精确值时不标估算，即使配对差值同时存在。
    expect(timing.tool.estimated).toBe(false)
    expect(timing.toolTimings[0]!.durationSource).toBe('sdk-reported')
  })

  test('Given SDK 上报与 Pi 精确耗时同时存在 When 配对 Then Pi 原生值优先（优先级确定且可核对）', () => {
    const raw = jsonl([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: '跑工具' }] }, parent_tool_use_id: null, _createdAt: 20_000 },
      assistantRow('a1', 'm1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }], 20_050),
      { type: 'tool_progress', uuid: 'p1', tool_use_id: 't1', tool_name: 'Bash', elapsed_time_seconds: 0.009 },
      {
        type: 'user',
        uuid: 'u2',
        message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
        parent_tool_use_id: null,
        _createdAt: 20_400,
        _toolDurationMs: 12,
      },
      { type: 'result', uuid: 'r1', subtype: 'success', _createdAt: 20_500, _durationMs: 500 },
    ])

    const timing = computeSessionTiming(readSessionMessagesFromString(raw))
    // 12ms 来自 Pi 原生 durationMs；9ms 来自 tool_progress；350ms 是配对差值。
    expect(timing.toolTimings[0]!.durationMs).toBe(12)
    expect(timing.tool.ms).toBe(12)
    expect(timing.tool.estimated).toBe(false)
  })

  test('Given 多结果消息带可推断耗时 When 配对 Then 不臆测归属而回退为配对估算', () => {
      // Pi 的 BatchedToolResultMessage 用 durationMs: number[]，单值 _toolDurationMs 无法归属到具体 tool_use。
    const raw = jsonl([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: '并行两个' }] }, parent_tool_use_id: null, _createdAt: 30_000 },
      assistantRow('a1', 'm1', [
        { type: 'tool_use', id: 't-a', name: 'Read', input: { file_path: '/a' } },
        { type: 'tool_use', id: 't-b', name: 'Read', input: { file_path: '/b' } },
      ], 30_100),
      {
        type: 'user',
        uuid: 'u2',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't-a', content: 'a' },
            { type: 'tool_result', tool_use_id: 't-b', content: 'b' },
          ],
        },
        parent_tool_use_id: null,
        _createdAt: 30_300,
        _toolDurationMs: 99,
      },
      { type: 'result', uuid: 'r1', subtype: 'success', _createdAt: 30_400, _durationMs: 400 },
    ])

    const timing = computeSessionTiming(readSessionMessagesFromString(raw))
    expect(timing.toolTimings.map((t) => [t.toolUseId, t.durationMs, t.durationSource])).toEqual([
      ['t-a', 200, 'persisted-pair'],
      ['t-b', 200, 'persisted-pair'],
    ])
    expect(timing.tool.estimated).toBe(true)
  })

  test('Given 落盘 JSONL 再读取 When 导出 Then 原始事件时间与精确工具耗时逐条保留', () => {
    // 模拟真实路径：adapter 写 _createdAt（pi-event）/ _toolDurationMs → 序列化落盘 → 读取 → 导出。
    const persisted = [
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: '跑工具' }] }, parent_tool_use_id: null, _createdAt: 40_000, _createdAtSource: 'pi-event' },
      {
        type: 'assistant',
        uuid: 'a1',
        message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a' } }] },
        parent_tool_use_id: null,
        _createdAt: 40_080,
        _createdAtSource: 'pi-event',
      },
      {
        type: 'user',
        uuid: 'u2',
        message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a' }] },
        parent_tool_use_id: null,
        _createdAt: 40_120,
        _createdAtSource: 'pi-event',
        _toolDurationMs: 30,
      },
      { type: 'result', uuid: 'r1', subtype: 'success', _createdAt: 40_200, _createdAtSource: 'persist-time', _durationMs: 200 },
    ]
    const raw = jsonl(persisted)
    const messages = readSessionMessagesFromString(raw)

    // 落盘往返不改写任何时间戳。
    expect(messages.map((m) => getMessageCreatedAt(m))).toEqual([40_000, 40_080, 40_120, 40_200])
    // Pi 原始事件时间保留来源标记，落盘时刻的消息也保留自己的标记。
    expect((messages[1] as unknown as Record<string, unknown>)._createdAtSource).toBe('pi-event')
    expect((messages[3] as unknown as Record<string, unknown>)._createdAtSource).toBe('persist-time')

    const turns = toTranscript(groupIntoTurns(messages))
    const call = (turns[1]!.toolCalls ?? [])[0]!
    expect(call).toMatchObject({ id: 't1', durationMs: 30, source: 'sdk-reported', estimated: false, startedAt: 40_080, endedAt: 40_120 })

    const timing = computeSessionTiming(messages)
    expect(timing.wallClock.ms).toBe(200)
    expect(timing.active.ms).toBe(200)
    expect(timing.tool.ms).toBe(30)
  })
})
