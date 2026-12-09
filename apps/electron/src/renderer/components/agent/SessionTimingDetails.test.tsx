/**
 * 会话耗时统计弹窗的 BDD 测试
 *
 * 组件用服务端渲染（不挂载 effect），因此把「读取快照」与「渲染」拆开：
 * SessionTimingBody 是纯展示，可以在没有 DOM 的环境里断言空态、错误态、
 * 估算标注与 fork 说明。
 */

import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SessionTimingReportView, SessionTimingSnapshot } from '@proma/shared'
import {
  buildSessionTimingRows,
  formatForkNotice,
  formatTimingDuration,
  formatTimingValue,
  SessionTimingBody,
} from './SessionTimingDetails'

const unavailable = (reason: string) => ({ estimated: false, unavailableReason: reason })

/** 一份完整的报告：活跃执行时间是主口径，模型/外部确认不可用，工具含估算 */
function readyReport(overrides: Partial<SessionTimingReportView['detail']> = {}): SessionTimingReportView {
  const detail = {
    wallClock: { ms: 12_000, estimated: false },
    active: { ms: 8_000, estimated: false },
    userWait: { ms: 4_000, estimated: false },
    model: unavailable('落盘数据不区分模型推理时间与工具等待时间'),
    tool: { ms: 2_500, estimated: true },
    externalWait: unavailable('外部确认等待已被计入 result'),
    turnCount: 2,
    toolTimings: [
      { toolUseId: 'tool-1', name: 'Read', durationMs: 1_500, durationSource: 'persisted-pair' as const, estimated: true },
      { toolUseId: 'tool-2', name: 'Bash', durationMs: 1_000, durationSource: 'sdk-reported' as const, estimated: false },
    ],
    unreturnedToolUses: [],
    inheritedMessageCount: 0,
    ...overrides,
  }
  return {
    primary: { label: 'Agent 活跃执行时间', value: detail.active },
    auxiliary: { label: '自然时长', value: detail.wallClock },
    detail,
  }
}

describe('formatTimingValue / formatTimingDuration', () => {
  test('毫秒、秒、分、小时的单位切换不产生 NaN 或 0.0 秒', () => {
    expect(formatTimingDuration(0)).toBe('0 毫秒')
    expect(formatTimingDuration(900)).toBe('900 毫秒')
    expect(formatTimingDuration(1_500)).toBe('1.5 秒')
    expect(formatTimingDuration(90_000)).toBe('1 分 30 秒')
    expect(formatTimingDuration(3_600_000)).toBe('1 小时 0 分')
    expect(formatTimingDuration(Number.NaN)).toBe('不可用')
  })

  test('估算值带 ≈ 前缀，未知值必须带原因而不是数字 0', () => {
    expect(formatTimingValue({ ms: 1_500, estimated: false })).toBe('1.5 秒')
    expect(formatTimingValue({ ms: 1_500, estimated: true })).toBe('≈ 1.5 秒（估算）')
    expect(formatTimingValue(unavailable('落盘数据无模型耗时'))).toBe('不可用：落盘数据无模型耗时')
    expect(formatTimingValue({ estimated: true })).toBe('不可用')
    // 任何未知值都不能渲染成 "0"
    expect(formatTimingValue(unavailable('原因'))).not.toContain(' 0 ')
  })
})

describe('buildSessionTimingRows 六种口径', () => {
  test('除主口径外列出五种口径，自然时长排第一且被标注为辅助信息', () => {
    const rows = buildSessionTimingRows(readyReport())
    expect(rows).toHaveLength(5)
    expect(rows[0]?.label).toBe('自然时长')
    expect(rows[0]?.hint).toContain('辅助信息')
    expect(rows.map((row) => row.label)).toEqual([
      '自然时长',
      '用户等待时间',
      '模型时间',
      '工具时间',
      '外部确认时间',
    ])
  })
})

describe('formatForkNotice', () => {
  test('有继承信息时给出父会话与跳过条数', () => {
    const notice = formatForkNotice(
      readyReport({ inheritedFromSessionId: 'parent-abc', inheritedMessageCount: 12, inheritedRange: { from: 0, to: 6_000 } }),
    )
    expect(notice).toContain('parent-abc')
    expect(notice).toContain('12 条消息')
    expect(notice).toContain('6.0 秒')
  })

  test('没有继承信息时不显示任何说明', () => {
    expect(formatForkNotice(readyReport())).toBeUndefined()
  })
})

describe('SessionTimingBody 各状态', () => {
  test('加载中显示 role=status 的等待提示', () => {
    const html = renderToStaticMarkup(<SessionTimingBody snapshot={null} />)
    expect(html).toContain('正在加载耗时统计')
    expect(html).toContain('role="status"')
  })

  test('no-data 明确说明不是错误', () => {
    const snapshot: SessionTimingSnapshot = { sessionId: 's1', status: 'no-data', reason: '该会话还没有完成任何一轮执行' }
    const html = renderToStaticMarkup(<SessionTimingBody snapshot={snapshot} />)
    expect(html).toContain('该会话还没有完成任何一轮执行')
    expect(html).toContain('这不是错误')
  })

  test('error 用 alert 语义并带出原因', () => {
    const snapshot: SessionTimingSnapshot = { sessionId: 's1', status: 'error', reason: 'JSONL 损坏' }
    const html = renderToStaticMarkup(<SessionTimingBody snapshot={snapshot} />)
    expect(html).toContain('role="alert"')
    expect(html).toContain('JSONL 损坏')
  })

  test('ready 显示主口径、估算标注、不可用原因与工具明细来源', () => {
    const html = renderToStaticMarkup(<SessionTimingBody snapshot={{ sessionId: 's1', status: 'ready', report: readyReport() }} />)
    // 主口径不是自然时长
    expect(html).toContain('Agent 活跃执行时间')
    expect(html).toContain('8.0 秒')
    expect(html).toContain('统计 2 轮')
    // 工具时间为估算 + ≈
    expect(html).toContain('≈ 2.5 秒（估算）')
    // 未知口径带原因
    expect(html).toContain('不可用：落盘数据不区分模型推理时间与工具等待时间')
    // 工具明细的来源标签：一个估算一个已知
    expect(html).toContain('Read')
    expect(html).toContain('估算')
    expect(html).toContain('已知')
  })

  test('ready 显示 fork 继承说明与中断说明', () => {
    const html = renderToStaticMarkup(
      <SessionTimingBody
        snapshot={{
          sessionId: 's1',
          status: 'ready',
          report: readyReport({
            inheritedFromSessionId: 'parent-abc',
            inheritedMessageCount: 3,
            interruptedTail: '有 1 个工具调用未回传结果，末尾状态未知',
          }),
        }}
      />,
    )
    expect(html).toContain('parent-abc')
    expect(html).toContain('跳过从父会话')
    expect(html).toContain('末尾状态未知')
  })
})
