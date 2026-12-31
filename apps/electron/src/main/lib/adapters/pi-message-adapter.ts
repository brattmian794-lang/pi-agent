/**
 * Pi Agent 消息兼容层。
 *
 * 主进程和渲染层仍使用 Claude SDK 兼容的 SDKMessage 协议；本模块集中处理
 * Pi AgentMessage 与 SDKMessage 之间的形状转换，避免 session 编排代码混入 UI 协议细节。
 */

import { randomUUID } from 'node:crypto'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai/compat'
import type { SDKAssistantMessage, SDKMessage } from '@proma/shared'
import type { RuntimeGuardResultOverride } from '../agent-runtime-guards'
import {
  PI_STREAM_DIAGNOSTICS_MARKER,
  appendPiStreamTruncationDiagnostics,
  isPiStreamTruncationError,
  type PiStreamTruncationDiagnostics,
} from '../agent-error-utils'
import {
  classifyUpstreamError,
  isGatewayBackendUnavailableError,
  isMalformedResponseError,
  isModelNotFoundError,
  isRequestConversionFailedError,
  isTransientNetworkError,
} from '../error-patterns'
import { sanitizeToolResultImageContent } from '../image-content-validation'

/**
 * 落盘时间戳来源（`_createdAtSource`），决定导出层能否把 `_createdAt` 当成原始事件时间。
 * - pi-event：Pi 原始事件时间（UserMessage/AssistantMessage/ToolResultMessage.timestamp）；
 * - persist-time：消息落盘时刻，仅用于上游没有给原始时间的消息（result / 合成消息）。
 */
export type PersistedTimestampSource = 'pi-event' | 'persist-time'

/**
 * 读取 Pi 消息上的原始事件时间（Unix ms）。
 *
 * Pi 的三种消息都带 `timestamp`：user/assistant 是事件开始时刻，toolResult 是结果产生时刻。
 * 非法值返回 undefined —— 宁可标记不可用，也不伪造一个上游时间。
 */
function readPiTimestamp(message: { timestamp?: unknown }): number | undefined {
  const value = message.timestamp
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * 读取 Pi ToolResultMessage.durationMs：工具执行的精确耗时（单调时钟测量）。
 * 非法值返回 undefined，绝不退化成 0ms。
 */
function readPiToolDurationMs(message: { durationMs?: unknown }): number | undefined {
  const value = message.durationMs
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function getPiEditItems(input: Record<string, unknown>): Array<Record<string, unknown>> {
  return Array.isArray(input.edits)
    ? input.edits.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    : []
}

function isMultiEditInput(piName: string, input: Record<string, unknown>): boolean {
  return piName === 'edit' && getPiEditItems(input).length > 1
}

export function displayToolName(piName: string, input?: Record<string, unknown>): string {
  switch (piName) {
    case 'read':
      return 'Read'
    case 'write':
      return 'Write'
    case 'edit':
      return input && isMultiEditInput(piName, input) ? 'MultiEdit' : 'Edit'
    case 'bash':
      return 'Bash'
    case 'powershell':
      return 'PowerShell'
    case 'grep':
      return 'Grep'
    case 'find':
      return 'Glob'
    case 'ls':
      return 'LS'
    default:
      return piName
  }
}

export function normalizePermissionInput(piName: string, input: Record<string, unknown>): Record<string, unknown> {
  switch (piName) {
    case 'read':
    case 'write':
      return { ...input, file_path: input.path }
    case 'edit': {
      const editItems = getPiEditItems(input)
      const firstEdit = editItems[0]
      return {
        ...input,
        file_path: input.path,
        edits: editItems.map((edit) => ({
          ...edit,
          old_string: edit.old_string ?? edit.oldText,
          new_string: edit.new_string ?? edit.newText,
        })),
        old_string: firstEdit?.old_string ?? firstEdit?.oldText,
        new_string: firstEdit?.new_string ?? firstEdit?.newText,
      }
    }
    case 'find':
      return { ...input, pattern: input.pattern }
    case 'ls':
      return { ...input, file_path: input.path ?? '.' }
    default:
      return input
  }
}

function normalizeToolUseInput(piName: string, input: Record<string, unknown>): Record<string, unknown> {
  switch (piName) {
    case 'read':
    case 'write':
      return { ...input, file_path: input.file_path ?? input.path }
    case 'edit': {
      const editItems = getPiEditItems(input)
      const firstEdit = editItems[0]
      const normalizedEdits = editItems.map((edit) => ({
        ...edit,
        old_string: edit.old_string ?? edit.oldText,
        new_string: edit.new_string ?? edit.newText,
      }))
      const joinedOld = normalizedEdits
        .map((edit, index) => `--- Edit ${index + 1} ---\n${String(edit.old_string ?? '')}`)
        .join('\n')
      const joinedNew = normalizedEdits
        .map((edit, index) => `--- Edit ${index + 1} ---\n${String(edit.new_string ?? '')}`)
        .join('\n')
      return {
        ...input,
        file_path: input.file_path ?? input.path,
        edits: normalizedEdits,
        old_string: input.old_string ?? (normalizedEdits.length > 1 ? joinedOld : firstEdit?.old_string ?? firstEdit?.oldText),
        new_string: input.new_string ?? (normalizedEdits.length > 1 ? joinedNew : firstEdit?.new_string ?? firstEdit?.newText),
      }
    }
    case 'find':
      return { ...input, pattern: input.pattern }
    case 'ls':
      return { ...input, file_path: input.file_path ?? input.path ?? '.' }
    default:
      return input
  }
}

export function restorePiInput(
  piName: string,
  original: Record<string, unknown>,
  updated?: Record<string, unknown>,
): Record<string, unknown> {
  if (!updated) return original
  switch (piName) {
    case 'read':
    case 'write':
      return { ...original, ...updated, path: updated.file_path ?? updated.path ?? original.path }
    case 'edit':
      return { ...original, ...updated, path: updated.file_path ?? updated.path ?? original.path }
    default:
      return { ...original, ...updated }
  }
}

function normalizeToolResultContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content
  const normalized = content.map((item) => {
    if (!item || typeof item !== 'object') return item
    const record = item as Record<string, unknown>
    if (record.type === 'text' && typeof record.text === 'string') {
      return { type: 'text', text: record.text }
    }
    if (record.type === 'image') {
      return record
    }
    return record
  })
  return sanitizeToolResultImageContent(normalized as Parameters<typeof sanitizeToolResultImageContent>[0])
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((block) => {
      if (block && typeof block === 'object' && 'type' in block && block.type === 'text' && 'text' in block) {
        return typeof block.text === 'string' ? block.text : ''
      }
      return ''
    }).join('')
  }
  return ''
}

export function isAssistantPiMessage(message: AgentMessage): message is AssistantMessage {
  return !!message && typeof message === 'object' && 'role' in message && message.role === 'assistant'
}

/** Pi's terminal error and any generated assistant content are independent fields. */
export function getPiAssistantErrorDetails(message: SDKAssistantMessage): {
  detailedMessage: string
  originalError: string
} {
  const errorMessage = message.error?.message?.trim() || 'Unknown error'
  return { detailedMessage: errorMessage, originalError: errorMessage }
}

/** Pi can generate text before a stream failure; preserve it as normal assistant output. */
export function hasPiAssistantTextContent(message: SDKAssistantMessage): boolean {
  return message.message.content.some(
    (block) => block.type === 'text' && 'text' in block && typeof block.text === 'string' && block.text.trim().length > 0,
  )
}

/** Copy Pi's generated output without the terminal transport/provider failure. */
export function stripPiAssistantError(message: SDKAssistantMessage): SDKAssistantMessage {
  const contentMessage = { ...message }
  delete contentMessage.error
  return contentMessage
}

export function isAbortedAssistantMessage(message: AgentMessage): message is AssistantMessage {
  return isAssistantPiMessage(message) && message.stopReason === 'aborted'
}

export function dropTrailingAbortedAssistant(messages: AgentMessage[]): AgentMessage[] {
  const lastMessage = messages[messages.length - 1]
  return lastMessage && isAbortedAssistantMessage(lastMessage) ? messages.slice(0, -1) : messages
}

function usageFromAssistant(message: AssistantMessage): {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
} {
  return {
    input_tokens: message.usage?.input ?? 0,
    output_tokens: message.usage?.output ?? 0,
    cache_read_input_tokens: message.usage?.cacheRead ?? 0,
    cache_creation_input_tokens: message.usage?.cacheWrite ?? 0,
  }
}

/**
 * 把 Pi 终态错误文案分类为 `SDKMessage.error.errorType`（#1–#10）。
 *
 * 历史实现只有三选一（malformed → service_error / 瞬时网络 → network_error / 其余 provider_error），
 * 于是所有 403/400/503 model_not_found/content_filter/未配对工具调用在**入口**就被抹成
 * provider_error，下游只能笼统显示「服务繁忙」。这里改为按上游显式文案逐类分类：
 * 分类结果既是给用户看的具体原因，也是 agent-error-utils 映射层的输入。
 *
 * 顺序要求：网关后端故障（#39）与请求转换失败（#41）必须先于上游拒绝类判定，
 * 否则它们会先被 500 语义吞掉；上游拒绝类必须先于 malformed/网络兜底。
 */
function classifyPiErrorMessage(errorMessage: string): string {
  // #40：流在 terminal response 前结束优先于一切网络/兜底分类，否则会被吞成「服务繁忙」
  if (isPiStreamTruncationError(errorMessage)) return 'stream_truncated'
  if (isGatewayBackendUnavailableError(errorMessage)) return 'gateway_backend_unavailable'
  if (isRequestConversionFailedError(errorMessage)) return 'agent_provider_not_supported'
  const upstreamCategory = classifyUpstreamError(errorMessage)
  if (upstreamCategory) return upstreamCategory
  // 只带 model_not_found 错误码、没有「无可用渠道」文案：沿用既有「模型不可用」映射（同样不可重试）
  if (isModelNotFoundError(errorMessage)) return 'model_not_found'
  if (isMalformedResponseError(errorMessage)) return 'service_error'
  if (isTransientNetworkError(errorMessage)) return 'network_error'
  return 'provider_error'
}

// 说明：本函数产出的消息 parent_tool_use_id 恒为 null。Pi 的事件模型（AgentEvent）不存在
// 子代理/sidechain 概念，AgentMessage 也无父子关联字段，故 pi 会话的所有消息都是主线。
// 渲染层（SDKMessageRenderer 的 childBlocksMap/agentToolIds 分组）不是死代码：迁移前用旧
// claude-sdk 持久化的历史会话 JSONL 里子代理消息带非空 parent_tool_use_id，打开老会话时仍
// 依赖该逻辑正确嵌套显示，不可删除。
export function convertPiMessage(
  message: AgentMessage,
  sessionId: string,
  channelModelId?: string,
  options: { uuid?: string } = {},
): SDKMessage | null {
  if (!message || typeof message !== 'object' || !('role' in message)) return null

  if (message.role === 'user') {
    const user = message as UserMessage
    // 原始事件时间直接透传（#44）：落盘后用 _createdAtSource 区分「Pi 原始时间」与「落盘时刻」。
    const createdAt = readPiTimestamp(user)
    return {
      type: 'user',
      message: {
        content: [{ type: 'text', text: contentToText(user.content) }],
      },
      parent_tool_use_id: null,
      session_id: sessionId,
      uuid: options.uuid ?? randomUUID(),
      ...(createdAt !== undefined && { _createdAt: createdAt, _createdAtSource: 'pi-event' as const }),
    } as unknown as SDKMessage
  }

  if (message.role === 'assistant') {
    const assistant = message as AssistantMessage
    // 只有 stopReason === 'error' 才把 errorMessage 提升为终态 error 字段；
    // 其它终态即使带 errorMessage 也只记录日志，避免误报失败。
    const isTerminalError = assistant.stopReason === 'error'
    const errorType = assistant.errorMessage ? classifyPiErrorMessage(assistant.errorMessage) : 'provider_error'
    // assistant.timestamp 是「请求开始」时刻，比整轮 streamStartedAt 精确，直接透传（#44）。
    const createdAt = readPiTimestamp(assistant)
    if (assistant.errorMessage && !isTerminalError) {
      console.warn(
        `[pi-adapter] 忽略非终态 errorMessage（stopReason=${assistant.stopReason}）: ${assistant.errorMessage}`,
      )
    }
    return {
      type: 'assistant',
      message: {
        content: assistant.content.map((block) => {
          if (block.type === 'text') return { type: 'text', text: block.text }
          if (block.type === 'thinking') return { type: 'thinking', thinking: block.thinking }
          if (block.type === 'toolCall') {
            return {
              type: 'tool_use',
              id: block.id,
              name: displayToolName(block.name, block.arguments as Record<string, unknown>),
              input: normalizeToolUseInput(block.name, block.arguments as Record<string, unknown>),
            }
          }
          return block as unknown as Record<string, unknown>
        }),
        usage: usageFromAssistant(assistant),
        model: assistant.model,
        stop_reason: assistant.stopReason,
      },
      parent_tool_use_id: null,
      session_id: sessionId,
      uuid: options.uuid ?? randomUUID(),
      ...(createdAt !== undefined && { _createdAt: createdAt, _createdAtSource: 'pi-event' as const }),
      ...(assistant.errorMessage && isTerminalError && {
        error: { message: assistant.errorMessage, errorType },
      }),
      ...(channelModelId && { _channelModelId: channelModelId }),
    } as unknown as SDKMessage
  }

  if (message.role === 'toolResult') {
    const toolResult = message as ToolResultMessage
    // timestamp 是结果产生时刻，durationMs 是工具执行的精确耗时（单调时钟）。
    // 两者都透传到落盘消息，导出侧就能按 toolCallId 直接取精确耗时，不必再拿相邻消息相减（#44）。
    const createdAt = readPiTimestamp(toolResult)
    const toolDurationMs = readPiToolDurationMs(toolResult)
    return {
      type: 'user',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: toolResult.toolCallId,
          content: normalizeToolResultContent(toolResult.content),
          is_error: toolResult.isError,
        }],
      },
      tool_use_result: toolResult.details,
      parent_tool_use_id: null,
      session_id: sessionId,
      uuid: randomUUID(),
      ...(createdAt !== undefined && { _createdAt: createdAt, _createdAtSource: 'pi-event' as const }),
      ...(toolDurationMs !== undefined && { _toolDurationMs: toolDurationMs }),
    } as unknown as SDKMessage
  }

  return null
}

/** 落盘时间戳补全选项。 */
export interface PersistTimestampOptions {
  /** 落盘时刻（Unix ms）；只用于**没有原始事件时间**的消息，缺省取一次 Date.now()。 */
  now?: number
  /** 本轮 Agent 活跃耗时（毫秒），只附加到 result 消息的 _durationMs。 */
  durationMs?: number
}

/**
 * 为缺少原始事件时间的消息补落盘时刻，绝不改写已有 `_createdAt`（#44）。
 *
 * 经过本函数后，落盘数据里的时间只有三种可区分来源：
 * - `_createdAtSource: 'pi-event'`：convertPiMessage 透传的 Pi 原始事件时间（精确）；
 * - `_createdAtSource: 'persist-time'`：本函数补的落盘时刻（上游没给原始时间，如 result）；
 * - 没有 `_createdAt`：连落盘时刻都没有，导出层必须标为不可用。
 *
 * `now` 是「落盘时刻」，同一批被补齐的消息共享同一个值是事实而非抹平：
 * 带原始时间的消息一条都不会被覆盖，因此同一轮里不同事件的时间不会被改成同一个 now。
 */
export function stampPersistedTimestamps(
  messages: SDKMessage[],
  options: PersistTimestampOptions = {},
): SDKMessage[] {
  const now = options.now ?? Date.now()
  return messages.map((message) => {
    const record = message as Record<string, unknown>
    const hasCreatedAt = typeof record._createdAt === 'number'
    if (message.type === 'result') {
      const hasDuration = typeof record._durationMs === 'number'
      const needDuration = !hasDuration && options.durationMs != null
      if (hasCreatedAt && !needDuration) return message
      return {
        ...message,
        ...(hasCreatedAt ? {} : { _createdAt: now, _createdAtSource: 'persist-time' as const }),
        ...(needDuration ? { _durationMs: options.durationMs } : {}),
      } as unknown as SDKMessage
    }
    if (hasCreatedAt) return message
    return { ...message, _createdAt: now, _createdAtSource: 'persist-time' as const } as unknown as SDKMessage
  })
}

export function hasToolResult(message: SDKMessage): boolean {
  if (message.type !== 'user') return false
  const content = (message as { message?: { content?: Array<{ type?: string }> } }).message?.content
  return Array.isArray(content) && content.some((block) => block.type === 'tool_result')
}

export function convertResultMessage(
  messages: AgentMessage[],
  sessionId: string,
  override?: RuntimeGuardResultOverride,
): SDKMessage {
  const assistants = messages.filter((m): m is AssistantMessage =>
    !!m && typeof m === 'object' && 'role' in m && m.role === 'assistant')
  const costValues = assistants
    .map((msg) => msg.usage?.cost?.total)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  const usage = assistants.reduce(
    (acc, msg) => ({
      input_tokens: acc.input_tokens + (msg.usage?.input ?? 0),
      output_tokens: acc.output_tokens + (msg.usage?.output ?? 0),
      cache_read_input_tokens: acc.cache_read_input_tokens + (msg.usage?.cacheRead ?? 0),
      cache_creation_input_tokens: acc.cache_creation_input_tokens + (msg.usage?.cacheWrite ?? 0),
    }),
    { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  )
  const lastAssistant = assistants[assistants.length - 1]
  const assistantError = lastAssistant?.stopReason === 'error' ? lastAssistant.errorMessage : undefined
  const terminalReason = override?.terminalReason ?? (lastAssistant?.stopReason === 'length' ? 'max_tokens' : 'completed')
  return {
    type: 'result',
    subtype: override?.subtype ?? (assistantError ? 'error_during_execution' : terminalReason === 'max_tokens' ? 'max_tokens' : 'success'),
    usage,
    total_cost_usd: costValues.length > 0 ? costValues.reduce((sum, cost) => sum + cost, 0) : undefined,
    terminal_reason: terminalReason,
    errors: override?.errors ?? (assistantError ? [assistantError] : undefined),
    session_id: sessionId,
  } as unknown as SDKMessage
}

// ============================================================================
// #40 流截断：诊断内联与「已请求但未执行」的工具调用
// ============================================================================

/**
 * 把流截断诊断附加到已转换的 SDK 错误消息上（#40）。
 *
 * 为什么改消息而不是只给 TypedError.details：
 * - 这条消息会写进会话 JSONL（用户可导出、可回看），诊断必须随消息落盘；
 * - `mapAgentErrorToTypedError` 在渲染层与编排层都只拿到错误字符串；
 * - `agent-error-utils` 的解析器认 `[流截断诊断]` 标记，附加与解析是同一份契约。
 *
 * 已含标记时不重复附加（`appendPiStreamTruncationDiagnostics` 内幂等）。
 */
export function attachPiStreamTruncationDiagnostics(
  message: SDKMessage,
  baseErrorMessage: string,
  diagnostics: PiStreamTruncationDiagnostics,
): SDKMessage {
  // 幂等：消息里已有诊断块时不再附加（否则重复附加会用新诊断覆盖旧块，等于改写历史）
  const existingMessage = message.type === 'assistant'
    ? (message as SDKAssistantMessage).error?.message
    : message.type === 'result'
      ? (message as unknown as { errors?: string[] }).errors?.[0]
      : undefined
  if (existingMessage?.includes(PI_STREAM_DIAGNOSTICS_MARKER)) return message

  const enriched = appendPiStreamTruncationDiagnostics(baseErrorMessage, diagnostics)
  if (message.type === 'assistant') {
    const assistant = message as SDKAssistantMessage
    if (!assistant.error) return message
    return { ...assistant, error: { ...assistant.error, message: enriched } } as unknown as SDKMessage
  }
  if (message.type === 'result') {
    const record = message as unknown as { errors?: string[] }
    const errors = Array.isArray(record.errors) && record.errors.length > 0 ? record.errors : [baseErrorMessage]
    return { ...message, errors: [enriched, ...errors.slice(1)] } as unknown as SDKMessage
  }
  return message
}

/** 已请求但未执行的工具调用（#40：截断可能发生在参数写到一半）。 */
export interface PiUnexecutedToolCall {
  toolCallId: string
  toolName: string
}

/**
 * 收集 assistant 消息里「已请求但没有执行」的工具调用。
 *
 * 只有 `executedToolCallIds` 之外的才是未执行：Pi 的 tool_execution_start 一旦发生，
 * 该调用的副作用就已经开始，不能当成「未执行」补终态。
 */
export function collectUnexecutedToolCalls(
  message: AssistantMessage,
  executedToolCallIds: ReadonlySet<string>,
): PiUnexecutedToolCall[] {
  if (!message || typeof message !== 'object' || !Array.isArray(message.content)) return []
  const refs: PiUnexecutedToolCall[] = []
  for (const block of message.content) {
    if (!block || typeof block !== 'object' || block.type !== 'toolCall') continue
    const toolCallId = typeof block.id === 'string' ? block.id : undefined
    if (!toolCallId || executedToolCallIds.has(toolCallId)) continue
    const toolName = typeof block.name === 'string' && block.name.length > 0 ? block.name : 'tool'
    refs.push({ toolCallId, toolName })
  }
  return refs
}

/**
 * 流异常终止时，最后一条 assistant 上「还没有结果」的工具调用。
 *
 * 与 `collectUnexecutedToolCalls` 的差别：调用方传入的是**已有 toolResult 的 toolCallId**，
 * 而不是 `inFlightToolCalls`。流在终止事件前断开时，参数完整的 toolCall 从未收到
 * `tool_execution_start`，不在 in-flight 集合里，却同样需要一条终态结果。
 */
export function collectToolCallsWithoutResult(
  message: AssistantMessage,
  toolCallIdsWithResult: ReadonlySet<string>,
): PiUnexecutedToolCall[] {
  return collectUnexecutedToolCalls(message, toolCallIdsWithResult)
}
