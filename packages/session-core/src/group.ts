/**
 * Turn 分组 — 将流式产生的 SDKMessage 列表(含同一回合的多行快照碎片)
 * 合并为可渲染/可导出的 Turn 分组。
 *
 * 这是 Proma 会话「快照去重」的唯一真源：Electron 渲染层、proma CLI 以及
 * 未来的 query 型接口都复用本模块，避免各处重抄一份会随存储格式漂移的解析器。
 *
 * 逻辑逐字迁移自 apps/electron 渲染层 SDKMessageRenderer.tsx，保持行为一致。
 */
import {
  getSDKCompactStatus,
  isPersistableSDKSystemMessage,
  type SDKMessage,
  type SDKAssistantMessage,
  type SDKContentBlock,
  type SDKResultMessage,
  type SDKToolProgressMessage,
  type SDKToolResultBlock,
  type SDKToolUseBlock,
  type SDKUserContentBlock,
  type SDKUserMessage,
  type SDKSystemMessage,
} from '@proma/shared'
import { normalizeThinkTagsInContentBlocks } from './thinking-tags'

// ===== 辅助：从 SDKMessage 提取元数据 =====

export interface MessageMeta {
  createdAt?: number
}

export function extractMeta(message: SDKMessage): MessageMeta {
  const msg = message as Record<string, unknown>
  return {
    createdAt: typeof msg._createdAt === 'number' ? msg._createdAt : undefined,
  }
}

// ===== 辅助：从 user 消息中提取纯文本内容 =====

export function extractUserText(message: SDKUserMessage): string | null {
  const content = message.message?.content
  if (!Array.isArray(content)) return null

  const texts: string[] = []
  for (const block of content) {
    if (block.type === 'text' && 'text' in block) {
      texts.push((block as { text: string }).text)
    }
  }

  return texts.length > 0 ? texts.join('\n') : null
}

// ===== 辅助：判断 user 消息是否为真正的人类用户输入（非工具结果/子代理提示） =====

export function isUserInputMessage(message: SDKUserMessage): boolean {
  if (message.parent_tool_use_id) return false
  // SDK 合成消息（如 Skill 展开 prompt）不是用户输入
  if (message.isSynthetic) return false
  // 包含 tool_result 块的消息是工具结果，不是用户输入
  const content = message.message?.content
  if (Array.isArray(content) && content.some((b) => b.type === 'tool_result')) return false
  return extractUserText(message) !== null
}

// ===== Turn 分组类型 =====

export interface AssistantTurn {
  type: 'assistant-turn'
  /** 当前 turn 内所有 assistant 消息 */
  assistantMessages: SDKAssistantMessage[]
  /** 当前 turn 内所有消息（含 tool_result user 消息，供工具结果查找） */
  turnMessages: SDKMessage[]
  /** The human input that started this assistant turn, when one exists. */
  inputMessage?: SDKUserMessage
  /** 模型名称（取首条 assistant 消息的 model） */
  model?: string
  /** 创建时间（取首条 assistant 消息的时间） */
  createdAt?: number
  /**
   * 该 turn 由后台任务完成通知（task_notification）唤醒后开始。
   * 用于阻断与前一 turn 的合并，让自动唤醒的新输出独立成块，而不是被追加进上一轮的消息块。
   */
  startsAfterWake?: boolean
}

export type MessageGroup =
  | { type: 'user'; message: SDKUserMessage }
  | {
      type: 'system'
      /** 当前需要渲染的最新状态。 */
      message: SDKSystemMessage
      /** 首次创建该 group 的消息，用于压缩状态原位更新时保持稳定身份。 */
      identityMessage: SDKSystemMessage
    }
  | AssistantTurn

/**
 * 将 SDKMessage 列表分组为可渲染的 Turn
 *
 * 规则：
 * 1. user（真正用户输入）→ 单独的 user group
 * 2. assistant + user(tool_result) + assistant... → 合并为一个 assistant-turn
 * 3. system（压缩状态 / permission_denied）→ 独立渲染，其他归入当前 turn
 * 4. 其他类型（result, tool_progress 等）→ 归入当前 assistant-turn；被 system 状态分隔的 terminal result 回挂到刚关闭的 turn
 * 5. 后处理：合并相邻同模型的 assistant-turn（处理子代理切换模型导致的碎片化）
 */
export function groupIntoTurns(messages: SDKMessage[], sessionModelId?: string): MessageGroup[] {
  const groups: MessageGroup[] = []
  let currentTurn: AssistantTurn | null = null
  // 自动压缩会在最终 assistant 消息与 terminal result 之间插入可持久化的 system 状态。
  // system 状态会关闭当前 turn；保留该引用，才能把随后到达的 result（包含耗时/usage）
  // 仍归属到刚完成的回答，而不是让 renderer 丢失 DurationBadge 的数据来源。
  const trailingResultTarget: { turn: AssistantTurn | null } = { turn: null }
  let pendingInputMessage: SDKUserMessage | undefined
  // 收到后台任务完成通知（task_notification）后，若没有用户输入就直接出现新的 assistant 输出，
  // 说明这是自动唤醒的新一轮，应另起独立消息块，而不是续接上一轮。
  // 注意：不能用 result 做信号——正常对话每轮也以 result 结束，会误伤普通回复。
  let pendingWakeBoundary = false

  const flushTurn = (): void => {
    if (currentTurn && currentTurn.assistantMessages.length > 0) {
      groups.push(currentTurn)
      trailingResultTarget.turn = currentTurn
    }
    currentTurn = null
  }

  for (const msg of messages) {
    if (msg.type === 'user') {
      const userMsg = msg as SDKUserMessage
      if (isUserInputMessage(userMsg)) {
        // 真正的用户输入 → 结束当前 turn，开始新段落
        flushTurn()
        groups.push({ type: 'user', message: userMsg })
        pendingInputMessage = userMsg
        pendingWakeBoundary = false
        trailingResultTarget.turn = null
      } else {
        // tool_result 消息 → 归入当前 turn
        if (currentTurn) {
          currentTurn.turnMessages.push(msg)
        }
      }
    } else if (msg.type === 'assistant') {
      const aMsg = msg as SDKAssistantMessage
      // 跳过重放消息
      if (aMsg.isReplay) continue

      if (!currentTurn) {
        // 开始新 turn
        const meta = extractMeta(msg)
        currentTurn = {
          type: 'assistant-turn',
          assistantMessages: [aMsg],
          turnMessages: [msg],
          inputMessage: pendingInputMessage,
          model: aMsg._channelModelId || aMsg.message?.model || sessionModelId,
          createdAt: meta.createdAt,
          // 紧跟在后台任务唤醒之后的新 turn：阻断与上一轮的合并
          startsAfterWake: pendingWakeBoundary || undefined,
        }
        pendingWakeBoundary = false
      } else {
        // 继续当前 turn
        currentTurn.assistantMessages.push(aMsg)
        currentTurn.turnMessages.push(msg)
      }
    } else if (msg.type === 'system') {
      const sysMsg = msg as SDKSystemMessage
      // 仅需要独立渲染的 system 消息才中断 turn（压缩状态 / permission_denied）
      // 其他 system 消息（如 init、task_started、task_progress）归入当前 turn，不中断分组
      if (isPersistableSDKSystemMessage(sysMsg)) {
        flushTurn()
        const previousGroup = groups.at(-1)
        const compactStatus = getSDKCompactStatus(sysMsg)
        const previousCompactStatus = previousGroup?.type === 'system'
          ? getSDKCompactStatus(previousGroup.message)
          : undefined
        const startsNewCompactLifecycle = compactStatus === 'compacting'
          && previousCompactStatus !== undefined
          && previousCompactStatus !== 'compacting'
        // 同一次压缩会依次产生 compacting、status success/failed、compact_boundary。
        // 这些事件共同更新一个 group，避免界面为一个压缩生命周期渲染多条分界线。
        if (
          compactStatus
          && previousGroup?.type === 'system'
          && previousCompactStatus
          && !startsNewCompactLifecycle
        ) {
          previousGroup.message = sysMsg
        } else {
          groups.push({ type: 'system', message: sysMsg, identityMessage: sysMsg })
        }
      } else if (sysMsg.subtype === 'task_notification') {
        // 后台任务完成通知：仅在没有进行中的 turn 时标记唤醒边界（真正的唤醒场景）。
        // 若当前有 turn 正在进行，归入当前 turn 不截断。
        if (currentTurn) {
          currentTurn.turnMessages.push(msg)
        } else {
          pendingWakeBoundary = true
          pendingInputMessage = undefined
        }
      } else if (currentTurn) {
        currentTurn.turnMessages.push(msg)
      }
    } else {
      // result, tool_progress 等 → 归入当前 turn
      // prompt_suggestion 不属于对话转录，不入 turn，避免被当作文本附加到助手消息末尾
      if ((msg as { type: string }).type === 'prompt_suggestion') {
        continue
      }
      if (currentTurn) {
        currentTurn.turnMessages.push(msg)
      } else if (msg.type === 'result' && trailingResultTarget.turn) {
        trailingResultTarget.turn.turnMessages.push(msg)
      }
      if (msg.type === 'result') trailingResultTarget.turn = null
    }
  }

  flushTurn()
  return mergeAdjacentSameModelTurns(groups)
}

/**
 * 后处理：合并相邻同模型的 assistant-turn
 *
 * 当子代理（如 haiku）执行多个工具调用时，中间的 user(tool_result) 消息
 * 可能导致 turn 被拆分为多个碎片。此函数将同模型的相邻 assistant-turn 合并，
 * 同时吸收它们之间的非用户输入 group（如被误判为用户输入的子代理内部消息）。
 */
function mergeAdjacentSameModelTurns(groups: MessageGroup[]): MessageGroup[] {
  if (groups.length <= 1) return groups

  const result: MessageGroup[] = []

  for (const group of groups) {
    if (group.type !== 'assistant-turn') {
      result.push(group)
      continue
    }

    // 后台任务唤醒后开始的 turn：独立成块，不向前合并。
    if (group.startsAfterWake) {
      result.push(group)
      continue
    }

    // 向前查找可合并的同模型 assistant-turn（跳过非 user-input 的中间 group）
    let mergeTargetIdx = -1
    for (let i = result.length - 1; i >= 0; i--) {
      const prev = result[i]!
      if (prev.type === 'user') break // 真正的用户输入阻断合并
      if (prev.type === 'system' && isPersistableSDKSystemMessage(prev.message as SDKSystemMessage)) break
      if (prev.type === 'assistant-turn') {
        if (prev.model === group.model) {
          mergeTargetIdx = i
        }
        break // 遇到第一个 assistant-turn 就停止（不跨越不同模型的 turn）
      }
      // system 或其他 group：继续向前查找
    }

    if (mergeTargetIdx >= 0) {
      const target = result[mergeTargetIdx] as AssistantTurn
      target.assistantMessages.push(...group.assistantMessages)
      target.turnMessages.push(...group.turnMessages)
      target.inputMessage ??= group.inputMessage
    } else {
      result.push(group)
    }
  }

  return result
}

// ===== 预览/摘要 =====

const SCHEDULED_RUN_MARKER = '<!--PROMA_SCHEDULED_RUN-->'

export function stripScheduledRunMarker(text: string): string {
  return text.replaceAll(SCHEDULED_RUN_MARKER, '').trim()
}

/**
 * 从 MessageGroup 中提取纯文本预览，供迷你地图 / outline 使用
 */
export function getGroupPreview(group: MessageGroup): string {
  if (group.type === 'user') {
    return stripScheduledRunMarker(extractUserText(group.message) ?? '')
      .replace(/<attached_files>[\s\S]*?<\/attached_files>\n*/, '')
      .replace(/<quoted_file[^>]*>[\s\S]*?<\/quoted_file>\n*/g, '')
      .replace(/<quoted_context[^>]*>[\s\S]*?<\/quoted_context>\n*/g, '')
      .slice(0, 200)
  }
  if (group.type === 'system') {
    const compactStatus = getSDKCompactStatus(group.message)
    if (compactStatus === 'success') return '上下文已压缩'
    if (compactStatus === 'compacting') return '正在压缩上下文...'
    if (compactStatus === 'failed') return '上下文压缩失败'
    if (compactStatus === 'noop') return group.message.message ?? '当前上下文无需压缩'
    if (group.message.subtype === 'permission_denied') return '权限检查已拒绝操作'
    return ''
  }
  // assistant-turn：收集所有 text 块
  const texts: string[] = []
  for (const aMsg of group.assistantMessages) {
    const rawBlocks = aMsg.message?.content
    if (!Array.isArray(rawBlocks)) continue
    for (const block of normalizeThinkTagsInContentBlocks(rawBlocks)) {
      if (block.type === 'text' && 'text' in block) {
        texts.push((block as { text: string }).text)
      }
    }
  }
  return texts.join(' ').slice(0, 200)
}

// ===== 会话耗时分口径统计（issue #43） =====
//
// 背景：单看「首末消息时间戳相减」会把用户离线数小时、跨日等待，以及
// fork 继承来的历史区间全部算进会话耗时——4.91 小时的会话里约 4.37 小时
// 其实是在等用户。口径定义：
// - 自然时长（wallClock）：末条带时间戳消息 − 首条带时间戳消息。
// - Agent 活跃时长（active）：Σ 各轮 result._durationMs。
// - 用户等待（userWait）：Σ(下一条真实用户输入时间 − 上一轮 result 时间)。
// - 模型时间（model）：无法精确计算，恒为 unavailable。
// - 工具时间（tool）：按 tool_use.id ↔ tool_result.tool_use_id 配对；
//   落盘时间戳不保证精确，因此一律标 estimated。
// - 外部确认时间（externalWait）：当前落盘数据无任何字段可区分，
//   且外部确认等待已被计入 result._durationMs，恒为 unavailable。
//
// fork 继承：带 _inheritedFromSessionId 的消息来自父会话，统计时整段跳过，
// 避免父/子会话聚合重复计数。本节为纯计算（无文件 IO、浏览器安全）。

/** 单个口径的时间值：不可用时 reason 说明原因，绝不伪造精确值。 */
export interface TimingValue {
  /** 毫秒数；不可用时为 undefined。 */
  ms?: number
  /** 是否为估算值（落盘时间戳不保证精确时为 true）。 */
  estimated: boolean
  /** 不可用原因；可用时为 undefined。 */
  unavailableReason?: string
}

export interface ToolTiming {
  /** tool_use 块自身的 id。 */
  toolUseId: string
  /** 工具名（缺失时为 'tool'）。 */
  name: string
  /** tool_use 所在 assistant 消息的时间戳（落盘值，可能失真）。 */
  startedAt?: number
  /** 对应 tool_result 所在 user 消息的时间戳（落盘值，可能失真）。 */
  endedAt?: number
  /** 有效耗时：优先 SDK 上报值，否则 endedAt − startedAt；两端都缺失时为 undefined。 */
  durationMs?: number
  /** 有效耗时来源：sdk-reported 精确；persisted-pair 由落盘时间戳按 id 配对得到。 */
  durationSource: ToolDurationSource
  /** 落盘时间戳由整轮共享的 now 覆盖，因此 persisted-pair 的耗时一律视为估算。 */
  estimated: boolean
}

export interface UnreturnedToolUse {
  toolUseId: string
  name: string
  /** 所在 assistant 消息的时间戳（若有）。 */
  startedAt?: number
}

export interface SessionTiming {
  /** 自然时长：首末带时间戳消息的间隔。 */
  wallClock: TimingValue
  /** Agent 活跃时长：Σ result._durationMs（不含继承区间）。 */
  active: TimingValue
  /** 用户等待：Σ(下一条真实用户输入 − 上一轮 result)。 */
  userWait: TimingValue
  /** 模型时间：当前落盘数据无法精确计算。 */
  model: TimingValue
  /** 工具时间：按 id 配对的估算值。 */
  tool: TimingValue
  /** 外部确认时间：当前落盘数据无法区分，恒不可用。 */
  externalWait: TimingValue
  /** 参与统计的轮次数（result 条数，不含继承）。 */
  turnCount: number
  /** 逐个工具调用的配对明细。 */
  toolTimings: ToolTiming[]
  /** 未回传的工具调用（有 tool_use 但没有对应 tool_result）。 */
  unreturnedToolUses: UnreturnedToolUse[]
  /** 最后一轮没有 result（被中断）时的未知状态说明。 */
  interruptedTail?: string
  /** fork 继承的父会话 id（任一继承消息带该标记时存在）。 */
  inheritedFromSessionId?: string
  /** 被跳过的继承消息条数（聚合去重依据）。 */
  inheritedMessageCount: number
  /** 继承区间的首末时间戳，用于在报告中标注来源区间。 */
  inheritedRange?: { from: number; to: number }
}

export interface ComputeSessionTimingOptions {
  /** 是否跳过带 fork 继承标记的消息（默认 true，用于聚合去重）。 */
  skipInherited?: boolean
}

/** 判断一条消息是否带 fork 继承标记。 */
export function isInheritedMessage(message: SDKMessage): boolean {
  const record = message as Record<string, unknown>
  return typeof record._inheritedFromSessionId === 'string'
}

/**
 * 读取消息上的 _createdAt（落盘时间戳）。
 *
 * 这是导出链路唯一的时间来源：清洗、截断、分组都只读不改写它，
 * 因此导出的时间戳与原始 JSONL 逐条一致，可与 SDK 原始记录交叉核验。
 */
export function getMessageCreatedAt(message: SDKMessage): number | undefined {
  const record = message as Record<string, unknown>
  return typeof record._createdAt === 'number' ? record._createdAt : undefined
}

/** 读取 result 消息上的 _durationMs（本轮 Agent 活跃耗时）。 */
function readDurationMs(message: SDKResultMessage): number | undefined {
  const record = message as unknown as Record<string, unknown>
  return typeof record._durationMs === 'number' ? record._durationMs : undefined
}

/**
 * 读取 tool_result 消息上的 `_toolDurationMs`：Pi ToolResultMessage.durationMs 的透传值。
 *
 * 这是运行时刻测得的精确工具耗时，优先级高于任何由时间戳相减得到的估算值（#44）。
 * 字段缺失时返回 undefined，绝不退化成 0ms。
 */
function readToolDurationMs(message: SDKMessage): number | undefined {
  const record = message as Record<string, unknown>
  const value = record._toolDurationMs
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function unavailableTiming(reason: string): TimingValue {
  return { estimated: false, unavailableReason: reason }
}

/** 收集一条 assistant 消息里的 tool_use 块。 */
function collectToolUses(message: SDKAssistantMessage): SDKToolUseBlock[] {
  const blocks = message.message?.content
  if (!Array.isArray(blocks)) return []
  const out: SDKToolUseBlock[] = []
  for (const block of blocks as SDKContentBlock[]) {
    if (block.type !== 'tool_use') continue
    const toolUse = block as SDKToolUseBlock
    if (typeof toolUse.id !== 'string' || !toolUse.id) continue
    out.push(toolUse)
  }
  if (out.length === 0) {
    // 极端截断的占位消息（agent-session-manager 的 buildMinimalMessageStub）只保留
    // 配对键；此处回退读取，避免把已回传的调用误判成「未回传」。
    for (const ref of readStubToolUseRefs(message)) {
      out.push({ type: 'tool_use', id: ref.id, name: ref.name, input: {} })
    }
  }
  return out
}

/** 收集一条 user 消息里的 tool_result 块。 */
function collectToolResults(message: SDKUserMessage): SDKToolResultBlock[] {
  const blocks = message.message?.content
  if (!Array.isArray(blocks)) return []
  const out: SDKToolResultBlock[] = []
  for (const block of blocks as SDKUserContentBlock[]) {
    if (block.type !== 'tool_result') continue
    const toolResult = block as SDKToolResultBlock
    if (typeof toolResult.tool_use_id !== 'string' || !toolResult.tool_use_id) continue
    out.push(toolResult)
  }
  if (out.length === 0) {
    for (const toolUseId of readStubToolResultIds(message)) {
      out.push({ type: 'tool_result', tool_use_id: toolUseId })
    }
  }
  return out
}

/** 读取极端截断占位消息里保留的 tool_use 配对键。 */
function readStubToolUseRefs(message: SDKAssistantMessage): { id: string; name: string }[] {
  const record = message as unknown as Record<string, unknown>
  const raw = record._toolUses
  if (!Array.isArray(raw)) return []
  const out: { id: string; name: string }[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    if (typeof entry.id !== 'string' || !entry.id) continue
    out.push({ id: entry.id, name: typeof entry.name === 'string' ? entry.name : 'tool' })
  }
  return out
}

/** 读取极端截断占位消息里保留的 tool_result 配对键。 */
function readStubToolResultIds(message: SDKUserMessage): string[] {
  const record = message as unknown as Record<string, unknown>
  const raw = record._toolResultIds
  if (!Array.isArray(raw)) return []
  return raw.filter((value): value is string => typeof value === 'string' && value.length > 0)
}

// ===== 工具调用配对（tool_use.id ↔ tool_result.tool_use_id） =====

/**
 * 工具耗时来源。
 * - sdk-reported：运行时就地上报的精确耗时（tool_progress.elapsed_time_seconds，或 Pi
 *   ToolResultMessage.durationMs 透传的 `_toolDurationMs`），不依赖时间戳相减；
 * - persisted-pair：由落盘时间戳按 id 配对相减得到。即便两端都是 Pi 原始事件时间，
 *   该差值仍包含模型出字与服务往返，只能算估算；
 * - unavailable：配对成功但没有任何耗时可取，无法给出耗时。
 */
export type ToolDurationSource = 'sdk-reported' | 'persisted-pair' | 'unavailable'

/** 一条工具调用的配对结果。 */
export interface PairedToolCall {
  toolUseId: string
  name: string
  /** tool_use 所在 assistant 消息的落盘时间戳。 */
  startedAt?: number
  /** 同 id tool_result 所在消息的落盘时间戳。 */
  endedAt?: number
  /** SDK 上报的耗时（毫秒，来自 tool_progress）。 */
  sdkElapsedMs?: number
  /** Pi ToolResultMessage.durationMs 透传的精确工具耗时（毫秒，来自 `_toolDurationMs`）。 */
  piReportedMs?: number
  /** 有效耗时：优先运行时上报值，其次 endedAt − startedAt；都缺失时为 undefined。 */
  durationMs?: number
  /** endedAt − startedAt；任一端缺失时为 undefined（仅供核对，不一定被采用）。 */
  pairedMs?: number
  /** 有效耗时来源，决定 estimated 标记。 */
  durationSource: ToolDurationSource
}

export interface ToolCallPairing {
  /** 已配对的工具调用（按 tool_result 到达顺序）。 */
  pairs: PairedToolCall[]
  /** 有 tool_use 但没有对应 tool_result 的调用。 */
  unreturned: UnreturnedToolUse[]
}

/**
 * 按 tool_use.id ↔ tool_result.tool_use_id 配对工具调用。
 *
 * 关键约束：耗时只能由「同一个 id 的两端时间戳」或「SDK 上报的耗时」得到，
 * 绝不用相邻消息间隔推断 —— 那会把用户等待、压缩、排队算进工具耗时。
 * 遇到新的真实用户输入会清空待配对队列（跨轮不配对）。
 */
export function pairToolCalls(messages: SDKMessage[]): ToolCallPairing {
  const pairs: PairedToolCall[] = []
  const unreturned: UnreturnedToolUse[] = []
  const pending: { toolUseId: string; name: string; startedAt?: number }[] = []
  const recordedToolUseIds = new Set<string>()
  const returnedToolUseIds = new Set<string>()
  const sdkElapsedMs = new Map<string, number>()

  for (const message of messages) {
    if (message.type === 'tool_progress') {
      const progress = message as SDKToolProgressMessage
      const elapsedSeconds = progress.elapsed_time_seconds
      if (typeof progress.tool_use_id === 'string' && typeof elapsedSeconds === 'number') {
        const ms = Math.max(0, Math.round(elapsedSeconds * 1000))
        sdkElapsedMs.set(progress.tool_use_id, Math.max(sdkElapsedMs.get(progress.tool_use_id) ?? 0, ms))
      }
      continue
    }

    if (message.type === 'user') {
      const userMsg = message as SDKUserMessage
      const createdAt = getMessageCreatedAt(message)
      const toolResults = collectToolResults(userMsg)
      // `_toolDurationMs` 描述的是这条消息对应那次工具执行；只有单结果消息才能确定归属，
      // 多结果消息不去猜，交由配对差值兜底（#44）。
      const piReportedMs = toolResults.length === 1 ? readToolDurationMs(message) : undefined
      for (const toolResult of toolResults) {
        returnedToolUseIds.add(toolResult.tool_use_id)
        const index = pending.findIndex((item) => item.toolUseId === toolResult.tool_use_id)
        if (index < 0) continue
        const item = pending[index]!
        if (recordedToolUseIds.has(item.toolUseId)) continue
        recordedToolUseIds.add(item.toolUseId)
        pairs.push(buildPairedToolCall(item, createdAt, sdkElapsedMs.get(item.toolUseId), piReportedMs))
      }
      if (isUserInputMessage(userMsg)) pending.length = 0
      continue
    }

    if (message.type === 'assistant') {
      const assistantMsg = message as SDKAssistantMessage
      if (assistantMsg.isReplay) continue
      const createdAt = getMessageCreatedAt(message)
      for (const toolUse of collectToolUses(assistantMsg)) {
        if (recordedToolUseIds.has(toolUse.id)) continue
        if (pending.some((item) => item.toolUseId === toolUse.id)) continue
        pending.push({ toolUseId: toolUse.id, name: toolUse.name ?? 'tool', startedAt: createdAt })
      }
    }
  }

  for (const item of pending) {
    if (returnedToolUseIds.has(item.toolUseId)) continue
    unreturned.push({ toolUseId: item.toolUseId, name: item.name, startedAt: item.startedAt })
  }

  return { pairs, unreturned }
}

function buildPairedToolCall(
  item: { toolUseId: string; name: string; startedAt?: number },
  endedAt: number | undefined,
  sdkElapsedMs: number | undefined,
  piReportedMs: number | undefined,
): PairedToolCall {
  // 配对差值是「落盘时间戳相减」，只用于核对与兜底；精确值优先取运行时上报。
  const pairedMs = item.startedAt !== undefined && endedAt !== undefined
    ? Math.max(0, endedAt - item.startedAt)
    : undefined
  // 优先级：Pi 原生精确耗时 > SDK 进度上报 > 配对差值；都没有则不可用（绝不写 0ms）。
  const durationMs = piReportedMs ?? sdkElapsedMs ?? pairedMs
  const durationSource: ToolDurationSource = piReportedMs !== undefined || sdkElapsedMs !== undefined
    ? 'sdk-reported'
    : pairedMs !== undefined
      ? 'persisted-pair'
      : 'unavailable'
  return {
    toolUseId: item.toolUseId,
    name: item.name,
    startedAt: item.startedAt,
    endedAt,
    sdkElapsedMs,
    piReportedMs,
    durationMs,
    pairedMs,
    durationSource,
  }
}

/**
 * 计算一个会话的分口径耗时。
 *
 * 正常路径：首末时间戳齐全、每轮都有 result → wallClock/active/userWait 可用。
 * 主要边界：
 * - 离线数小时后继续：userWait 吸收跨日间隔，active 不受影响。
 * - fork 继承：带继承标记的消息整段跳过，不重复计入。
 * - 未回传工具调用：进入 unreturnedToolUses，并给出 interruptedTail。
 */
export function computeSessionTiming(
  messages: SDKMessage[],
  opts: ComputeSessionTimingOptions = {},
): SessionTiming {
  const skipInherited = opts.skipInherited ?? true

  const inheritedFromSessionId: string | undefined = (() => {
    for (const message of messages) {
      const record = message as Record<string, unknown>
      if (typeof record._inheritedFromSessionId === 'string') {
        return record._inheritedFromSessionId
      }
    }
    return undefined
  })()

  let inheritedMessageCount = 0
  let inheritedFrom: number | undefined
  let inheritedTo: number | undefined

  const counted: SDKMessage[] = []
  for (const message of messages) {
    if (isInheritedMessage(message)) {
      inheritedMessageCount += 1
      const createdAt = getMessageCreatedAt(message)
      if (createdAt !== undefined) {
        inheritedFrom = inheritedFrom === undefined ? createdAt : Math.min(inheritedFrom, createdAt)
        inheritedTo = inheritedTo === undefined ? createdAt : Math.max(inheritedTo, createdAt)
      }
      if (skipInherited) continue
    }
    counted.push(message)
  }

  // 自然时长：首末带时间戳消息的间隔。
  const timestamps = counted
    .map((message) => getMessageCreatedAt(message))
    .filter((value): value is number => value !== undefined)
  const wallClock: TimingValue = timestamps.length >= 2
    ? { ms: Math.max(...timestamps) - Math.min(...timestamps), estimated: false }
    : unavailableTiming('带时间戳的消息不足两条，无法计算自然时长')

  // Agent 活跃时长 + 用户等待：按真实用户输入切分轮次。
  let activeMs = 0
  let activeTurns = 0
  let userWaitMs = 0
  let userWaitSamples = 0
  let lastResultAt: number | undefined
  let pendingUserInput = false
  let sawResultAfterLastUserInput = false

  for (const message of counted) {
    if (message.type === 'user') {
      const userMsg = message as SDKUserMessage
      const createdAt = getMessageCreatedAt(message)

      if (isUserInputMessage(userMsg)) {
        if (lastResultAt !== undefined && createdAt !== undefined) {
          userWaitMs += Math.max(0, createdAt - lastResultAt)
          userWaitSamples += 1
        }
        pendingUserInput = true
        sawResultAfterLastUserInput = false
      }
      continue
    }

    if (message.type === 'result') {
      const resultMsg = message as SDKResultMessage
      const durationMs = readDurationMs(resultMsg)
      if (durationMs !== undefined) {
        activeMs += Math.max(0, durationMs)
        activeTurns += 1
      }
      const createdAt = getMessageCreatedAt(message)
      if (createdAt !== undefined) lastResultAt = createdAt
      // 只要本轮出现了 result，就算该轮已收尾（时间戳缺失不影响中断判定）。
      sawResultAfterLastUserInput = true
      pendingUserInput = false
    }
  }

  const { pairs, unreturned: unreturnedToolUses } = pairToolCalls(counted)
  const toolTimings: ToolTiming[] = pairs.map((pair) => {
    const durationMs = pair.piReportedMs ?? pair.sdkElapsedMs ?? pair.durationMs
    return {
      toolUseId: pair.toolUseId,
      name: pair.name,
      startedAt: pair.startedAt,
      endedAt: pair.endedAt,
      durationMs,
      estimated: pair.durationSource === 'persisted-pair',
      durationSource: pair.durationSource,
    }
  })

  const active: TimingValue = activeTurns > 0
    ? { ms: activeMs, estimated: false }
    : unavailableTiming('没有任何带 _durationMs 的 result 消息，Agent 活跃时长未知')

  const userWait: TimingValue = userWaitSamples > 0
    ? { ms: userWaitMs, estimated: false }
    : unavailableTiming('没有可配对的「上一轮 result → 下一条用户输入」区间，用户等待未知')

  const toolDurations = toolTimings
    .map((item) => item.durationMs)
    .filter((value): value is number => value !== undefined)
  const tool: TimingValue = toolDurations.length > 0
    ? {
        ms: toolDurations.reduce((sum, value) => sum + value, 0),
        estimated: toolTimings.some((item) => item.estimated),
      }
    : unavailableTiming('没有可配对的 tool_use ↔ tool_result 区间，工具时间未知')

  let interruptedTail: string | undefined
  if (unreturnedToolUses.length > 0) {
    interruptedTail = `有 ${unreturnedToolUses.length} 个工具调用未回传结果，末尾状态未知`
  } else if (pendingUserInput && !sawResultAfterLastUserInput) {
    interruptedTail = '最后一条用户输入之后没有 result 消息，本轮可能已中断'
  }

  return {
    wallClock,
    active,
    userWait,
    model: unavailableTiming('落盘数据不区分模型推理时间与工具等待时间，模型时间无法精确计算'),
    tool,
    externalWait: unavailableTiming('外部确认等待已被计入 result._durationMs 且无独立字段，外部确认时间无法区分'),
    turnCount: activeTurns,
    toolTimings,
    unreturnedToolUses,
    ...(interruptedTail ? { interruptedTail } : {}),
    ...(inheritedFromSessionId ? { inheritedFromSessionId } : {}),
    inheritedMessageCount,
    ...(inheritedFrom !== undefined && inheritedTo !== undefined
      ? { inheritedRange: { from: inheritedFrom, to: inheritedTo } }
      : {}),
  }
}

/**
 * 性能报告口径：默认使用 Agent 活跃执行时间，自然时长仅作辅助信息。
 */
export interface SessionTimingReport {
  /** 报告主口径：Agent 活跃执行时间。 */
  primary: { label: 'Agent 活跃执行时间'; value: TimingValue }
  /** 辅助信息：自然时长（含用户离线与跨日等待）。 */
  auxiliary: { label: '自然时长'; value: TimingValue }
  /** 其余口径，供调用方按需展示。 */
  detail: SessionTiming
}

export function toSessionTimingReport(timing: SessionTiming): SessionTimingReport {
  return {
    primary: { label: 'Agent 活跃执行时间', value: timing.active },
    auxiliary: { label: '自然时长', value: timing.wallClock },
    detail: timing,
  }
}
