/**
 * 读取一个 Agent session 当前的上下文占用率。
 *
 * 用途：automation 调度器在 daily 模式下决定是否要切到新会话——
 * 同一自然日内即便上次运行成功，如果上下文已经接近窗口上限，
 * 继续往里塞会导致本次运行刚开始就触发 SDK 自动压缩，得不偿失。
 *
 * 数据来源：~/.proma/agent-sessions/{id}.jsonl 里最后一条带 usage 的消息。
 * 优先级：
 * 1. SDK result 消息（subtype=success/error_*）：usage + modelUsage[?].contextWindow
 * 2. SDK assistant 消息：message.usage + 按 message.model 推断 contextWindow
 * 3. 都拿不到：返回 undefined（占用率未知），调度器按"保守复用"处理
 *
 * 已用 token 口径与渲染层（useGlobalAgentListeners / SDKMessageRenderer）保持一致：
 * input_tokens + cache_read_input_tokens + cache_creation_input_tokens。
 * 开启 prompt caching 后上下文绝大部分落在 cache_read 上，只取 input_tokens 会把
 * 真实占用率严重低估、令 daily 安全阀几乎无法触发。
 *
 * 性能：从文件尾部反向逐行惰性解析，命中第一条带 usage 的消息即返回，
 * 避免对整份会话 JSONL 全量 JSON.parse（高频 daily 任务一天可触发数百次）。
 */

import { calculateContextUsageRatio, inferContextWindow } from '@proma/shared'
import type { SDKAssistantMessage, SDKMessage, SDKResultMessage, SessionTimingSnapshot } from '@proma/shared'
import {
  computeSessionTiming,
  toSessionTimingReport,
  type SessionTimingReport,
} from '@proma/session-core'
import { existsSync, readFileSync } from 'node:fs'
import { getAgentSessionMessagesPath } from './config-paths'

interface UsageTokens {
  input_tokens: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

/**
 * 与渲染层一致的"已用上下文 token"口径：base input + 两类 cache token。
 */
function sumUsedTokens(usage: UsageTokens): number {
  return (
    usage.input_tokens +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0)
  )
}

export function getSessionContextUsageRatio(sessionId: string): number | undefined {
  const filePath = getAgentSessionMessagesPath(sessionId)
  if (!existsSync(filePath)) return undefined

  let lines: string[]
  try {
    lines = readFileSync(filePath, 'utf-8').split('\n')
  } catch {
    return undefined
  }

  // 从尾部反向找最后一条带 usage 的 SDK 消息（result 优先，因为它带 modelUsage.contextWindow）。
  // 命中即返回，绝大多数情况下只需解析最后一行（result）或最后几行。
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line || !line.trim()) continue

    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }

    const msg = parsed as { type?: string }

    if (msg.type === 'result') {
      const result = parsed as SDKResultMessage
      if (!result.usage) continue
      const usedTokens = sumUsedTokens(result.usage)
      const contextWindow = pickResultContextWindow(result)
      return calculateContextUsageRatio(usedTokens, contextWindow)
    }

    if (msg.type === 'assistant') {
      const asst = parsed as SDKAssistantMessage
      const usage = asst.message?.usage
      if (!usage) continue
      const usedTokens = sumUsedTokens(usage)
      const modelId = asst._channelModelId ?? asst.message?.model
      const contextWindow = inferContextWindow(modelId)
      return calculateContextUsageRatio(usedTokens, contextWindow)
    }
  }

  return undefined
}

/**
 * 从 SDK result.modelUsage 多 entry 中选择代表性的 contextWindow。
 *
 * SDK 0.3.142+ Task 工具默认启用后，单次 result 可能包含多个模型（主对话 + 子 agent），
 * modelUsage 会有多个 entry。result.usage 是聚合值，其中大头通常属于主模型，
 * 所以用**最大** contextWindow 作为分母最接近"主模型视角的占用率"——这样：
 *   - 单 entry（常态）：行为与从前一致
 *   - 多 entry：避免被子 agent 的小窗口拉低、过早误触发 daily 切换阈值
 *
 * 每个 entry 优先用 SDK 实测的 contextWindow，缺失时按本次 Agent provider 的运行窗口推断。
 */
function pickResultContextWindow(result: SDKResultMessage): number | undefined {
  if (!result.modelUsage) return undefined
  let best: number | undefined
  for (const [modelId, info] of Object.entries(result.modelUsage)) {
    const fallbackModelId = result._channelModelId ?? modelId
    const fallbackWindow = inferContextWindow(fallbackModelId)
    const win = Math.max(info?.contextWindow ?? 0, fallbackWindow ?? 0) || undefined
    if (win === undefined) continue
    if (best === undefined || win > best) best = win
  }
  return best
}

/**
 * 读取一个 Agent session 的分口径耗时摘要（issue #43）。
 *
 * 口径说明：
 * - 默认（主口径）是 **Agent 活跃执行时间**，即 Σ result._durationMs；
 * - 自然时长（含用户离线、跨日等待）只作为辅助信息返回；
 * - 模型时间 / 外部确认时间在当前落盘数据下无法精确计算，返回 unavailable，
 *   绝不伪造精确值；
 * - 工具时间按 tool_use.id ↔ tool_result.tool_use_id 配对，因落盘时间戳
 *   不保证精确，一律标 estimated；
 * - 带 fork 继承标记的消息整段跳过，避免父/子会话聚合重复计时。
 */
/**
 * 读取会话消息（JSONL 逐行解析）。
 *
 * 文件不存在或读取失败返回 undefined——**不吞成空数组**，否则「没有消息」与
 * 「读不到」在界面上无法区分。
 */
function readSessionMessages(sessionId: string): SDKMessage[] | undefined {
  const filePath = getAgentSessionMessagesPath(sessionId)
  if (!existsSync(filePath)) return undefined

  let lines: string[]
  try {
    lines = readFileSync(filePath, 'utf-8').split('\n')
  } catch {
    return undefined
  }

  const messages: SDKMessage[] = []
  for (const line of lines) {
    if (!line.trim()) continue
    try {
      messages.push(JSON.parse(line) as SDKMessage)
    } catch {
      continue
    }
  }
  return messages
}

export function getSessionTimingSummary(
  sessionId: string,
  opts: { includeInherited?: boolean } = {},
): SessionTimingReport | undefined {
  const messages = readSessionMessages(sessionId)
  if (!messages) return undefined

  const timing = computeSessionTiming(messages, { skipInherited: !opts.includeInherited })
  return toSessionTimingReport(timing)
}

/**
 * 读取会话耗时快照（issue #43 的 IPC 出口）。
 *
 * 与 `getSessionTimingSummary` 的差别：把「没有可统计的消息」与「读取失败」显式建模，
 * 让渲染层能显示可访问的空态/错误态，而不是一块没有任何解释的空白。
 *
 * `readMessages` 可注入：单元测试不需要往用户主目录写真实会话文件。
 */
export function getSessionTimingSnapshot(
  sessionId: string,
  readMessages: (id: string) => SDKMessage[] | undefined = readSessionMessages,
): SessionTimingSnapshot {
  if (!sessionId) return { sessionId, status: 'error', reason: '缺少会话 ID' }

  let messages: SDKMessage[] | undefined
  try {
    messages = readMessages(sessionId)
  } catch (error) {
    return {
      sessionId,
      status: 'error',
      reason: error instanceof Error ? error.message : '读取会话耗时失败',
    }
  }

  if (!messages || messages.length === 0) {
    return { sessionId, status: 'no-data', reason: '该会话还没有可统计的消息' }
  }

  const timing = computeSessionTiming(messages, { skipInherited: true })
  const report = toSessionTimingReport(timing)
  if (report.detail.turnCount === 0) {
    // 有消息但没有 result：既没有活跃执行时间也谈不上自然时长，明确告知未知。
    return {
      sessionId,
      status: 'no-data',
      reason: '该会话还没有完成任何一轮执行，暂时没有可用的耗时口径',
    }
  }

  return { sessionId, status: 'ready', report }
}
