/**
 * Electron main process 与 Pi utility process 之间的版本化协议。
 * 该文件不能依赖 Electron 或 Pi SDK，保证两端可以独立 bundle。
 */

import type { AskUserQuestion } from './agent'

export const AGENT_RUNTIME_PROTOCOL_VERSION = 1 as const
export const AGENT_RUNTIME_BOOTSTRAP_ID = 'bootstrap'

export type AgentRuntimeMessageKind = 'request' | 'response' | 'event'

export interface AgentRuntimeContext {
  sessionId?: string
  queryId?: string
  sequence?: number
}

export interface AgentRuntimeError {
  code: string
  message: string
  retryable?: boolean
  details?: unknown
}

interface AgentRuntimeEnvelopeBase extends AgentRuntimeContext {
  protocolVersion: typeof AGENT_RUNTIME_PROTOCOL_VERSION
  bootId: string
  kind: AgentRuntimeMessageKind
  method: string
}

export interface AgentRuntimeRequest<Payload = unknown> extends AgentRuntimeEnvelopeBase {
  kind: 'request'
  requestId: string
  payload?: Payload
}

export interface AgentRuntimeResponse<Payload = unknown> extends AgentRuntimeEnvelopeBase {
  kind: 'response'
  requestId: string
  ok: boolean
  payload?: Payload
  error?: AgentRuntimeError
}

export interface AgentRuntimeEvent<Payload = unknown> extends AgentRuntimeEnvelopeBase {
  kind: 'event'
  payload?: Payload
}

export type AgentRuntimeEnvelope = AgentRuntimeRequest | AgentRuntimeResponse | AgentRuntimeEvent

export type AgentRuntimeStatus = 'starting' | 'ready' | 'stopping' | 'stopped' | 'crashed'

export interface AgentRuntimeState {
  status: AgentRuntimeStatus
  bootId: string
  pid: number | null
  active: boolean
  pendingRequests: number
  lastError?: AgentRuntimeError
}

export interface AgentRuntimeHandshakePayload {
  runtimeVersion: string
  pid: number
  capabilities: string[]
  state: AgentRuntimeState
}

export interface AgentRuntimePortTransfer {
  type: 'proma-agent-runtime-port'
  protocolVersion: typeof AGENT_RUNTIME_PROTOCOL_VERSION
}

export const AGENT_RUNTIME_METHODS = {
  HANDSHAKE: 'runtime.handshake',
  SHUTDOWN: 'runtime.shutdown',
  QUERY_START: 'agent.query.start',
  QUERY_ABORT: 'agent.query.abort',
  QUERY_SEND_QUEUED_MESSAGE: 'agent.query.sendQueuedMessage',
  QUERY_SET_PERMISSION_MODE: 'agent.query.setPermissionMode',
  CAPABILITY_CAN_USE_TOOL: 'agent.capability.canUseTool',
  CAPABILITY_CANCEL: 'agent.capability.cancel',
  CAPABILITY_CUSTOM_TOOL: 'agent.capability.customTool',
  CAPABILITY_BACKGROUND_COMMAND: 'agent.capability.backgroundCommand',
  CAPABILITY_CODEX_OAUTH_REFRESHED: 'agent.capability.codex_oauth_refreshed',
  CAPABILITY_GITHUB_COPILOT_OAUTH_REFRESHED: 'agent.capability.github_copilot_oauth_refreshed',
  CAPABILITY_XAI_OAUTH_REFRESHED: 'agent.capability.xai_oauth_refreshed',
  EVENT_STATE: 'runtime.state',
  EVENT_CRASHED: 'runtime.crashed',
  EVENT_QUERY: 'agent.query.event',
  EVENT_QUERY_END: 'agent.query.end',
  EVENT_QUERY_ERROR: 'agent.query.error',
  EVENT_QUERY_CALLBACK: 'agent.query.callback',
} as const

export type AgentRuntimeMethod = (typeof AGENT_RUNTIME_METHODS)[keyof typeof AGENT_RUNTIME_METHODS]

// ===== AskUserQuestion 等待契约（#42） =====
// 主进程持有权威定时器（AgentAskUserService），utility 进程只做兜底（requestParent）。
// 两端的等待时长、默认值与文案必须来自同一份定义，否则会出现「一侧已超时、另一侧还在等」
// 的分裂状态。该段不读取 process.env：packages/shared 会被 renderer 打包，
// 环境变量由两个 Node 侧调用点各自读取后传入 resolveAskUserQuestionTimeoutMs。

/** 默认等待时长：15 分钟。用户主导的自由文本输入，两分钟不足以完成。 */
export const ASK_USER_QUESTION_DEFAULT_TIMEOUT_MS = 15 * 60_000
/** 允许配置的下限：防止把等待压成立即失败，让用户来不及看清问题。 */
export const ASK_USER_QUESTION_MIN_TIMEOUT_MS = 10_000
/** 允许配置的上限：一天。再长就属于「挂死」而不是等待。 */
export const ASK_USER_QUESTION_MAX_TIMEOUT_MS = 24 * 60 * 60_000
/** 等待时长的环境变量入口（Electron 主进程 fork utility 时继承）。 */
export const ASK_USER_QUESTION_TIMEOUT_ENV = 'PROMA_ASK_USER_QUESTION_TIMEOUT_MS'
/** 等待期间的用户可见文案（单一来源，避免各端各写一套）。 */
export const ASK_USER_QUESTION_WAITING_MESSAGE = '正在等待用户回答'
/**
 * 超时后同一组问题的重复提问冷却窗口。
 * 窗口内模型再次提出同一组问题时不打断用户，直接以「上一条已超时」结束本次调用。
 */
export const ASK_USER_QUESTION_REPEAT_COOLDOWN_MS = 60_000

/**
 * 解析 AskUserQuestion 的等待时长：显式配置 > 默认值，并夹在上下限之间。
 * 非法输入（非数字、NaN、非正数）一律回退默认值，绝不产生 0 或负超时。
 * 调用方负责按「显式配置 → 环境变量 → 默认值」的优先级准备好入参。
 */
export function resolveAskUserQuestionTimeoutMs(configured?: number | string | null): number {
  if (configured === null || configured === undefined || configured === '') {
    return ASK_USER_QUESTION_DEFAULT_TIMEOUT_MS
  }
  const parsed = typeof configured === 'number' ? configured : Number(configured)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return ASK_USER_QUESTION_DEFAULT_TIMEOUT_MS
  }
  return Math.min(Math.max(Math.round(parsed), ASK_USER_QUESTION_MIN_TIMEOUT_MS), ASK_USER_QUESTION_MAX_TIMEOUT_MS)
}

/**
 * AskUserQuestion 的终态。
 * 四种终态互不混淆：answered=用户真的回答了；cancelled=用户主动取消；
 * timeout=等待超时（问题被保留）；interrupted=运行时被中断（停止/中止）。
 * session_closed 用于会话被删除的收尾，属于运维终态，不参与用户可见分类。
 */
export type AskUserOutcome = 'answered' | 'cancelled' | 'timeout' | 'interrupted' | 'session_closed'

/** 等待中的提问快照：供「正在等待用户回答」文案与已等待/剩余时长展示。 */
export interface AskUserWaitingState {
  requestId: string
  sessionId: string
  /** 用户可见文案，当前恒为 ASK_USER_QUESTION_WAITING_MESSAGE */
  message: string
  waitedMs: number
  remainingMs: number
  timeoutMs: number
  questions: AskUserQuestion[]
}

/**
 * 提问终态记录。超时/中断/取消后仍然保留在这里，
 * 携带原始问题、选项与 toolInput，便于「从原状态继续」而不是重新问一遍。
 */
export interface AskUserTerminalState {
  requestId: string
  sessionId: string
  outcome: AskUserOutcome
  /** 写入工具结果的说明文案，含已等待时长与「勿立即重复提问」指示 */
  message: string
  waitedMs: number
  timeoutMs: number
  questions: AskUserQuestion[]
  /** 原始工具输入（含答案以外的上下文），resume 时原样复用 */
  toolInput: Record<string, unknown>
}
