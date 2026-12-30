/**
 * PmSkillsPackDialog — 将内置 PM 工作流安装为当前项目的 Skills
 *
 * 安装、更新与冲突保护均由主进程完成；这里只负责展示状态和反馈结果。
 */

import * as React from 'react'
import { toast } from 'sonner'
import { Briefcase, Check, CircleAlert, Download, Loader2, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import type { PmSkillsPackInfo, PmSkillsPackInstallResult, PmSkillsPackWorkflow } from '@proma/shared'

export const DOMAIN_LABELS: Record<string, string> = {
  'pm-data-analytics': '数据分析',
  'pm-execution': '产品执行',
  'pm-go-to-market': '上市策略',
  'pm-market-research': '市场与用户研究',
  'pm-marketing-growth': '营销与增长',
  'pm-product-discovery': '产品发现',
  'pm-product-strategy': '产品战略',
  'pm-toolkit': '通用工具',
}

interface PmSkillsPackDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  workspaceSlug: string
  onChanged: () => void
}

interface WorkflowGroup {
  domain: string
  workflows: PmSkillsPackWorkflow[]
}

export function groupByDomain(workflows: PmSkillsPackWorkflow[]): WorkflowGroup[] {
  const groups = new Map<string, PmSkillsPackWorkflow[]>()
  for (const workflow of workflows) {
    const items = groups.get(workflow.domain)
    if (items) items.push(workflow)
    else groups.set(workflow.domain, [workflow])
  }
  return Array.from(groups, ([domain, items]) => ({ domain, workflows: items }))
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '未知错误'
}

export function getPmSkillsPackPendingCounts(info: PmSkillsPackInfo): { installable: number; updatable: number; blocked: number } {
  return {
    installable: info.workflows.filter((workflow) => !workflow.installed && !workflow.conflict).length,
    updatable: info.workflows.filter((workflow) => workflow.updateAvailable).length,
    blocked: info.workflows.filter((workflow) => workflow.conflict).length,
  }
}

export function getInstallButtonLabel(info: PmSkillsPackInfo): string {
  const { installable, updatable, blocked } = getPmSkillsPackPendingCounts(info)
  if (installable === 0 && updatable === 0) return blocked > 0 ? '没有可同步项' : '已全部安装'
  if (installable > 0 && updatable > 0) return `同步 ${installable + updatable} 个工作流`
  if (updatable > 0) return `更新 ${updatable} 个工作流`
  return `安装 ${installable} 个工作流`
}

function notifyInstallResult(result: PmSkillsPackInstallResult): void {
  const changed = result.installed + result.updated
  const counts = [
    result.installed > 0 ? `新安装 ${result.installed} 个` : '',
    result.updated > 0 ? `更新 ${result.updated} 个` : '',
    result.skipped > 0 ? `跳过 ${result.skipped} 个` : '',
    result.failed > 0 ? `失败 ${result.failed} 个` : '',
  ].filter(Boolean).join('，')

  if (result.failed > 0) {
    const details = result.items
      .filter((item) => item.status === 'failed')
      .slice(0, 3)
      .map((item) => `${item.slug}：${item.reason ?? '未知原因'}`)
      .join('；')
    toast.error(changed > 0 ? '部分 PM 工作流未能安装' : 'PM 工作流安装失败', {
      description: `${counts}。${details}`,
    })
    return
  }
  if (changed === 0) {
    toast.info('没有需要更改的 PM 工作流', {
      description: result.skipped > 0
        ? '已跳过的项目已是当前版本，或存在同名自建 Skill、本地修改。'
        : '当前项目已是最新状态。',
    })
    return
  }
  if (result.skipped > 0) {
    toast.info(`已同步 ${changed} 个工作流`, {
      description: `${counts}。跳过的项目已是当前版本，或存在同名自建 Skill、本地修改。`,
    })
    return
  }
  toast.success(`已同步 ${changed} 个工作流`, {
    description: `新安装 ${result.installed} 个，更新 ${result.updated} 个。现在可以在 Agent 会话中调用它们。`,
  })
}

function WorkflowStatusBadge({ workflow }: { workflow: PmSkillsPackWorkflow }): React.ReactElement {
  if (workflow.installed && workflow.updateAvailable) {
    return <span className="shrink-0 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">可更新</span>
  }
  if (workflow.installed) {
    return (
      <span className={cn(
        'flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
        workflow.enabled === false ? 'bg-muted text-muted-foreground' : 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
      )}>
        {workflow.enabled !== false && <Check size={11} />}
        {workflow.enabled === false ? '已停用' : '已安装'}
      </span>
    )
  }
  if (workflow.conflict) {
    return <span title="已保留同名自建 Skill 或本地修改，不会覆盖" className="shrink-0 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">保留本地</span>
  }
  return <span className="shrink-0 rounded-full border border-border/60 px-2 py-0.5 text-[11px] text-muted-foreground">未安装</span>
}

export function PmSkillsPackDialog({
  open,
  onOpenChange,
  workspaceSlug,
  onChanged,
}: PmSkillsPackDialogProps): React.ReactElement {
  const [info, setInfo] = React.useState<PmSkillsPackInfo | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [installing, setInstalling] = React.useState(false)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const requestIdRef = React.useRef(0)
  const installingRef = React.useRef(false)
  const workspaceRef = React.useRef(workspaceSlug)
  workspaceRef.current = workspaceSlug

  const refresh = React.useCallback(async (slug: string, clear: boolean): Promise<void> => {
    const requestId = ++requestIdRef.current
    if (clear) {
      setInfo(null)
      setLoadError(null)
    }
    setLoading(true)
    try {
      const next = await window.electronAPI.getPmSkillsPackInfo(slug)
      if (requestIdRef.current !== requestId || workspaceRef.current !== slug) return
      setInfo(next)
      setLoadError(null)
    } catch (error) {
      if (requestIdRef.current !== requestId || workspaceRef.current !== slug) return
      setLoadError(getErrorMessage(error))
    } finally {
      if (requestIdRef.current === requestId) setLoading(false)
    }
  }, [])

  React.useEffect(() => {
    if (!open || !workspaceSlug) {
      requestIdRef.current += 1
      setInfo(null)
      setLoadError(null)
      setLoading(false)
      return
    }
    void refresh(workspaceSlug, true)
    return () => {
      requestIdRef.current += 1
    }
  }, [open, workspaceSlug, refresh])

  const handleOpenChange = (next: boolean): void => {
    if (!next && installingRef.current) return
    onOpenChange(next)
  }

  const handleInstall = async (): Promise<void> => {
    if (installingRef.current || !workspaceSlug || !info?.available) return
    const slug = workspaceSlug
    installingRef.current = true
    setInstalling(true)
    try {
      const result = await window.electronAPI.installPmSkillsPack(slug)
      notifyInstallResult(result)
      if (workspaceRef.current === slug) {
        onChanged()
        await refresh(slug, false)
      }
    } catch (error) {
      toast.error('安装 PM 工作流失败', { description: getErrorMessage(error) })
    } finally {
      installingRef.current = false
      setInstalling(false)
    }
  }

  const groups = groupByDomain(info?.workflows ?? [])
  const pending = info ? getPmSkillsPackPendingCounts(info) : { installable: 0, updatable: 0, blocked: 0 }
  const hasPendingChanges = pending.installable > 0 || pending.updatable > 0
  const installBusy = installing || (loading && info !== null)
  const progressPercent = info && info.workflowCount > 0
    ? Math.round((info.installedCount / info.workflowCount) * 100)
    : 0

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="w-[calc(100vw-2rem)] max-w-3xl gap-0 overflow-hidden p-0">
        <DialogHeader className="px-6 pb-4 pt-6">
          <DialogTitle className="flex items-center gap-2 text-lg">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Briefcase size={17} />
            </span>
            PM 工作流
          </DialogTitle>
          <DialogDescription>
            将产品管理命令安装为当前项目的 Skills。仅在显式调用时生效，不会自动触发，也不会覆盖你的同名自建 Skill 或本地修改。
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 px-6 pb-5">
          {!info && loading && (
            <div role="status" className="flex flex-col items-center justify-center gap-3 py-16 text-sm text-muted-foreground">
              <Loader2 size={22} className="animate-spin text-primary" />
              正在检查当前项目的 PM 工作流…
            </div>
          )}

          {!info && !loading && loadError && (
            <div role="alert" className="flex flex-col items-center gap-3 rounded-xl border border-destructive/25 bg-destructive/5 px-5 py-10 text-center">
              <CircleAlert size={24} className="text-destructive" />
              <div>
                <p className="text-sm font-medium text-foreground">无法读取 PM 工作流</p>
                <p className="mt-1 break-words text-xs text-muted-foreground">{loadError}</p>
              </div>
              <Button variant="outline" size="sm" onClick={() => void refresh(workspaceSlug, true)}>
                <RefreshCw />
                重试
              </Button>
            </div>
          )}

          {!info && !loading && !loadError && (
            <div role="status" className="flex flex-col items-center gap-3 py-16 text-sm text-muted-foreground">
              <CircleAlert size={22} />
              请选择要安装 PM 工作流的项目。
            </div>
          )}

          {info && !info.available && (
            <div role="alert" className="flex flex-col items-center gap-3 rounded-xl border border-destructive/25 bg-destructive/5 px-5 py-10 text-center">
              <CircleAlert size={24} className="text-destructive" />
              <div>
                <p className="text-sm font-medium text-foreground">当前应用中的 PM 工作流资源不可用</p>
                <p className="mt-1 break-words text-xs text-muted-foreground">{info.error ?? '未找到可用的内置工作流资源。'}</p>
              </div>
              <Button variant="outline" size="sm" onClick={() => void refresh(workspaceSlug, true)}>
                <RefreshCw />
                重新检查
              </Button>
            </div>
          )}

          {info && info.available && (
            <div className="space-y-4">
              <section className="rounded-xl border border-border/60 bg-muted/30 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-foreground">PM Skills</span>
                    <span className="rounded-md bg-primary/10 px-1.5 py-0.5 font-mono text-[11px] font-medium text-primary">v{info.version}</span>
                  </div>
                  <span className="text-[11px] text-muted-foreground">随应用分发，无需联网下载</span>
                </div>
                <div className="mt-4 grid grid-cols-3 divide-x divide-border/60 rounded-lg border border-border/50 bg-background/55 py-2.5 text-center">
                  <div>
                    <p className="text-lg font-semibold tabular-nums text-foreground">{info.workflowCount}</p>
                    <p className="text-[11px] text-muted-foreground">工作流</p>
                  </div>
                  <div>
                    <p className="text-lg font-semibold tabular-nums text-foreground">{info.installedCount}</p>
                    <p className="text-[11px] text-muted-foreground">已安装</p>
                  </div>
                  <div>
                    <p className={cn('text-lg font-semibold tabular-nums', info.updatableCount > 0 ? 'text-amber-600 dark:text-amber-300' : 'text-foreground')}>{info.updatableCount}</p>
                    <p className="text-[11px] text-muted-foreground">可更新</p>
                  </div>
                </div>
                <div className="mt-3 h-1 overflow-hidden rounded-full bg-foreground/[0.07]">
                  <div className="h-full rounded-full bg-primary transition-[width] duration-300" style={{ width: `${progressPercent}%` }} />
                </div>
              </section>

              <div className="rounded-lg border border-border/50 bg-content-area px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
                安装后，在 Agent 会话中输入 <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">/skill:pm-wf-&lt;名称&gt; &lt;需求&gt;</code> 调用工作流。
                停用的工作流会保留在已停用 Skills 中，更新只替换由 PM 工作流包管理的副本。
                {pending.blocked > 0 && ` 当前有 ${pending.blocked} 个同名自建或本地修改的 Skill 被保留，安装不会覆盖它们。`}
              </div>

              {loadError && (
                <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-destructive/25 bg-destructive/5 px-3.5 py-2.5 text-xs text-destructive">
                  <span className="break-words">刷新安装状态失败：{loadError}</span>
                  <button type="button" onClick={() => void refresh(workspaceSlug, false)} className="shrink-0 font-medium underline underline-offset-2">
                    重试
                  </button>
                </div>
              )}

              <div className="max-h-[min(42vh,400px)] space-y-4 overflow-y-auto pr-1 scrollbar-thin">
                {groups.map((group) => (
                  <section key={group.domain} aria-label={DOMAIN_LABELS[group.domain] ?? group.domain}>
                    <div className="mb-2 flex items-center gap-2">
                      <h3 className="text-xs font-semibold text-foreground">{DOMAIN_LABELS[group.domain] ?? group.domain}</h3>
                      <span className="text-[11px] tabular-nums text-muted-foreground">{group.workflows.length}</span>
                      <div className="h-px flex-1 bg-border/50" />
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {group.workflows.map((workflow) => (
                        <article key={workflow.id} className="rounded-lg border border-border/50 bg-content-area px-3 py-2.5">
                          <div className="flex items-start justify-between gap-2">
                            <code className="break-all font-mono text-xs font-medium text-foreground">{workflow.name}</code>
                            <WorkflowStatusBadge workflow={workflow} />
                          </div>
                          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{workflow.description}</p>
                        </article>
                      ))}
                    </div>
                  </section>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-border/50 bg-muted/20 px-6 py-4">
          <span className="hidden text-[11px] text-muted-foreground sm:inline">仅写入当前项目，不修改全局配置</span>
          <div className="ml-auto flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={installing} onClick={() => handleOpenChange(false)}>
              关闭
            </Button>
            {info?.available && (
              <Button size="sm" disabled={!hasPendingChanges || installBusy} onClick={() => void handleInstall()}>
                {installBusy ? <Loader2 className="animate-spin" /> : hasPendingChanges ? <Download /> : <Check />}
                {installing ? '正在同步…' : loading && info ? '正在刷新…' : getInstallButtonLabel(info)}
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
