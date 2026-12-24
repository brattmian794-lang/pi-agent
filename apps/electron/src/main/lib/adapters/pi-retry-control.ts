import type { RetryAttempt } from '@proma/shared'
import { isThinkingSignatureError } from '@proma/shared'
import { isPiStreamTruncationError } from '../agent-error-utils'
import type { UpstreamErrorCategory } from '../error-patterns'
import {
  MODEL_NOT_FOUND_PATTERN,
  classifyUpstreamError,
  extractRequestIdFromText,
  isGatewayBackendUnavailableError,
  isRequestConversionFailedError,
} from '../error-patterns'

/** 前 N 次 Pi native retry 不通知 UI，与 Claude runtime 的自动恢复体验保持一致。 */
export const PI_RETRY_VISIBILITY_THRESHOLD = 5

/** 将 Pi native retry 与当前 renderer stream 绑定，拒绝迟到事件污染下一轮。 */
export interface PiRetryEventContext {
  runStartedAt: number
}

interface PiRetryMetadata {
  attempt: number
  maxAttempts: number
  totalAttempt: number
  maxTotalAttempts: number
  runStartedAt: number
}

export type PiRetryUpdate =
  | ({ status: 'starting'; delaySeconds: number; reason: string; scheduledAt: number } & PiRetryMetadata)
  | ({ status: 'attempt'; attemptData: RetryAttempt } & PiRetryMetadata)
  | ({ status: 'cleared' } & PiRetryMetadata)
  | ({ status: 'failed'; attemptData: RetryAttempt } & PiRetryMetadata)
  | ({ status: 'cancelled'; reason: string } & PiRetryMetadata)

type PiNativeRetryDetails = {
  attempt: number
  maxAttempts?: number
  delayMs?: number
  errorMessage?: string
}

type PiNativeRetryEvent =
  | ({ type: 'auto_retry_start' } & PiNativeRetryDetails)
  | ({ type: 'auto_retry_end'; success: boolean; finalError?: string } & PiNativeRetryDetails)

/**
 * Pi native retry 的终态事件门控。
 *
 * Pi 在判定可重试时会先结束一次失败的 agent loop，再在同一 transcript 上 continue。
 * 在确认 `willRetry` 前，调用方不能把 error 或 result 当作最终状态交给外层编排器。
 */
export function createPiRetryTerminalGate<T>(): {
  defer: (error: T) => void
  peek: () => T | undefined
  settle: (willRetry: boolean) => T | undefined
} {
  let pendingError: T | undefined

  return {
    defer(error) {
      pendingError = error
    },
    peek() {
      return pendingError
    },
    settle(willRetry) {
      const terminalError = willRetry ? undefined : pendingError
      pendingError = undefined
      return terminalError
    },
  }
}

function retryMetadata(event: PiNativeRetryDetails, context: PiRetryEventContext): PiRetryMetadata {
  return {
    attempt: event.attempt,
    maxAttempts: event.maxAttempts ?? event.attempt,
    totalAttempt: event.attempt,
    maxTotalAttempts: event.maxAttempts ?? event.attempt,
    runStartedAt: context.runStartedAt,
  }
}

function retryAttempt(event: PiNativeRetryDetails, timestamp: number, errorMessage: string): RetryAttempt {
  return {
    attempt: event.attempt,
    totalAttempt: event.attempt,
    maxTotalAttempts: event.maxAttempts ?? event.attempt,
    timestamp,
    reason: errorMessage,
    errorMessage,
    // 这里记录的是本次 retry 实际开始前已经等待的退避时间。
    delaySeconds: (event.delayMs ?? 0) / 1_000,
  }
}

/** Pi 0.84 只暴露连续失败段的 attempt；超过前五次才向 UI 展示重试生命周期。 */
function shouldExposePiRetry(event: PiNativeRetryDetails): boolean {
  return event.attempt > PI_RETRY_VISIBILITY_THRESHOLD
}

/**
 * 将 Pi native retry 生命周期转换为 Proma UI 已识别的 retry 事件。
 * 前五次恢复的完整生命周期都会被过滤；若最终未恢复，终态 assistant error 仍会正常展示。
 */
export function mapPiNativeRetryEvent(
  event: PiNativeRetryEvent,
  context: PiRetryEventContext,
  timestamp = Date.now(),
): PiRetryUpdate[] {
  if (!shouldExposePiRetry(event)) return []

  const metadata = retryMetadata(event, context)

  if (event.type === 'auto_retry_start') {
    return [{
      status: 'starting',
      ...metadata,
      scheduledAt: timestamp,
      delaySeconds: (event.delayMs ?? 0) / 1_000,
      reason: event.errorMessage ?? '未知错误',
    }]
  }

  if (event.type === 'auto_retry_end' && event.success) {
    return [{ status: 'cleared', ...metadata }]
  }

  const error = event.type === 'auto_retry_end' ? event.finalError ?? '未知错误' : 'Retry cancelled'
  return [{
    status: 'failed',
    ...metadata,
    attemptData: retryAttempt(event, timestamp, error),
  }]
}

/**
 * 确定性错误的停止判定（#41 / #6 / #9）。
 *
 * 这类失败重试不会改变结果：上游请求转换未实现、当前分组没有可用渠道、模型不可用、账户余额不足。
 * Pi 的 native retry 以状态码（400/500/503…）和错误文本作为可重试信号，会把它们一路重放到
 * `PI_NATIVE_MAX_RETRIES`（当前 14 次、约 9 分钟）上限，用户侧只表现为长时间无响应。
 *
 * #39 的网关后端故障（PostgreSQL DNS/TCP/TLS/查询链路）是**瞬时**错误，必须显式排除，
 * 继续走有上限的指数退避——否则一次数据库抖动就会被当成本轮永久失败。
 */
export interface PiDeterministicRetryStop {
  /** 错误类别，写入 retry 诊断的 `attemptData.errorCategory` */
  errorCategory: string
  /** 上游显式返回的 request ID；未返回时为 `undefined`（绝不伪造） */
  requestId?: string
  /** 面向用户的类别名，用于停止原因文案 */
  label: string
}

/**
 * 上游拒绝类别（#1–#10）对应的停止文案。
 *
 * 与 `agent-error-utils.ts` 的错误卡片标题保持同一语义；这里只用于「已停止自动重试」的原因文案，
 * 因此不必逐字复用卡片标题。
 */
const UPSTREAM_STOP_LABELS: Record<UpstreamErrorCategory, string> = {
  insufficient_balance: '账户余额不足',
  group_access_denied: '无权访问该分组',
  group_disabled: 'API Key 所属分组已停用',
  model_no_channel: '当前分组没有可用渠道',
  model_rejected_request: '模型未能处理该请求',
  content_filtered: '内容被安全策略拦截',
  unpaired_tool_calls: '工具调用缺少配对响应',
  upstream_invalid_request: '请求被上游判为无效',
  upstream_rejected_unknown: '上游拒绝了请求',
}

/**
 * 判定某条上游错误是否属于「重试不会改变结果」的确定性失败。
 *
 * 判定顺序与 `mapAgentErrorToTypedError` 的类别优先级一致，避免同一段文本命中多个类别时漂移：
 * 思考签名 → #40 流截断 → #39 网关后端 → #41 请求转换失败 → `classifyUpstreamError` → `model_not_found` 兜底。
 *
 * 判定清单直接复用 `classifyUpstreamError`，不再各自维护一份：此前这里只覆盖 4 类，
 * 而 UI 侧已按 9 类告知用户「不可重试」，导致 SDK 仍在背后重放到 14 次上限（约 9 分钟）。
 */
export function classifyDeterministicRetryStop(
  errorMessage: string | undefined,
): PiDeterministicRetryStop | undefined {
  if (!errorMessage) return undefined
  // 思考签名不兼容：UI 侧 canRetry=true（编排层会清除 resume 指针后回退重跑），
  // 若不先排除，会被 content_filtered 等更宽的类别误吞。
  if (isThinkingSignatureError(errorMessage)) return undefined
  // #40 流截断由 createPiStreamTruncationController 独立治理（按部分输出/工具副作用决定能否重试），
  // 这里不得插手，否则两个控制器会同时中止同一条重试链。
  if (isPiStreamTruncationError(errorMessage)) return undefined
  // #39：网关后端基础设施故障是瞬时错误，保留有上限的指数退避重试。
  if (isGatewayBackendUnavailableError(errorMessage)) return undefined

  const requestId = extractRequestIdFromText(errorMessage)
  const withRequestId = requestId === undefined ? {} : { requestId }

  if (isRequestConversionFailedError(errorMessage)) {
    return { ...withRequestId, errorCategory: 'agent_provider_not_supported', label: '上游请求转换未实现' }
  }

  const upstreamCategory = classifyUpstreamError(errorMessage)
  if (upstreamCategory) {
    return { ...withRequestId, errorCategory: upstreamCategory, label: UPSTREAM_STOP_LABELS[upstreamCategory] }
  }

  // model_not_found 在 mapAgentErrorToTypedError 中走 classifyUpstreamError 之后的 errorMap 兜底，
  // 因此必须放在最后一步，避免抢占更具体的上游拒绝类别。
  if (MODEL_NOT_FOUND_PATTERN.test(errorMessage)) {
    return { ...withRequestId, errorCategory: 'invalid_model', label: '模型不可用' }
  }
  return undefined
}

/**
 * 构造「自动重试已停止」的 retry 终态事件。
 *
 * `errorCategory` 与 `requestId` 落在 `attemptData` 上（既有 `RetryAttempt` 预留字段），
 * 因此不需要给 renderer 新增 status 值即可进入现有 AgentError/retry 诊断。
 */
export function createPiRetryStopUpdate(
  event: PiNativeRetryEvent,
  context: PiRetryEventContext,
  stop: PiDeterministicRetryStop,
  timestamp = Date.now(),
): PiRetryUpdate {
  const stopReason = `已停止自动重试：${stop.label}（确定性错误，重试不会改变结果）`
  return {
    status: 'failed',
    ...retryMetadata(event, context),
    attemptData: {
      // 保留上游原文作为 errorMessage，reason 说明本次为何不再重试。
      ...retryAttempt(event, timestamp, event.errorMessage ?? stopReason),
      reason: stopReason,
      errorCategory: stop.errorCategory,
      ...(stop.requestId === undefined ? {} : { requestId: stop.requestId }),
    },
  }
}

/** 确定性错误的重试停止器：把「何时中止」与「SDK 事件时序」的耦合收敛到一处。 */
export interface PiDeterministicRetryController {
  /** `auto_retry_start`：命中确定性错误时返回停止信息，并在退避开始后中止 native retry。 */
  handleRetryStart(event: PiNativeRetryEvent): PiDeterministicRetryStop | undefined
  /** `auto_retry_end`：取走本轮的停止信息；未命中过停止时返回 `undefined`（每次只返回一次）。 */
  takeStoppedRetry(): PiDeterministicRetryStop | undefined
}

export interface PiDeterministicRetryControllerOptions {
  /** 真实的 `session.abortRetry()`；只在退避真正开始后调用才生效。 */
  abortRetry: () => void
  /** 中止失败时的告警出口（默认 `console.warn`），测试可替换以断言异常被吞掉。 */
  warn?: (message: string, error: unknown) => void
  /** 延迟执行器（默认 `queueMicrotask`）；用于把中止推迟到 SDK 创建退避 controller 之后。 */
  schedule?: (task: () => void) => void
}

export function createPiDeterministicRetryController(
  options: PiDeterministicRetryControllerOptions,
): PiDeterministicRetryController {
  const { abortRetry, warn, schedule = queueMicrotask } = options
  let stopped: PiDeterministicRetryStop | undefined

  return {
    handleRetryStart(event) {
      const stop = classifyDeterministicRetryStop(event.errorMessage)
      if (!stop) return undefined
      // 同一次停止可能因事件重放被多次通知：只登记首个类别、只调度一次中止。
      if (stopped) return stopped
      stopped = stop
      // SDK 在 emit(auto_retry_start) 之后才创建退避用的 AbortController，
      // 同步调用 abortRetry() 是空操作，因此必须推迟到退避开始后再中止。
      schedule(() => {
        try {
          abortRetry()
        } catch (error) {
          warn?.('[Pi SDK] 停止确定性错误重试失败:', error)
        }
      })
      return stop
    },
    takeStoppedRetry() {
      const current = stopped
      stopped = undefined
      return current
    },
  }
}
