/**
 * 会话旁三页工作流面板。
 *
 * 计划只读 plan/*.md，进度只读 tasks.jsonl，轨迹复用已有工具消息并折叠重复调用。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { ListChecks, Map, Route } from 'lucide-react'
import { cn } from '@/lib/utils'
import { agentSDKMessagesCacheAtom, liveMessagesMapAtom } from '@/atoms/agent-atoms'
import {
  foldRepeatedToolActivities,
  replaySessionWorkflowTasks,
  sessionPlanDocuments,
  sessionTaskEmptyText,
  toolActivitiesFromMessages,
  type SessionPlanDocument,
  type SessionToolTraceEntry,
  type SessionWorkflowTask,
} from './workflow-panel-state'

type WorkflowPage = 'plan' | 'progress' | 'trace'

const PAGES: Array<{ id: WorkflowPage; label: string; icon: React.ElementType }> = [
  { id: 'plan', label: '计划', icon: Map },
  { id: 'progress', label: '进度', icon: ListChecks },
  { id: 'trace', label: '轨迹', icon: Route },
]

interface SessionWorkflowPanelProps {
  sessionId: string
  sessionPath: string | null
  workbenchLayout?: 'legacy-context' | 'root'
  /** 测试注入，避免组件测试依赖 IPC。 */
  loadPlan?: (contextDir: string) => Promise<SessionPlanDocument[]>
  loadTasks?: (contextDir: string) => Promise<SessionWorkflowTask[]>
  loadPlanBody?: (contextDir: string, fileName: string) => Promise<string>
}

const STATUS_LABEL: Record<SessionWorkflowTask['status'], string> = {
  pending: '待做',
  in_progress: '进行中',
  completed: '完成',
  blocked: '阻塞',
  cancelled: '取消',
  error: '失败',
  deleted: '删除',
}

function decodeBase64(content: string): string {
  const binary = atob(content)
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

async function loadPlanDocuments(contextDir: string): Promise<SessionPlanDocument[]> {
  const directory = await window.electronAPI.listDirectory(`${contextDir}/plan`)
  const markdown = directory
    .filter((entry) => !entry.isDirectory && entry.name.toLowerCase().endsWith('.md'))
    .map((entry) => ({ name: entry.name, isMarkdown: true }))
  return sessionPlanDocuments(markdown, (fileName) => {
    // 正文按需在展开时读取；列表先只带标题，避免一次读完全部计划。
    return `# ${fileName.replace(/\.md$/i, '')}`
  })
}

async function loadPlanBody(contextDir: string, fileName: string): Promise<string> {
  const encoded = await window.electronAPI.readAttachedFile(`${contextDir}/plan/${fileName}`)
  return decodeBase64(encoded)
}

async function loadTasks(contextDir: string): Promise<SessionWorkflowTask[]> {
  try {
    const encoded = await window.electronAPI.readAttachedFile(`${contextDir}/tasks.jsonl`)
    return replaySessionWorkflowTasks(decodeBase64(encoded))
  } catch {
    return []
  }
}

export function SessionWorkflowPanel({
  sessionId,
  sessionPath,
  workbenchLayout = 'legacy-context',
  loadPlan = loadPlanDocuments,
  loadTasks: loadTaskItems = loadTasks,
  loadPlanBody: readPlanBody = loadPlanBody,
}: SessionWorkflowPanelProps): React.ReactElement {
  const persistedMessages = useAtomValue(agentSDKMessagesCacheAtom).get(sessionId) ?? []
  const liveMessages = useAtomValue(liveMessagesMapAtom).get(sessionId) ?? []
  const contextDir = sessionPath
    ? (workbenchLayout === 'root' ? sessionPath : `${sessionPath}/.context`)
    : null
  const [page, setPage] = React.useState<WorkflowPage>('progress')
  const [plans, setPlans] = React.useState<SessionPlanDocument[]>([])
  const [tasks, setTasks] = React.useState<SessionWorkflowTask[]>([])
  const [planBody, setPlanBody] = React.useState<string | null>(null)
  const [selectedPlan, setSelectedPlan] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(false)
  const planRequest = React.useRef(0)

  React.useEffect(() => {
    if (!contextDir) return
    let cancelled = false
    setLoading(true)
    Promise.all([
      loadPlan(contextDir).catch(() => []),
      loadTaskItems(contextDir).catch(() => []),
    ]).then(([nextPlans, nextTasks]) => {
      if (cancelled) return
      setPlans(nextPlans)
      setTasks(nextTasks)
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [contextDir, loadPlan, loadTaskItems, sessionId])

  const traces = React.useMemo<SessionToolTraceEntry[]>(() => {
    return foldRepeatedToolActivities(toolActivitiesFromMessages([...persistedMessages, ...liveMessages]))
  }, [liveMessages, persistedMessages])

  return (
    <div data-testid="session-workflow-panel" className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <div className="flex h-9 items-center border-b border-border px-2">
        <div role="tablist" aria-label="工作流页面" className="flex items-center gap-1">
          {PAGES.map((item) => {
            const Icon = item.icon
            const selected = page === item.id
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={selected}
                className={cn(
                  'inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs',
                  selected ? 'bg-foreground/[0.08] text-foreground' : 'text-muted-foreground hover:bg-foreground/5',
                )}
                onClick={() => setPage(item.id)}
              >
                <Icon className="size-3.5" />
                {item.label}
              </button>
            )
          })}
        </div>
      </div>

      <div role="tabpanel" className="min-h-0 flex-1 overflow-y-auto p-3">
          {loading && <p className="text-xs text-muted-foreground">正在读取…</p>}
          {!loading && page === 'plan' && (
            <PlanPage
              contextDir={contextDir}
              plans={plans}
              selectedPlan={selectedPlan}
              planBody={planBody}
              onSelect={(fileName) => {
                setSelectedPlan(fileName)
                setPlanBody(null)
                if (!contextDir) return
                const request = ++planRequest.current
                void readPlanBody(contextDir, fileName).then((body) => {
                  if (planRequest.current !== request) return
                  setPlanBody(body)
                }).catch(() => {
                  if (planRequest.current !== request) return
                  setPlanBody('计划暂时读不出来。')
                })
              }}
            />
          )}
          {!loading && page === 'progress' && <ProgressPage tasks={tasks} />}
          {!loading && page === 'trace' && <TracePage traces={traces} />}
      </div>
    </div>
  )
}

function PlanPage({
  contextDir,
  plans,
  selectedPlan,
  planBody,
  onSelect,
}: {
  contextDir: string | null
  plans: SessionPlanDocument[]
  selectedPlan: string | null
  planBody: string | null
  onSelect: (fileName: string) => void
}): React.ReactElement {
  if (!contextDir) return <p className="text-xs text-muted-foreground">会话目录还没准备好。</p>
  if (plans.length === 0) return <p className="text-xs text-muted-foreground">还没有计划文档。</p>
  return (
    <div className="space-y-2">
      {plans.map((plan) => (
        <button
          key={plan.fileName}
          type="button"
          className="block w-full rounded-md px-2 py-1.5 text-left hover:bg-foreground/5"
          onClick={() => onSelect(plan.fileName)}
        >
          <span className="block text-sm text-foreground">{plan.title}</span>
          <span className="block truncate text-xs text-muted-foreground">{plan.fileName}</span>
        </button>
      ))}
      {selectedPlan && (
        <pre className="whitespace-pre-wrap rounded-md bg-foreground/5 p-2 text-xs text-foreground">
          {planBody ?? '正在读取计划…'}
        </pre>
      )}
    </div>
  )
}

function ProgressPage({ tasks }: { tasks: SessionWorkflowTask[] }): React.ReactElement {
  if (tasks.length === 0) {
    return <p className="text-sm text-muted-foreground">{sessionTaskEmptyText()}</p>
  }
  return (
    <ol className="space-y-2">
      {tasks.map((task) => (
        <li key={task.id} className="rounded-md px-2 py-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-sm text-foreground">{task.subject || `任务 #${task.id}`}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{STATUS_LABEL[task.status]}</span>
          </div>
          {task.activeForm && task.status === 'in_progress' && (
            <p className="mt-0.5 text-xs text-muted-foreground">{task.activeForm}</p>
          )}
        </li>
      ))}
    </ol>
  )
}

function TracePage({ traces }: { traces: SessionToolTraceEntry[] }): React.ReactElement {
  if (traces.length === 0) return <p className="text-xs text-muted-foreground">还没有工具调用。</p>
  return (
    <ol className="space-y-1">
      {traces.map((trace) => (
        <li
          key={`${trace.toolUseId}-${trace.repeatCount}`}
          className={cn('rounded-md px-2 py-1 text-xs', trace.nested && 'ml-3')}
        >
          <span className="text-foreground">{trace.toolName}</span>
          {trace.repeatCount > 1 && <span className="ml-1 text-muted-foreground">×{trace.repeatCount}</span>}
          <span className="ml-2 text-muted-foreground">{trace.status}</span>
          {trace.detail && <p className="truncate text-muted-foreground">{trace.detail}</p>}
        </li>
      ))}
    </ol>
  )
}
