/**
 * 编排层停滞看门狗（#停滞检测）。
 *
 * 现状缺口：编排层的事件循环只在收到 `result` 之后才创建 drain 超时，
 * 首字节到达前与流中静默时 `Promise.race` 只有一个候选，事件循环可无限期挂起，
 * 会话表现为「点了没反应、任务无法执行」，且没有任何错误可看。
 *
 * 这里只放纯逻辑，便于 BDD 测试；计时与事件循环接入在 agent-orchestrator.ts。
 */

/** 停滞阶段：决定用哪一档超时。 */
export type StallPhase =
  /** 还没有收到任何一条 SDK 事件（模型首字节未到达）。 */
  | 'awaiting_first_byte'
  /** 已开始流式输出，但事件流静默。 */
  | 'streaming'
  /** 有工具调用正在执行（长命令/长任务，模型侧 legitimately 无输出）。 */
  | 'tool_running'
  /** Pi native retry 退避中（SDK 自己会等最长 60s 的退避）。 */
  | 'retry_backoff'

export interface StallWatchdogThresholds {
  firstByteMs: number
  idleMs: number
  toolMs: number
  retryMs: number
}

/**
 * 默认阈值。
 *
 * - 首字节 180s：覆盖慢速渠道的连接建立 + 排队 + 首 token，但不至于让用户无限等待。
 * - 流中空闲 120s：正常流式输出不会连续两分钟没有任何事件。
 * - 工具执行 30min：长命令、构建、测试必须豁免，否则看门狗会误杀正常任务。
 * - 重试退避 180s：单次退避上限 60s，留出一次完整尝试的余量。
 */
export const DEFAULT_STALL_WATCHDOG_THRESHOLDS: StallWatchdogThresholds = {
  firstByteMs: 180_000,
  idleMs: 120_000,
  toolMs: 30 * 60_000,
  retryMs: 180_000,
}

/** 按阶段解析本次应使用的空闲超时（毫秒）。 */
export function resolveStallTimeoutMs(
  phase: StallPhase,
  thresholds: StallWatchdogThresholds = DEFAULT_STALL_WATCHDOG_THRESHOLDS,
): number {
  switch (phase) {
    case 'awaiting_first_byte':
      return thresholds.firstByteMs
    case 'tool_running':
      return thresholds.toolMs
    case 'retry_backoff':
      return thresholds.retryMs
    case 'streaming':
    default:
      return thresholds.idleMs
  }
}

/** 判定当前阶段（纯函数，输入为编排层维护的运行期标记）。 */
export function resolveStallPhase(input: {
  sawAnyEvent: boolean
  inFlightToolCallCount: number
  retryActive: boolean
}): StallPhase {
  if (input.retryActive) return 'retry_backoff'
  if (input.inFlightToolCallCount > 0) return 'tool_running'
  if (!input.sawAnyEvent) return 'awaiting_first_byte'
  return 'streaming'
}

/**
 * 从一条 SDK 消息中提取工具调用 id 的增量变化。
 *
 * assistant 的 tool_use 块表示工具已请求（可能仍在执行），
 * user 的 tool_result 块表示该调用已收束。
 */
export function collectToolCallTransition(message: unknown): {
  started: string[]
  finished: string[]
} {
  const started: string[] = []
  const finished: string[] = []
  if (!message || typeof message !== 'object') return { started, finished }
  const record = message as { type?: unknown; message?: { content?: unknown } }
  const content = record.message?.content
  if (!Array.isArray(content)) return { started, finished }
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const typed = block as { type?: unknown; id?: unknown; tool_use_id?: unknown }
    if (record.type === 'assistant' && typed.type === 'tool_use' && typeof typed.id === 'string') {
      started.push(typed.id)
    }
    if (record.type === 'user' && typed.type === 'tool_result' && typeof typed.tool_use_id === 'string') {
      finished.push(typed.tool_use_id)
    }
  }
  return { started, finished }
}

/** 停滞终态的用户可见文案。 */
export function describeStall(phase: StallPhase, elapsedMs: number): string {
  const seconds = Math.round(elapsedMs / 1000)
  switch (phase) {
    case 'awaiting_first_byte':
      return `模型在 ${seconds} 秒内没有返回任何响应，本次运行已自动中止。你的消息已保留，可以直接重试或切换模型。`
    case 'tool_running':
      return `工具执行超过 ${seconds} 秒没有任何进展，本次运行已自动中止。已执行过的工具不会回滚，请检查后重试。`
    case 'retry_backoff':
      return `模型重试超过 ${seconds} 秒仍未成功，本次运行已自动中止。你的消息已保留，可以直接重试或切换模型。`
    case 'streaming':
    default:
      return `模型响应在 ${seconds} 秒内没有任何进展，本次运行已自动中止。你的消息已保留，可以直接重试或切换模型。`
  }
}

/** 停滞终态的错误码，供 renderer 区分展示与提供「重试」动作。 */
export const STALL_ERROR_CODE = 'model_stalled'
export const STALL_ERROR_TITLE = '模型响应停滞'
