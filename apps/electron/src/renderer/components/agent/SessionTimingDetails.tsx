import * as React from 'react'
import type {
  SessionTimingReportView,
  SessionTimingSnapshot,
  SessionTimingValue,
} from '@proma/shared'
import { Loader2, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'

// ===== 会话耗时统计（issue #43） =====
//
// 六种口径的话语权不对等：只有「Agent 活跃执行时间」是性能主口径，
// 自然时长含用户离线与跨日等待，**不能**拿来当执行耗时。因此这里：
// - 主口径单独突出显示；
// - 自然时长明确标注为辅助信息；
// - 未知口径写清「不可用」与原因，绝不补 0 或编造数字；
// - 估算值带 ≈ 前缀，避免和精确值混为一谈。

/** 毫秒 → 可读时长（不足 1 秒用毫秒，避免 0.0 秒） */
export function formatTimingDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '不可用'
  if (ms < 1000) return `${Math.round(ms)} 毫秒`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  if (minutes < 60) return seconds === 0 ? `${minutes} 分钟` : `${minutes} 分 ${seconds} 秒`
  const hours = Math.floor(minutes / 60)
  return `${hours} 小时 ${minutes % 60} 分`
}

/**
 * 单个口径的展示文案。
 *
 * 不可用时必须带出原因（例如「落盘数据无模型耗时」）；估算值带 ≈ 前缀。
 */
export function formatTimingValue(value: SessionTimingValue): string {
  if (value.ms === undefined) {
    return value.unavailableReason ? `不可用：${value.unavailableReason}` : '不可用'
  }
  const text = formatTimingDuration(value.ms)
  return value.estimated ? `≈ ${text}（估算）` : text
}

/** 一行口径：标签 + 值 + 口径说明 */
export interface SessionTimingRow {
  label: string
  value: SessionTimingValue
  /** 该口径的含义与可信度说明 */
  hint: string
}

/**
 * 六种口径的行定义（不含主口径，主口径单独突出）。
 *
 * 顺序固定，便于对照：辅助自然时长 → 用户等待 → 模型 → 工具 → 外部确认。
 */
export function buildSessionTimingRows(report: SessionTimingReportView): SessionTimingRow[] {
  const { detail } = report
  return [
    {
      label: report.auxiliary.label,
      value: report.auxiliary.value,
      hint: '首末消息时间戳之差，含用户离线与跨日等待，仅作辅助信息',
    },
    { label: '用户等待时间', value: detail.userWait, hint: '等待用户输入（含 AskUserQuestion 等确认）' },
    { label: '模型时间', value: detail.model, hint: '当前落盘数据不含逐次模型耗时' },
    { label: '工具时间', value: detail.tool, hint: '按 tool_use.id 与 tool_result 配对相减，属估算' },
    { label: '外部确认时间', value: detail.externalWait, hint: '落盘数据无法区分外部确认与用户思考' },
  ]
}

/**
 * fork 继承说明：默认跳过从父会话继承的消息，必须让用户知道统计口径不是全量。
 */
export function formatForkNotice(report: SessionTimingReportView): string | undefined {
  const { detail } = report
  if (!detail.inheritedFromSessionId) return undefined
  const range = detail.inheritedRange
    ? `，时间范围 ${formatTimingDuration(detail.inheritedRange.to - detail.inheritedRange.from)}`
    : ''
  return `统计数据已跳过从父会话 ${detail.inheritedFromSessionId} 继承的 ${detail.inheritedMessageCount} 条消息${range}`
}

/** 工具耗时的来源标签：已知 / 估算 / 不可用 */
function timingSourceLabel(source: SessionTimingReportView['detail']['toolTimings'][number]['durationSource']): string {
  if (source === 'sdk-reported') return '已知'
  if (source === 'persisted-pair') return '估算'
  return '不可用'
}

/** 明细里最多列出的工具条数：界面是摘要，不是完整审计表 */
const MAX_TOOL_ROWS = 5

/**
 * 耗时统计正文（纯展示，无副作用）。
 *
 * 单独导出是为了能在 SSR 测试里断言空态/错误态/估算标注，不需要 DOM 环境。
 */
export function SessionTimingBody({ snapshot }: { snapshot: SessionTimingSnapshot | null }): React.ReactElement {
  if (!snapshot) {
    return (
      <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="size-3 animate-spin" />
        正在加载耗时统计…
      </p>
    )
  }

  if (snapshot.status === 'no-data') {
    return (
      <div className="rounded-lg border border-border/60 bg-muted/30 p-3">
        <p className="text-xs text-muted-foreground">{snapshot.reason}</p>
        <p className="mt-1 text-[11px] text-muted-foreground/80">这不是错误：会话还没有可统计的轮次。</p>
      </div>
    )
  }

  if (snapshot.status === 'error') {
    return (
      <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3">
        <p className="text-xs text-destructive">读取耗时统计失败</p>
        <p className="mt-1 text-[11px] text-muted-foreground">{snapshot.reason}</p>
      </div>
    )
  }

  const report = snapshot.report
  const rows = buildSessionTimingRows(report)
  const forkNotice = formatForkNotice(report)
  const toolRows = report.detail.toolTimings.slice(0, MAX_TOOL_ROWS)

  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-lg border border-border/60 bg-muted/30 p-3">
        <p className="text-[11px] text-muted-foreground">{report.primary.label}（主指标）</p>
        <p className="mt-0.5 font-mono text-lg tabular-nums text-foreground">
          {formatTimingValue(report.primary.value)}
        </p>
        <p className="mt-1 text-[11px] text-muted-foreground">各轮 result 上报耗时之和；统计 {report.detail.turnCount} 轮</p>
      </div>

      <dl className="flex flex-col gap-1.5">
        {rows.map((row) => (
          <div key={row.label} className="flex items-start justify-between gap-3 rounded px-1 py-0.5">
            <div className="min-w-0">
              <dt className="text-xs text-foreground">{row.label}</dt>
              <dd className="text-[11px] text-muted-foreground">{row.hint}</dd>
            </div>
            <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">{formatTimingValue(row.value)}</span>
          </div>
        ))}
      </dl>

      {report.detail.interruptedTail && (
        <p className="rounded bg-amber-500/10 px-2 py-1 text-[11px] text-amber-600 dark:text-amber-400">
          {report.detail.interruptedTail}
        </p>
      )}

      {forkNotice && <p className="text-[11px] text-muted-foreground">{forkNotice}</p>}

      {toolRows.length > 0 && (
        <div className="flex flex-col gap-1">
          <p className="text-[11px] text-muted-foreground">
            工具耗时明细（前 {toolRows.length} 个；共 {report.detail.toolTimings.length} 个，来源标「估算」表示按落盘时间戳配对）
          </p>
          <ul className="flex flex-col gap-0.5">
            {toolRows.map((tool) => (
              <li key={tool.toolUseId} className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span className="min-w-0 truncate font-mono" title={tool.name}>{tool.name}</span>
                <span className="shrink-0 tabular-nums">
                  {tool.durationMs === undefined ? '不可用' : formatTimingDuration(tool.durationMs)} · {timingSourceLabel(tool.durationSource)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {report.detail.unreturnedToolUses.length > 0 && (
        <p className="text-[11px] text-muted-foreground">
          有 {report.detail.unreturnedToolUses.length} 个工具调用没有回传结果（不计入工具耗时）
        </p>
      )}
    </div>
  )
}

interface SessionTimingDetailsProps {
  sessionId: string
  open: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * 耗时统计弹窗：打开时读取当前会话的快照，关闭即释放。
 *
 * 每次打开都重新读取（会话在持续运行，缓存值会立刻过期）；请求序号保证
 * 关闭/切换会话后迟到的响应不会覆盖界面。
 */
export function SessionTimingDetails({ sessionId, open, onOpenChange }: SessionTimingDetailsProps): React.ReactElement {
  const [snapshot, setSnapshot] = React.useState<SessionTimingSnapshot | null>(null)
  const [revision, refresh] = React.useReducer((value: number) => value + 1, 0)

  React.useEffect(() => {
    if (!open) return
    let cancelled = false
    setSnapshot(null)
    const load = async (): Promise<void> => {
      try {
        const result = await window.electronAPI.getSessionTiming(sessionId)
        if (!cancelled) setSnapshot(result)
      } catch (error) {
        if (!cancelled) {
          setSnapshot({
            sessionId,
            status: 'error',
            reason: error instanceof Error ? error.message : '读取耗时统计失败',
          })
        }
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [open, sessionId, revision])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] w-[calc(100vw-2rem)] max-w-lg gap-3 overflow-y-auto rounded-2xl p-5">
        <DialogHeader className="min-w-0 pr-7 text-left">
          <DialogTitle className="text-base">耗时统计</DialogTitle>
          <DialogDescription className="text-xs">
            主指标是 Agent 活跃执行时间；自然时长含离线等待，不等同于执行耗时。
          </DialogDescription>
        </DialogHeader>
        <SessionTimingBody snapshot={snapshot} />
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] text-muted-foreground">会话 {sessionId.slice(0, 8)}</span>
          <Button variant="ghost" size="sm" className="h-7 gap-1.5 text-xs" onClick={refresh}>
            <RefreshCw className="size-3" />
            刷新
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
