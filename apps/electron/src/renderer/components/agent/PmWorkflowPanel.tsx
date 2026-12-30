/**
 * 会话输入栏的 PM 工作流入口。
 * 用户按中文名选已启用工作流，填写主题后先确认再发送；slug 只通过 mentionedSkills 传出。
 */

import * as React from 'react'
import { Briefcase, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { inputToolbarButtonClass } from '@/components/ai-elements/input-toolbar-styles'
import { cn } from '@/lib/utils'
import { groupByDomain } from '@/components/agent-skills/PmSkillsPackDialog'
import type { PmSkillsPackWorkflow } from '@proma/shared'
import {
  buildPmWorkflowSendPreview,
  buildPmWorkflowTopicPlaceholder,
  selectEnabledPmWorkflows,
} from './pm-workflow-panel'

const DOMAIN_LABELS: Record<string, string> = {
  'pm-data-analytics': '数据分析',
  'pm-execution': '产品执行',
  'pm-go-to-market': '上市策略',
  'pm-market-research': '市场与用户研究',
  'pm-marketing-growth': '营销与增长',
  'pm-product-discovery': '产品发现',
  'pm-product-strategy': '产品战略',
  'pm-toolkit': '通用工具',
}

interface PmWorkflowPanelProps {
  workspaceSlug: string | null
  disabled?: boolean
  onSend: (message: string, skillSlug: string) => void
  onOpenSkills?: () => void
}

export function PmWorkflowPanel({
  workspaceSlug,
  disabled = false,
  onSend,
  onOpenSkills,
}: PmWorkflowPanelProps): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [workflows, setWorkflows] = React.useState<PmSkillsPackWorkflow[]>([])
  const [selected, setSelected] = React.useState<PmSkillsPackWorkflow | null>(null)
  const [topic, setTopic] = React.useState('')
  const [pendingSend, setPendingSend] = React.useState<{ slug: string, message: string, label: string, topic: string } | null>(null)
  const requestIdRef = React.useRef(0)

  React.useEffect(() => {
    if (!open) return
    if (!workspaceSlug) {
      setWorkflows([])
      setLoadError(null)
      setLoading(false)
      return
    }
    const requestId = ++requestIdRef.current
    setLoading(true)
    setLoadError(null)
    window.electronAPI.getPmSkillsPackInfo(workspaceSlug)
      .then((info) => {
        if (requestIdRef.current !== requestId) return
        setWorkflows(selectEnabledPmWorkflows(info.workflows))
        setLoadError(info.error ?? null)
      })
      .catch((error: unknown) => {
        if (requestIdRef.current !== requestId) return
        setWorkflows([])
        setLoadError(error instanceof Error ? error.message : '无法读取工作流')
      })
      .finally(() => {
        if (requestIdRef.current === requestId) setLoading(false)
      })
    return () => {
      requestIdRef.current += 1
    }
  }, [open, workspaceSlug])

  const groups = React.useMemo(() => groupByDomain(workflows), [workflows])
  const trimmedTopic = topic.trim()

  const closeTopic = (): void => {
    setSelected(null)
    setTopic('')
  }

  const requestSend = (): void => {
    if (!selected) return
    const preview = buildPmWorkflowSendPreview(selected.label, topic)
    if (!preview) return
    setPendingSend({ slug: selected.slug, ...preview })
    closeTopic()
  }

  const cancelSend = (): void => {
    setPendingSend(null)
  }

  const confirmSend = (): void => {
    if (!pendingSend) return
    onSend(pendingSend.message, pendingSend.slug)
    setPendingSend(null)
    setOpen(false)
  }

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                className={cn(inputToolbarButtonClass, 'w-auto gap-1 px-2 text-xs')}
                disabled={disabled}
                aria-label="工作流"
              >
                <Briefcase className="size-[15px]" />
                工作流
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="top"><p>用已启用的产品工作流处理一个主题</p></TooltipContent>
        </Tooltip>
        <PopoverContent align="start" className="w-80 p-0" onOpenAutoFocus={(event) => event.preventDefault()}>
          <div className="border-b border-border/60 px-3 py-2">
            <p className="text-sm font-medium text-foreground">工作流</p>
            <p className="text-xs text-muted-foreground">选择一项，填写主题，确认后发送。</p>
          </div>
          <div className="max-h-80 overflow-y-auto p-1">
            {!workspaceSlug && (
              <p className="px-2 py-6 text-center text-xs text-muted-foreground">请先选择项目。</p>
            )}
            {workspaceSlug && loading && (
              <p className="flex items-center justify-center gap-2 px-2 py-6 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                正在读取工作流…
              </p>
            )}
            {workspaceSlug && !loading && loadError && (
              <p className="px-2 py-6 text-center text-xs text-destructive">{loadError}</p>
            )}
            {workspaceSlug && !loading && !loadError && groups.length === 0 && (
              <div className="space-y-2 px-3 py-6 text-center">
                <p className="text-xs text-muted-foreground">当前没有已启用的工作流。</p>
                <p className="text-xs text-muted-foreground">到 Skills 页的「PM 工作流」安装并启用后再回来。</p>
                {onOpenSkills && (
                  <Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={onOpenSkills}>
                    打开 Skills
                  </Button>
                )}
              </div>
            )}
            {groups.map((group) => (
              <div key={group.domain} className="pb-1">
                <p className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                  {DOMAIN_LABELS[group.domain] ?? '其他'}
                </p>
                {group.workflows.map((workflow) => (
                  <button
                    key={workflow.slug}
                    type="button"
                    className="flex w-full flex-col items-start rounded-md px-2 py-1.5 text-left hover:bg-accent"
                    onClick={() => {
                      setSelected(workflow)
                      setTopic('')
                      setOpen(false)
                    }}
                  >
                    <span className="text-sm text-foreground">{workflow.label}</span>
                    <span className="line-clamp-2 text-xs text-muted-foreground">{workflow.summary}</span>
                  </button>
                ))}
              </div>
            ))}
          </div>
        </PopoverContent>
      </Popover>

      <Dialog open={selected !== null} onOpenChange={(next) => { if (!next) closeTopic() }}>
        <DialogContent
          className="max-w-md"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              closeTopic()
            }
          }}
        >
          {selected && (
            <>
              <DialogHeader>
                <DialogTitle>{selected.label}</DialogTitle>
                <DialogDescription>{selected.summary}</DialogDescription>
              </DialogHeader>
              <label className="grid gap-1.5 text-sm text-foreground">
                {selected.inputLabel}
                <input
                  autoFocus
                  value={topic}
                  onChange={(event) => setTopic(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault()
                      requestSend()
                    }
                  }}
                  placeholder={buildPmWorkflowTopicPlaceholder(selected.argumentHint, selected.inputLabel)}
                  className="h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground outline-none ring-offset-background placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
                />
              </label>
              <DialogFooter>
                <Button type="button" variant="ghost" onClick={closeTopic}>取消</Button>
                <Button type="button" disabled={!trimmedTopic} onClick={requestSend}>下一步</Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog open={pendingSend !== null} onOpenChange={(next) => { if (!next) cancelSend() }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认发送工作流</AlertDialogTitle>
            <AlertDialogDescription>
              发送后会按「{pendingSend?.label}」处理这个主题。现在还可以取消。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {pendingSend && (
            <div className="space-y-2 rounded-md border border-border/60 bg-muted/40 px-3 py-2 text-sm">
              <p className="text-foreground"><span className="text-muted-foreground">工作流：</span>{pendingSend.label}</p>
              <p className="text-foreground"><span className="text-muted-foreground">主题：</span>{pendingSend.topic}</p>
              <p className="break-words text-xs text-muted-foreground">{pendingSend.message}</p>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <Button type="button" onClick={confirmSend}>确认发送</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
