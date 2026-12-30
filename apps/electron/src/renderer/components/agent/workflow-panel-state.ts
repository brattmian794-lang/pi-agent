/**
 * 会话旁三页工作流面板的纯状态。
 *
 * 计划只读 plan/*.md，进度只读 tasks.jsonl 重放，轨迹只读已有 SDK 工具消息。
 * 不编辑节点，也不把子会话画成图。
 */

import type { SDKAssistantMessage, SDKMessage, SDKToolProgressMessage, SDKToolResultBlock, SDKUserMessage } from '@proma/shared'
import type { ToolActivity } from '@/atoms/agent-atoms'
import { groupActivities, isActivityGroup } from '@/atoms/agent-atoms'
import { extractToolResultText } from './task-progress'

export type SessionTaskStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'blocked'
  | 'cancelled'
  | 'error'
  | 'deleted'

export interface SessionWorkflowTask {
  id: string
  subject: string
  status: SessionTaskStatus
  description?: string
  activeForm?: string
  blocks?: string[]
}

export interface SessionPlanDocument {
  fileName: string
  title: string
  excerpt: string
}

export interface SessionToolTraceEntry {
  toolUseId: string
  toolName: string
  status: 'running' | 'completed' | 'error' | 'backgrounded'
  repeatCount: number
  detail?: string
  nested: boolean
}

const EMPTY_TASK_LIST_TEXT = '这次没有步骤清单'

export function sessionTaskEmptyText(): string {
  return EMPTY_TASK_LIST_TEXT
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTaskStatus(value: unknown): value is SessionTaskStatus {
  return value === 'pending'
    || value === 'in_progress'
    || value === 'completed'
    || value === 'blocked'
    || value === 'cancelled'
    || value === 'error'
    || value === 'deleted'
}

function isTask(value: unknown): value is SessionWorkflowTask {
  if (!isRecord(value)) return false
  return typeof value.id === 'string' && value.id.length > 0
    && typeof value.subject === 'string'
    && isTaskStatus(value.status)
}

/** 重放与主进程账本一致：create 整对象替换，update 缺字段沿用，损坏行跳过，deleted 不展示。 */
export function replaySessionWorkflowTasks(raw: string): SessionWorkflowTask[] {
  const tasks = new Map<string, SessionWorkflowTask>()
  const source = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  for (const line of source.split('\n')) {
    if (!line.trim()) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(parsed) || parsed.v !== 1 || typeof parsed.ts !== 'number' || typeof parsed.sessionId !== 'string') continue
    if (parsed.op !== 'create' && parsed.op !== 'update' && parsed.op !== 'delete') continue
    if (!isTask(parsed.task)) continue
    const incoming = parsed.task
    const existing = tasks.get(incoming.id)
    if (!existing || parsed.op === 'create') {
      tasks.set(incoming.id, { ...incoming })
      continue
    }
    tasks.set(incoming.id, {
      id: incoming.id,
      subject: incoming.subject || existing.subject,
      status: incoming.status,
      description: incoming.description ?? existing.description,
      activeForm: incoming.activeForm ?? existing.activeForm,
      blocks: incoming.blocks ?? existing.blocks,
    })
  }
  return Array.from(tasks.values()).filter((task) => task.status !== 'deleted')
}

function planTitle(fileName: string, markdown: string): string {
  const heading = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim()
  return heading || fileName.replace(/\.md$/i, '')
}

function planExcerpt(markdown: string): string {
  const body = markdown
    .replace(/^#\s+.+$/m, '')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith('#'))
  return (body ?? '').slice(0, 160)
}

/** 只接受 plan 目录下一层的真实 Markdown 文件名，拒绝路径穿越。 */
export function sessionPlanDocuments(
  entries: ReadonlyArray<{ name: string; isMarkdown: boolean }>,
  readMarkdown: (fileName: string) => string,
): SessionPlanDocument[] {
  return entries
    .filter((entry) => entry.isMarkdown && /^[^\\/]+\.md$/i.test(entry.name))
    .map((entry) => {
      const markdown = readMarkdown(entry.name)
      return {
        fileName: entry.name,
        title: planTitle(entry.name, markdown),
        excerpt: planExcerpt(markdown),
      }
    })
}

function activityStatus(activity: ToolActivity): SessionToolTraceEntry['status'] {
  if (activity.isBackground) return 'backgrounded'
  if (!activity.done) return 'running'
  return activity.isError ? 'error' : 'completed'
}

function activityDetail(activity: ToolActivity): string | undefined {
  const command = activity.input.command
  const filePath = activity.input.file_path ?? activity.input.path
  const query = activity.input.query ?? activity.input.pattern
  const value = typeof command === 'string'
    ? command
    : typeof filePath === 'string'
      ? filePath
      : typeof query === 'string'
        ? query
        : undefined
  return value?.replace(/\s+/g, ' ').trim().slice(0, 120) || undefined
}

function signature(activity: ToolActivity): string {
  return `${activity.toolName}\u0000${activityDetail(activity) ?? ''}\u0000${activityStatus(activity)}`
}

/** 相邻、同名、同参数、同状态的调用折叠成一条，次数累加。 */
export function foldRepeatedToolActivities(activities: readonly ToolActivity[]): SessionToolTraceEntry[] {
  const grouped = groupActivities([...activities])
  const flat: Array<{ activity: ToolActivity; nested: boolean }> = []
  for (const item of grouped) {
    if (isActivityGroup(item)) {
      flat.push({ activity: item.parent, nested: false })
      for (const child of item.children) flat.push({ activity: child, nested: true })
    } else {
      flat.push({ activity: item, nested: false })
    }
  }

  const folded: SessionToolTraceEntry[] = []
  for (const item of flat) {
    const previous = folded[folded.length - 1]
    const key = signature(item.activity)
    if (previous && `${previous.toolName}\u0000${previous.detail ?? ''}\u0000${previous.status}` === key && previous.nested === item.nested) {
      previous.repeatCount += 1
      continue
    }
    folded.push({
      toolUseId: item.activity.toolUseId,
      toolName: item.activity.toolName,
      status: activityStatus(item.activity),
      repeatCount: 1,
      detail: activityDetail(item.activity),
      nested: item.nested,
    })
  }
  return folded
}

function isAssistantMessage(message: SDKMessage): message is SDKAssistantMessage {
  return message.type === 'assistant' && isRecord(message.message) && Array.isArray(message.message.content)
}

function isToolProgressMessage(message: SDKMessage): message is SDKToolProgressMessage {
  return message.type === 'tool_progress'
    && typeof message.tool_use_id === 'string'
    && typeof message.tool_name === 'string'
}

function isUserMessage(message: SDKMessage): message is SDKUserMessage {
  return message.type === 'user'
}

function isToolResultBlock(block: unknown): block is SDKToolResultBlock {
  return isRecord(block) && block.type === 'tool_result' && typeof block.tool_use_id === 'string'
}

/** 从持久化与实时 SDK 消息重建工具活动，供轨迹页复用现有折叠。 */
export function toolActivitiesFromMessages(messages: readonly SDKMessage[]): ToolActivity[] {
  const activities = new Map<string, ToolActivity>()
  const order: string[] = []
  for (const message of messages) {
    if (isAssistantMessage(message)) {
      for (const block of message.message.content) {
        if (block.type !== 'tool_use') continue
        const id = typeof block.id === 'string' ? block.id : ''
        const name = typeof block.name === 'string' ? block.name : ''
        if (!id || !name) continue
        if (!activities.has(id)) order.push(id)
        activities.set(id, {
          toolUseId: id,
          toolName: name,
          input: isRecord(block.input) ? block.input : {},
          done: false,
          parentToolUseId: message.parent_tool_use_id ?? undefined,
        })
      }
    }
    if (isToolProgressMessage(message)) {
      const existing = activities.get(message.tool_use_id)
      if (!existing) {
        order.push(message.tool_use_id)
        activities.set(message.tool_use_id, {
          toolUseId: message.tool_use_id,
          toolName: message.tool_name,
          input: {},
          done: false,
          parentToolUseId: message.parent_tool_use_id ?? undefined,
          elapsedSeconds: message.elapsed_time_seconds,
        })
      } else if (typeof message.elapsed_time_seconds === 'number') {
        existing.elapsedSeconds = message.elapsed_time_seconds
      }
    }
    if (isUserMessage(message) && Array.isArray(message.message?.content)) {
      for (const block of message.message.content) {
        if (!isToolResultBlock(block)) continue
        const existing = activities.get(block.tool_use_id)
        if (!existing) continue
        existing.done = true
        existing.isError = block.is_error === true
        existing.result = extractToolResultText(block.content) ?? extractToolResultText(message.tool_use_result)
      }
    }
  }
  return order
    .map((id) => activities.get(id))
    .filter((activity): activity is ToolActivity => activity != null)
}
