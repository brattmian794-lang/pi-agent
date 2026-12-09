import type {
  CompactionBoundary,
  TranscriptSource,
  TranscriptToolCall,
  TranscriptTurn,
  TurnRole,
} from './transcript'
import { collectCompactionBoundaries } from './transcript'

export interface RenderMarkdownOptions {
  /** 文档标题用的会话 id。 */
  sessionId?: string
  /** 是否输出顶部标题与说明（默认 true）。截取片段时可设 false。 */
  header?: boolean
  /** 原始 SDK 来源信息：写入头部，便于把导出内容与原始 JSONL 交叉核验。 */
  source?: TranscriptSource
}

const HEADING: Record<TurnRole, string> = {
  user: '## 用户',
  assistant: '## 助手',
  system: '## 系统',
}

/** 头部最多逐条列出的压缩边界数量；超出只给总数，避免头部淹没正文。 */
const MAX_BOUNDARY_LINES = 20

/** 时间戳渲染：缺失时明确标注不可用，绝不用当前时间或相邻消息时间顶替。 */
function formatTime(at: number | undefined): string {
  return at === undefined ? '时间不可用' : new Date(at).toISOString()
}

/** 工具耗时渲染：区分 SDK 上报（精确）与按 ID 配对落盘时间戳（估算）。 */
function formatToolDuration(call: TranscriptToolCall): string {
  if (call.status === 'unreturned') return '耗时不可用（未回传 tool_result）'
  if (call.durationMs === undefined) return '耗时不可用（配对消息缺少时间戳）'
  const source = call.source === 'sdk-reported' ? 'SDK 上报' : '估算：按 ID 配对落盘时间戳'
  return `耗时 ${call.durationMs}ms（${source}）`
}

function renderToolLine(call: TranscriptToolCall): string {
  return `> [工具: ${call.summary}] · id=${call.id} · ${formatToolDuration(call)}`
}

/** 原始 SDK 来源与对位锚点。 */
function renderProvenance(source: TranscriptSource | undefined): string[] {
  if (!source) return []
  const lines: string[] = []
  const parts: string[] = []
  if (source.filePath) parts.push(`文件 ${source.filePath}`)
  if (source.messageCount !== undefined) parts.push(`原始消息 ${source.messageCount} 条`)
  if (source.timestampedMessageCount !== undefined) {
    parts.push(`其中带 _createdAt ${source.timestampedMessageCount} 条`)
  }
  if (source.inheritedMessageCount) parts.push(`fork 继承 ${source.inheritedMessageCount} 条`)
  if (parts.length > 0) lines.push(`> 原始 SDK 来源: ${parts.join('；')}`)
  const anchors: string[] = []
  if (source.firstMessageUuid) anchors.push(`首条 uuid=${source.firstMessageUuid}`)
  if (source.lastMessageUuid) anchors.push(`末条 uuid=${source.lastMessageUuid}`)
  if (anchors.length > 0) lines.push(`> 对位锚点: ${anchors.join('，')}`)
  return lines
}

/** 压缩边界汇总：把导出里出现的压缩边界与原始 JSONL 的压缩状态消息数量对齐。 */
function renderBoundarySummary(source: TranscriptSource | undefined, turns: TranscriptTurn[]): string[] {
  const boundaries = collectCompactionBoundaries(turns)
  if (boundaries.length === 0) return ['> 压缩边界: 无']
  const raw = source?.compactionMessageCount !== undefined
    ? `（原始 JSONL 命中 ${source.compactionMessageCount} 条压缩状态消息）`
    : ''
  const lines: string[] = [`> 压缩边界: ${boundaries.length} 处${raw}`]
  for (const boundary of boundaries.slice(0, MAX_BOUNDARY_LINES)) {
    const extra: string[] = []
    if (boundary.subtype) extra.push(`subtype=${boundary.subtype}`)
    if (boundary.estimatedTokensAfter !== undefined) {
      extra.push(`压缩后约 ${boundary.estimatedTokensAfter} tokens`)
    }
    if (boundary.error) extra.push(`失败原因=${boundary.error}`)
    const tail = extra.length > 0 ? ` · ${extra.join(' · ')}` : ''
    lines.push(`>   - turn#${boundary.turnIndex} · ${boundary.status} · ${formatTime(boundary.at)}${tail}`)
  }
  if (boundaries.length > MAX_BOUNDARY_LINES) {
    lines.push(`>   - …另有 ${boundaries.length - MAX_BOUNDARY_LINES} 处未逐条列出`)
  }
  return lines
}

function renderCompactionLine(boundary: CompactionBoundary): string {
  const parts = [`压缩边界: ${boundary.status}`, formatTime(boundary.at)]
  if (boundary.subtype) parts.push(`subtype=${boundary.subtype}`)
  if (boundary.estimatedTokensAfter !== undefined) {
    parts.push(`压缩后约 ${boundary.estimatedTokensAfter} tokens`)
  }
  if (boundary.error) parts.push(`失败原因=${boundary.error}`)
  return `> [${parts.join(' · ')}]`
}

/**
 * 把 TranscriptTurn[] 渲染为干净 Markdown 对话。
 *
 * 每个 turn 独立成段并带上原始落盘时间戳（缺失时标注「时间不可用」）；
 * 工具调用以 `> [工具: …] · id=… · 耗时 …` 引用行呈现，耗时来源与估算标记都显式写出。
 */
export function renderTranscriptMarkdown(turns: TranscriptTurn[], opts: RenderMarkdownOptions = {}): string {
  const { sessionId, header = true, source } = opts
  const lines: string[] = []

  if (header) {
    lines.push(`# Session: ${sessionId ?? ''}`.trimEnd(), '')
    lines.push('> 自动清洗自会话 JSONL，流式快照与工具回包已过滤；时间戳直接取自原始 _createdAt，清洗与压缩都不改写。', '')
    for (const line of renderProvenance(source)) lines.push(line)
    for (const line of renderBoundarySummary(source, turns)) lines.push(line)
    lines.push('> 工具耗时由 tool_use.id ↔ tool_result.tool_use_id 配对计算，不按相邻消息间隔推断；非 SDK 上报的耗时一律标注为估算。', '')
  }

  for (const t of turns) {
    lines.push(`${HEADING[t.role]} · ${formatTime(t.createdAt)}`, '')
    if (t.text) {
      lines.push(t.text, '')
    }
    const toolCalls = t.toolCalls ?? []
    if (toolCalls.length > 0) {
      for (const call of toolCalls) lines.push(renderToolLine(call), '')
    } else {
      for (const tool of t.toolSummaries) {
        lines.push(`> [工具: ${tool}]`, '')
      }
    }
    if (t.compaction) lines.push(renderCompactionLine(t.compaction), '')
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}
