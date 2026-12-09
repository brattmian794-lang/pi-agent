/**
 * 转录层 — 把 MessageGroup[] 规整为带稳定下标的扁平 TranscriptTurn[]，
 * 供 CLI 的 outline / search / select / export 复用。
 *
 * 关键：groupIntoTurns 会把同一回合的多行流式快照都保留在 assistantMessages 中
 * （每行共享同一 message.id，是逐步增长的完整快照）。本层按 message.id 取最后一条
 * （最完整）快照来消除「拼接单字 / 重复段落」，这是会话「快照去重」的落地实现。
 */
import type {
  SDKAssistantMessage,
  SDKContentBlock,
  SDKMessage,
  SDKSystemMessage,
  SDKToolUseBlock,
} from '@proma/shared'
import { getSDKCompactStatus } from '@proma/shared'
import {
  type MessageGroup,
  type ToolDurationSource,
  extractUserText,
  getGroupPreview,
  getMessageCreatedAt,
  pairToolCalls,
  stripScheduledRunMarker,
} from './group'
import { estimateTokens } from './tokens'

export type TurnRole = 'user' | 'assistant' | 'system'

/** 时间戳保真度：available = 直接取自原始 JSONL 的 _createdAt；unavailable = 原始数据没有该字段。 */
export type TimestampQuality = 'available' | 'unavailable'

/** 压缩边界状态（与 SDK 压缩状态消息一一对应）。 */
export type CompactionStatus = 'compacting' | 'success' | 'failed' | 'noop'

/**
 * 压缩边界：导出里显式记录「压缩发生在这里、结果如何、时间是多少」，
 * 让导出内容可以与原始 JSONL 的压缩状态消息逐条交叉核验。
 */
export interface CompactionBoundary {
  status: CompactionStatus
  subtype?: string
  /** 压缩状态消息的落盘时间戳（_createdAt），缺失时为 undefined。 */
  at?: number
  /** at 的保真度：unavailable 时导出会标注「时间不可用」。 */
  atQuality: TimestampQuality
  /** 压缩后 SDK 估算的上下文 token 数。 */
  estimatedTokensAfter?: number
  /** 压缩失败原因（status=failed 时）。 */
  error?: string
}

/**
 * 一次工具调用的导出明细。
 *
 * 耗时只能来自「同一个 tool_use.id 的两端时间戳」或「SDK 上报的耗时」，
 * 不按相邻消息间隔推断，避免把用户等待/压缩/排队算成工具耗时。
 */
export interface TranscriptToolCall {
  /** tool_use 块的原始 id，与 tool_result.tool_use_id 配对。 */
  id: string
  name: string
  /** 单行摘要（name key=value …）。 */
  summary: string
  /** tool_use 所在消息的落盘时间戳。 */
  startedAt?: number
  /** 配对到的 tool_result 所在消息的落盘时间戳。 */
  endedAt?: number
  /** 有效耗时：优先 SDK 上报值，否则 endedAt − startedAt。 */
  durationMs?: number
  /** 耗时来源；sdk-reported 为精确值，persisted-pair 为估算。 */
  source: ToolDurationSource
  /** 是否为估算值（source=persisted-pair）。 */
  estimated: boolean
  /** paired = 已回传结果；unreturned = 没有配对到 tool_result。 */
  status: 'paired' | 'unreturned'
}

/** 原始 SDK 来源信息：写进导出头部，便于与原始 JSONL 交叉核验。 */
export interface TranscriptSource {
  /** 原始 JSONL 绝对路径。 */
  filePath?: string
  /** 原始消息总条数（清洗前）。 */
  messageCount?: number
  /** 其中带 _createdAt 的条数（= 时间戳保真的直接证据）。 */
  timestampedMessageCount?: number
  /** 其中带 fork 继承标记的条数。 */
  inheritedMessageCount?: number
  /** 原始 JSONL 中压缩状态消息条数。 */
  compactionMessageCount?: number
  /** 首末消息 uuid，用作与原始文件对位的锚点。 */
  firstMessageUuid?: string
  lastMessageUuid?: string
}

export interface TranscriptTurn {
  /** 稳定下标：在 groupIntoTurns 输出中的 0 基位置。outline/search/export 共享。 */
  index: number
  role: TurnRole
  model?: string
  /** 原始落盘时间戳（直接取自 JSONL 的 _createdAt，清洗与压缩都不改写）。 */
  createdAt?: number
  /** createdAt 的保真度；unavailable 表示原始数据就没有时间戳。 */
  createdAtQuality: TimestampQuality
  /** 可见正文（thinking 与 tool_result 已丢弃；assistant 多快照已去重）。 */
  text: string
  /** assistant 回合的工具调用摘要，已折叠连续重复为 "name args ×N"。 */
  toolSummaries: string[]
  /** 工具调用明细（按 tool_use.id ↔ tool_result.tool_use_id 配对）。 */
  toolCalls?: TranscriptToolCall[]
  /** 压缩边界（仅 system 轮存在）。 */
  compaction?: CompactionBoundary
  /** 单行预览（<=200 字）。 */
  preview: string
  /** 近似 token 数（正文 + 工具摘要）。 */
  tokens: number
}

function timestampQuality(createdAt: number | undefined): TimestampQuality {
  return createdAt === undefined ? 'unavailable' : 'available'
}

/** 把工具 input 压缩成可读单行摘要：name key=value …（空值跳过，超 80 字符截断）。 */
export function summarizeToolInput(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return name
  const parts: string[] = []
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (v === null || v === undefined || v === '' ) continue
    if (Array.isArray(v) && v.length === 0) continue
    if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0) continue
    let sv = typeof v === 'string' ? v : JSON.stringify(v)
    sv = sv.replace(/\s+/g, ' ')
    if (sv.length > 80) sv = sv.slice(0, 77) + '...'
    parts.push(`${k}=${sv}`)
  }
  return parts.length ? `${name} ${parts.join(' ')}` : name
}

/** 折叠连续相同的工具摘要为一条，末尾加 ×N。 */
export function collapseToolSummaries(summaries: string[]): string[] {
  const out: string[] = []
  let i = 0
  while (i < summaries.length) {
    let j = i + 1
    while (j < summaries.length && summaries[j] === summaries[i]) j++
    const count = j - i
    out.push(count === 1 ? summaries[i]! : `${summaries[i]} ×${count}`)
    i = j
  }
  return out
}

/** 按 message.id 取每个逻辑消息的最后一条（最完整）快照，保留首次出现顺序。 */
function dedupSnapshotsByMessageId(messages: SDKAssistantMessage[]): SDKAssistantMessage[] {
  const lastById = new Map<string, SDKAssistantMessage>()
  const order: string[] = []
  let anon = 0
  for (const m of messages) {
    // message.id 在真实 JSONL 中存在（同一回合的多行快照共享它），但 SDK 类型未建模 → 安全读取。
    const id = (m.message as unknown as { id?: string } | undefined)?.id ?? `__anon_${anon++}`
    if (!lastById.has(id)) order.push(id)
    lastById.set(id, m)
  }
  return order.map((id) => lastById.get(id)!)
}

/** 从去重后的 assistant 消息中抽取正文与工具摘要（thinking / tool_result 丢弃）。 */
function buildAssistantContent(messages: SDKAssistantMessage[]): { text: string; toolSummaries: string[] } {
  const texts: string[] = []
  const rawToolSummaries: string[] = []
  for (const m of dedupSnapshotsByMessageId(messages)) {
    const blocks = m.message?.content
    if (!Array.isArray(blocks)) continue
    for (const block of blocks as SDKContentBlock[]) {
      if (block.type === 'text' && 'text' in block) {
        const t = (block as { text: string }).text.trim()
        if (t) texts.push(t)
      } else if (block.type === 'tool_use') {
        const tu = block as SDKToolUseBlock
        rawToolSummaries.push(summarizeToolInput(tu.name ?? 'tool', tu.input))
      }
      // thinking / 其他块：丢弃
    }
  }
  return { text: texts.join('\n\n'), toolSummaries: collapseToolSummaries(rawToolSummaries) }
}

/** 读取一条 system 消息表达的压缩边界；不是压缩状态消息时返回 undefined。 */
function readCompactionBoundary(
  message: SDKSystemMessage,
  at: number | undefined,
): CompactionBoundary | undefined {
  const status = getSDKCompactStatus(message)
  if (!status) return undefined
  return {
    status,
    ...(message.subtype ? { subtype: message.subtype } : {}),
    ...(at !== undefined ? { at } : {}),
    atQuality: timestampQuality(at),
    ...(typeof message.compactionEstimatedTokensAfter === 'number'
      ? { estimatedTokensAfter: message.compactionEstimatedTokensAfter }
      : {}),
    ...(message.compact_error ? { error: message.compact_error } : {}),
  }
}

/**
 * 抽取一个 assistant 回合的工具调用明细。
 *
 * 配对键是 tool_use.id ↔ tool_result.tool_use_id；摘要仍用去重后快照里的 input，
 * 保证导出里的工具行既有可读摘要、也有可核验的 id 与耗时来源。
 */
function buildToolCalls(group: { assistantMessages: SDKAssistantMessage[]; turnMessages: SDKMessage[] }): TranscriptToolCall[] {
  const meta = new Map<string, { name: string; summary: string }>()
  for (const message of dedupSnapshotsByMessageId(group.assistantMessages)) {
    const blocks = message.message?.content
    if (!Array.isArray(blocks)) continue
    for (const block of blocks as SDKContentBlock[]) {
      if (block.type !== 'tool_use') continue
      const toolUse = block as SDKToolUseBlock
      if (!toolUse.id) continue
      const name = toolUse.name ?? 'tool'
      meta.set(toolUse.id, { name, summary: summarizeToolInput(name, toolUse.input) })
    }
  }

  const { pairs, unreturned } = pairToolCalls(group.turnMessages)
  const calls: TranscriptToolCall[] = pairs.map((pair) => {
    const info = meta.get(pair.toolUseId)
    const durationMs = pair.sdkElapsedMs ?? pair.durationMs
    return {
      id: pair.toolUseId,
      name: info?.name ?? pair.name,
      summary: info?.summary ?? pair.name,
      ...(pair.startedAt !== undefined ? { startedAt: pair.startedAt } : {}),
      ...(pair.endedAt !== undefined ? { endedAt: pair.endedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      source: pair.durationSource,
      estimated: pair.durationSource === 'persisted-pair',
      status: 'paired' as const,
    }
  })
  for (const item of unreturned) {
    const info = meta.get(item.toolUseId)
    calls.push({
      id: item.toolUseId,
      name: info?.name ?? item.name,
      summary: info?.summary ?? item.name,
      ...(item.startedAt !== undefined ? { startedAt: item.startedAt } : {}),
      source: 'unavailable',
      estimated: false,
      status: 'unreturned' as const,
    })
  }
  return calls
}

/** 汇总所有 turn 上的压缩边界（带 turn 下标，便于和原始 JSONL 对位）。 */
export interface CompactionBoundaryEntry extends CompactionBoundary {
  /** 该压缩边界所在 turn 的下标（与 TranscriptTurn.index 一致）。 */
  turnIndex: number
}

export function collectCompactionBoundaries(turns: TranscriptTurn[]): CompactionBoundaryEntry[] {
  const out: CompactionBoundaryEntry[] = []
  for (const turn of turns) {
    if (!turn.compaction) continue
    out.push({ ...turn.compaction, turnIndex: turn.index })
  }
  return out
}

/**
 * 汇总原始消息的来源信息，供导出头部与原始 JSONL 交叉核验。
 *
 * 直接统计落盘字段（不改写）：_createdAt 覆盖条数、fork 继承条数、压缩状态消息条数、
 * 首末 uuid。有了这些数字，「导出的时间戳是否被清洗/压缩改写」可以被机械核对。
 */
export function summarizeTranscriptSource(
  messages: SDKMessage[],
  opts: { filePath?: string } = {},
): TranscriptSource {
  let timestampedMessageCount = 0
  let inheritedMessageCount = 0
  let compactionMessageCount = 0
  let firstMessageUuid: string | undefined
  let lastMessageUuid: string | undefined

  for (const message of messages) {
    const record = message as unknown as Record<string, unknown>
    if (typeof record._createdAt === 'number') timestampedMessageCount += 1
    if (typeof record._inheritedFromSessionId === 'string') inheritedMessageCount += 1
    if (message.type === 'system' && getSDKCompactStatus(message as SDKSystemMessage)) {
      compactionMessageCount += 1
    }
    const uuid = record.uuid
    if (typeof uuid === 'string' && uuid) {
      firstMessageUuid ??= uuid
      lastMessageUuid = uuid
    }
  }

  return {
    ...(opts.filePath ? { filePath: opts.filePath } : {}),
    messageCount: messages.length,
    timestampedMessageCount,
    inheritedMessageCount,
    compactionMessageCount,
    ...(firstMessageUuid ? { firstMessageUuid } : {}),
    ...(lastMessageUuid ? { lastMessageUuid } : {}),
  }
}

/**
 * MessageGroup[] → TranscriptTurn[]（稳定下标）。
 */
export function toTranscript(groups: MessageGroup[]): TranscriptTurn[] {
  return groups.map((group, index) => {
    if (group.type === 'user') {
      const text = stripScheduledRunMarker(extractUserText(group.message) ?? '')
        .replace(/<attached_files>[\s\S]*?<\/attached_files>\n*/g, '')
        .replace(/<quoted_file[^>]*>[\s\S]*?<\/quoted_file>\n*/g, '')
        .replace(/<quoted_context[^>]*>[\s\S]*?<\/quoted_context>\n*/g, '')
        .trim()
      const createdAt = getMessageCreatedAt(group.message)
      return {
        index,
        role: 'user' as const,
        createdAt,
        createdAtQuality: timestampQuality(createdAt),
        text,
        toolSummaries: [],
        preview: getGroupPreview(group),
        tokens: estimateTokens(text),
      }
    }
    if (group.type === 'system') {
      const preview = getGroupPreview(group)
      const createdAt = getMessageCreatedAt(group.message) ?? getMessageCreatedAt(group.identityMessage)
      const compaction = readCompactionBoundary(group.message, createdAt)
      return {
        index,
        role: 'system' as const,
        createdAt,
        createdAtQuality: timestampQuality(createdAt),
        text: preview,
        toolSummaries: [],
        ...(compaction ? { compaction } : {}),
        preview,
        tokens: estimateTokens(preview),
      }
    }
    const { text, toolSummaries } = buildAssistantContent(group.assistantMessages)
    return {
      index,
      role: 'assistant' as const,
      model: group.model,
      createdAt: group.createdAt,
      createdAtQuality: timestampQuality(group.createdAt),
      text,
      toolSummaries,
      toolCalls: buildToolCalls(group),
      preview: getGroupPreview(group),
      tokens: estimateTokens(text + ' ' + toolSummaries.join(' ')),
    }
  })
}
