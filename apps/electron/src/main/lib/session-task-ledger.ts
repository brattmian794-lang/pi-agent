/**
 * 会话级任务账本。
 *
 * 只追加 `{contextDir}/tasks.jsonl`，与消息 JSONL、plan/ 分离。
 * 一行一条事件，禁止整文件重写当事实源。损坏行在重放时跳过。
 */

import { appendFileSync, closeSync, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export type SessionTaskStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'blocked'
  | 'cancelled'
  | 'error'
  | 'deleted'

export interface SessionTaskItem {
  id: string
  subject: string
  status: SessionTaskStatus
  description?: string
  activeForm?: string
  blocks?: string[]
}

export type SessionTaskOp = 'create' | 'update' | 'delete'

export interface SessionTaskEvent {
  v: 1
  ts: number
  sessionId: string
  op: SessionTaskOp
  task: SessionTaskItem
}

export function resolveSessionTasksPath(contextDir: string): string {
  return `${contextDir.replace(/[\\/]+$/, '')}/tasks.jsonl`
}

/**
 * 追加前把残缺尾行隔离开，避免新事件贴到半段 JSON 上，重启后整本账本无法解析。
 * 完整但缺少末尾换行的最后一行保留，只补换行。
 */
export function repairSessionTaskLedgerTail(filePath: string): void {
  if (!existsSync(filePath)) return
  const stat = statSync(filePath)
  if (!stat.isFile() || stat.size === 0) return
  const descriptor = openSync(filePath, 'r+')
  try {
    const raw = readFileSync(descriptor, 'utf-8')
    if (raw.length === 0) return
    const newline = raw.lastIndexOf('\n')
    const tail = newline === -1 ? raw : raw.slice(newline + 1)
    if (tail.length === 0) return
    const complete = isSessionTaskEventLine(tail)
    const prefix = newline === -1 ? '' : raw.slice(0, newline + 1)
    if (complete) {
      appendFileSync(descriptor, '\n', 'utf-8')
      return
    }
    appendFileSync(filePath + '.corrupt', tail.endsWith('\n') ? tail : `${tail}\n`, 'utf-8')
    const truncated = Buffer.byteLength(prefix, 'utf-8')
    ftruncateSync(descriptor, truncated)
  } finally {
    closeSync(descriptor)
  }
}

function isSessionTaskEventLine(line: string): boolean {
  try {
    return isSessionTaskEvent(JSON.parse(line))
  } catch {
    return false
  }
}

export function appendSessionTaskEvent(
  filePath: string,
  event: SessionTaskEvent,
): void {
  mkdirSync(dirname(filePath), { recursive: true })
  repairSessionTaskLedgerTail(filePath)
  const descriptor = openSync(filePath, 'a')
  try {
    writeFileSync(descriptor, `${JSON.stringify(event)}\n`, 'utf-8')
    fsyncSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}

function isSessionTaskStatus(value: unknown): value is SessionTaskStatus {
  return (
    value === 'pending' ||
    value === 'in_progress' ||
    value === 'completed' ||
    value === 'blocked' ||
    value === 'cancelled' ||
    value === 'error' ||
    value === 'deleted'
  )
}

function isSessionTaskItem(value: unknown): value is SessionTaskItem {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const task = value as Record<string, unknown>
  return typeof task.id === 'string' && task.id.length > 0
    && typeof task.subject === 'string'
    && isSessionTaskStatus(task.status)
}

function isSessionTaskEvent(value: unknown): value is SessionTaskEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const event = value as Record<string, unknown>
  return event.v === 1
    && typeof event.ts === 'number'
    && typeof event.sessionId === 'string'
    && (event.op === 'create' || event.op === 'update' || event.op === 'delete')
    && isSessionTaskItem(event.task)
}

function stripBom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
}

/** 展示读取：跳过损坏行与形状不符的行，保留其余事件。 */
export function readSessionTaskEvents(filePath: string): SessionTaskEvent[] {
  if (!existsSync(filePath)) return []
  const raw = stripBom(readFileSync(filePath, 'utf-8'))
  const events: SessionTaskEvent[] = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (isSessionTaskEvent(parsed)) events.push(parsed)
    } catch {
      // 崩溃截断或半行：跳过，不让整本账本不可读。
    }
  }
  return events
}

/**
 * 重放规则与 turn 内 Map 一致：后写覆盖，update 缺字段沿用已有快照。
 * create 是新任务，不继承同 id 上一世的说明、活动形态和依赖。
 * delete 只是 status=deleted 的追加事件，不物理删行。
 */
export function replaySessionTasks(events: readonly SessionTaskEvent[]): Map<string, SessionTaskItem> {
  const tasks = new Map<string, SessionTaskItem>()
  for (const event of events) {
    const existing = tasks.get(event.task.id)
    if (!existing || event.op === 'create') {
      tasks.set(event.task.id, { ...event.task })
      continue
    }
    tasks.set(event.task.id, {
      id: event.task.id,
      subject: event.task.subject || existing.subject,
      status: event.task.status,
      description: event.task.description ?? existing.description,
      activeForm: event.task.activeForm ?? existing.activeForm,
      blocks: event.task.blocks ?? existing.blocks,
    })
  }
  return tasks
}

export function loadSessionTasks(filePath: string): Map<string, SessionTaskItem> {
  return replaySessionTasks(readSessionTaskEvents(filePath))
}
