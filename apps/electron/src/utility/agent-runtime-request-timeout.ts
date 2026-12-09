import { AGENT_RUNTIME_METHODS, ASK_USER_QUESTION_TIMEOUT_ENV, resolveAskUserQuestionTimeoutMs } from '@proma/shared'

const DEFAULT_PARENT_REQUEST_TIMEOUT_MS = 120_000
/**
 * utility 侧比主进程权威定时器多留的余量。
 * 主进程先超时并广播 ask_user_resolved，utility 只做兜底，
 * 避免出现「utility 抢先中止、主进程还在等」的分裂状态。
 */
const ASK_USER_QUESTION_UTILITY_GRACE_MS = 15_000

// AskUserQuestion 属于用户主导的自由文本交互；两分钟不足以完成输入。
// #42：等待时长收敛到 packages/shared 的单一来源（默认值、上下限、解析规则），
// 不再在两处各自硬编码 15 分钟。
let configuredAskUserQuestionTimeoutMs: number | undefined

/** 覆盖 AskUserQuestion 的等待时长；传 undefined 回到「环境变量 → 默认值」。 */
export function setAskUserQuestionTimeoutMs(timeoutMs: number | undefined): void {
  configuredAskUserQuestionTimeoutMs = timeoutMs
}

/** 当前生效的等待时长：显式设置 > 环境变量 > 默认 15 分钟，并夹在上下限内。 */
export function getAskUserQuestionTimeoutMs(): number {
  return resolveAskUserQuestionTimeoutMs(
    configuredAskUserQuestionTimeoutMs ?? process.env[ASK_USER_QUESTION_TIMEOUT_ENV],
  )
}

/** 兼容旧导出名：模块加载时生效的 AskUserQuestion 等待时长（不参与后续覆盖）。 */
export const ASK_USER_QUESTION_TIMEOUT_MS = resolveAskUserQuestionTimeoutMs(process.env[ASK_USER_QUESTION_TIMEOUT_ENV])

/**
 * Utility Process 请求主进程的等待时间。
 * 仅 AskUserQuestion 延长，避免放宽其他跨进程能力调用的故障检测。
 */
export function getParentRequestTimeoutMs(
  method: string,
  payload: unknown,
  options?: { askUserQuestionTimeoutMs?: number },
): number {
  if (
    method === AGENT_RUNTIME_METHODS.CAPABILITY_CAN_USE_TOOL
    && (payload as { toolName?: unknown } | null)?.toolName === 'AskUserQuestion'
  ) {
    const timeoutMs = options?.askUserQuestionTimeoutMs ?? getAskUserQuestionTimeoutMs()
    return timeoutMs + ASK_USER_QUESTION_UTILITY_GRACE_MS
  }
  return DEFAULT_PARENT_REQUEST_TIMEOUT_MS
}
