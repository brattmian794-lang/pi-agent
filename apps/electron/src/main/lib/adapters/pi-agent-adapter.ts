/**
 * Pi Agent SDK 适配器
 *
 * Proma 内部继续使用 SDKMessage 兼容协议，避免渲染层、Jotai 状态、
 * JSONL 持久化和历史会话展示在 SDK 迁移时一起改名。
 */

import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import type { Dispatcher } from 'undici'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, createWriteStream } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import type {
  AgentThinkingLevel,
  AgentProviderAdapter,
  CodexOAuthCredentials,
  GithubCopilotOAuthCredentials,
  XaiOAuthCredentials,
  AgentQueryInput,
  JsonSchemaOutputFormat,
  PromaPermissionMode,
  ProviderType,
  SendQueuedMessageOptions,
  SDKMessage,
  AgentAssistantDelta,
  AgentToolCallDelta,
  SDKUserMessageInput,
  SkillActivation,
} from '@proma/shared'
import {
  calculatePiAutoCompactionReserveTokens,
  inferReasoningTransport,
  isCodexFastModeSupportedModel,
  resolveReasoningProfile,
  createSkillActivationFromPath,
} from '@proma/shared'
import type { CanUseToolOptions, PermissionResult } from '../agent-permission-service'
import {
  appendSessionTaskEvent,
  loadSessionTasks,
  resolveSessionTasksPath,
  type SessionTaskEvent,
  type SessionTaskItem,
  type SessionTaskOp,
  type SessionTaskStatus,
} from '../session-task-ledger'
import {
  AGENT_RETRY_BASE_DELAY_MS,
  AGENT_RETRY_MAX_DELAY_MS,
  PI_STREAM_TRUNCATION_MAX_RETRIES,
  PI_STREAM_TRUNCATION_RETRY_DELAYS_MS,
  appendPiStreamTruncationDiagnostics,
  getPiStreamTruncationRetryDelayMs,
  isPiStreamTruncationError,
  isPromptTooLongError,
  isSafePiStreamTruncationRetry,
  type PiStreamTruncationDiagnostics,
  type PiStreamTruncationStopReason,
} from '../agent-error-utils'
import type {
  AgentSession,
  AgentSessionEvent,
  ResourceLoader,
  Skill,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import type { Transport as PiAgentTransport } from '@earendil-works/pi-ai'
import type { AssistantMessageEvent } from '@earendil-works/pi-ai'
import type { AgentToolResult, AgentToolUpdateCallback } from '@earendil-works/pi-agent-core'
import type { AssistantMessage } from '@earendil-works/pi-ai/compat'
import { Type, type TSchema } from 'typebox'
import {
  appendOutputFormatInstruction,
  createAgentRuntimeGuard,
  type AgentRuntimeGuard,
} from '../agent-runtime-guards'
import {
  createPromaManagedResourceLoaderOptions,
  createPromaProjectInstructionFilesOverride,
  type PromaProjectInstructionFile,
} from './pi-resource-loader-overrides'
import { ProjectInstructionScopeController } from './pi-project-instruction-scope'
import type { ProjectInstructionSource } from '../project-instruction-resolver'
import { createCodexFastModeExtension, withCodexFastModeServiceTier } from './pi-codex-request-settings'
import { createDeepSeekReasoningRequestExtension } from './pi-deepseek-reasoning-request-settings'
import { createOpenAIReasoningRequestExtension } from './pi-openai-reasoning-request-settings'
import { mergeRuntimeEnv, type AgentRuntimeEnv } from '../agent-runtime-env'
import { sanitizePiMessageImageContent, sanitizeToolResultImageContent } from '../image-content-validation'
import {
  attachPiStreamTruncationDiagnostics,
  collectUnexecutedToolCalls,
  collectToolCallsWithoutResult,
  convertPiMessage,
  convertResultMessage,
  displayToolName,
  dropTrailingAbortedAssistant,
  hasToolResult,
  isAbortedAssistantMessage,
  isAssistantPiMessage,
  normalizePermissionInput,
  restorePiInput,
} from './pi-message-adapter'
import { DEFAULT_CONTEXT_WINDOW, buildModel } from './pi-model-registry'
import { PendingPromptSkillActivationTracker } from './pi-skill-activation-tracker'
import { preparePmWorkflowSkillPrompt } from '../pm-workflow-skill-prompt'
import { normalizePiToolResultDetails, serializePiToolResultPayload } from './pi-tool-result-json'
import {
  classifyDeterministicRetryStop,
  createPiDeterministicRetryController,
  createPiRetryStopUpdate,
  createPiRetryTerminalGate,
  mapPiNativeRetryEvent,
} from './pi-retry-control'
import {
  closePiRequestProxyDispatcher,
  createPiRequestProxyDispatcher,
  installPiRequestProxyFetch,
  runWithPiRequestProxy,
} from './pi-request-proxy'
import type { BackgroundCommandService } from '../background-command-service'
import { WINDOWS_BACKGROUND_RUNNER } from '../background-command-windows-runner'
import { createManagedPiShellTool, createPiBackgroundQueryTool, type PiBackgroundCommandClient } from './pi-background-command-tool'

type PiSdk = typeof import('@earendil-works/pi-coding-agent')
type BashOperations = import('@earendil-works/pi-coding-agent').BashOperations
type BashToolOptions = import('@earendil-works/pi-coding-agent').BashToolOptions
type PowerShellToolOptions = import('@earendil-works/pi-coding-agent').PowerShellToolOptions
type SkillLoadResult = ReturnType<ResourceLoader['getSkills']>

// Pi 0.86 将单次 agent retry 退避限制为 maxAgentDelayMs（默认 60 秒）。
// Proma 保持约十分钟的重试预算：1 + 2 + 4 + 8 + 16 + 32 + (8 × 60) = 543 秒。
// 退避基数与上限取自 agent-error-utils 的共享常量（#39：用户可见诊断文案描述同一策略，
// 两处共用常量可避免「文案说 2s/30s、实际 1s/60s」这类漂移）。
const PI_NATIVE_MAX_RETRIES = 14
const MAX_AUTOMATIC_COMPACTION_CONTINUATIONS = 20

// ============================================================================
// #40 响应流截断：事件观测、诊断、有限安全重试
// ============================================================================

/**
 * Responses 协议里代表「本轮已正常收尾」的 terminal 事件。
 *
 * `response.incomplete` 也算 terminal：它是上游主动给出的收尾（如 max_output_tokens），
 * 属于「流完整、但回答被截断」的独立情况，不应被误判成「流在 terminal 前结束」。
 */
export const PI_RESPONSES_TERMINAL_EVENT_TYPES: ReadonlySet<string> = new Set([
  'response.completed',
  'response.incomplete',
  'response.failed',
])

export function isPiResponsesTerminalEventType(eventType: string): boolean {
  return PI_RESPONSES_TERMINAL_EVENT_TYPES.has(eventType)
}

/** 采集 request ID 的响应头名（大小写不敏感，按优先级依次尝试）。 */
export const PI_REQUEST_ID_HEADERS = ['x-request-id', 'request-id', 'x-amzn-requestid', 'x-trace-id'] as const

/**
 * 从 provider 响应头里取 request ID。
 *
 * 上游未返回时返回 undefined（诊断里会明确写「未返回」），绝不编造一个 ID。
 */
export function extractPiRequestId(headers: Record<string, string> | undefined): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined
  const normalized = new Map<string, string>()
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string' && value.trim().length > 0) normalized.set(key.toLowerCase(), value.trim())
  }
  for (const name of PI_REQUEST_ID_HEADERS) {
    const value = normalized.get(name)
    if (value) return value
  }
  return undefined
}

/** 单次请求的事件观测结果：诊断的唯一事实来源（全部来自 SDK 公开回调）。 */
export interface PiStreamEventTrace {
  httpStatus?: number
  requestId?: string
  /** 已接收的事件类型（去重保序） */
  eventTypes: string[]
  lastEventType?: string
  sawTerminalResponseEvent: boolean
  /** 是否已收到可见输出增量（文本 / 思考 / 工具调用参数） */
  partialOutput: boolean
  /** 本次尝试里模型是否请求了工具调用（可能只写到一半） */
  requestedToolCall: boolean
}

/** 事件类型去重上限：只保留最近 16 个，够定位断点又不会把诊断撑爆。 */
const PI_STREAM_EVENT_TYPES_LIMIT = 16

/** 从 provider 原始流事件里读出事件类型（不同网关的字段名不一致，按优先级兜底）。 */
export function readPiProviderStreamEventType(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined
  const record = data as Record<string, unknown>
  const candidate = record.type ?? record.event ?? record.event_type
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : undefined
}

function readPiHttpStatus(response: unknown): number | undefined {
  if (!response || typeof response !== 'object') return undefined
  const status = (response as { status?: unknown }).status
  return typeof status === 'number' && Number.isFinite(status) ? status : undefined
}

function hasVisibleDelta(record: Record<string, unknown>): boolean {
  const delta = record.delta
  if (typeof delta === 'string') return delta.length > 0
  if (delta && typeof delta === 'object') return Object.keys(delta).length > 0
  const text = record.text
  if (typeof text === 'string') return text.length > 0
  return false
}

function isFunctionCallItem(record: Record<string, unknown>): boolean {
  const item = record.item
  if (item && typeof item === 'object') {
    const type = (item as { type?: unknown }).type
    if (typeof type === 'string' && /function_call|tool_call|computer_call/i.test(type)) return true
  }
  const name = record.name
  return typeof name === 'string' && /tool|function/i.test(record.type as string ?? '')
}

/** 把一条 provider 流事件并进 trace（纯函数式副作用，便于单测）。 */
export function recordPiProviderStreamEvent(trace: PiStreamEventTrace, data: unknown): void {
  const eventType = readPiProviderStreamEventType(data)
  const record = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>
  if (eventType) {
    trace.lastEventType = eventType
    if (!trace.eventTypes.includes(eventType)) {
      trace.eventTypes.push(eventType)
      if (trace.eventTypes.length > PI_STREAM_EVENT_TYPES_LIMIT) trace.eventTypes.shift()
    }
    if (isPiResponsesTerminalEventType(eventType)) trace.sawTerminalResponseEvent = true
    if (/output_item\.(added|done)$/.test(eventType) && isFunctionCallItem(record)) trace.requestedToolCall = true
  }
  if (hasVisibleDelta(record)) trace.partialOutput = true
}

/** 事件观测器：包住 streamFunction 的 options，把 onResponse/onProviderStreamEvent 串起来。 */
export interface PiStreamDiagnosticsTracker {
  /** 每次真实发起流式请求时调用：注入观测回调，并开启一次新的 trace */
  wrapOptions<T extends object>(options: T): T
  getLastAttempt(): PiStreamEventTrace | undefined
  reset(): void
}

export function createPiStreamDiagnosticsTracker(): PiStreamDiagnosticsTracker {
  let lastAttempt: PiStreamEventTrace | undefined

  function wrapOptions<T extends object>(options: T): T {
    const trace: PiStreamEventTrace = {
      eventTypes: [],
      sawTerminalResponseEvent: false,
      partialOutput: false,
      requestedToolCall: false,
    }
    lastAttempt = trace
    const source = options as Record<string, unknown>
    const originalOnResponse = source.onResponse
    const originalOnStreamEvent = source.onProviderStreamEvent
    return {
      ...options,
      onResponse: (response: unknown, model: unknown) => {
        const httpStatus = readPiHttpStatus(response)
        if (httpStatus != null) trace.httpStatus = httpStatus
        const headers = (response as { headers?: Record<string, string> } | undefined)?.headers
        const requestId = extractPiRequestId(headers)
        if (requestId) trace.requestId = requestId
        return typeof originalOnResponse === 'function' ? originalOnResponse(response, model) : undefined
      },
      onProviderStreamEvent: (data: unknown, model: unknown) => {
        recordPiProviderStreamEvent(trace, data)
        return typeof originalOnStreamEvent === 'function' ? originalOnStreamEvent(data, model) : undefined
      },
    } as unknown as T
  }

  return {
    wrapOptions,
    getLastAttempt: () => lastAttempt,
    reset: () => { lastAttempt = undefined },
  }
}

/** 流截断重试是否安全（#40 核心判定）。 */
export interface PiStreamTruncationRetryDecision {
  retry: boolean
  /** retry=true 时，SDK 应 sleep 的毫秒数（与 pi-ai retryDelayMs 同公式） */
  delayMs?: number
  /** retry=false 时的停止原因 */
  reason?: PiStreamTruncationStopReason
}

/**
 * 判定第 attempt 次（1 起）自动重试是否允许。
 *
 * 顺序即语义优先级：
 * 1. 已有工具真正执行 → `tool_side_effect`：重发会重复副作用（#40 明确禁止）；
 * 2. 已收到部分输出增量 → `partial_output`：重发会重复内容；
 * 3. 超出上限 → `retry_limit_reached`。
 *
 * 三者都不命中才允许重试，退避取 `retryDelaysMs[attempt-1]`（默认与 SDK 公式一致）。
 */
export function decidePiStreamTruncationRetry(input: {
  attempt: number
  executedTool: boolean
  trace?: PiStreamEventTrace
  maxRetries?: number
  retryDelaysMs?: readonly number[]
}): PiStreamTruncationRetryDecision {
  const maxRetries = input.maxRetries ?? PI_STREAM_TRUNCATION_MAX_RETRIES
  const attempt = Number.isFinite(input.attempt) && input.attempt >= 1 ? Math.floor(input.attempt) : 1
  if (input.executedTool) return { retry: false, reason: 'tool_side_effect' }
  if (input.trace?.partialOutput) return { retry: false, reason: 'partial_output' }
  if (attempt > maxRetries) return { retry: false, reason: 'retry_limit_reached' }
  const delays = input.retryDelaysMs ?? PI_STREAM_TRUNCATION_RETRY_DELAYS_MS
  const delayMs = delays[attempt - 1] ?? getPiStreamTruncationRetryDelayMs(attempt)
  return { retry: true, delayMs }
}

/** 停止重试的一次记录：诊断 + 判定，供上层落盘与文案复用。 */
export interface PiStreamTruncationStop {
  attempt: number
  decision: PiStreamTruncationRetryDecision
  diagnostics: PiStreamTruncationDiagnostics
}

/** 用 trace + 运行时事实组装诊断（缺失字段保持 undefined，展示层写「未返回/未采集」）。 */
export function buildPiStreamTruncationDiagnostics(input: {
  trace?: PiStreamEventTrace
  attempt: number
  executedTool: boolean
  stopReason?: PiStreamTruncationStopReason
  maxRetries?: number
  retryDelaysMs?: readonly number[]
}): PiStreamTruncationDiagnostics {
  const trace = input.trace
  return {
    httpStatus: trace?.httpStatus,
    requestId: trace?.requestId,
    eventTypes: [...(trace?.eventTypes ?? [])],
    lastEventType: trace?.lastEventType,
    sawTerminalResponseEvent: trace?.sawTerminalResponseEvent ?? false,
    partialOutput: trace?.partialOutput ?? false,
    requestedToolCall: trace?.requestedToolCall ?? false,
    executedTool: input.executedTool,
    retryAttempt: Number.isFinite(input.attempt) && input.attempt >= 1 ? Math.floor(input.attempt) - 1 : 0,
    retryLimit: input.maxRetries ?? PI_STREAM_TRUNCATION_MAX_RETRIES,
    retryStopReason: input.stopReason,
    retryDelaysMs: input.retryDelaysMs ?? PI_STREAM_TRUNCATION_RETRY_DELAYS_MS,
  }
}

/** 流截断重试控制器：拦截 SDK 的 auto_retry_start，必要时中止重试链。 */
export interface PiStreamTruncationController {
  /** 返回 allowed=继续交给 SDK 重试；stopped=已调度中止；ignored=不是流截断/重复事件 */
  handleRetryStart(event: { attempt?: number }): 'ignored' | 'allowed' | 'stopped'
  /** 一次性取走停止记录（取走后清空，避免重复补发终态） */
  takeStopped(): PiStreamTruncationStop | undefined
  /** 目前允许过的最大重试序号（用于诊断） */
  getAllowedRetries(): number
  reset(): void
}

/**
 * 创建流截断重试控制器。
 *
 * 与 #41 的确定性重试控制器同一套机制：`abortRetry()` 必须延后到当前 microtask 之后执行，
 * 因为 Pi 是先发 `auto_retry_start` 再创建 AbortController 再 sleep，
 * 同步 abort 会打在那个尚未生效的控制器上。
 */
export function createPiStreamTruncationController(options: {
  abortRetry: () => void
  getTrace: () => PiStreamEventTrace | undefined
  hasExecutedTool: () => boolean
  maxRetries?: number
  retryDelaysMs?: readonly number[]
  schedule?: (task: () => void) => void
  warn?: (message: string) => void
}): PiStreamTruncationController {
  const schedule = options.schedule ?? ((task: () => void) => { queueMicrotask(task) })
  const warn = options.warn ?? ((message: string) => { console.warn(message) })
  let stopped: PiStreamTruncationStop | undefined
  let allowedRetries = 0
  let abortScheduled = false

  function handleRetryStart(event: { attempt?: number }): 'ignored' | 'allowed' | 'stopped' {
    if (stopped) return 'ignored'
    const rawAttempt = event?.attempt
    if (typeof rawAttempt !== 'number' || !Number.isFinite(rawAttempt) || rawAttempt < 1) return 'ignored'
    const attempt = Math.floor(rawAttempt)
    const decision = decidePiStreamTruncationRetry({
      attempt,
      executedTool: options.hasExecutedTool(),
      trace: options.getTrace(),
      maxRetries: options.maxRetries,
      retryDelaysMs: options.retryDelaysMs,
    })
    if (decision.retry) {
      allowedRetries = attempt
      return 'allowed'
    }
    stopped = {
      attempt,
      decision,
      diagnostics: buildPiStreamTruncationDiagnostics({
        trace: options.getTrace(),
        attempt,
        executedTool: options.hasExecutedTool(),
        stopReason: decision.reason,
        maxRetries: options.maxRetries,
        retryDelaysMs: options.retryDelaysMs,
      }),
    }
    if (!abortScheduled) {
      abortScheduled = true
      schedule(() => {
        try {
          options.abortRetry()
        } catch (error) {
          // 中止失败不能让流程卡在重试链里：记一条 warn 继续，最终仍以截断错误收尾
          warn(`[pi-stream] 中止流截断重试失败: ${error instanceof Error ? error.message : String(error)}`)
        }
      })
    }
    return 'stopped'
  }

  return {
    handleRetryStart,
    takeStopped: () => {
      const current = stopped
      stopped = undefined
      return current
    },
    getAllowedRetries: () => allowedRetries,
    reset: () => {
      stopped = undefined
      allowedRetries = 0
      abortScheduled = false
    },
  }
}

/**
 * 为「已请求但没执行」的工具调用补写终态 toolResult（#40）。
 *
 * 复用 #36 的终态机制（`createTerminalToolResultMessage` + `settledToolCallIds` 去重），
 * 因此不会产生未配对 tool_calls：已有 toolResult 的调用跳过，已补写过的跳过。
 *
 * 「已有结果」不能只看 `inFlightToolCalls`：流在终止事件前断开时，参数完整的 toolCall
 * 从未收到 `tool_execution_start`，不在该集合里，却同样没有 toolResult（#47）。
 */
export function settleUnexecutedToolCalls(
  active: Pick<ActivePiSession, 'inFlightToolCalls' | 'settledToolCallIds' | 'sdkSessionId'> & {
    eventQueue?: { push: (value: SDKMessage) => void }
  },
  message: AssistantMessage,
  transcript: ReadonlyArray<{ role?: unknown; toolCallId?: unknown }> = [],
): string[] {
  const toolCallIdsWithResult = new Set<string>(active.inFlightToolCalls.keys())
  for (const entry of transcript) {
    if (entry.role === 'toolResult' && typeof entry.toolCallId === 'string') {
      toolCallIdsWithResult.add(entry.toolCallId)
    }
  }
  const settled: string[] = []
  for (const ref of collectToolCallsWithoutResult(message, toolCallIdsWithResult)) {
    if (active.settledToolCallIds.has(ref.toolCallId)) continue
    const toolResult = createTerminalToolResultMessage(
      ref.toolCallId,
      ref.toolName,
      active.sdkSessionId ?? '',
      'stream_truncated',
    )
    active.settledToolCallIds.add(ref.toolCallId)
    active.eventQueue?.push(toolResult)
    settled.push(ref.toolCallId)
  }
  return settled
}

/**
 * 是否需要暂存未结算 assistant 供重发时补齐（#47）。
 *
 * 只记录确实处于 `aborted` / `error` 且仍有未执行 toolCall 的消息，
 * 避免成功回合或纯文本错误留下指针，在后续轮次误配同名 toolCall。
 */
export function shouldTrackUnsettledTerminalAssistant(
  message: AssistantMessage | undefined,
  transcript: ReadonlyArray<{ role?: unknown; toolCallId?: unknown }>,
): message is AssistantMessage {
  if (!message || (message.stopReason !== 'aborted' && message.stopReason !== 'error')) return false
  const answered = new Set<string>()
  for (const entry of transcript) {
    if (entry.role === 'toolResult' && typeof entry.toolCallId === 'string') {
      answered.add(entry.toolCallId)
    }
  }
  return collectToolCallsWithoutResult(message, answered).length > 0
}

/** 把诊断附加到延迟终态的 assistant 错误消息与 result 上（#40）。 */
export function attachPiStreamTruncationDiagnosticsToTerminal<T extends SDKMessage>(
  message: T,
  baseErrorMessage: string,
  diagnostics: PiStreamTruncationDiagnostics,
): T {
  return attachPiStreamTruncationDiagnostics(message, baseErrorMessage, diagnostics) as T
}

/**
 * 判断一条错误文案是否「流截断」且允许重试（供上层复核，避免与 #41 的确定性停止打架）。
 */
export function isPiStreamTruncationRetryable(message: string | undefined): boolean {
  if (!isPiStreamTruncationError(message)) return false
  return isSafePiStreamTruncationRetry(message ?? '')
}

export function shouldMarkCompactionAfterCompletedTurn(
  terminalResult: SDKMessage | undefined,
  requiresOriginalTaskContinuation: boolean,
): boolean {
  return terminalResult?.type === 'result'
    && terminalResult.subtype === 'success'
    && !requiresOriginalTaskContinuation
}

/** Pi SDK 查询选项（扩展通用 AgentQueryInput） */
export interface PiAgentQueryOptions extends AgentQueryInput {
  apiKey: string
  baseUrl?: string
  provider: ProviderType
  /** OAuth credential coordination key; equals the selected Proma channel id. */
  channelId?: string
  channelName?: string
  maxTurns?: number
  permissionMode: PromaPermissionMode
  canUseTool?: (
    toolName: string,
    input: Record<string, unknown>,
    options: CanUseToolOptions,
  ) => Promise<PermissionResult>
  systemPrompt: string
  /** Proma 已验证的项目根 instruction files；不触发 Pi 的磁盘自动发现。 */
  projectInstructionFiles?: PromaProjectInstructionFile[]
  /** 用于 typed 文件工具的会话级子目录指令激活；不会解析 Bash。 */
  projectInstructionScope?: {
    projectRoot: string
    initialSources: ProjectInstructionSource[]
  }
  resumeSessionId?: string
  piAgentDir: string
  piSessionDir: string
  customTools?: ToolDefinition[]
  onSessionId?: (sdkSessionId: string, sessionFile?: string) => void
  /** Pi final assistant UI UUID → 持久树状 session entry ID。 */
  onPiEntryBindings?: (bindings: Record<string, string>) => void
  onModelResolved?: (model: string) => void
  onContextWindow?: (contextWindow: number) => void
  onRetry?: (update: import('./pi-retry-control').PiRetryUpdate) => void
  /** 渲染进程创建的本轮流式开始时间，用于隔离迟到的 native retry 事件。 */
  retryRunStartedAt?: number
  thinkingLevel?: AgentThinkingLevel
  maxBudgetUsd?: number
  outputFormat?: JsonSchemaOutputFormat
  /** Proma 聚合的附加目录；Pi 内置工具 factory 不接收多 root 参数，编排层会把它们注入 systemPrompt。 */
  additionalDirectories?: string[]
  additionalSkillPaths?: string[]
  /** 当前用户输入显式引用的 Skill name（兼容历史 slug 已在编排层归一化） */
  skillMentions?: string[]
  /** Persisted user-message UUID for turn-scoped Skill attribution. */
  initialUserMessageUuid?: string
  /** Workspace that owns `additionalSkillPaths`, used for relocatable Skill previews. */
  skillWorkspaceSlug?: string
  /** Skill 成功加载并注入 prompt 后回调。 */
  onSkillActivated?: (activations: SkillActivation[], userMessageUuid: string) => void
  proxyUrl?: string
  /** Pi 模型请求传输策略：auto / sse / websocket / websocket-cached */
  transport?: PiAgentTransport
  /** HTTP 头/响应体空闲超时，单位毫秒；0 表示交给 Pi SDK 禁用超时 */
  httpIdleTimeoutMs?: number
  /** WebSocket 建连超时，单位毫秒；0 表示交给 Pi SDK 禁用超时 */
  websocketConnectTimeoutMs?: number
  runtimeEnv?: AgentRuntimeEnv
  backgroundCommands?: PiBackgroundCommandClient
  /** 手动压缩请求：走 pi 原生 session.compact()，而非把 /compact 当普通 prompt 发给模型 */
  compactRequest?: boolean
  /** ChatGPT Codex Fast Mode；仅 openai-codex 的受支持模型实际注入 priority service tier。 */
  codexFastMode?: boolean
  /** Pi 的 OAuth credential store 使用真实 expires 和 refresh，不读取 ~/.pi。 */
  codexOAuthCredentials?: CodexOAuthCredentials
  /** Pi 运行中刷新 OAuth 后，将新凭据回写到 Proma 渠道存储。 */
  onCodexOAuthCredentialsRefreshed?: (credentials: CodexOAuthCredentials) => void | Promise<void>
  /** GitHub Copilot OAuth credential store 使用真实 expires、模型策略和 refresh，不读取 ~/.pi。 */
  githubCopilotOAuthCredentials?: GithubCopilotOAuthCredentials
  /** Pi 运行中刷新 GitHub Copilot OAuth 后，将新凭据及模型策略回写到 Proma 渠道存储。 */
  onGithubCopilotOAuthCredentialsRefreshed?: (credentials: GithubCopilotOAuthCredentials) => void | Promise<void>
  /** xAI OAuth credential store 使用真实 expires 和 refresh，不读取 ~/.pi。 */
  xaiOAuthCredentials?: XaiOAuthCredentials
  /** Pi 运行中刷新 xAI OAuth 后，将新凭据回写到 Proma 渠道存储。 */
  onXaiOAuthCredentialsRefreshed?: (credentials: XaiOAuthCredentials) => void | Promise<void>
  /** 会话级 OpenAI（Codex OAuth / Responses API）思考深度。 */
  openAIThinkingLevel?: AgentThinkingLevel
  /** 会话工作台 contextDir。任务账本写到这里的 tasks.jsonl，不进消息 JSONL，也不进 plan/。 */
  sessionContextDirectory?: string
}

interface ActivePiSession {
  session?: AgentSession
  resourceLoader?: ResourceLoader
  ready: Promise<AgentSession>
  resolveReady: (session: AgentSession) => void
  rejectReady: (error: unknown) => void
  abortRequested: boolean
  interrupting: boolean
  pendingInterruptPrompts: PendingInterruptPrompt[]
  interruptAbortPromise?: Promise<void>
  readySettled: boolean
  disposed: boolean
  runtimeGuard?: AgentRuntimeGuard
  skillWorkspaceSlug?: string
  additionalSkillPaths?: string[]
  pendingSkillActivations: PendingPromptSkillActivationTracker
  onSkillActivated?: (activations: SkillActivation[], userMessageUuid: string) => void
  /** 已收到 tool_execution_start 但尚未收到 tool_execution_end 的工具调用（toolCallId → 展示名）。 */
  inFlightToolCalls: Map<string, string>
  /** 已经补写过合成终态 tool_result 的 toolCallId，保证每个调用只有一条终态。 */
  settledToolCallIds: Set<string>
  /** 事件队列与 SDK 会话 ID，供 abort / 新 turn 接管时补写终态 tool_result。 */
  eventQueue?: AsyncQueue<SDKMessage>
  sdkSessionId?: string
  /**
   * 最近一次流异常终止的 assistant（参数完整但工具从未启动）。
   * 只留内存，不落盘；用户重发时据此在发送前的内存副本里补齐终态 toolResult。
   */
  lastUnsettledTerminalAssistant?: AssistantMessage
}

interface PendingInterruptPrompt {
  content: string
  skillActivationId?: number
  resolveAccepted: () => void
  rejectAccepted: (error: unknown) => void
}

type PromaTaskItem = SessionTaskItem

interface AssistantMessageState {
  uuid?: string
}

/**
 * 同一 assistant 流在 Pi native retry 前后必须复用 UUID：renderer 才能用恢复后的
 * partial/final frame 原地替换断流前的 partial，而不是把两段回答并排追加。
 */
export function createPiAssistantUuidTracker(createUuid: () => string = randomUUID): {
  get: () => string
  reset: () => void
} {
  let state: AssistantMessageState = {}

  return {
    get: () => {
      if (!state.uuid) state = { uuid: createUuid() }
      if (!state.uuid) throw new Error('Pi assistant message uuid 初始化失败')
      return state.uuid
    },
    reset: () => { state = {} },
  }
}

function toolCallDeltaFromPartial(event: Extract<AssistantMessageEvent, { type: 'toolcall_start' | 'toolcall_delta' }>): AgentToolCallDelta | undefined {
  const block = event.partial.content[event.contentIndex]
  if (!block || block.type !== 'toolCall') return undefined
  return {
    id: block.id,
    name: displayToolName(block.name, block.arguments as Record<string, unknown>),
    ...(event.type === 'toolcall_delta' ? {} : { arguments: {} }),
  }
}

/** Extract only the small structured delta from Pi's cumulative message_update event. */
export function serializePiAssistantDelta(event: AssistantMessageEvent): AgentAssistantDelta | undefined {
  switch (event.type) {
    case 'start': return { type: 'start' }
    case 'text_start': return { type: 'text_start', contentIndex: event.contentIndex }
    case 'text_delta': return { type: 'text_delta', contentIndex: event.contentIndex, delta: event.delta }
    case 'text_end': return { type: 'text_end', contentIndex: event.contentIndex, content: event.content }
    case 'thinking_start': return { type: 'thinking_start', contentIndex: event.contentIndex }
    case 'thinking_delta': return { type: 'thinking_delta', contentIndex: event.contentIndex, delta: event.delta }
    case 'thinking_end': return { type: 'thinking_end', contentIndex: event.contentIndex, content: event.content }
    case 'toolcall_start': {
      const toolCall = toolCallDeltaFromPartial(event)
      return { type: 'toolcall_start', contentIndex: event.contentIndex, ...(toolCall ? { toolCall } : {}) }
    }
    case 'toolcall_delta': {
      const toolCall = toolCallDeltaFromPartial(event)
      return { type: 'toolcall_delta', contentIndex: event.contentIndex, delta: event.delta, ...(toolCall ? { toolCall } : {}) }
    }
    case 'toolcall_end':
      return {
        type: 'toolcall_end',
        contentIndex: event.contentIndex,
        toolCall: {
          id: event.toolCall.id,
          name: displayToolName(event.toolCall.name, event.toolCall.arguments as Record<string, unknown>),
          arguments: event.toolCall.arguments as Record<string, unknown>,
        },
      }
    default:
      return undefined
  }
}

export interface PiRemoteConnectionSettings {
  httpProxy?: string
  transport?: PiAgentTransport
  httpIdleTimeoutMs?: number
  websocketConnectTimeoutMs?: number
}

interface AsyncQueue<T> {
  push: (value: T) => void
  fail: (error: unknown) => void
  close: () => void
  next: () => Promise<IteratorResult<T>>
}

function getCaseInsensitiveRuntimeEnvValue(env: Record<string, string> | undefined, key: string): string | undefined {
  if (!env) return undefined
  const exact = env[key]
  if (exact) return exact
  const foundKey = Object.keys(env).find((name) => name.toLowerCase() === key.toLowerCase())
  const value = foundKey ? env[foundKey] : undefined
  return value || undefined
}

function normalizeProxyUrl(proxyUrl: string | undefined): string | undefined {
  const trimmed = proxyUrl?.trim()
  return trimmed ? trimmed : undefined
}

function resolvePiHttpProxy(input: Pick<PiAgentQueryOptions, 'proxyUrl' | 'runtimeEnv'>): string | undefined {
  return normalizeProxyUrl(input.proxyUrl)
    ?? normalizeProxyUrl(getCaseInsensitiveRuntimeEnvValue(input.runtimeEnv?.env, 'HTTPS_PROXY'))
    ?? normalizeProxyUrl(getCaseInsensitiveRuntimeEnvValue(input.runtimeEnv?.env, 'HTTP_PROXY'))
    ?? normalizeProxyUrl(getCaseInsensitiveRuntimeEnvValue(input.runtimeEnv?.env, 'ALL_PROXY'))
}

function isNonNegativeFiniteNumber(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0
}

export function buildPiRemoteConnectionSettings(
  input: Pick<
    PiAgentQueryOptions,
    'provider' | 'proxyUrl' | 'runtimeEnv' | 'transport' | 'httpIdleTimeoutMs' | 'websocketConnectTimeoutMs'
  >,
): PiRemoteConnectionSettings {
  const httpProxy = resolvePiHttpProxy(input)
  // Node/Electron 的 WebSocket 不支持请求级 HTTP 代理注入；有代理的 Codex
  // 默认改走可由 undici dispatcher 承载的 SSE。用户显式选择 transport 时保留其意图。
  const transport = input.transport ?? (httpProxy && input.provider === 'openai-codex' ? 'sse' : undefined)
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(transport ? { transport } : {}),
    ...(isNonNegativeFiniteNumber(input.httpIdleTimeoutMs) ? { httpIdleTimeoutMs: input.httpIdleTimeoutMs } : {}),
    ...(isNonNegativeFiniteNumber(input.websocketConnectTimeoutMs)
      ? { websocketConnectTimeoutMs: input.websocketConnectTimeoutMs }
      : {}),
  }
}

function createAsyncQueue<T>(): AsyncQueue<T> {
  const values: T[] = []
  const waiters: Array<(result: IteratorResult<T>) => void> = []
  let closed = false
  let failure: unknown

  const flush = (): void => {
    while (waiters.length > 0 && (values.length > 0 || closed || failure)) {
      const waiter = waiters.shift()!
      if (values.length > 0) {
        waiter({ value: values.shift()!, done: false })
      } else if (failure) {
        const err = failure
        failure = undefined
        Promise.resolve().then(() => { throw err }).catch(() => {})
        waiter(Promise.reject(err) as unknown as IteratorResult<T>)
      } else {
        waiter({ value: undefined, done: true })
      }
    }
  }

  return {
    push(value) {
      if (closed) return
      values.push(value)
      flush()
    },
    fail(error) {
      if (closed) return
      failure = error
      closed = true
      flush()
    },
    close() {
      closed = true
      flush()
    },
    next() {
      if (values.length > 0) {
        return Promise.resolve({ value: values.shift()!, done: false })
      }
      if (failure) {
        const err = failure
        failure = undefined
        return Promise.reject(err)
      }
      if (closed) {
        return Promise.resolve({ value: undefined, done: true })
      }
      return new Promise<IteratorResult<T>>((resolve) => waiters.push(resolve))
    },
  }
}

const SESSION_READY_TIMEOUT_MS = 60_000
const SKILL_COMMAND_PATTERN = /\/skill:([A-Za-z0-9][A-Za-z0-9._-]*)/g

function createActivePiSession(): ActivePiSession {
  let resolveReady!: (session: AgentSession) => void
  let rejectReady!: (error: unknown) => void
  const ready = new Promise<AgentSession>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  ready.catch(() => {})
  return {
    ready,
    resolveReady,
    rejectReady,
    abortRequested: false,
    interrupting: false,
    pendingInterruptPrompts: [],
    pendingSkillActivations: new PendingPromptSkillActivationTracker(),
    inFlightToolCalls: new Map<string, string>(),
    settledToolCallIds: new Set<string>(),
    readySettled: false,
    disposed: false,
  }
}

function resolveActiveReady(active: ActivePiSession, session: AgentSession): void {
  if (active.readySettled) return
  active.readySettled = true
  active.resolveReady(session)
}

function rejectActiveReady(active: ActivePiSession, error: unknown): void {
  if (active.readySettled) return
  active.readySettled = true
  active.rejectReady(error)
}

function createAbortError(): Error {
  const error = new Error('Agent 执行已停止')
  error.name = 'AbortError'
  return error
}

function rejectPendingInterruptPrompts(active: ActivePiSession, error: unknown): void {
  const pending = active.pendingInterruptPrompts.splice(0)
  for (const prompt of pending) {
    active.pendingSkillActivations.discard(prompt.skillActivationId)
    prompt.rejectAccepted(error)
  }
}

/** 工具调用的四种终态里，只有「已中止」「新 turn 接管」「流截断」不会由 Pi 自己产出 toolResult。 */
export type PiToolTerminalReason = 'aborted' | 'interrupted' | 'stream_truncated'

const PI_TOOL_TERMINAL_TEXT: Record<PiToolTerminalReason, string> = {
  aborted: '工具执行已被用户中止，未产生结果。',
  interrupted: '工具执行已被新消息接管，未产生结果。',
  stream_truncated: '响应流在结束事件前中断，该工具调用未被执行，未产生结果。',
}

/**
 * 为一个从未收到终态的工具调用补写唯一一条 tool_result。
 * Pi 的 parallel 分支在 tool_execution_start 之后遇到 abort 会直接 break，
 * 这些调用既没有 tool_execution_end 也不会有 toolResult 消息，必须由适配器补齐。
 */
export function createTerminalToolResultMessage(
  toolCallId: string,
  toolName: string,
  sessionId: string,
  reason: PiToolTerminalReason,
): SDKMessage {
  return {
    type: 'user',
    message: {
      content: [{
        type: 'tool_result',
        tool_use_id: toolCallId,
        content: [{ type: 'text', text: PI_TOOL_TERMINAL_TEXT[reason] }],
        is_error: true,
      }],
    },
    tool_use_result: { terminalReason: reason, toolName },
    parent_tool_use_id: null,
    session_id: sessionId,
    uuid: randomUUID(),
  } as unknown as SDKMessage
}

/**
 * 找出「只有工具调用、没有配对结果」的历史消息（#9 发送前校验）。
 *
 * Pi 会把 transcript 原样发给 provider；只要有一条 `toolCall` 缺少对应 `toolResult`，
 * 上游就会以 400 拒绝整轮请求（`tool_use must be followed by tool_result`），
 * 而模型侧永远看不到是哪一条缺失，用户只会看到一条无法归因的执行错误。
 *
 * 只按 `toolCallId` 判定配对、不区分结果来源：适配器补写的合成终态
 * （`createTerminalToolResultMessage`）与 Pi 自己产出的结果一视同仁，
 * 因此 t13 的补写不会被误判为未配对。
 *
 * `stopReason` 为 `aborted` / `error` 的 assistant 不计入：pi-ai 的 `transformMessages`
 * 会整条丢弃它们，补齐它们的 toolResult 反而会变成上游拒绝的孤儿 `function_call_output`（#47）。
 */
export function findUnpairedToolCalls(
  messages: ReadonlyArray<{ role?: unknown; content?: unknown; toolCallId?: unknown; stopReason?: unknown }>,
): string[] {
  const pending = new Map<string, string>()
  for (const message of messages) {
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      const stopReason = message.stopReason
      if (stopReason === 'aborted' || stopReason === 'error') continue
      for (const block of message.content as ReadonlyArray<{ type?: unknown; id?: unknown; name?: unknown }>) {
        if (block?.type === 'toolCall' && typeof block.id === 'string') {
          pending.set(block.id, typeof block.name === 'string' ? block.name : 'unknown')
        }
      }
      continue
    }
    // 结果可能出现在 toolResult 消息上；缺失时保留在 pending 里供调用方报错。
    if (message.role === 'toolResult' && typeof message.toolCallId === 'string') {
      pending.delete(message.toolCallId)
    }
  }
  return [...pending.entries()].map(([toolCallId, toolName]) => (
    toolName === 'unknown' ? toolCallId : `${toolName}(${toolCallId})`
  ))
}

/**
 * 发往上游前，把内存副本修成 pi-ai `transformMessages` 实际会发出的形态（#47）。
 *
 * 只返回新数组，不改传入的消息对象：transcript 原件继续落盘，诊断与历史回放不受影响。
 *
 * pi-ai 的第二遍会 `continue` 掉 `stopReason` 为 `aborted` / `error` 的整条 assistant，
 * 却无条件保留紧随其后的 toolResult，于是上游收到没有 `function_call` 的孤儿
 * `function_call_output` 并返回 400（`tool_call_id is not found`）。
 *
 * 选方案 B（移除）而不是方案 A（把 stopReason 改写成 `toolUse` 并补占位结果）：
 * 这些 assistant 是不完整的轮次，pi-ai 丢弃它们正是为了避免重放残缺内容
 * （例如 reasoning 没有后续 item）；改写成 `toolUse` 会把这段残缺内容重新发给上游。
 * 移除保持「toolCall 与 toolResult 成对进出」。
 * 同时丢掉没有任何 assistant toolCall 对应的孤儿 toolResult：pi-ai 会原样转发它，
 * 上游同样以 `tool_call_id is not found` 拒绝。
 * 这样预检看到的序列与最终发给上游的序列一致，也不会触发不可重试的阻断错误。
 */
export function reconcileAbortedToolCalls<T extends {
  role?: unknown
  content?: unknown
  toolCallId?: unknown
  stopReason?: unknown
}>(messages: readonly T[]): T[] {
  const requestedToolCallIds = new Set<string>()
  const droppedToolCallIds = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
    const target = message.stopReason === 'aborted' || message.stopReason === 'error'
      ? droppedToolCallIds
      : requestedToolCallIds
    for (const block of message.content as ReadonlyArray<{ type?: unknown; id?: unknown }>) {
      if (block?.type === 'toolCall' && typeof block.id === 'string') target.add(block.id)
    }
  }
  const reconciled: T[] = []
  for (const message of messages) {
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      if (message.stopReason === 'aborted' || message.stopReason === 'error') {
        const keptContent = (message.content as ReadonlyArray<unknown>).filter((block) => {
          if (!block || typeof block !== 'object') return true
          return (block as { type?: unknown }).type !== 'toolCall'
        })
        if (keptContent.length === 0) continue
        reconciled.push(keptContent.length === message.content.length ? message : { ...message, content: keptContent })
        continue
      }
    }
    if (
      message.role === 'toolResult'
      && typeof message.toolCallId === 'string'
      && (droppedToolCallIds.has(message.toolCallId) || !requestedToolCallIds.has(message.toolCallId))
    ) {
      continue
    }
    reconciled.push(message)
  }
  return reconciled
}

/**
 * 流异常终止后，用户重发前补齐「参数完整但从未执行」的工具调用的终态结果（#47）。
 *
 * 只作用于内存副本：返回新数组，原 transcript 不改。占位结果紧跟在对应 assistant 之后，
 * 且 stopReason 保持 `aborted` / `error`，随后的 `reconcileAbortedToolCalls` 会把这对
 * toolCall / toolResult 一起移除，因此不会以孤儿 `function_call_output` 发给上游。
 * 若投影替换数组后找不到同一 assistant 对象（锚点丢失），直接原样返回，
 * 既不追加到末尾，也不按 toolCall id 匹配到其他 assistant。
 */
export function appendMissingTerminalToolResults<T extends {
  role?: unknown
  content?: unknown
  toolCallId?: unknown
  stopReason?: unknown
}>(
  messages: readonly T[],
  terminalAssistant: { role?: unknown; content?: unknown; stopReason?: unknown } | undefined,
): T[] {
  if (!terminalAssistant || !Array.isArray(terminalAssistant.content)) return [...messages]
  const stopReason = terminalAssistant.stopReason
  if (stopReason !== 'aborted' && stopReason !== 'error') return [...messages]
  const answered = new Set<string>()
  for (const message of messages) {
    if (message.role === 'toolResult' && typeof message.toolCallId === 'string') answered.add(message.toolCallId)
  }
  const missing: Array<{ id: string; name: string }> = []
  for (const block of terminalAssistant.content as ReadonlyArray<{ type?: unknown; id?: unknown; name?: unknown }>) {
    if (block?.type !== 'toolCall' || typeof block.id !== 'string' || answered.has(block.id)) continue
    missing.push({ id: block.id, name: typeof block.name === 'string' && block.name.length > 0 ? block.name : 'tool' })
  }
  if (missing.length === 0) return [...messages]
  const anchorIndex = messages.lastIndexOf(terminalAssistant as T)
  const placeholders = missing.map((ref) => ({
    role: 'toolResult',
    toolCallId: ref.id,
    toolName: ref.name,
    content: [{ type: 'text', text: PI_TOOL_TERMINAL_TEXT.stream_truncated }],
    isError: true,
    timestamp: Date.now(),
  })) as unknown as T[]
  if (anchorIndex < 0) return [...messages]
  return [
    ...messages.slice(0, anchorIndex + 1),
    ...placeholders,
    ...messages.slice(anchorIndex + 1),
  ]
}

/**
 * 构造 #9 的「历史消息缺少工具调用配对」可恢复错误。
 *
 * 文案必须命中 `UNPAIRED_TOOL_CALLS_PATTERN`，让既有分类把它映射成
 * `unpaired_tool_calls`（可压缩上下文 / 在新会话重试），而不是泛化的执行错误。
 */
export function createUnpairedToolCallsError(unpairedToolCalls: readonly string[]): Error {
  return new Error(
    `历史消息中的工具调用缺少对应的工具调用响应（unpaired tool calls）：${unpairedToolCalls.join('、')}。`
    + '上游会以 400 拒绝该请求；已阻止发送这条已知无效的消息序列，'
    + '请压缩上下文后重试，或在新的会话中继续。',
  )
}

/**
 * 把所有仍处于 in-flight 的工具调用收敛成明确终态。
 * 每个 toolCallId 只会补写一次，重复调用（例如 abort 与 agent_end 先后触发）不会产生重复结果。
 */
export function settleInFlightToolCalls(
  // 只依赖队列的 push 能力：测试与调用方无需构造完整 AsyncQueue。
  active: Pick<ActivePiSession, 'inFlightToolCalls' | 'settledToolCallIds' | 'sdkSessionId'> & {
    eventQueue?: { push: (value: SDKMessage) => void }
  },
  reason: PiToolTerminalReason,
): string[] {
  const queue = active.eventQueue
  const sessionId = active.sdkSessionId
  if (!queue || !sessionId) {
    active.inFlightToolCalls.clear()
    return []
  }
  const settled: string[] = []
  for (const [toolCallId, toolName] of [...active.inFlightToolCalls]) {
    active.inFlightToolCalls.delete(toolCallId)
    if (active.settledToolCallIds.has(toolCallId)) continue
    active.settledToolCallIds.add(toolCallId)
    queue.push(createTerminalToolResultMessage(toolCallId, toolName, sessionId, reason))
    settled.push(toolCallId)
  }
  return settled
}

async function waitForActiveSession(active: ActivePiSession): Promise<AgentSession> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      active.ready,
      new Promise<AgentSession>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Agent 会话初始化超时，请稍后重试')), SESSION_READY_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function findSessionFile(sessionDir: string, sdkSessionId: string): string | undefined {
  if (!existsSync(sessionDir)) return undefined
  for (const entry of readdirSync(sessionDir)) {
    if (entry.endsWith('.jsonl') && entry.includes(sdkSessionId)) {
      return join(sessionDir, entry)
    }
  }
  return undefined
}

function isPathWithinRoot(path: string, root: string): boolean {
  if (path === root) return true
  const rel = relative(root, path)
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel)
}

function buildAllowedSkillRoots(additionalSkillPaths: string[] | undefined): string[] {
  return (additionalSkillPaths ?? [])
    .map((path) => resolveGuardedRealPath(path))
    .filter((path, index, arr) => arr.indexOf(path) === index)
}

function isPromaSkillPath(path: string | undefined, allowedRoots: string[]): boolean {
  if (!path || allowedRoots.length === 0) return false
  const guardedPath = resolveGuardedRealPath(path)
  return allowedRoots.some((root) => isPathWithinRoot(guardedPath, root))
}

function createPromaSkillsOverride(additionalSkillPaths: string[] | undefined): (base: SkillLoadResult) => SkillLoadResult {
  const allowedRoots = buildAllowedSkillRoots(additionalSkillPaths)
  return (base) => ({
    skills: base.skills.filter((skill) =>
      isPromaSkillPath(skill.filePath, allowedRoots) || isPromaSkillPath(skill.baseDir, allowedRoots)),
    diagnostics: base.diagnostics.filter((diagnostic) => isPromaSkillPath(diagnostic.path, allowedRoots)),
  })
}

function stripSkillFrontmatter(content: string): string {
  const normalized = content.replace(/^\uFEFF/, '')
  const frontmatter = normalized.match(/^---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/)
  return frontmatter ? normalized.slice(frontmatter[0].length) : content
}

function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function skillCommandAliases(skill: Skill): string[] {
  const aliases = [skill.name, basename(skill.baseDir), basename(dirname(skill.filePath))]
  return aliases.filter((alias, index, arr) => Boolean(alias) && arr.indexOf(alias) === index)
}

function extractSkillCommandNames(prompt: string): string[] {
  const names: string[] = []
  const seen = new Set<string>()
  for (const match of prompt.matchAll(SKILL_COMMAND_PATTERN)) {
    const name = match[1]?.trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

function buildSkillLookup(skills: Skill[]): Map<string, Skill> {
  const lookup = new Map<string, Skill>()
  for (const skill of skills) {
    for (const alias of skillCommandAliases(skill)) {
      if (!lookup.has(alias)) lookup.set(alias, skill)
    }
  }
  return lookup
}

function formatSkillForPrompt(skill: Skill): string | undefined {
  try {
    const body = stripSkillFrontmatter(readFileSync(skill.filePath, 'utf-8')).trim()
    return `<skill name="${escapeXmlAttribute(skill.name)}" location="${escapeXmlAttribute(skill.filePath)}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`
  } catch (error) {
    console.warn(`[Pi SDK] Skill 展开失败: ${skill.filePath}`, error)
    return undefined
  }
}

interface PreparedPromptWithSkills {
  content: string
  activations: SkillActivation[]
}

function mergePreparedPrompts(
  base: PreparedPromptWithSkills,
  extra: PreparedPromptWithSkills,
): PreparedPromptWithSkills {
  if (extra.content === base.content && extra.activations.length === 0) return base
  const seen = new Set(base.activations.map((activation) => activation.slug))
  return {
    content: extra.content,
    activations: [
      ...base.activations,
      ...extra.activations.filter((activation) => !seen.has(activation.slug)),
    ],
  }
}

async function preparePromptWithPromaSkills(
  resourceLoader: ResourceLoader,
  prompt: string,
  explicitSkillNames?: string[],
  workspaceSlug?: string,
  additionalSkillPaths?: string[],
): Promise<PreparedPromptWithSkills> {
  await resourceLoader.reload()

  const requestedNames = explicitSkillNames?.length ? explicitSkillNames : extractSkillCommandNames(prompt)
  const workflowSkillsDir = additionalSkillPaths?.find((path) => path.trim() !== '')
  const workflowPrepared = preparePmWorkflowSkillPrompt(prompt, explicitSkillNames, workflowSkillsDir, workspaceSlug)
  if (requestedNames.length === 0) return workflowPrepared

  const skillLookup = buildSkillLookup(resourceLoader.getSkills().skills)
  const blocks: string[] = []
  const activations: SkillActivation[] = []
  const injectedSkillNames = new Set<string>(workflowPrepared.activations.map((activation) => activation.name))

  for (const requestedName of requestedNames) {
    const skill = skillLookup.get(requestedName)
    if (!skill || injectedSkillNames.has(skill.name)) continue
    const block = formatSkillForPrompt(skill)
    if (!block) continue
    injectedSkillNames.add(skill.name)
    const activation = createSkillActivationFromPath(
      skill.filePath,
      'explicit',
      skill.name,
      workspaceSlug,
    )
    if (activation) activations.push(activation)
    blocks.push(block)
  }

  if (blocks.length === 0) return workflowPrepared
  return mergePreparedPrompts(workflowPrepared, {
    content: `${blocks.join('\n\n')}\n\n${workflowPrepared.content}`,
    activations,
  })
}

function getPiUserMessageText(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined
  const userMessage = message as { role?: unknown; content?: unknown }
  if (userMessage.role !== 'user' || !Array.isArray(userMessage.content)) return undefined
  const text = userMessage.content
    .filter((block): block is { type: 'text'; text: string } => (
      Boolean(block)
      && typeof block === 'object'
      && (block as { type?: unknown }).type === 'text'
      && typeof (block as { text?: unknown }).text === 'string'
    ))
    .map((block) => block.text)
    .join('')
  return text || undefined
}

function registerPromptSkillActivations(
  active: ActivePiSession,
  prompt: string,
  userMessageUuid: string | undefined,
  activations: SkillActivation[],
): number | undefined {
  if (!userMessageUuid) return undefined
  return active.pendingSkillActivations.register(prompt, userMessageUuid, activations)
}

function realpathIfExists(path: string): string | undefined {
  try {
    return realpathSync.native(path)
  } catch {
    return undefined
  }
}

function findNearestExistingPath(path: string): string | undefined {
  let current = path
  while (true) {
    try {
      lstatSync(current)
      return current
    } catch {
      const parent = dirname(current)
      if (parent === current) return undefined
      current = parent
    }
  }
}

function resolveGuardedRealPath(path: string): string {
  const resolved = resolve(path)
  const exact = realpathIfExists(resolved)
  if (exact) return exact

  const nearestExisting = findNearestExistingPath(resolved)
  if (!nearestExisting) return resolved

  const nearestReal = realpathIfExists(nearestExisting)
  if (!nearestReal) return resolved

  const tail = relative(nearestExisting, resolved)
  return tail ? resolve(nearestReal, tail) : nearestReal
}

interface ToolWrapOptions {
  canUseTool?: PiAgentQueryOptions['canUseTool']
}

function wrapToolWithPermission<TParams extends TSchema, TDetails, TState>(
  definition: ToolDefinition<TParams, TDetails, TState>,
  options: ToolWrapOptions,
): ToolDefinition<TParams, TDetails, TState> {
  const canUseTool = options.canUseTool
  const executionMode = 'sequential' as const
  if (!canUseTool) return { ...definition, executionMode }
  return {
    ...definition,
    executionMode,
    async execute(toolCallId, params, signal, onUpdate, ctx): Promise<AgentToolResult<TDetails>> {
      const rawInput = params as Record<string, unknown>
      let updatedParams = rawInput
      if (canUseTool) {
        const permission = await canUseTool(displayToolName(definition.name, rawInput), normalizePermissionInput(definition.name, rawInput), {
          signal: signal ?? new AbortController().signal,
          toolUseID: toolCallId,
          displayName: definition.label,
          description: definition.description,
        })
        if (permission.behavior === 'deny') {
          throw new Error(permission.message)
        }
        updatedParams = restorePiInput(definition.name, rawInput, permission.updatedInput)
      }
      return definition.execute(
        toolCallId,
        updatedParams as typeof params,
        signal,
        onUpdate as AgentToolUpdateCallback<TDetails> | undefined,
        ctx,
      ) as Promise<AgentToolResult<TDetails>>
    },
  }
}

function createJsonToolResult(payload: unknown): AgentToolResult<unknown> {
  const serialized = serializePiToolResultPayload(payload)
  return {
    content: [{ type: 'text', text: serialized.text }],
    details: serialized.details,
  } as AgentToolResult<unknown>
}

function createTextToolResult(text: string, details?: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: 'text', text }],
    ...(details === undefined ? {} : { details: normalizePiToolResultDetails(details) }),
  } as AgentToolResult<unknown>
}

function createTerminatingJsonToolResult(payload: unknown): AgentToolResult<unknown> {
  return {
    ...createJsonToolResult(payload),
    // Compaction must run only after the active Pi agent loop has settled. Continuing
    // this turn would otherwise race with session.compact(), which aborts that loop.
    terminate: true,
  } as AgentToolResult<unknown>
}

export const PI_COMPACTION_CONTINUATION_PROMPT = `<proma_compaction_continuation>
当前会话上下文已经安全压缩。请依据压缩摘要、保留的最近上下文和已持久化的交接状态，继续完成原始用户任务。

- 不要重复已经完成或已提交的操作；先核验当前状态。
- 若仍有工作，立即执行下一项具体行动。
- 只有原始需求全部完成时才给出最终答复；若确实受阻，明确说明阻塞原因。
</proma_compaction_continuation>`

export function planPiCompactionContinuation(options: {
  continuationCount: number
  abortRequested: boolean
  runtimeLimitReached: boolean
}):
  | { shouldContinue: true; prompt: string }
  | { shouldContinue: false; reason: 'aborted' | 'runtime_limit' | 'continuation_limit' } {
  if (options.abortRequested) return { shouldContinue: false, reason: 'aborted' }
  if (options.runtimeLimitReached) return { shouldContinue: false, reason: 'runtime_limit' }
  if (options.continuationCount >= MAX_AUTOMATIC_COMPACTION_CONTINUATIONS) {
    return { shouldContinue: false, reason: 'continuation_limit' }
  }
  return { shouldContinue: true, prompt: PI_COMPACTION_CONTINUATION_PROMPT }
}

export function canRunCurrentSessionCompaction(toolNames: string[]): boolean {
  return toolNames.length === 1 && toolNames[0] === 'CompactContext'
}

/** AskUserQuestion 必须暂停整个工具批次，不能与后续动作混合执行。 */
export function shouldBlockToolForAskUserQuestion(toolNames: string[], toolName: string): boolean {
  return toolName !== 'AskUserQuestion'
    && toolNames.includes('AskUserQuestion')
    && toolNames.length > 1
}

/**
 * Pi emits `agent_end` before it decides whether an error needs overflow
 * compaction. Keep this one error class local until the matching compaction
 * lifecycle reaches a terminal state, otherwise the outer orchestrator can
 * dispose the session before Pi calls `agent.continue()`.
 */
function isPiContextOverflow(message: AssistantMessage, contextWindow: number | undefined): boolean {
  if (message.stopReason === 'error' && isPromptTooLongError(message.errorMessage)) return true

  if (contextWindow && message.stopReason === 'length' && message.usage?.output === 0) {
    const inputTokens = (message.usage.input ?? 0) + (message.usage.cacheRead ?? 0)
    return inputTokens >= contextWindow * 0.99
  }

  return false
}

export function shouldDeferPiOverflowTerminalMessage(
  message: AssistantMessage,
  contextWindow: number | undefined,
): boolean {
  return message.stopReason !== 'stop' && isPiContextOverflow(message, contextWindow)
}

export function shouldDeferPiOverflowTerminalError(
  message: AssistantMessage | undefined,
  contextWindow: number | undefined,
  willRetry: boolean,
  abortRequested: boolean,
): boolean {
  return !willRetry && !abortRequested && !!message && shouldDeferPiOverflowTerminalMessage(message, contextWindow)
}

function installCurrentSessionCompactionHooks(session: AgentSession): void {
  const previousBeforeToolCall = session.agent.beforeToolCall
  session.agent.beforeToolCall = async (context, signal) => {
    const previousResult = await previousBeforeToolCall?.(context, signal)
    if (previousResult?.block) return previousResult

    const toolNames = context.assistantMessage.content
      .filter((block) => block.type === 'toolCall')
      .map((block) => block.name)
    if (shouldBlockToolForAskUserQuestion(toolNames, context.toolCall.name)) {
      return {
        block: true,
        reason: 'AskUserQuestion 会暂停 Agent，不能与其他工具在同一批次执行。请在收到用户回答后再调用后续工具。',
      }
    }

    if (context.toolCall.name !== 'CompactContext') return previousResult
    if (canRunCurrentSessionCompaction(toolNames)) return previousResult

    // Pi only honors terminate when every tool in a batch is terminating. Rejecting
    // a mixed batch prevents more tool work or another model turn before compaction.
    return {
      block: true,
      reason: 'CompactContext 必须单独调用。请先完成当前工具批次，在下一回合仅调用 CompactContext。',
    }
  }
}

/**
 * Creates a session-scoped compaction control. The callback is closed over by one
 * query invocation, so a model cannot select or compact any other user session.
 */
export function buildCurrentSessionCompactionTool(
  sdk: PiSdk,
  requestCompaction: () => void,
  canUseTool: PiAgentQueryOptions['canUseTool'],
): ToolDefinition {
  const definition = sdk.defineTool({
    name: 'CompactContext',
    label: '压缩当前会话上下文',
    description: 'Compact only the current Pi Agent session after this turn finishes. Before calling, persist a durable handoff or checkpoint to the session workbench or project files as appropriate. pi-agent will compact the current session, then automatically continue the original task from the compacted context.',
    promptSnippet: 'CompactContext: after persisting a durable handoff/checkpoint, compact the current session context. pi-agent will automatically continue the original task after compaction.',
    parameters: Type.Object({}),
    async execute() {
      requestCompaction()
      return createTerminatingJsonToolResult({
        status: 'scheduled',
        message: '将在当前 Agent 回合安全结束后压缩当前会话上下文，并自动从已持久化的交接状态继续原始任务。',
      })
    },
  })

  return wrapToolWithPermission(
    definition as unknown as ToolDefinition<TSchema, unknown, unknown>,
    { canUseTool },
  ) as ToolDefinition
}

function isCompactionNoopError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /nothing to compact|already compacted/i.test(message)
}

function createCompactionNoopMessage(sessionId: string, error: unknown): SDKMessage {
  const message = error instanceof Error ? error.message : String(error)
  return {
    type: 'system',
    subtype: 'status',
    session_id: sessionId,
    compact_result: 'noop',
    message: /already compacted/i.test(message)
      ? '当前上下文已经压缩过，无需重复压缩。'
      : '当前上下文较小，暂时无需压缩。',
  } as unknown as SDKMessage
}

export async function compactCurrentSessionAfterTurn(
  session: Pick<AgentSession, 'compact' | 'sessionId'>,
  onNoop: (message: SDKMessage) => void,
): Promise<'compacted' | 'noop'> {
  try {
    await session.compact()
    return 'compacted'
  } catch (error) {
    if (!isCompactionNoopError(error)) throw error
    onNoop(createCompactionNoopMessage(session.sessionId, error))
    return 'noop'
  }
}

function createCompactionContinuationLimitResult(sessionId: string): SDKMessage {
  return {
    type: 'result',
    subtype: 'error_during_execution',
    terminal_reason: 'compaction_continuation_limit',
    errors: [`自动压缩续跑已达上限（${MAX_AUTOMATIC_COMPACTION_CONTINUATIONS} 次），任务未确认完成。请检查当前状态后继续。`],
    session_id: sessionId,
  } as unknown as SDKMessage
}

function stringFromInput(input: Record<string, unknown>, keys: string[], fallback = ''): string {
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number') return String(value)
  }
  return fallback
}

/**
 * 使用 Pi 的 toolCallId 作为默认任务 ID，让 tool_use 和 TaskCreate 结果从流开始就稳定关联。
 * 显式 ID 仅为旧调用格式保留兼容，不应覆盖正常的 opaque toolCallId。
 */
export function resolvePromaTaskId(input: Record<string, unknown>, toolCallId: string): string {
  const explicit = stringFromInput(input, ['id', 'taskId', 'task_id'])
  if (toolCallId.trim() && explicit && explicit !== toolCallId) return toolCallId
  return explicit || toolCallId
}

function normalizeTaskStatus(value: unknown, fallback: SessionTaskStatus): SessionTaskStatus {
  if (
    value === 'pending' ||
    value === 'in_progress' ||
    value === 'completed' ||
    value === 'blocked' ||
    value === 'cancelled' ||
    value === 'error' ||
    value === 'deleted'
  ) {
    return value
  }
  return fallback
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.map((item) => String(item).trim()).filter(Boolean)
}

interface SessionTaskLedgerBinding {
  sessionId: string
  /** 会话工作台 contextDir；缺省时任务只留在本次进程内存，不回写消息 JSONL。 */
  contextDir?: string
}

function assertTaskLedgerDirectory(contextDir: string | undefined): void {
  if (!contextDir) return
  if (!existsSync(contextDir)) return
  if (!statSync(contextDir).isDirectory()) {
    throw new Error(`任务账本目录不可用: ${contextDir}`)
  }
}

function bindSessionTaskLedger(binding: SessionTaskLedgerBinding): {
  tasks: Map<string, PromaTaskItem>
  commit: (op: SessionTaskOp, task: PromaTaskItem) => void
} {
  assertTaskLedgerDirectory(binding.contextDir)
  const filePath = binding.contextDir ? resolveSessionTasksPath(binding.contextDir) : undefined
  if (filePath && existsSync(filePath) && !statSync(filePath).isFile()) {
    throw new Error(`任务账本路径不是文件: ${filePath}`)
  }
  const tasks = filePath ? loadSessionTasks(filePath) : new Map<string, PromaTaskItem>()
  return {
    tasks,
    commit(op, task) {
      if (!filePath) {
        tasks.set(task.id, task)
        return
      }
      const event: SessionTaskEvent = {
        v: 1,
        ts: Date.now(),
        sessionId: binding.sessionId,
        op,
        task,
      }
      appendSessionTaskEvent(filePath, event)
      tasks.set(task.id, task)
    },
  }
}

interface TaskToolSdk {
  defineTool(definition: ToolDefinition): ToolDefinition
}

const fallbackPiSdk: TaskToolSdk = {
  defineTool(definition: ToolDefinition): ToolDefinition {
    return definition
  },
}

export function createPromaTaskTools(ledger: SessionTaskLedgerBinding, sdk: TaskToolSdk = fallbackPiSdk): ToolDefinition[] {
  const { tasks, commit } = bindSessionTaskLedger(ledger)

  const definitions = [
    sdk.defineTool({
      name: 'EnterPlanMode',
      label: '进入计划模式',
      description: '进入 pi-agent 计划模式。进入后只能调研、整理计划；将完整计划写入会话 plan/ 目录，并等待用户批准后再执行写操作。',
      promptSnippet: '进入计划模式，先调研，将完整计划写入 plan Markdown 文档，再等待用户确认。',
      parameters: Type.Object({
        reason: Type.Optional(Type.String({ description: '进入计划模式的原因。' })),
      }),
      async execute(_toolCallId, params) {
        return createTextToolResult('已进入计划模式。', { active: true, input: params })
      },
    }),
    sdk.defineTool({
      name: 'ExitPlanMode',
      label: '提交计划审批',
      description: '向用户提交计划并请求批准。应传入 planFile 以便用户在右侧只读预览完整 Markdown 计划；用户批准后才能退出计划模式并继续执行。',
      promptSnippet: '提交计划审批：附上已写入 plan/ 目录的 Markdown 计划文件，等待用户批准后继续执行。',
      parameters: Type.Object({
        plan: Type.Optional(Type.String({ description: '计划正文或摘要。' })),
        planFile: Type.String({ description: '当前会话 plan/ 目录内、待审批的 Markdown 计划文件绝对路径（必填）。' }),
        allowedPrompts: Type.Optional(Type.Array(Type.Object({
          tool: Type.String({ description: '批准后可执行的工具，通常为 Bash。' }),
          prompt: Type.String({ description: '批准后可执行的命令或操作描述。' }),
        }))),
      }),
      async execute(_toolCallId, params) {
        return createTextToolResult('计划已获批准，可以继续执行。', { approved: true, input: params })
      },
    }),
    sdk.defineTool({
      name: 'AskUserQuestion',
      label: '询问用户',
      description: '当需要用户选择、补充信息或确认偏好时调用，pi-agent 会展示可交互问答横幅。',
      promptSnippet: '向用户提出结构化问题并等待回答。',
      parameters: Type.Object({
        questions: Type.Array(Type.Object({
          question: Type.String({ description: '要询问用户的问题。' }),
          header: Type.Optional(Type.String({ description: '简短标题。' })),
          multiSelect: Type.Optional(Type.Boolean({ description: '是否允许多选。' })),
          options: Type.Optional(Type.Array(Type.Object({
            label: Type.String({ description: '选项标签。' }),
            description: Type.Optional(Type.String({ description: '选项说明。' })),
            preview: Type.Optional(Type.String({ description: '可选预览内容。' })),
          }))),
        })),
        answers: Type.Optional(Type.Record(Type.String(), Type.String())),
      }),
      async execute(_toolCallId, params) {
        const input = params as Record<string, unknown>
        return createJsonToolResult({ answers: input.answers ?? {} })
      },
    }),
    sdk.defineTool({
      name: 'TaskCreate',
      label: '创建任务',
      description: '创建一个可见进度任务，用于多步骤或长耗时工作。',
      promptSnippet: '创建一个可见进度任务。',
      parameters: Type.Object({
        subject: Type.String({ description: '任务标题。' }),
        description: Type.Optional(Type.String({ description: '任务说明。' })),
        activeForm: Type.Optional(Type.String({ description: '当前活动形态或阶段。' })),
        blocks: Type.Optional(Type.Array(Type.String({ description: '关联区块 ID。' }))),
      }),
      async execute(toolCallId, params) {
        const input = params as Record<string, unknown>
        if (!toolCallId.trim()) throw new Error('任务 ID 不能为空')
        const id = resolvePromaTaskId(input, toolCallId)
        if (!id.trim()) throw new Error('任务 ID 不能为空')
        const blocks = normalizeStringArray(input.blocks)
        const task: PromaTaskItem = {
          id,
          subject: stringFromInput(input, ['subject', 'title', 'name'], `任务 #${id}`),
          status: 'pending',
          ...(typeof input.description === 'string' ? { description: input.description } : {}),
          ...(typeof input.activeForm === 'string' ? { activeForm: input.activeForm } : {}),
          ...(blocks !== undefined ? { blocks } : {}),
        }
        commit('create', task)
        return createJsonToolResult({ task })
      },
    }),
    sdk.defineTool({
      name: 'TaskUpdate',
      label: '更新任务',
      description: '更新已有可见进度任务的状态、标题或说明。',
      promptSnippet: '更新可见进度任务。',
      parameters: Type.Object({
        taskId: Type.String({ description: '任务 ID。' }),
        status: Type.Optional(Type.Union([
          Type.Literal('pending'),
          Type.Literal('in_progress'),
          Type.Literal('completed'),
          Type.Literal('blocked'),
          Type.Literal('cancelled'),
          Type.Literal('error'),
          Type.Literal('deleted'),
        ])),
        subject: Type.Optional(Type.String({ description: '新的任务标题。' })),
        description: Type.Optional(Type.String({ description: '新的任务说明。' })),
        activeForm: Type.Optional(Type.String({ description: '当前活动形态或阶段。' })),
        blocks: Type.Optional(Type.Array(Type.String({ description: '关联区块 ID。' }))),
      }),
      async execute(_toolCallId, params) {
        const input = params as Record<string, unknown>
        const id = stringFromInput(input, ['taskId', 'task_id', 'id'])
        if (!id) throw new Error('taskId 必填')
        const existing = tasks.get(id)
        const nextBlocks = Array.isArray(input.blocks) ? normalizeStringArray(input.blocks) : existing?.blocks
        const task: PromaTaskItem = {
          id,
          subject: stringFromInput(input, ['subject', 'title', 'name'], existing?.subject ?? `任务 #${id}`),
          status: normalizeTaskStatus(input.status, existing?.status ?? 'pending'),
          ...((typeof input.description === 'string' ? input.description : existing?.description) !== undefined
            ? { description: typeof input.description === 'string' ? input.description : existing?.description }
            : {}),
          ...((typeof input.activeForm === 'string' ? input.activeForm : existing?.activeForm) !== undefined
            ? { activeForm: typeof input.activeForm === 'string' ? input.activeForm : existing?.activeForm }
            : {}),
          ...(nextBlocks !== undefined ? { blocks: nextBlocks } : {}),
        }
        commit(task.status === 'deleted' ? 'delete' : 'update', task)
        return createJsonToolResult({ task })
      },
    }),
    sdk.defineTool({
      name: 'TaskGet',
      label: '查看任务',
      description: '读取某个可见进度任务的当前状态。',
      promptSnippet: '查看可见进度任务。',
      parameters: Type.Object({
        taskId: Type.String({ description: '任务 ID。' }),
      }),
      async execute(_toolCallId, params) {
        const input = params as Record<string, unknown>
        const id = stringFromInput(input, ['taskId', 'task_id', 'id'])
        if (!id) throw new Error('taskId 必填')
        const task = tasks.get(id)
        if (!task || task.status === 'deleted') throw new Error(`任务不存在: ${id}`)
        return createJsonToolResult({ task })
      },
    }),
    sdk.defineTool({
      name: 'TaskList',
      label: '任务列表',
      description: '列出当前会话已创建的可见进度任务。',
      promptSnippet: '列出可见进度任务。',
      parameters: Type.Object({
        reason: Type.Optional(Type.String({ description: '读取任务列表的原因。' })),
      }),
      async execute() {
        return createJsonToolResult({ tasks: [...tasks.values()].filter((task) => task.status !== 'deleted') })
      },
    }),
    sdk.defineTool({
      name: 'TodoRead',
      label: '读取待办',
      description: '读取当前会话的任务列表。兼容 Claude SDK 的 TodoRead。',
      promptSnippet: '读取当前待办列表。',
      parameters: Type.Object({}),
      async execute() {
        return createJsonToolResult({ todos: [...tasks.values()].filter((task) => task.status !== 'deleted') })
      },
    }),

  ] as unknown as ToolDefinition[]

  return definitions
}

function buildPromaProductToolDefinitions(
  sdk: PiSdk,
  canUseTool: PiAgentQueryOptions['canUseTool'],
  ledger: SessionTaskLedgerBinding,
): ToolDefinition[] {
  return createPromaTaskTools(ledger, sdk).map((tool) =>
    wrapToolWithPermission(tool as unknown as ToolDefinition<TSchema, unknown, unknown>, { canUseTool }) as ToolDefinition)
}

const WSL_EXPORT_ENV_KEYS = [
  'PROMA_CLI',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'PROMA_WINDOWS_SHELL',
  'PROMA_WSL_DISTRO',
] as const

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, String.raw`'\''`)}'`
}

export function windowsPathToWslPath(value: string): string {
  const driveMatch = value.match(/^([A-Za-z]):[\\/](.*)$/)
  if (!driveMatch) return value
  const drive = driveMatch[1]!.toLowerCase()
  const rest = driveMatch[2]!.replace(/\\/g, '/')
  return `/mnt/${drive}/${rest}`
}

function buildWslCommand(command: string, env: NodeJS.ProcessEnv | undefined): string {
  const exportLines: string[] = []
  for (const key of WSL_EXPORT_ENV_KEYS) {
    const rawValue = env?.[key]
    if (!rawValue) continue
    const value = key === 'PROMA_CLI' ? windowsPathToWslPath(rawValue) : rawValue
    exportLines.push(`export ${key}=${shellQuote(value)}`)
  }

  return exportLines.length > 0
    ? `${exportLines.join('\n')}\n${command}`
    : command
}

export function buildWslBashArgs(
  runtimeEnv: Pick<AgentRuntimeEnv, 'wslDistro'>,
  cwd: string,
  command: string,
  env: NodeJS.ProcessEnv | undefined,
): string[] {
  return [
    ...(runtimeEnv.wslDistro ? ['--distribution', runtimeEnv.wslDistro] : []),
    '--cd',
    windowsPathToWslPath(cwd),
    '--exec',
    'bash',
    '-lc',
    buildWslCommand(command, env),
  ]
}

/** 一次前台 Shell 运行的运行期观测：PID、已运行时长、日志路径与最后输出时间。 */
export interface ShellRunSummary {
  pid?: number
  startedAt: number
  endedAt?: number
  logPath: string
  lastOutputAt?: number
  outputBytes: number
}

export interface ShellRunMonitor {
  record(data: Buffer): void
  finish(pid?: number): ShellRunSummary
  summary(pid?: number): ShellRunSummary
}

/**
 * 为前台 Shell 命令提供可核验的运行期信息。
 * 日志路径在命令开始时就确定并立即创建，因此超时或 abort 之后用户仍能打开完整输出。
 */
export function createShellRunMonitor(command: string, logDirectory: string = tmpdir()): ShellRunMonitor {
  mkdirSync(logDirectory, { recursive: true })
  const logPath = join(logDirectory, `proma-shell-${randomUUID()}.log`)
  const stream = createWriteStream(logPath, { flags: 'a' })
  stream.on('error', () => { /* 日志写入失败不影响命令执行 */ })
  stream.write(`# command: ${command}\n# startedAt: ${new Date().toISOString()}\n`)
  const startedAt = Date.now()
  const state: ShellRunSummary = { startedAt, logPath, outputBytes: 0 }
  return {
    record(data: Buffer): void {
      state.outputBytes += data.length
      state.lastOutputAt = Date.now()
      stream.write(data)
    },
    summary(pid?: number): ShellRunSummary {
      return { ...state, ...(pid === undefined ? {} : { pid }), endedAt: state.endedAt ?? Date.now() }
    },
    finish(pid?: number): ShellRunSummary {
      state.endedAt = Date.now()
      if (pid !== undefined) state.pid = pid
      stream.end(`\n# endedAt: ${new Date(state.endedAt).toISOString()}\n# pid: ${state.pid ?? '未知'}\n`)
      return { ...state }
    },
  }
}

/** 把运行期信息渲染成用户可见的单行文案（写入工具结果尾部）。 */
export function formatShellRunSummary(summary: ShellRunSummary): string {
  const now = summary.endedAt ?? Date.now()
  const elapsedSeconds = Math.max(0, Math.round((now - summary.startedAt) / 1000))
  const lastOutput = summary.lastOutputAt
    ? new Date(summary.lastOutputAt).toISOString()
    : '尚无输出'
  return [
    `PID：${summary.pid ?? '未知'}`,
    `已运行时长：${elapsedSeconds} 秒`,
    `日志路径：${summary.logPath}`,
    `最后输出时间：${lastOutput}`,
  ].join('｜')
}

/** WSL 侧单引号转义；与后台命令执行器保持一致。 */
function quoteWslShell(value: string): string {  return `'${value.replace(/'/g, `'\\''`)}'`
}

const WSL_PROCESS_GROUP_MARKER_PREFIX = 'PROMA_WSL_PGID'

/**
 * 让 WSL 内的命令成为独立进程组组长（setsid），并把组 ID 写到 stderr 标记行。
 * 只有拿到进程组 ID，abort / 超时时才能用 `kill -KILL -- -<pgid>` 终止整棵子树。
 */
export function buildWslProcessGroupBashArgs(
  runtimeEnv: Pick<AgentRuntimeEnv, 'wslDistro'>,
  cwd: string,
  command: string,
  env: NodeJS.ProcessEnv | undefined,
  marker: string,
): string[] {
  const announce = `echo ${quoteWslShell(marker)}:"$$" >&2\n`
  return [
    ...(runtimeEnv.wslDistro ? ['--distribution', runtimeEnv.wslDistro] : []),
    '--cd',
    windowsPathToWslPath(cwd),
    '--exec',
    'setsid',
    '--wait',
    'bash',
    '-c',
    `${announce}${buildWslCommand(command, env)}`,
  ]
}

/** 终止 WSL 进程组；控制命令自身也必须限时，避免 wsl.exe 卡死导致工具永不返回。 */
async function killWslProcessGroup(runtimeEnv: AgentRuntimeEnv, pgid: number): Promise<void> {
  const args = [
    ...(runtimeEnv.wslDistro ? ['--distribution', runtimeEnv.wslDistro] : []),
    '--exec',
    'bash',
    '-c',
    `kill -KILL -- -${pgid}`,
  ]
  await new Promise<void>((resolve) => {
    const control = spawn(runtimeEnv.wslCommand ?? 'wsl.exe', args, { stdio: 'ignore', windowsHide: true })
    const timer = setTimeout(() => { control.kill('SIGKILL'); resolve() }, 5_000)
    control.once('error', () => { clearTimeout(timer); resolve() })
    control.once('close', () => { clearTimeout(timer); resolve() })
  })
}

function createWslBashOperations(runtimeEnv: AgentRuntimeEnv): BashOperations {
  return {
    exec(command, cwd, options) {
      return new Promise((resolve, reject) => {
        const mergedEnv = mergeRuntimeEnv(process.env, options.env)
        const marker = `${WSL_PROCESS_GROUP_MARKER_PREFIX}_${randomUUID().replace(/-/g, '')}`
        const args = buildWslProcessGroupBashArgs(runtimeEnv, cwd, command, mergedEnv, marker)
        const child = spawn(runtimeEnv.wslCommand ?? 'wsl.exe', args, {
          env: mergedEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })
        const monitor = createShellRunMonitor(command)
        let settled = false
        let timedOut = false
        let timeoutHandle: NodeJS.Timeout | undefined
        let pgid: number | undefined
        let stderr = ''
        let killing: Promise<void> | undefined

        const cleanup = (): void => {
          if (timeoutHandle) clearTimeout(timeoutHandle)
          options.signal?.removeEventListener('abort', onAbort)
        }
        const settle = (fn: () => void): void => {
          if (settled) return
          settled = true
          cleanup()
          const summary = monitor.finish(child.pid ?? pgid)
          // 终态必须带上 PID / 已运行时长 / 日志路径 / 最后输出时间，方便用户核查残留进程与完整输出。
          options.onData(Buffer.from(`\n[运行信息] ${formatShellRunSummary(summary)}\n`, 'utf8'))
          fn()
        }
        const killChild = (): void => {
          // 进程组终止是权威路径；wsl.exe 外壳只是兜底，避免 Linux 侧已经死掉但外壳仍在。
          killing ??= (pgid ? killWslProcessGroup(runtimeEnv, pgid) : Promise.resolve())
            .finally(() => { if (!child.killed) child.kill('SIGTERM') })
        }
        const onAbort = (): void => {
          killChild()
        }

        if (options.signal?.aborted) {
          killChild()
          settle(() => reject(new Error('aborted')))
          return
        }

        child.stdout?.on('data', (data: Buffer) => { monitor.record(data); options.onData(data) })
        child.stderr?.on('data', (data: Buffer) => {
          stderr += data.toString('utf8')
          let index: number
          while ((index = stderr.indexOf('\n')) >= 0) {
            const line = stderr.slice(0, index)
            stderr = stderr.slice(index + 1)
            const prefix = `${marker}:`
            if (line.trim().startsWith(prefix)) {
              const value = Number(line.trim().slice(prefix.length))
              if (Number.isSafeInteger(value) && value > 0) { pgid = value; continue }
            }
            const buffer = Buffer.from(`${line}\n`, 'utf8')
            monitor.record(buffer)
            options.onData(buffer)
          }
          if (stderr.length > 4096) {
            const buffer = Buffer.from(stderr, 'utf8')
            monitor.record(buffer)
            options.onData(buffer)
            stderr = ''
          }
        })
        child.on('error', (error) => {
          settle(() => reject(error))
        })
        child.on('close', (code) => {
          void killing
          if (options.signal?.aborted) {
            settle(() => reject(new Error('aborted')))
          } else if (timedOut) {
            settle(() => reject(new Error(`timeout:${options.timeout}`)))
          } else {
            settle(() => resolve({ exitCode: code }))
          }
        })

        if (options.timeout !== undefined && options.timeout > 0) {
          timeoutHandle = setTimeout(() => {
            timedOut = true
            killChild()
          }, options.timeout * 1000)
        }
        options.signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
  }
}

/** 前台 Shell 运行的可核验终态：超时与中止都必须终止整棵子进程树。 */
export type SupervisedShellOutcome = 'completed' | 'timeout' | 'aborted'

export interface SupervisedShellOptions {
  resolveShellConfig: () => { shell: string; args: string[]; commandTransport?: 'argv' | 'stdin' | 'env' }
  runtimeEnv?: AgentRuntimeEnv
}

/**
 * 前台 Shell 的自管执行器。
 *
 * Pi 自带的 createLocalShellOperations 在 Windows 上只用一次 fire-and-forget 的 taskkill，
 * 既不等待也不保证覆盖孙进程；这里改为：
 * - Windows：复用 background-command-windows-runner.ts 的 Job Object（KILL_ON_JOB_CLOSE），
 *   子进程树整体纳入 Job，abort / 超时 / 监督器异常退出都会终止整棵树；
 * - POSIX：detached 独立进程组，abort / 超时用 `kill -KILL -- -<pgid>` 终止整棵树；
 * 两条路径都等待子树真正退出后才返回终态。
 */
export function createSupervisedShellOperations(options: SupervisedShellOptions): BashOperations {
  return {
    exec(command, cwd, options2) {
      return new Promise((resolve, reject) => {
        const shellConfig = options.resolveShellConfig()
        if (shellConfig.commandTransport === 'stdin' || shellConfig.commandTransport === 'env') {
          reject(new Error(`受管 Shell 只支持 argv 传参，当前传输为 ${shellConfig.commandTransport}`))
          return
        }
        const mergedEnv = mergeRuntimeEnv(process.env, options2.env)
        const monitor = createShellRunMonitor(command)
        const marker = `PROMA_SHELL_PID_${randomUUID().replace(/-/g, '')}`
        const useJobObject = process.platform === 'win32'
        let child: ChildProcess
        let stopTree: () => void
        if (useJobObject) {
          const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
          // Job Object 里用 CreateProcess 启动 shell，不走 PATH 搜索，必须给绝对路径。
          const shell = resolveWindowsExecutable(shellConfig.shell, mergedEnv)
          mergedEnv.PROMA_BG_EXECUTABLE = shell
          mergedEnv.PROMA_BG_ARGUMENTS = Buffer.from(
            buildWindowsCommandLine(shell, [...shellConfig.args, command]), 'utf8').toString('base64')
          mergedEnv.PROMA_BG_CWD = cwd
          mergedEnv.PROMA_BG_MARKER = marker
          child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-InputFormat', 'Text',
            '-EncodedCommand', Buffer.from(WINDOWS_BACKGROUND_RUNNER, 'utf16le').toString('base64')],
          { cwd, env: mergedEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
          stopTree = () => {
            // Job Object 的控制通道：写入 stop 触发 TerminateJobObject，整棵子树随之终止。
            if (child.stdin?.writable) child.stdin.write('stop\n')
          }
        } else {
          child = spawn(shellConfig.shell, [...shellConfig.args, command], {
            cwd, env: mergedEnv, stdio: ['ignore', 'pipe', 'pipe'],
            detached: true, windowsHide: true,
          })
          stopTree = () => {
            if (!child.pid) return
            try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* 已退出 */ } }
          }
        }
        child.stdin?.on('error', () => { /* 停止请求与退出可能同时发生 */ })

        let settled = false
        let timedOut = false
        let aborted = false
        let timeoutHandle: NodeJS.Timeout | undefined
        let pgid: number | undefined
        let stderr = ''
        const onData = (data: Buffer): void => { monitor.record(data); options2.onData(data) }

        const cleanup = (): void => {
          if (timeoutHandle) clearTimeout(timeoutHandle)
          options2.signal?.removeEventListener('abort', onAbort)
        }
        const settle = (fn: () => void): void => {
          if (settled) return
          settled = true
          cleanup()
          const summary = monitor.finish(child.pid ?? pgid)
          // 终态必须带上 PID / 已运行时长 / 日志路径 / 最后输出时间，方便用户核查残留进程与完整输出。
          options2.onData(Buffer.from(`\n[运行信息] ${formatShellRunSummary(summary)}\n`, 'utf8'))
          fn()
        }
        const onAbort = (): void => {
          aborted = true
          stopTree()
        }

        if (options2.signal?.aborted) {
          aborted = true
          stopTree()
          settle(() => reject(new Error('aborted')))
          return
        }

        child.stdout?.on('data', onData)
        child.stderr?.on('data', (data: Buffer) => {
          stderr += data.toString('utf8')
          let index: number
          while ((index = stderr.indexOf('\n')) >= 0) {
            const line = stderr.slice(0, index)
            stderr = stderr.slice(index + 1)
            const prefix = `${marker}:`
            if (line.trim().startsWith(prefix)) {
              const value = Number(line.trim().slice(prefix.length))
              if (Number.isSafeInteger(value) && value > 0) { pgid = value; continue }
            }
            onData(Buffer.from(`${line}\n`, 'utf8'))
          }
          if (stderr.length > 4096) { onData(Buffer.from(stderr, 'utf8')); stderr = '' }
        })
        child.on('error', (error) => { settle(() => reject(error)) })
        child.on('close', (code) => {
          if (aborted || options2.signal?.aborted) settle(() => reject(new Error('aborted')))
          else if (timedOut) settle(() => reject(new Error(`timeout:${options2.timeout}`)))
          else settle(() => resolve({ exitCode: code }))
        })

        if (options2.timeout !== undefined && options2.timeout > 0) {
          timeoutHandle = setTimeout(() => { timedOut = true; stopTree() }, options2.timeout * 1000)
        }
        options2.signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
  }
}

function quoteWindowsArgument(value: string): string {
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')}"`
}

/**
 * 拼 Job Object 监督器的 Windows 命令行。
 * cmd.exe 对 `/c` 之后的引号有特殊规则：只有引号内是可执行文件名时才剥离，
 * 否则会把引号当成命令名的一部分，所以 cmd 必须传裸命令行；其余 Shell 需要逐参数加引号。
 */
export function buildWindowsCommandLine(executable: string, args: string[]): string {
  const isCmd = /(^|[\\/])cmd(\.exe)?$/i.test(executable)
  const tail = isCmd ? args.join(' ') : args.map(quoteWindowsArgument).join(' ')
  return `${quoteWindowsArgument(executable)} ${tail}`
}

/**
 * 把可执行名解析成绝对路径。
 * Job Object 监督器用 CreateProcess 直接启动 shell，不做 PATH 搜索，
 * 只给 `bash.exe` / `cmd.exe` 这类裸名字会直接失败（系统找不到指定的文件）。
 */
export function resolveWindowsExecutable(executable: string, env: NodeJS.ProcessEnv): string {
  if (isAbsolute(executable)) return executable
  const pathValue = env.PATH ?? env.Path ?? process.env.PATH ?? process.env.Path ?? ''
  const extensions = executable.includes('.') ? [''] : ['.exe', '.cmd', '.bat', '.com']
  for (const dir of pathValue.split(';')) {
    if (!dir.trim()) continue
    for (const extension of extensions) {
      const candidate = join(dir.trim(), `${executable}${extension}`)
      if (existsSync(candidate)) return candidate
    }
  }
  return executable
}

function createPromaBashToolOptions(sdk: PiSdk, runtimeEnv: AgentRuntimeEnv | undefined): BashToolOptions {
  return {
    operations: runtimeEnv?.shellKind === 'wsl'
      ? createWslBashOperations(runtimeEnv)
      : createSupervisedShellOperations({ resolveShellConfig: () => sdk.getShellConfig(runtimeEnv?.shellPath), runtimeEnv }),
    spawnHook: ({ command, cwd, env }) => ({ command, cwd, env: mergeRuntimeEnv(env, runtimeEnv?.env) }),
  }
}

export function isPiBashToolAvailable(
  platform: NodeJS.Platform,
  runtimeEnv: Pick<AgentRuntimeEnv, 'shellKind'> | undefined,
): boolean {
  // Pi 的 Windows Bash 工具只能通过 Proma 配置的 Git Bash 或 WSL 执行。
  return platform !== 'win32' || runtimeEnv?.shellKind === 'git-bash' || runtimeEnv?.shellKind === 'wsl'
}

/** Pi 0.84.3 起可在 Windows 无 Git Bash / WSL 时使用系统原生 PowerShell。 */
export function isPiPowerShellToolAvailable(platform: NodeJS.Platform): boolean {
  return platform === 'win32'
}

export type PiBuiltinShellTool = 'bash' | 'powershell' | 'none'

/** 每个会话只暴露一种 Shell，避免模型混用 Bash 与 PowerShell 语法。 */
export function selectPiBuiltinShellTool(
  platform: NodeJS.Platform,
  runtimeEnv: Pick<AgentRuntimeEnv, 'shellKind'> | undefined,
): PiBuiltinShellTool {
  if (isPiBashToolAvailable(platform, runtimeEnv)) return 'bash'
  if (isPiPowerShellToolAvailable(platform)) return 'powershell'
  return 'none'
}

function createPromaPowerShellToolOptions(sdk: PiSdk, runtimeEnv: AgentRuntimeEnv | undefined): PowerShellToolOptions {
  return {
    // PowerShell 与 Bash 共用同一套受监督执行器：Windows 下整棵树进 Job Object。
    operations: createSupervisedShellOperations({ resolveShellConfig: () => sdk.getPowerShellConfig(), runtimeEnv }),
    spawnHook: ({ command, cwd, env }) => ({ command, cwd, env: mergeRuntimeEnv(env, runtimeEnv?.env) }),
  }
}

function buildBuiltinToolDefinitions(
  sdk: PiSdk,
  cwd: string,
  canUseTool: PiAgentQueryOptions['canUseTool'],
  runtimeEnv: AgentRuntimeEnv | undefined,
  backgroundCommands?: PiBackgroundCommandClient,
): ToolDefinition[] {
  const shellTool = selectPiBuiltinShellTool(process.platform, runtimeEnv)
  const definitions = [
    sdk.createReadToolDefinition(cwd),
    ...(shellTool === 'bash'
      ? [createManagedPiShellTool(sdk.createBashToolDefinition(cwd, createPromaBashToolOptions(sdk, runtimeEnv)) as ToolDefinition, backgroundCommands)]
      : []),
    ...(shellTool === 'powershell'
      ? [createManagedPiShellTool(sdk.createPowerShellToolDefinition(cwd, createPromaPowerShellToolOptions(sdk, runtimeEnv)) as ToolDefinition, backgroundCommands)]
      : []),
    sdk.createEditToolDefinition(cwd),
    sdk.createWriteToolDefinition(cwd),
    sdk.createGrepToolDefinition(cwd),
    sdk.createFindToolDefinition(cwd),
    sdk.createLsToolDefinition(cwd),
    ...(backgroundCommands ? [createPiBackgroundQueryTool(backgroundCommands)] : []),
  ] as unknown as ToolDefinition[]
  return definitions.map((tool) =>
    wrapToolWithPermission(tool as unknown as ToolDefinition<TSchema, unknown, unknown>, { canUseTool }) as ToolDefinition)
}

function appendWindowsBaseModeInstruction(systemPrompt: string, runtimeEnv: AgentRuntimeEnv | undefined): string {
  const shellTool = selectPiBuiltinShellTool(process.platform, runtimeEnv)
  if (process.platform !== 'win32' || shellTool === 'bash') {
    return systemPrompt
  }

  if (shellTool === 'powershell') {
    return `${systemPrompt}

<runtime_capabilities>
当前 Windows 设备未配置 Git Bash 或 WSL，因此 Bash 工具不可用；已启用原生 PowerShell 工具。需要运行命令、测试或 Git 操作时，请使用 PowerShell，并采用 PowerShell 语法；不要调用 InstallWindowsShell。
</runtime_capabilities>`
  }

  return `${systemPrompt}

<runtime_capabilities>
当前 Windows 设备未配置 Git Bash 或 WSL，因此 Bash 工具不可用。你仍可使用 Read、Write、Edit、Grep、Find、Ls 及 pi-agent 提供的其他工具完成任务；不要声称已运行命令、测试或 Git 操作。若任务确实需要命令行，请默认调用 InstallWindowsShell 帮助用户安装 Git Bash；该工具会要求用户确认下载并打开官方安装程序。
</runtime_capabilities>`
}

function wrapCustomToolDefinitions(
  tools: ToolDefinition[] | undefined,
  canUseTool: PiAgentQueryOptions['canUseTool'],
): ToolDefinition[] {
  return (tools ?? []).map((tool) =>
    wrapToolWithPermission(tool as unknown as ToolDefinition<TSchema, unknown, unknown>, { canUseTool }) as ToolDefinition)
}

export function installRuntimeGuardHooks(session: AgentSession, guard: AgentRuntimeGuard): void {
  const previousAfterToolCall = session.agent.afterToolCall
  session.agent.afterToolCall = async (context, signal) => {
    const previousResult = await previousAfterToolCall?.(context, signal)
    const resultAfterPreviousHooks = {
      content: previousResult?.content ?? context.result.content,
      details: previousResult?.details ?? context.result.details,
      terminate: previousResult?.terminate ?? context.result.terminate,
    }
    const sanitizedContent = sanitizeToolResultImageContent(resultAfterPreviousHooks.content)
    const guardedResult = guard.applyToolResult({
      ...resultAfterPreviousHooks,
      content: sanitizedContent,
    })

    if (
      !previousResult
      && guardedResult.terminate === context.result.terminate
      && sanitizedContent === context.result.content
    ) {
      return undefined
    }

    return {
      ...previousResult,
      content: sanitizedContent,
      details: normalizePiToolResultDetails(resultAfterPreviousHooks.details),
      terminate: guardedResult.terminate,
    }
  }

  const previousPrepareNextTurnWithContext = session.agent.prepareNextTurnWithContext
  session.agent.prepareNextTurnWithContext = async (context, signal) => {
    const previousSnapshot = await previousPrepareNextTurnWithContext?.(context, signal)
    if (guard.shouldStopBeforeNextTurn()) {
      // Pi 的 steer/follow-up 队列在 turn 完成后才 drain；达到 Proma 上限时必须在这里清空，
      // 否则纯文本 turn 之后追加的队列消息会绕过 afterToolCall 继续进入下一轮。
      session.agent.clearAllQueues()
    }
    return previousSnapshot
  }
}

export class PiAgentAdapter implements AgentProviderAdapter {
  private activeSessions = new Map<string, ActivePiSession>()
  constructor(private readonly backgroundService?: BackgroundCommandService) {}

  async *query(input: PiAgentQueryOptions): AsyncIterable<SDKMessage> {
    const active = createActivePiSession()
    this.activeSessions.set(input.sessionId, active)
    const queue = createAsyncQueue<SDKMessage>()
    const runtimeGuard = createAgentRuntimeGuard(input)
    active.eventQueue = queue
    // 同一 session 的新请求可能在旧 IPC 事件之后开始；所有 retry 生命周期均携带这一轮标识。
    const retryRunStartedAt = input.retryRunStartedAt ?? Date.now()
    active.runtimeGuard = runtimeGuard
    active.skillWorkspaceSlug = input.skillWorkspaceSlug
    active.additionalSkillPaths = input.additionalSkillPaths
    active.onSkillActivated = input.onSkillActivated
    let unsubscribe: (() => void) | undefined
    let requestProxyDispatcher: Dispatcher | undefined

    const cleanupActiveSession = (): void => {
      try {
        unsubscribe?.()
        unsubscribe = undefined
        if (!active.disposed) {
          active.disposed = true
          rejectPendingInterruptPrompts(active, createAbortError())
          active.pendingSkillActivations.clear()
          active.session?.dispose()
        }
        if (this.activeSessions.get(input.sessionId) === active) {
          this.activeSessions.delete(input.sessionId)
        }
      } finally {
        void closePiRequestProxyDispatcher(requestProxyDispatcher)
        requestProxyDispatcher = undefined
      }
    }

    try {
      installPiRequestProxyFetch()
      requestProxyDispatcher = createPiRequestProxyDispatcher({
        proxyUrl: resolvePiHttpProxy(input),
        noProxy: getCaseInsensitiveRuntimeEnvValue(input.runtimeEnv?.env, 'NO_PROXY'),
        httpIdleTimeoutMs: input.httpIdleTimeoutMs,
      })
      const sdk = await import('@earendil-works/pi-coding-agent')
      const piAi = input.codexFastMode && input.provider === 'openai-codex'
        ? await import('@earendil-works/pi-ai/compat')
        : undefined
      if (active.abortRequested) throw createAbortError()

      if (!existsSync(input.piSessionDir)) mkdirSync(input.piSessionDir, { recursive: true })
      const cwd = input.cwd ?? process.cwd()
      const sessionFile = input.resumeSessionId ? findSessionFile(input.piSessionDir, input.resumeSessionId) : undefined
      if (input.resumeSessionId && !sessionFile) {
        throw new Error(`No conversation found with session ID ${input.resumeSessionId}`)
      }
      const sessionManager = sessionFile
        ? sdk.SessionManager.open(sessionFile, input.piSessionDir, cwd)
        : sdk.SessionManager.create(cwd, input.piSessionDir)
      const { modelRuntime, model } = await buildModel(sdk, input)
      const autoCompactionReserveTokens = calculatePiAutoCompactionReserveTokens(
        model.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      )
      let compactContextRequested = false
      let pendingCompactionContinuation: string | undefined
      let automaticCompactionContinuations = 0
      let pendingTerminalResult: SDKMessage | undefined
      /** 当前压缩是否紧随一个成功完成的主 Agent turn。 */
      let completedAgentTurnPendingCompaction = false
      const customTools = [
        buildCurrentSessionCompactionTool(
          sdk,
          () => { compactContextRequested = true },
          input.canUseTool,
        ),
        ...buildBuiltinToolDefinitions(
          sdk,
          cwd,
          input.canUseTool,
          input.runtimeEnv,
          input.backgroundCommands ?? (this.backgroundService ? {
            start: (request) => this.backgroundService!.start(input.sessionId, request, input.runtimeEnv),
            list: async () => this.backgroundService!.list(input.sessionId),
            output: async (commandId) => this.backgroundService!.details(input.sessionId, commandId),
            run: async (commandId) => this.backgroundService!.run(input.sessionId, commandId),
          } : undefined),
        ),
        ...buildPromaProductToolDefinitions(sdk, input.canUseTool, {
          sessionId: input.sessionId,
          contextDir: input.sessionContextDirectory,
        }),
        ...wrapCustomToolDefinitions(input.customTools, input.canUseTool),
      ]

      const settingsManager = sdk.SettingsManager.inMemory({
        // 使用 Pi SDK 原生压缩策略：
        // - 手动压缩由 session.compact() 触发；
        // - 自动压缩在上下文达到模型窗口的约 80% 时触发；Pi 以 reserveTokens 表示预留空间。
        compaction: { enabled: true, reserveTokens: autoCompactionReserveTokens },
        // Pi 原生 retry 通过 agent.continue() 在同一 transcript 中恢复，能保留已完成的
        // tool_result；不能用外层重投原始 prompt 替代，否则会重复执行副作用工具。
        retry: {
          enabled: true,
          maxRetries: PI_NATIVE_MAX_RETRIES,
          baseDelayMs: AGENT_RETRY_BASE_DELAY_MS,
          maxAgentDelayMs: AGENT_RETRY_MAX_DELAY_MS,
        },
        // Cache warming 会额外发送 provider 请求；在提供显式开关前不应静默增加消耗。
        cacheWarming: 'off',
        ...buildPiRemoteConnectionSettings(input),
      })
      const openAIReasoningProfile = (input.provider === 'openai-codex' || input.provider === 'xai' || input.provider === 'openai-responses')
        ? resolveReasoningProfile({
          modelId: input.model,
          transport: inferReasoningTransport(input.provider),
        })
        : undefined
      const deepSeekReasoningProfile = input.provider === 'deepseek'
        ? resolveReasoningProfile({
          modelId: input.model,
          transport: 'anthropic-messages',
        })
        : undefined
      const projectInstructionScope = input.projectInstructionScope
        ? new ProjectInstructionScopeController({
            projectRoot: input.projectInstructionScope.projectRoot,
            cwd,
            initialSources: input.projectInstructionScope.initialSources,
          })
        : undefined
      const extensionFactories = [
        ...(projectInstructionScope ? [projectInstructionScope.createExtension()] : []),
        ...(openAIReasoningProfile
          ? [createOpenAIReasoningRequestExtension({
              profile: openAIReasoningProfile,
              thinkingLevel: input.openAIThinkingLevel,
            })]
          : []),
        ...(deepSeekReasoningProfile?.encodings['anthropic-messages']?.kind === 'deepseek-output-effort'
          ? [createDeepSeekReasoningRequestExtension({
              profile: deepSeekReasoningProfile,
              thinkingLevel: input.thinkingLevel,
            })]
          : []),
        ...(input.provider === 'openai-codex' && input.codexFastMode
          ? [createCodexFastModeExtension({ fastMode: true })]
          : []),
      ]
      const resourceLoader = new sdk.DefaultResourceLoader({
        cwd,
        agentDir: input.piAgentDir,
        settingsManager,
        ...createPromaManagedResourceLoaderOptions(),
        agentsFilesOverride: createPromaProjectInstructionFilesOverride(input.projectInstructionFiles ?? []),
        additionalSkillPaths: input.additionalSkillPaths ?? [],
        skillsOverride: createPromaSkillsOverride(input.additionalSkillPaths),
        ...(extensionFactories.length > 0 && { extensionFactories }),
        systemPromptOverride: () => appendWindowsBaseModeInstruction(input.systemPrompt, input.runtimeEnv),
      })
      await resourceLoader.reload()
      active.resourceLoader = resourceLoader

      const skillDiagnostics = resourceLoader.getSkills().diagnostics
      for (const diagnostic of skillDiagnostics) {
        const level = diagnostic.type === 'error' ? 'error' : 'warn'
        console[level](`[Pi SDK] Skill 加载诊断: ${diagnostic.path ?? '(unknown)'} ${diagnostic.message}`)
      }

      const { session } = await sdk.createAgentSession({
        cwd,
        agentDir: input.piAgentDir,
        modelRuntime,
        settingsManager,
        resourceLoader,
        sessionManager,
        model,
        thinkingLevel: input.thinkingLevel ?? 'off',
        noTools: 'builtin',
        customTools,
      })
      session.agent.toolExecution = 'sequential'
      // Pi session artifact 可以来自旧版本，不能假设其历史 tool_result 已通过当前校验。
      // transformContext 在每个 provider 请求前执行，能隔离 resume 的坏图片而不篡改原 artifact。
      // #47：同一挂载点先把 aborted/error 轮次的 toolCall 与其 toolResult 成对移出发送副本，
      // 再做配对校验——判定集合与最终发给上游的序列一致，不再因上游会丢弃的残缺轮次阻断会话。
      const previousTransformContext = session.agent.transformContext
      session.agent.transformContext = async (messages, signal) => {
        const transformed = await previousTransformContext?.(messages, signal) ?? messages
        // 重发时 Pi 内存 transcript 里可能还没有终态 toolResult（事件队列在停滞时会被丢弃）。
        // 只补进发送副本：reconcileAbortedToolCalls 随后会把这对 toolCall / toolResult 一起移除。
        const withTerminalResults = appendMissingTerminalToolResults(
          transformed,
          active.lastUnsettledTerminalAssistant,
        )
        const reconciled = reconcileAbortedToolCalls(withTerminalResults)
        const unpairedToolCalls = findUnpairedToolCalls(reconciled)
        if (unpairedToolCalls.length > 0) {
          throw createUnpairedToolCallsError(unpairedToolCalls)
        }
        return sanitizePiMessageImageContent(reconciled)
      }
      // Pi 0.86 的 transcript-aware before_agent_start extension 会在下一轮注入动态项目指令。
      if (piAi && input.codexFastMode && input.provider === 'openai-codex' && isCodexFastModeSupportedModel(input.model)) {
        // Pi 的通用 streamSimple 会丢弃 provider 专属 serviceTier；这里直接走
        // provider stream，确保 request body 与 usage.cost 都使用 priority tier。
        session.agent.streamFunction = async (requestModel, context, options) => {
          const authResult = await modelRuntime.getAuth(requestModel)
          if (!authResult?.auth.apiKey) throw new Error('无法获取 ChatGPT (Codex) OAuth access token')
          const auth = authResult.auth

          const env = authResult.env || options?.env ? { ...(authResult.env ?? {}), ...(options?.env ?? {}) } : undefined
          const retrySettings = settingsManager.getProviderRetrySettings()
          const configuredTimeoutMs = settingsManager.getHttpIdleTimeoutMs()
          const timeoutMs = options?.timeoutMs ?? retrySettings.timeoutMs ?? (configuredTimeoutMs === 0 ? 2_147_483_647 : configuredTimeoutMs)
          const websocketConnectTimeoutMs = options?.websocketConnectTimeoutMs ?? settingsManager.getWebSocketConnectTimeoutMs()

          return piAi.stream(requestModel, context, withCodexFastModeServiceTier({
            ...options,
            apiKey: auth.apiKey,
            env,
            timeoutMs,
            websocketConnectTimeoutMs,
            maxRetries: options?.maxRetries ?? retrySettings.maxRetries,
            maxRetryDelayMs: options?.maxRetryDelayMs ?? retrySettings.maxRetryDelayMs,
            headers: { ...auth.headers, ...options?.headers },
          }))
        }
      }
      // 代理作用域必须只覆盖模型 provider stream：在整个 session.prompt() 链上设
      // AsyncLocalStorage 会把 MCP/产品工具等同一 Agent loop 中的 fetch 也错误地送进 Codex 代理。
      // #40：不侵入 SDK——只用官方 onResponse / onProviderStreamEvent 观测真实请求，
      // 采集 HTTP 状态、request ID 与已接收的事件序列，供流截断诊断使用。
      const streamDiagnostics = createPiStreamDiagnosticsTracker()
      const providerStreamFn = session.agent.streamFunction
      session.agent.streamFunction = (requestModel, context, options) => runWithPiRequestProxy(
        requestProxyDispatcher,
        () => providerStreamFn(requestModel, context, options ? streamDiagnostics.wrapOptions(options) : options),
      )
      installRuntimeGuardHooks(session, runtimeGuard)
      installCurrentSessionCompactionHooks(session)
      active.session = session
      active.sdkSessionId = session.sessionId
      resolveActiveReady(active, session)

      if (active.abortRequested) {
        await session.abort().catch(() => {})
        throw createAbortError()
      }

      input.onSessionId?.(session.sessionId, session.sessionFile)
      input.onModelResolved?.(session.model?.id ?? input.model ?? 'default')
      input.onContextWindow?.(model.contextWindow ?? DEFAULT_CONTEXT_WINDOW)

      queue.push({
        type: 'system',
        subtype: 'init',
        session_id: session.sessionId,
        model: session.model?.id ?? input.model,
      } as unknown as SDKMessage)

      const assistantUuidTracker = createPiAssistantUuidTracker()
      // Pi 会在 native retry 前先发出 error assistant，再以 agent_end.willRetry 标记。
      // 延迟向 orchestrator 透传该 error，避免它先触发外层重试而重放整个 prompt。
      const retryTerminalGate = createPiRetryTerminalGate<{
        assistantMessage: AssistantMessage
        sdkMessage: SDKMessage
        assistantUuid: string
      }>()
      let pendingNativeOverflowRecovery = false
      // #41/#6/#9：确定性错误命中后中止本轮 native retry；停止原因与 request ID 进入 retry 诊断。
      const deterministicRetryController = createPiDeterministicRetryController({
        abortRetry: () => session.abortRetry(),
        warn: (message, error) => {
          console.warn(message, error instanceof Error ? error.message : String(error))
        },
      })
      // 中止退避后 SDK 不会再产出新的 agent_end，这里暂存本轮 messages 以便补出终态 result。
      let deterministicRetryStopMessages: Parameters<typeof convertResultMessage>[0] | undefined
      // #40：本轮是否已有工具真正执行（有副作用就不能盲目重发请求）。
      let turnExecutedTool = false
      // #40：流截断被判定为「不可重试」时中止 SDK 重试链；命中后 SDK 不再产出 agent_end。
      const streamTruncationController = createPiStreamTruncationController({
        abortRetry: () => session.abortRetry(),
        getTrace: () => streamDiagnostics.getLastAttempt(),
        hasExecutedTool: () => turnExecutedTool,
        warn: (message) => {
          console.warn(message)
        },
      })
      let streamTruncationStopMessages: Parameters<typeof convertResultMessage>[0] | undefined
      // message_end 发生在 Pi 落盘前；保留对象身份，待 prompt 完成后从
      // SessionManager entries 精确取得 Pi entry ID，绝不按文本猜测。
      const finalAssistantUuids = new Map<AssistantMessage, string>()

      const persistPiEntryBindings = (): void => {
        const bindings: Record<string, string> = {}
        for (const entry of sessionManager.getEntries()) {
          if (entry.type !== 'message' || entry.message.role !== 'assistant') continue
          const uuid = finalAssistantUuids.get(entry.message as AssistantMessage)
          if (uuid) bindings[uuid] = entry.id
        }
        if (Object.keys(bindings).length > 0) input.onPiEntryBindings?.(bindings)
      }

      const assistantUuidFor = (): string => assistantUuidTracker.get()
      const resetAssistantStream = (): void => {
        assistantUuidTracker.reset()
      }

      const emitTerminalRetryError = (terminalRetryError: {
        assistantMessage: AssistantMessage
        sdkMessage: SDKMessage
        assistantUuid: string
        /** #40：命中流截断时的诊断，内联进错误消息后随会话落盘 */
        diagnostics?: PiStreamTruncationDiagnostics
      }): void => {
        const sdkMessage = terminalRetryError.diagnostics
          ? attachPiStreamTruncationDiagnosticsToTerminal(
            terminalRetryError.sdkMessage,
            terminalRetryError.assistantMessage.errorMessage ?? '',
            terminalRetryError.diagnostics,
          )
          : terminalRetryError.sdkMessage
        finalAssistantUuids.set(terminalRetryError.assistantMessage, terminalRetryError.assistantUuid)
        runtimeGuard.recordMessage(terminalRetryError.assistantMessage)
        queue.push(sdkMessage)
        resetAssistantStream()
      }

      /**
       * #40：流截断的停止重试收尾。
       *
       * 中止 SDK 重试链后不会再产出 agent_end，必须在这里把三件事一次做完，否则会话会停在
       * 「有半截输出、没有终态」的状态：
       * 1. 延迟的终态错误落盘（诊断内联，用户与导出都能看到 request ID / 事件序列）；
       * 2. 已请求但未执行的工具调用补写终态 toolResult（复用 #36 机制，避免未配对 tool_calls）；
       * 3. 补出 result，让编排层与渲染层正常结束本轮。
       */
      const settleStreamTruncationFailure = (stop: PiStreamTruncationStop): void => {
        const stopMessages = streamTruncationStopMessages
        streamTruncationStopMessages = undefined
        const lastAssistant = stopMessages
          ? [...stopMessages].reverse().find((message): message is AssistantMessage => isAssistantPiMessage(message))
          : undefined

        const terminalRetryError = retryTerminalGate.settle(false)
        if (terminalRetryError) {
          emitTerminalRetryError({ ...terminalRetryError, diagnostics: stop.diagnostics })
        }
        active.lastUnsettledTerminalAssistant = shouldTrackUnsettledTerminalAssistant(lastAssistant, stopMessages ?? [])
          ? lastAssistant
          : undefined
        if (lastAssistant) settleUnexecutedToolCalls(active, lastAssistant, stopMessages ?? [])

        if (stopMessages) {
          const terminalResult = convertResultMessage(
            stopMessages,
            session.sessionId,
            runtimeGuard.getResultOverride(stopMessages),
          )
          const resultWithDiagnostics = attachPiStreamTruncationDiagnosticsToTerminal(
            terminalResult,
            lastAssistant?.errorMessage ?? '',
            stop.diagnostics,
          )
          pendingTerminalResult = resultWithDiagnostics
          completedAgentTurnPendingCompaction = shouldMarkCompactionAfterCompletedTurn(
            resultWithDiagnostics,
            compactContextRequested,
          )
        }
      }

      unsubscribe = session.subscribe((event: AgentSessionEvent) => {
        try {
          switch (event.type) {
            case 'message_start': {
              // 新一轮 assistant 已开始，旧未结算 assistant 的临时补齐指针不再适用。
              if (isAssistantPiMessage(event.message)) {
                active.lastUnsettledTerminalAssistant = undefined
              }
              // #40：每个新 turn 重置流观测与「已执行工具」标记，避免上一轮的证据污染本轮判定。
              turnExecutedTool = false
              streamTruncationStopMessages = undefined
              streamDiagnostics.reset()
              streamTruncationController.reset()
              const prompt = getPiUserMessageText(event.message)
              if (!prompt) break
              const pending = active.pendingSkillActivations.consume(prompt)
              if (pending) active.onSkillActivated?.(pending.activations, pending.userMessageUuid)
              break
            }
            case 'message_update': {
              if (!isAssistantPiMessage(event.message)) break
              const assistantUuid = assistantUuidFor()
              const delta = serializePiAssistantDelta(event.assistantMessageEvent)
              if (delta) {
                queue.push({
                  type: 'assistant_delta',
                  uuid: assistantUuid,
                  delta,
                  session_id: session.sessionId,
                  ...(input.model && { _channelModelId: input.model }),
                } as unknown as SDKMessage)
              }
              break
            }
            case 'message_end': {
              if (active.interrupting && isAbortedAssistantMessage(event.message)) {
                const converted = convertPiMessage(event.message, session.sessionId, input.model, {
                  uuid: assistantUuidFor(),
                })
                if (converted?.type === 'assistant') queue.push(converted)
                resetAssistantStream()
                break
              }
              const isAssistant = isAssistantPiMessage(event.message)
              if (
                isAssistant
                && (event.message as AssistantMessage).stopReason !== 'aborted'
                && (event.message as AssistantMessage).stopReason !== 'error'
              ) {
                active.lastUnsettledTerminalAssistant = undefined
              }
              const assistantUuid = isAssistant ? assistantUuidFor() : undefined
              const converted = convertPiMessage(event.message, session.sessionId, input.model, {
                ...(assistantUuid && { uuid: assistantUuid }),
              })
              const shouldDeferNativeOverflow = isAssistant
                && shouldDeferPiOverflowTerminalMessage(event.message as AssistantMessage, model.contextWindow)
              const shouldDeferAssistantTerminal = isAssistant && (
                (event.message as AssistantMessage).stopReason === 'error' || shouldDeferNativeOverflow
              )
              if (shouldDeferAssistantTerminal && converted?.type === 'assistant' && assistantUuid) {
                // Native retry 会丢弃该失败 assistant；不应消耗 Proma 的 turn/budget 配额。
                // 关键：此处不能重置 UUID。retry 后的新 partial/final 必须原地替换此前
                // 已经展示的 partial，避免用户同时看到断流残片和恢复后的完整回答。
                retryTerminalGate.defer({
                  assistantMessage: event.message as AssistantMessage,
                  sdkMessage: converted,
                  assistantUuid,
                })
              } else {
                runtimeGuard.recordMessage(event.message)
                if (converted && (converted.type !== 'user' || hasToolResult(converted))) queue.push(converted)
                if (isAssistant && assistantUuid) {
                  finalAssistantUuids.set(event.message as AssistantMessage, assistantUuid)
                  resetAssistantStream()
                }
              }
              break
            }
            case 'agent_end':
              completedAgentTurnPendingCompaction = false
              if (active.abortRequested || (active.interrupting && active.pendingInterruptPrompts.length > 0)) {
                // 用户停止或插入新 prompt 时，当前 loop 的错误与 result 都不得泄漏到下一轮。
                // 但仍处于 in-flight 的工具调用必须先收敛成明确终态，否则日志与 UI 都没有 toolResult。
                settleInFlightToolCalls(active, active.abortRequested ? 'aborted' : 'interrupted')
                retryTerminalGate.settle(true)
                pendingNativeOverflowRecovery = false
                pendingTerminalResult = undefined
                resetAssistantStream()
                break
              }
              const deferredRetryError = retryTerminalGate.peek()
              const waitsForNativeOverflowRecovery = shouldDeferPiOverflowTerminalError(
                deferredRetryError?.assistantMessage,
                model.contextWindow,
                event.willRetry,
                active.abortRequested,
              )
              // Pi 在 agent_end 后才会检测 overflow 并压缩。此时若先将错误交给
              // orchestrator，会触发外层恢复或清理，打断同 transcript 的 continue。
              const terminalRetryError = waitsForNativeOverflowRecovery
                ? undefined
                : retryTerminalGate.settle(event.willRetry)
              if (waitsForNativeOverflowRecovery) pendingNativeOverflowRecovery = true
              if (event.willRetry) {
                // native retry 会在同一 session 中调用 continue()，不要向上游发送终态，
                // 并保留当前 UUID，供恢复后的输出替换此前 partial。
                // 若这是确定性错误（重试不会改变结果），先记住本轮 messages：
                // auto_retry_start 会中止退避，届时需要补出终态 result 才能收束本轮。
                if (deferredRetryError && classifyDeterministicRetryStop(deferredRetryError.assistantMessage.errorMessage)) {
                  deterministicRetryStopMessages = event.messages
                }
                // #40：流截断同样在这里暂存 messages。安全重试时由 SDK 继续；
                // 命中「部分输出 / 工具副作用 / 重试上限」而中止时，需要这些 messages 补终态。
                if (deferredRetryError && isPiStreamTruncationError(deferredRetryError.assistantMessage.errorMessage)) {
                  streamTruncationStopMessages = event.messages
                }
                break
              }
              if (terminalRetryError) {
                emitTerminalRetryError(terminalRetryError)
              }
              // Pi can start auto-compaction after agent_end but before session.prompt()
              // resolves. Defer the terminal result until then, otherwise the orchestrator's
              // result-drain timeout may dispose the session and abort compaction.
              const terminalResult = convertResultMessage(
                event.messages,
                session.sessionId,
                runtimeGuard.getResultOverride(event.messages),
              )
              pendingTerminalResult = terminalResult
              completedAgentTurnPendingCompaction = shouldMarkCompactionAfterCompletedTurn(
                terminalResult,
                compactContextRequested,
              )
              break
            case 'auto_retry_start': {
              // #41/#6/#9：请求转换未实现、无可用渠道、模型不可用、余额不足都是确定性错误，
              // 重试不会改变结果，只会把失败拖到 SDK 重试预算上限（当前 14 次、约 9 分钟）。
              if (deterministicRetryController.handleRetryStart(event)) break
              // #40：流截断的重试与其它错误分开治理——只有「没有部分输出、没有工具副作用」
              // 且未超过 PI_STREAM_TRUNCATION_MAX_RETRIES 时才允许 SDK 继续重试；
              // 否则在这里中止重试链，由 auto_retry_end 收束成可读终态。
              const pendingTruncationMessage = retryTerminalGate.peek()?.assistantMessage.errorMessage
              if (isPiStreamTruncationError(pendingTruncationMessage)
                || isPiStreamTruncationError(event.errorMessage)) {
                if (streamTruncationController.handleRetryStart(event) === 'stopped') break
              }
              for (const retry of mapPiNativeRetryEvent(event, { runStartedAt: retryRunStartedAt })) input.onRetry?.(retry)
              break
            }
            case 'auto_retry_end': {
              for (const retry of mapPiNativeRetryEvent(event, { runStartedAt: retryRunStartedAt })) input.onRetry?.(retry)
              const stoppedRetry = deterministicRetryController.takeStoppedRetry()
              // #40：流截断的停止记录与确定性停止互斥（同一时刻只会有一个控制器中止重试链）。
              if (!stoppedRetry) {
                const stoppedTruncation = streamTruncationController.takeStopped()
                if (!stoppedTruncation) break
                settleStreamTruncationFailure(stoppedTruncation)
                break
              }
              // 停止状态、错误类别与上游 request ID 进入 retry 诊断（attemptData 预留字段）。
              input.onRetry?.(createPiRetryStopUpdate(event, { runStartedAt: retryRunStartedAt }, stoppedRetry))
              // 中止退避后 SDK 不会再产出新的 agent_end：主动结算此前延迟的终态错误，
              // 否则这一轮既没有错误也没有 result，orchestrator 会一直等到 drain 超时。
              const terminalRetryError = retryTerminalGate.settle(false)
              if (terminalRetryError) emitTerminalRetryError(terminalRetryError)
              const stopMessages = deterministicRetryStopMessages
              deterministicRetryStopMessages = undefined
              if (stopMessages) {
                const terminalResult = convertResultMessage(
                  stopMessages,
                  session.sessionId,
                  runtimeGuard.getResultOverride(stopMessages),
                )
                pendingTerminalResult = terminalResult
                completedAgentTurnPendingCompaction = shouldMarkCompactionAfterCompletedTurn(
                  terminalResult,
                  compactContextRequested,
                )
              }
              break
            }
            case 'tool_execution_start':
              // #40：工具一旦进入执行就有副作用，本轮不再允许盲目重发请求。
              turnExecutedTool = true
              // 记录已进入执行的工具调用；abort / 新 turn 接管时用它补写缺失的终态 tool_result。
              active.inFlightToolCalls.set(
                event.toolCallId,
                displayToolName(event.toolName, event.args as Record<string, unknown> | undefined),
              )
              break
            case 'tool_execution_end':
              // Pi 已为该调用产出 toolResult，适配器不再补写。
              active.inFlightToolCalls.delete(event.toolCallId)
              break
            case 'tool_execution_update':
              queue.push({
                type: 'tool_progress',
                session_id: session.sessionId,
                tool_use_id: event.toolCallId,
                tool_name: displayToolName(event.toolName, event.args as Record<string, unknown> | undefined),
                parent_tool_use_id: null,
              } as unknown as SDKMessage)
              break
            case 'compaction_start': {
              const afterCompletedTurn = completedAgentTurnPendingCompaction
              completedAgentTurnPendingCompaction = false
              // 压缩开始（手动 /compact 或自动阈值/溢出触发）：发前端已识别的 compacting system 消息，
              // 展示「正在压缩上下文...」分隔符。此前迁移遗漏了该事件，导致自动压缩与手动压缩都无 UI。
              // 只有成功完成主 turn 后才进入可验收完成态；运行中压缩仍保持 running。
              queue.push({
                type: 'system',
                subtype: 'compacting',
                session_id: session.sessionId,
                afterCompletedTurn,
              } as unknown as SDKMessage)
              break
            }
            case 'compaction_end':
              if (pendingNativeOverflowRecovery && event.reason === 'overflow') {
                pendingNativeOverflowRecovery = false
                const recovered = !event.aborted && event.result !== undefined && event.willRetry
                const terminalRetryError = retryTerminalGate.settle(
                  recovered || active.abortRequested || active.interrupting,
                )
                if (terminalRetryError) emitTerminalRetryError(terminalRetryError)
              }
              // 所有压缩结果都必须有可识别的终态，确保 renderer 能结束底部进度追踪。
              if (!event.aborted && event.result) {
                queue.push({
                  type: 'system',
                  subtype: 'compact_boundary',
                  session_id: session.sessionId,
                  summary: event.result.summary,
                  // 仅手动压缩展示 Pi 的压缩后预估值，自动压缩保持既有行为。
                  ...(event.reason === 'manual' && event.result.estimatedTokensAfter != null && {
                    compactionEstimatedTokensAfter: event.result.estimatedTokensAfter,
                  }),
                } as unknown as SDKMessage)
              } else if (event.aborted) {
                queue.push({
                  type: 'system',
                  subtype: 'status',
                  session_id: session.sessionId,
                  compact_result: 'failed',
                  compact_error: '上下文压缩已取消。',
                } as unknown as SDKMessage)
              } else if (event.errorMessage && !isCompactionNoopError(event.errorMessage)) {
                queue.push({
                  type: 'system',
                  subtype: 'status',
                  session_id: session.sessionId,
                  compact_result: 'failed',
                  compact_error: event.errorMessage,
                } as unknown as SDKMessage)
              }
              break
            case 'agent_settled':
              // 防御上游缺少 compaction_end 的异常事件序列，不能无限吞掉已 deferred 的错误。
              if (pendingNativeOverflowRecovery) {
                pendingNativeOverflowRecovery = false
                const terminalRetryError = retryTerminalGate.settle(active.abortRequested || active.interrupting)
                if (terminalRetryError) emitTerminalRetryError(terminalRetryError)
              }
              break
          }
        } catch (error) {
          queue.fail(error)
        }
      })

      if (input.compactRequest) {
        // 手动压缩：走 pi 原生 session.compact()，而非把 /compact 当普通 prompt 发给模型。
        // compaction_start/end 事件已在上面的 subscribe 中转成 compacting/compact_boundary system 消息；
        // compact() 不发 agent_end，故这里补一个合成 result 消息收束本轮（供 orchestrator 结束消费循环）。
        session.compact()
          .then(() => {
            queue.push({
              type: 'result',
              subtype: 'success',
              usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
              terminal_reason: 'completed',
              isSyntheticCompactionResult: true,
              session_id: session.sessionId,
            } as unknown as SDKMessage)
            queue.close()
          })
          .catch((error) => {
            // 「会话太小无需压缩」/「已压缩」是良性情况，不是执行错误：
            // pi 会抛 "Nothing to compact (session too small)" / "Already compacted"。
            // 这里不 fail 队列（否则前端弹通用「执行错误」），改为正常收尾并给出友好提示。
            if (isCompactionNoopError(error)) {
              queue.push(createCompactionNoopMessage(session.sessionId, error))
              queue.push({
                type: 'result',
                subtype: 'success',
                usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
                terminal_reason: 'completed',
                isSyntheticCompactionResult: true,
                session_id: session.sessionId,
              } as unknown as SDKMessage)
              queue.close()
            } else {
              queue.fail(error)
            }
          })
          .finally(cleanupActiveSession)
      } else {
        const runPromptChain = async (): Promise<void> => {
          let nextPrompt: {
            content: string
            skipSkillExpansion: boolean
            skillMentions?: string[]
            userMessageUuid?: string
          } | undefined = {
            content: appendOutputFormatInstruction(input.prompt, input.outputFormat),
            skipSkillExpansion: false,
            skillMentions: input.skillMentions,
            userMessageUuid: input.initialUserMessageUuid,
          }
          let nextInterrupt: PendingInterruptPrompt | undefined
          while (nextPrompt !== undefined) {
            const currentInterrupt = nextInterrupt
            nextInterrupt = undefined
            if (runtimeGuard.shouldStopBeforeNextTurn()) {
              currentInterrupt?.rejectAccepted(createAbortError())
              rejectPendingInterruptPrompts(active, createAbortError())
              return
            }
            const promptInput = nextPrompt
            let preparedPrompt: PreparedPromptWithSkills
            try {
              preparedPrompt = promptInput.skipSkillExpansion
                ? { content: promptInput.content, activations: [] }
                : await preparePromptWithPromaSkills(
                  resourceLoader,
                  promptInput.content,
                  promptInput.skillMentions,
                  input.skillWorkspaceSlug,
                  input.additionalSkillPaths,
                )
            } catch (error) {
              currentInterrupt?.rejectAccepted(error)
              throw error
            }
            const prompt = preparedPrompt.content
            const skillActivationId = registerPromptSkillActivations(
              active,
              prompt,
              promptInput.userMessageUuid,
              preparedPrompt.activations,
            )
            nextPrompt = undefined
            try {
              if (active.abortRequested) {
                active.pendingSkillActivations.discard(skillActivationId)
                currentInterrupt?.rejectAccepted(createAbortError())
                rejectPendingInterruptPrompts(active, createAbortError())
                return
              }
              currentInterrupt?.resolveAccepted()
              await session.prompt(prompt, { source: 'rpc' })
              persistPiEntryBindings()
              if (compactContextRequested) {
                try {
                  await compactCurrentSessionAfterTurn(session, (message) => queue.push(message))
                } catch (error) {
                  // 用户在压缩期间停止时，Pi 会取消 summarization；这是正常中止而不是运行错误。
                  if (active.abortRequested) return
                  throw error
                }
                compactContextRequested = false
                const continuation = planPiCompactionContinuation({
                  continuationCount: automaticCompactionContinuations,
                  abortRequested: active.abortRequested,
                  runtimeLimitReached: runtimeGuard.shouldStopBeforeNextTurn(),
                })
                if (continuation.shouldContinue) {
                  automaticCompactionContinuations += 1
                  pendingCompactionContinuation = appendOutputFormatInstruction(continuation.prompt, input.outputFormat)
                  // 当前终态仅表示为执行压缩而结束的内部 loop，不应让上层把原任务视为完成。
                  pendingTerminalResult = undefined
                } else if (continuation.reason === 'continuation_limit') {
                  pendingTerminalResult = createCompactionContinuationLimitResult(session.sessionId)
                }
              }
              if (active.abortRequested || active.interrupting) {
                // Cancellation can arrive while Pi is compacting, after its first agent_end.
                // Do not render that stale terminal result before the next interrupt prompt starts.
                retryTerminalGate.settle(true)
                pendingNativeOverflowRecovery = false
                pendingTerminalResult = undefined
              } else if (pendingTerminalResult) {
                queue.push(pendingTerminalResult)
                pendingTerminalResult = undefined
              }
            } finally {
              // prompt 抛出或 agent_end 未到达时，仍在执行的工具调用也要有唯一终态。
              if (active.abortRequested || active.interrupting) {
                settleInFlightToolCalls(active, active.abortRequested ? 'aborted' : 'interrupted')
              }
              if (active.interrupting) {
                session.agent.state.messages = dropTrailingAbortedAssistant(session.agent.state.messages)
              }
              active.interrupting = false
            }
            if (active.abortRequested) {
              rejectPendingInterruptPrompts(active, createAbortError())
              return
            }
            if (runtimeGuard.shouldStopBeforeNextTurn()) {
              rejectPendingInterruptPrompts(active, createAbortError())
              return
            }
            const pendingInterrupt = active.pendingInterruptPrompts.shift()
            nextInterrupt = pendingInterrupt
            if (pendingInterrupt) {
              nextPrompt = { content: pendingInterrupt.content, skipSkillExpansion: true }
            } else if (pendingCompactionContinuation) {
              nextPrompt = { content: pendingCompactionContinuation, skipSkillExpansion: true }
              pendingCompactionContinuation = undefined
            }
          }
        }

        runPromptChain()
          .then(() => queue.close())
          .catch((error) => queue.fail(error))
          .finally(cleanupActiveSession)
      }
    } catch (error) {
      rejectActiveReady(active, error)
      queue.fail(error)
    }

    try {
      while (true) {
        const next = await queue.next()
        if (next.done) break
        yield next.value
      }
    } finally {
      cleanupActiveSession()
    }
  }

  abort(sessionId: string): void {
    const active = this.activeSessions.get(sessionId)
    if (!active) return
    active.abortRequested = true
    // 必须在 session.abort() 之前补写：Pi 的 parallel 分支一旦看到 signal.aborted 就直接 break，
    // 已 start 的工具调用不会再有 tool_execution_end 与 toolResult。
    settleInFlightToolCalls(active, 'aborted')
    rejectPendingInterruptPrompts(active, createAbortError())
    if (!active.session) rejectActiveReady(active, createAbortError())
    active.session?.abortCompaction()
    active.session?.abort().catch(() => {})
    // 后台命令的子进程树归主进程服务所有；abort 后必须显式终止，否则会残留整棵进程树。
    void this.backgroundService?.stopAllForSession(sessionId).catch((error: unknown) => {
      console.warn('[pi-adapter] 停止会话后台命令失败', sessionId, error)
    })
  }

  /**
   * 模型停滞时的同步收束：返回必须落盘的终态消息，调用方不得依赖事件队列。
   *
   * 编排层在停滞超时后会立刻 `iterator.return()`，队列里后补的消息会被丢弃；因此这里
   * 用一次性收集器替换 eventQueue，同步收齐「已执行」与「已请求未执行」两批 tool_result 后
   * 直接返回。与 #40 的 settleStreamTruncationFailure 同构，区别是不补 result——
   * 停滞时没有可信的终态用量，编排层会合成可读错误。
   */
  abortForStall(sessionId: string): SDKMessage[] {
    const active = this.activeSessions.get(sessionId)
    if (!active) return []
    const terminalMessages: SDKMessage[] = []
    const originalQueue = active.eventQueue
    // 收束期间只需要 push 能力；settleInFlightToolCalls / settleUnexecutedToolCalls 也只依赖 push。
    active.eventQueue = { push: (value: SDKMessage) => { terminalMessages.push(value) } } as AsyncQueue<SDKMessage>
    try {
      active.abortRequested = true
      settleInFlightToolCalls(active, 'aborted')
      const lastAssistant = [...(active.session?.agent.state.messages ?? [])]
        .reverse()
        .find((message): message is AssistantMessage => isAssistantPiMessage(message))
      if (lastAssistant) {
        const stallTranscript = active.session?.agent.state.messages ?? []
        active.lastUnsettledTerminalAssistant = shouldTrackUnsettledTerminalAssistant(lastAssistant, stallTranscript)
          ? lastAssistant
          : undefined
        settleUnexecutedToolCalls(active, lastAssistant, stallTranscript)
      }
    } finally {
      active.eventQueue = originalQueue
    }
    rejectPendingInterruptPrompts(active, createAbortError())
    if (!active.session) rejectActiveReady(active, createAbortError())
    active.session?.abortCompaction()
    active.session?.abort().catch(() => {})
    void this.backgroundService?.stopAllForSession(sessionId).catch((error: unknown) => {
      console.warn('[pi-adapter] 停止会话后台命令失败', sessionId, error)
    })
    return terminalMessages
  }


  async sendQueuedMessage(
    sessionId: string,
    message: SDKUserMessageInput,
    options?: SendQueuedMessageOptions,
  ): Promise<void> {
    const active = this.activeSessions.get(sessionId)
    if (!active) throw new Error('当前会话没有正在运行的 Agent')
    const session = await waitForActiveSession(active)
    if (active.abortRequested) throw createAbortError()
    if (active.runtimeGuard?.shouldStopBeforeNextTurn()) {
      session.agent.clearAllQueues()
      const stopOverride = active.runtimeGuard.getLimitResultOverride()
      throw new Error(stopOverride?.errors[0] ?? 'Agent 已达到运行限制，无法继续追加消息')
    }
    const preparedPrompt = active.resourceLoader
      ? await preparePromptWithPromaSkills(
        active.resourceLoader,
        message.message.content,
        options?.skillMentions,
        active.skillWorkspaceSlug,
        active.additionalSkillPaths,
      )
      : { content: message.message.content, activations: [] }
    const content = preparedPrompt.content
    const skillActivationId = registerPromptSkillActivations(
      active,
      content,
      message.uuid,
      preparedPrompt.activations,
    )
    if (active.runtimeGuard?.shouldStopBeforeNextTurn()) {
      active.pendingSkillActivations.discard(skillActivationId)
      session.agent.clearAllQueues()
      const stopOverride = active.runtimeGuard.getLimitResultOverride()
      throw new Error(stopOverride?.errors[0] ?? 'Agent 已达到运行限制，无法继续追加消息')
    }
    if (options?.interrupt) {
      const accepted = new Promise<void>((resolve, reject) => {
        active.pendingInterruptPrompts.push({
          content,
          skillActivationId,
          resolveAccepted: resolve,
          rejectAccepted: reject,
        })
      })
      accepted.catch(() => {})
      if (session.isStreaming) {
        // Pi 没有单独的 interrupt()；公开取消 API 是 abort()。
        // 这里把 abort 产生的内部 aborted 终态压住，再由 query 的 prompt chain 发送新消息。
        active.interrupting = true
        // 新 turn 接管前先给 in-flight 工具调用写入终态，避免下一轮 transcript 缺少 toolResult。
        settleInFlightToolCalls(active, 'interrupted')
        const unsettledAssistant = [...session.agent.state.messages]
          .reverse()
          .find((message): message is AssistantMessage => isAssistantPiMessage(message))
        if (unsettledAssistant) {
          active.lastUnsettledTerminalAssistant = shouldTrackUnsettledTerminalAssistant(
            unsettledAssistant,
            session.agent.state.messages,
          )
            ? unsettledAssistant
            : undefined
          settleUnexecutedToolCalls(active, unsettledAssistant, session.agent.state.messages)
        }
        active.interruptAbortPromise ??= session.abort()
          .finally(() => {
            active.interruptAbortPromise = undefined
          })
        await active.interruptAbortPromise
      }
      await accepted
      options.onAccepted?.()
      return
    }
    try {
      if (message.priority === 'now') {
        await session.steer(content)
      } else {
        await session.followUp(content)
      }
    } catch (error) {
      active.pendingSkillActivations.discard(skillActivationId)
      throw error
    }
    options?.onAccepted?.()
  }

  async cancelQueuedMessage(_sessionId: string, _messageUuid: string): Promise<void> {
    // Pi 的公开 SDK 当前只暴露 clearQueue，不支持按消息 UUID 删除。
  }

  async setPermissionMode(_sessionId: string, _mode: string): Promise<void> {
    // Proma 权限由工具包装层实时读取 sessionPermissionModes，自身无需同步给 Pi。
  }

  dispose(): void {
    const sessionIds = [...this.activeSessions.keys()]
    for (const active of this.activeSessions.values()) {
      if (!active.disposed) {
        active.disposed = true
        settleInFlightToolCalls(active, 'aborted')
        rejectPendingInterruptPrompts(active, createAbortError())
        active.pendingSkillActivations.clear()
        active.session?.dispose()
      }
      rejectActiveReady(active, createAbortError())
    }
    this.activeSessions.clear()
    for (const sessionId of sessionIds) {
      void this.backgroundService?.stopAllForSession(sessionId).catch((error: unknown) => {
        console.warn('[pi-adapter] 释放时停止后台命令失败', sessionId, error)
      })
    }
  }
}
