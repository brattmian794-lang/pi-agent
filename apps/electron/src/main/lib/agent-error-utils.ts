/**
 * Pi-only Agent runtime 的通用错误映射与终态判定。
 *
 * 这些规则属于 Proma 产品层，不依赖具体 Agent SDK。
 */

import type { ErrorCode, RecoveryAction, TypedError } from '@proma/shared'
import {
  THINKING_SIGNATURE_ERROR_MESSAGE,
  THINKING_SIGNATURE_ERROR_TITLE,
  isThinkingSignatureError as matchesThinkingSignatureError,
} from '@proma/shared'
import type { UpstreamErrorCategory } from './error-patterns'
import {
  TRANSIENT_NETWORK_PATTERN,
  isMalformedResponseError,
  isGatewayBackendUnavailableError,
  isRequestConversionFailedError,
  classifyUpstreamError,
  extractRequestIdFromText,
  extractUpstreamErrorType,
  extractUpstreamInvalidRequestDetail,
  extractDeniedGroupName,
  extractNoChannelTarget,
  GATEWAY_BACKOFF_INITIAL_MS,
  GATEWAY_BACKOFF_MAX_MS,
} from './error-patterns'

// ============================================================================
// Pi SDK 实际生效的 retry 退避策略（#39）
// ============================================================================

/**
 * Pi SDK **实际生效**的 agent retry 退避参数。
 *
 * pi-ai 的退避公式为
 * `retryDelayMs(policy, attempt) = min(baseDelayMs * 2^(attempt-1), maxAgentDelayMs)`，
 * 而 `pi-agent-adapter.ts` 正是用这两个常量构造 retry policy —— 因此它们就是用户
 * 真实等待的间隔（1s 起、单次等待上限 60s）。
 *
 * 之所以放在这里：错误诊断文案必须描述**真实生效**的策略，否则会让用户误判
 * （t14 评审 A2）。适配器与文案共用同一常量，文案就不会与真实策略漂移。
 */
export const AGENT_RETRY_BASE_DELAY_MS = 1_000
export const AGENT_RETRY_MAX_DELAY_MS = 60_000

// ============================================================================
// Agent 错误消息友好化
// ============================================================================

/** 已知 Agent 错误 → 用户友好提示映射 */
const FRIENDLY_ERROR_MESSAGES: Array<{ pattern: RegExp; message: string }> = [
  {
    pattern: /not logged in|please run \/login/i,
    message: '请检查是否选择了正确的 pi-agent 供应渠道和模型',
  },
  {
    pattern: /validation error/i,
    message: 'API 请求格式校验失败，请重试或开启新会话',
  },
]

/** 错误消息最大保留长度（超出部分截断，防止存储膨胀） */
const MAX_ERROR_MESSAGE_LENGTH = 5000

/** 将 Agent 原始错误消息转换为用户友好的提示（无匹配则返回原文） */
export function friendlyErrorMessage(raw: string): string {
  const isLong = raw.length > MAX_ERROR_MESSAGE_LENGTH
  const sample = isLong ? raw.slice(0, MAX_ERROR_MESSAGE_LENGTH) : raw
  for (const { pattern, message } of FRIENDLY_ERROR_MESSAGES) {
    if (pattern.test(sample)) return message
  }
  return isLong
    ? sample + `\n\n[错误详情过长 (${(raw.length / 1024).toFixed(0)}KB)，已截断]`
    : raw
}

// ============================================================================
// 错误映射
// ============================================================================

/** Prompt too long 错误关键词匹配 */
const PROMPT_TOO_LONG_PATTERNS = [
  'prompt is too long',
  'prompt_too_long',
  'input is too long',
  'context_length_exceeded',
  'maximum context length',
  'context length',
  'context window',
  'maximum context',
  'too many tokens',
  'token limit',
  'exceeds the model',
] as const

/** 检测错误消息是否为 prompt too long 类型 */
export function isPromptTooLongError(...messages: Array<string | undefined>): boolean {
  const combined = messages.filter((message): message is string => typeof message === 'string').join(' ').toLowerCase()
  return PROMPT_TOO_LONG_PATTERNS.some((p) => combined.includes(p))
}

export function isThinkingSignatureError(...messages: string[]): boolean {
  return matchesThinkingSignatureError(...messages)
}

/** 从 assistant.error 文本中兜底提取 HTTP 状态码 */
function extractHttpStatusFromErrorText(...messages: string[]): number | null {
  const combined = messages.filter(Boolean).join('\n')
  const patterns = [
    /API Error:\s*(\d{3})/i,
    // pi-ai 形态 B：formatProviderError(norm, "OpenAI API error") → `OpenAI API error (500): <body>`
    // 原第 2 条 `/API error[^:]*:\s+(\d{3})/i` 的 `[^:]*` 会贪婪吃掉 ` (500)`，对带括号形态失效。
    /API error\s*\((\d{3})\)\s*:/i,
    // pi-ai 形态 A：formatProviderError(norm) 无前缀 → `500: {"error":...}`
    // 原第 4 条要求数字与 `{` 之间是纯空白，实际是 `: `，不匹配。
    /(?:^|\n)\s*(\d{3})\s*:\s*[{[]/,
    /API error[^:]*:\s+(\d{3})/i,
    /\b(?:HTTP|status|statusCode)\s*[:=]?\s*(\d{3})\b/i,
    /\b(\d{3})\s+\{[^}]*"error"/is,
  ]

  for (const pattern of patterns) {
    const match = combined.match(pattern)
    const statusCode = match?.[1] ? parseInt(match[1], 10) : NaN
    if (statusCode >= 400 && statusCode < 600) return statusCode
  }

  return null
}

/**
 * 构建网关后端不可用的用户可见诊断详情（#39）。
 *
 * 只呈现上游**显式提供**的信息：request ID 缺失时明说「上游未返回」，绝不猜测。
 *
 * 重试策略必须描述**真实生效**的行为：实际执行者是 Pi SDK（1s 起、单次等待上限 60s，
 * 见 {@link AGENT_RETRY_BASE_DELAY_MS} / {@link AGENT_RETRY_MAX_DELAY_MS}）。
 * `GATEWAY_BACKOFF_*` 目前只用于展示与测试，尚未接管 SDK 重试，因此明确标注为「建议退避」，
 * 避免用户把它误读成当前生效策略（t14 评审 A2）。
 */
function buildGatewayBackendDetails(detailedMessage: string, originalError: string): string[] {
  const details = ['错误类别: gateway_backend_unavailable（模型网关后端不可用）']
  const requestId = extractRequestIdFromText(detailedMessage, originalError)
  details.push(requestId ? `上游 request ID: ${requestId}` : '上游 request ID: 未返回')
  details.push(
    `重试策略: 由 Pi SDK 执行有上限的指数退避（${AGENT_RETRY_BASE_DELAY_MS}ms 起，单次等待上限 ${AGENT_RETRY_MAX_DELAY_MS}ms）；`
      + `网关后端故障的建议退避为 ${GATEWAY_BACKOFF_INITIAL_MS}ms 起、${GATEWAY_BACKOFF_MAX_MS}ms 上限（当前仅作建议，未接管 SDK 重试）`,
  )
  return details
}

/**
 * 构建网关请求转换失败的用户可见诊断详情（#41）。
 *
 * 严格只呈现上游**显式提供**的信息：
 * - request ID 缺失时明说「未返回」，绝不猜测；
 * - 网关未指明具体未实现的协议字段，因此明确告知需凭 request ID 向网关侧确认
 *   （issue :442 要求「不能仅凭客户端记录推断具体协议项」）。
 */
function buildRequestConversionFailedDetails(detailedMessage: string, originalError: string): string[] {
  const details = ['错误类别: request_conversion_failed（网关请求转换未实现，确定性不可重试）']
  const requestId = extractRequestIdFromText(detailedMessage, originalError)
  details.push(requestId ? `上游 request ID: ${requestId}` : '上游 request ID: 未返回')
  const upstreamText = (detailedMessage || originalError || '').trim()
  details.push(upstreamText ? `上游原文: ${upstreamText.slice(0, 500)}` : '上游原文: 未提供')
  details.push('未实现的具体转换能力: 上游未说明，需凭 request ID 向网关侧确认（客户端不做推断）')
  details.push('重试策略: 不重试——同一请求必然得到相同结果，请改选模型或渠道')
  return details
}

// ============================================================================
// 上游拒绝类错误（#1–#10）
// ============================================================================

/** #1–#10 上游错误类别 → 用户可见的类别说明 */
const UPSTREAM_ERROR_CATEGORY_LABELS: Record<UpstreamErrorCategory, string> = {
  insufficient_balance: '账户余额不足（403）',
  group_access_denied: '无权访问该分组（403）',
  group_disabled: 'API Key 所属分组已停用（403）',
  model_no_channel: '所选模型无可用渠道（503 model_not_found）',
  model_rejected_request: '模型未能处理该请求（400）',
  content_filtered: '内容被安全策略拦截（响应中止）',
  unpaired_tool_calls: '工具调用缺少配对响应（400）',
  upstream_invalid_request: '上游判定请求无效（原因未知）',
  upstream_rejected_unknown: '上游拒绝请求（原因未知）',
}

/**
 * 需要在诊断详情里脱敏的密钥形态（#4：错误详情不得暴露 API Key）。
 *
 * 只做遮蔽、不删除：保留「这里原本有一个密钥」的事实，便于用户理解上下文。
 */
const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\b(sk|pk|ak|rk)[-_][A-Za-z0-9_-]{6,}/gi, replacement: '$1-***' },
  { pattern: /((?:api[_-]?key|apikey|token|secret|authorization)\s*[:=]\s*)([^\s,;"'）)]{4,})/gi, replacement: '$1***' },
  { pattern: /\b(Bearer)\s+[A-Za-z0-9._-]{8,}/gi, replacement: '$1 ***' },
]

/** 对上游原文做密钥脱敏（#4：错误详情不得暴露密钥） */
export function sanitizeUpstreamText(text: string): string {
  let result = text
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    result = result.replace(pattern, replacement)
  }
  return result
}

/**
 * 构建上游拒绝类错误的诊断详情（#1–#10）。
 *
 * 只呈现上游**显式提供**的信息：HTTP 状态码、上游错误类型、上游原文、request ID。
 * 任一缺失时写明「未返回」/「未提供」，绝不猜测或补全（对应 #8「失败缺少可关联详情」）。
 */
function buildUpstreamRejectionDetails(
  category: UpstreamErrorCategory,
  detailedMessage: string,
  originalError: string,
  extraLines: string[],
): string[] {
  const httpStatus = extractHttpStatusFromErrorText(detailedMessage, originalError)
  const upstreamType = extractUpstreamErrorType(detailedMessage, originalError)
  const requestId = extractRequestIdFromText(detailedMessage, originalError)
  const upstreamText = sanitizeUpstreamText((detailedMessage || originalError || '').trim())
  return [
    `错误类别: ${category}（${UPSTREAM_ERROR_CATEGORY_LABELS[category]}）`,
    httpStatus != null ? `上游状态码: ${httpStatus}` : '上游状态码: 未返回',
    upstreamType ? `上游错误类型: ${upstreamType}` : '上游错误类型: 未返回',
    upstreamText ? `上游原文: ${upstreamText.slice(0, 500)}` : '上游原文: 未提供',
    requestId ? `上游 request ID: ${requestId}` : '上游 request ID: 未返回',
    ...extraLines,
  ]
}

/**
 * 把上游拒绝类错误（#1–#10）映射为各自独立的 TypedError。
 *
 * 共同约束：这些错误都**不能靠重试解决**，因此 `canRetry` 一律为 false，
 * 且文案里绝不出现「服务繁忙」（issue #1–#7 的核心投诉就是被笼统归为服务繁忙）。
 */
function buildUpstreamRejectionError(
  category: UpstreamErrorCategory,
  detailedMessage: string,
  originalError: string,
): TypedError {
  const httpStatus = extractHttpStatusFromErrorText(detailedMessage, originalError)
  const statusPrefix = httpStatus != null ? `上游返回 ${httpStatus}：` : ''
  const extraLines: string[] = []

  let code: ErrorCode
  let title: string
  let message: string
  let actions: RecoveryAction[]

  switch (category) {
    case 'insufficient_balance': {
      // #2：上游明确说余额耗尽，重试只会继续失败，必须引导充值
      code = 'insufficient_balance'
      title = '账户余额不足'
      message = `${statusPrefix}账户余额已耗尽，请充值后重试`
      actions = [
        { key: 'c', label: '渠道设置', action: 'open_channel_settings' },
        { key: 's', label: '设置', action: 'settings' },
      ]
      extraLines.push('重试策略: 不重试——余额不足无法靠重试自愈，充值后再发送')
      break
    }
    case 'group_access_denied': {
      // #3：保留受限分组名（上游显式给出时），引导检查授权或换分组
      const groupName = extractDeniedGroupName(detailedMessage, originalError)
      code = 'group_access_denied'
      title = '无权访问该分组'
      message = groupName
        ? `${statusPrefix}当前 API Key 无权访问分组「${groupName}」，请改用有权访问的分组或联系网关管理员`
        : `${statusPrefix}当前 API Key 无权访问所选分组，请改用有权访问的分组或联系网关管理员`
      actions = [
        { key: 'm', label: '重新选择模型', action: 'select_model' },
        { key: 'c', label: '渠道设置', action: 'open_channel_settings' },
      ]
      extraLines.push(`受限分组: ${groupName ?? '上游未说明'}`)
      extraLines.push('重试策略: 不重试——权限问题不会因重试改变')
      break
    }
    case 'group_disabled': {
      // #4：API Key 所属分组被停用；详情必须脱敏，不暴露密钥
      code = 'group_disabled'
      title = 'API Key 所属分组已停用'
      message = `${statusPrefix}该 API Key 所属分组已被停用，请检查分组配置或联系网关管理员`
      actions = [
        { key: 'c', label: '渠道设置', action: 'open_channel_settings' },
        { key: 's', label: '设置', action: 'settings' },
      ]
      extraLines.push('重试策略: 不重试——分组停用属于配置状态，重试不会改变')
      extraLines.push('脱敏说明: 诊断详情已遮蔽密钥，如需核对请凭 request ID 在网关侧排查')
      break
    }
    case 'model_no_channel': {
      // #6：503 + model_not_found 表示「该模型在当前分组下没有可用渠道」，不是服务繁忙
      const target = extractNoChannelTarget(detailedMessage, originalError)
      const modelPart = target?.model ? `「${target.model}」` : ''
      const groupPart = target?.group ? `分组「${target.group}」下` : '当前分组下'
      code = 'model_no_channel'
      title = '所选模型无可用渠道'
      message = `${statusPrefix}所选模型${modelPart}在${groupPart}无可用渠道，请检查模型名称或改选其他模型`
      actions = [
        { key: 'm', label: '重新选择模型', action: 'select_model' },
        { key: 'c', label: '渠道设置', action: 'open_channel_settings' },
      ]
      extraLines.push(`受影响模型: ${target?.model ?? '上游未说明'}`)
      extraLines.push(`受影响分组: ${target?.group ?? '上游未说明'}`)
      extraLines.push('重试策略: 不重试——渠道缺失是配置状态，重试不会自愈')
      break
    }
    case 'model_rejected_request': {
      // #5：上游建议重试/缩短输入，但没有证据表明输入过长是根本原因
      code = 'model_rejected_request'
      title = '模型未能处理该请求'
      message = `${statusPrefix}模型未能处理该请求；没有证据表明输入过长是根本原因`
      actions = [
        { key: 'r', label: '重试', action: 'retry' },
        { key: 'm', label: '重新选择模型', action: 'select_model' },
      ]
      extraLines.push('上游建议: 重试；若持续失败可缩短输入（仅为上游建议，未证实是本次失败的根本原因）')
      break
    }
    case 'content_filtered': {
      // #7：响应被内容过滤中止，属于策略中止而非暂时性服务故障
      code = 'content_filtered'
      title = '内容被安全策略拦截'
      message = '响应因内容被上游安全策略拦截而中止，请调整输入内容后重试'
      actions = [
        { key: 'r', label: '重试', action: 'retry' },
        { key: 's', label: '设置', action: 'settings' },
      ]
      extraLines.push('终止原因: content_filter（内容过滤，与暂时性服务故障不同）')
      break
    }
    case 'unpaired_tool_calls': {
      // #9 / #47：历史消息里 tool_use 没有配对 toolResult，或 toolResult 找不到对应 tool_call。
      const detail = extractUpstreamInvalidRequestDetail(detailedMessage, originalError)
      code = 'unpaired_tool_calls'
      title = '工具调用缺少配对响应'
      message = detail
        ? `${statusPrefix}历史消息中的工具调用与工具结果无法配对：${sanitizeUpstreamText(detail)}；请压缩上下文或开启新会话后重试`
        : '历史消息中的工具调用缺少对应的工具结果，上游拒绝处理该请求；请压缩上下文或开启新会话后重试'
      actions = [
        { key: 'c', label: '压缩上下文', action: 'compact' },
        { key: 'n', label: '在新对话继续', action: 'retry_in_new_session' },
      ]
      extraLines.push('缺失原因: 会话历史中存在未配对（没有 toolResult）的 tool_use')
      extraLines.push('重试策略: 原样重试无效——必须先修复历史消息配对关系')
      if (detail) extraLines.push(`原因定位: ${sanitizeUpstreamText(detail)}`)
      break
    }
    case 'upstream_invalid_request': {
      // #10 / #47：上游给了具体 message / param 时原文透传；没给才说「原因未知」。
      const detail = extractUpstreamInvalidRequestDetail(detailedMessage, originalError)
      code = 'upstream_invalid_request'
      title = '请求被上游判为无效'
      message = detail
        ? `${statusPrefix}上游判定该请求无效：${sanitizeUpstreamText(detail)}`
        : `${statusPrefix}上游判定该请求无效，但未指出具体字段或约束（原因未知），请重试或改选模型`
      actions = [
        { key: 'r', label: '重试', action: 'retry' },
        { key: 'm', label: '重新选择模型', action: 'select_model' },
      ]
      extraLines.push(detail
        ? `原因定位: ${sanitizeUpstreamText(detail)}`
        : '原因定位: 上游未给出字段级原因，客户端不做推断')
      break
    }
    case 'upstream_rejected_unknown': {
      // #1：上游只回 "Upstream rejected the request"，没有任何拒绝条件
      code = 'upstream_rejected_unknown'
      title = '上游拒绝了请求'
      message = `${statusPrefix}上游拒绝了该请求，且未提供拒绝原因（原因未知）；这不代表服务繁忙`
      actions = [
        { key: 'c', label: '渠道设置', action: 'open_channel_settings' },
        { key: 'm', label: '重新选择模型', action: 'select_model' },
      ]
      extraLines.push('重试策略: 不自动重试——上游未说明拒绝条件，无法判断重试是否有效')
      break
    }
  }

  return {
    code,
    title,
    message,
    actions,
    canRetry: false,
    details: buildUpstreamRejectionDetails(category, detailedMessage, originalError, extraLines),
    originalError,
  }
}

/** 将 Agent 错误映射为 TypedError */
export function mapAgentErrorToTypedError(
  errorCode: string,
  detailedMessage: string,
  originalError: string,
): TypedError {
  if (isThinkingSignatureError(detailedMessage, originalError)) {
    return {
      code: 'thinking_signature_invalid',
      title: THINKING_SIGNATURE_ERROR_TITLE,
      message: THINKING_SIGNATURE_ERROR_MESSAGE,
      actions: [
        { key: 'n', label: '在新对话继续', action: 'retry_in_new_session' },
        { key: 'r', label: '重试', action: 'retry' },
      ],
      canRetry: true,
      retryDelayMs: 1000,
      originalError,
    }
  }

  /**
   * 响应流在 terminal response 事件前结束（#40）。
   *
   * pi-ai 的 Responses 流实现只在 `sawTerminalResponseEvent === false` 时抛一句
   * `OpenAI Responses stream ended before a terminal response event`，catch 块把状态码、
   * request ID 与已接收事件全部丢弃；若不在这里先判定，这句话会被下面的
   * 网络/解析/5xx/errorMap 兜底吞成笼统的「服务繁忙」，用户完全无法判断是断流还是上游拒绝。
   *
   * canRetry 必须按「是否已产生部分输出 / 工具副作用」区分：
   * 截断前已经产出内容（或工具已执行）时再重试会重复内容、重复副作用，只能标记为不可重试。
   */
  if (isPiStreamTruncationError(detailedMessage) || isPiStreamTruncationError(originalError)) {
    const diagnosticsText = `${detailedMessage}\n${originalError}`
    const safeRetry = isSafePiStreamTruncationRetry(diagnosticsText)
    return {
      code: STREAM_TRUNCATED_ERROR_CODE,
      title: '响应流被截断',
      message: safeRetry
        ? '模型响应在结束事件（terminal response）前中断，本轮回答不完整；已按上限退避重试后仍未恢复，可稍后重试或联系网关'
        : '模型响应在结束事件（terminal response）前中断，且此前已产生部分输出或工具副作用，为避免重复内容与重复执行不会自动重试',
      actions: safeRetry
        ? [
          { key: 'r', label: '重试', action: 'retry' },
          { key: 'n', label: '在新对话继续', action: 'retry_in_new_session' },
        ]
        : [{ key: 'n', label: '在新对话继续', action: 'retry_in_new_session' }],
      canRetry: safeRetry,
      ...(safeRetry ? { retryDelayMs: PI_STREAM_TRUNCATION_RETRY_DELAYS_MS[0] } : {}),
      details: buildStreamTruncationDetails(detailedMessage, originalError),
      originalError,
    }
  }

  // 模型网关后端（PostgreSQL DNS/TCP/TLS/查询链路）不可用（#39）：
  // 必须放在网络/解析失败/状态码分支之前 —— 这类错误常以 HTTP 500 形式返回，
  // 若不优先判定会被下面的 5xx 分支吞掉，退化成笼统的「服务错误」。
  // 根因在网关侧数据库，客户端无法自行修复，但仍允许有上限的退避重试。
  if (isGatewayBackendUnavailableError(detailedMessage, originalError)) {
    return {
      code: 'gateway_backend_unavailable',
      title: '网关后端不可用',
      message: detailedMessage || '模型网关后端数据库不可用，请稍后重试或联系网关管理员',
      actions: [
        { key: 'r', label: '重试', action: 'retry' },
        { key: 's', label: '设置', action: 'settings' },
      ],
      canRetry: true,
      retryDelayMs: GATEWAY_BACKOFF_INITIAL_MS,
      details: buildGatewayBackendDetails(detailedMessage, originalError),
      originalError,
    }
  }

  /**
   * 网关请求转换失败（#41）：HTTP 500 + `convert_request_failed` / `not implemented`。
   *
   * 这是**确定性**错误——网关把当前协议路径（OpenAI Responses 兼容入口）转换到
   * 上游模型时未实现所需能力，同一请求重发多少次都是同样结果（#41 会话实测连续 8 次、
   * 约 2 分钟白等）。因此：
   * - 必须优先于下面所有基于 HTTP 状态码的判定（网关把它包成了 500，否则会被吞成「服务错误」）；
   * - canRetry=false，且**不提供重试动作**，避免用户再次触发同一必然失败的请求；
   * - 引导用户改选模型或渠道（issue :447 要求的「可选模型或协议路径」）。
   *
   * 注意：网关没有说明究竟未实现哪个协议字段，详情里只呈现上游原文与 request ID，
   * 并明确告知需凭 request ID 向网关侧确认——绝不猜测具体字段（issue :442）。
   */
  if (isRequestConversionFailedError(detailedMessage, originalError)) {
    return {
      code: 'agent_provider_not_supported',
      title: '请求转换不受支持',
      message: '模型网关无法把当前请求转换到所选模型（未实现的转换能力），重试不会成功，请改选其他模型或渠道',
      actions: [
        { key: 'm', label: '重新选择模型', action: 'select_model' },
        { key: 'c', label: '渠道设置', action: 'open_channel_settings' },
      ],
      canRetry: false,
      details: buildRequestConversionFailedDetails(detailedMessage, originalError),
      originalError,
    }
  }

  /**
   * 上游拒绝类错误（#1–#10）：每类必须有独立 code / title。
   *
   * 这些错误多以 HTTP 400/403/500 返回，交给下面的状态码分支只会被吞成
   * 「服务错误」/「服务暂时不可用」，交给 errorMap 兜底则是「服务繁忙」——
   * 这正是 #1–#7 抱怨的「只显示通用服务繁忙」。因此判定必须基于上游**显式文案**
   * 并置于所有状态码/网络判定之前。
   */
  const upstreamCategory = classifyUpstreamError(detailedMessage, originalError)
  if (upstreamCategory) {
    return buildUpstreamRejectionError(upstreamCategory, detailedMessage, originalError)
  }

  const errorMap: Record<string, { code: ErrorCode; title: string; message: string; canRetry: boolean }> = {
    'authentication_failed': {
      code: 'invalid_api_key',
      title: '认证失败',
      message: '无法通过 API 认证，API Key 可能无效或已过期',
      canRetry: true,
    },
    'billing_error': {
      code: 'billing_error',
      title: '账单错误',
      message: '您的账户存在账单问题',
      canRetry: false,
    },
    'model_not_found': {
      code: 'invalid_model',
      title: '模型不可用',
      message: '当前渠道无法使用所选模型，请检查模型名称或切换模型',
      canRetry: false,
    },
    'invalid_request': {
      code: 'invalid_request',
      title: '请求无效',
      message: 'API 请求参数无效，请检查当前渠道与模型配置',
      canRetry: false,
    },
    'rate_limit': {
      code: 'rate_limited',
      title: '请求频率限制',
      message: '请求过于频繁，请稍后再试',
      canRetry: true,
    },
    'rate_limited': {
      code: 'rate_limited',
      title: '请求频率限制',
      message: '请求过于频繁，请稍后再试',
      canRetry: true,
    },
    'overloaded': {
      code: 'provider_error',
      title: '服务繁忙',
      message: 'API 服务当前过载，请稍后再试',
      canRetry: true,
    },
    'provider_error': {
      code: 'provider_error',
      title: '服务繁忙',
      message: 'API 服务当前过载或暂时异常，请稍后再试',
      canRetry: true,
    },
    'service_error': {
      code: 'service_error',
      title: '服务错误',
      message: 'API 服务暂时异常，请稍后再试',
      canRetry: true,
    },
    'api_error': {
      code: 'service_error',
      title: '服务错误',
      message: 'API 服务暂时异常，请稍后再试',
      canRetry: true,
    },
    'service_unavailable': {
      code: 'service_unavailable',
      title: '服务暂时不可用',
      message: 'API 服务暂时不可用，请稍后再试',
      canRetry: true,
    },
    'server_error': {
      code: 'service_error',
      title: '服务错误',
      message: 'API 服务暂时异常，请稍后再试',
      canRetry: true,
    },
    'prompt_too_long': {
      code: 'prompt_too_long',
      title: '上下文过长',
      message: '当前对话的上下文已超出模型限制，请压缩上下文或开启新会话',
      canRetry: false,
    },
    // #1–#10 上游拒绝类错误的兜底映射。
    // 正常情况下上面的 classifyUpstreamError 分支已经按上游文案精确分类并带上诊断详情；
    // 这里保证即使只拿到 adapter 侧已分类的 errorType（文案被截断/清洗掉），
    // 也不会退化成「服务繁忙」。
    'upstream_rejected_unknown': {
      code: 'upstream_rejected_unknown',
      title: '上游拒绝了请求',
      message: '上游拒绝了该请求，但未提供拒绝原因（原因未知）；这不代表服务繁忙',
      canRetry: false,
    },
    'insufficient_balance': {
      code: 'insufficient_balance',
      title: '账户余额不足',
      message: '账户余额已耗尽，请充值后重试',
      canRetry: false,
    },
    'group_access_denied': {
      code: 'group_access_denied',
      title: '无权访问该分组',
      message: '当前 API Key 无权访问所选分组，请改用有权访问的分组或联系网关管理员',
      canRetry: false,
    },
    'group_disabled': {
      code: 'group_disabled',
      title: 'API Key 所属分组已停用',
      message: '该 API Key 所属分组已被停用，请检查分组配置或联系网关管理员',
      canRetry: false,
    },
    'model_no_channel': {
      code: 'model_no_channel',
      title: '所选模型无可用渠道',
      message: '所选模型在当前分组下无可用渠道，请检查模型名称或改选其他模型',
      canRetry: false,
    },
    'model_rejected_request': {
      code: 'model_rejected_request',
      title: '模型未能处理该请求',
      message: '模型未能处理该请求；没有证据表明输入过长是根本原因',
      canRetry: false,
    },
    'content_filtered': {
      code: 'content_filtered',
      title: '内容被安全策略拦截',
      message: '响应因内容被上游安全策略拦截而中止，请调整输入内容后重试',
      canRetry: false,
    },
    'unpaired_tool_calls': {
      code: 'unpaired_tool_calls',
      title: '工具调用缺少配对响应',
      message: '历史消息中的工具调用缺少对应的工具结果，上游拒绝处理该请求；请压缩上下文或开启新会话后重试',
      canRetry: false,
    },
    'upstream_invalid_request': {
      code: 'upstream_invalid_request',
      title: '请求被上游判为无效',
      message: '上游判定该请求无效，但未指出具体字段或约束（原因未知），请重试或改选模型',
      canRetry: false,
    },
  }

  // 瞬时网络错误（terminated / ECONNRESET / socket hang up 等）：
  // assistant.error 路径下，Pi adapter 常把这类错误标记为 errorType='unknown'，
  // 这里从 detailedMessage / originalError 兜底匹配，归类为可重试的 network_error。
  const looksLikeNetwork =
    (!errorMap[errorCode]) &&
    (TRANSIENT_NETWORK_PATTERN.test(detailedMessage ?? '') || TRANSIENT_NETWORK_PATTERN.test(originalError ?? ''))
  if (looksLikeNetwork) {
    return {
      code: 'network_error',
      title: '网络异常',
      message: detailedMessage || '上游 API 连接中断',
      actions: [
        { key: 's', label: '设置', action: 'settings' },
        { key: 'r', label: '重试', action: 'retry' },
      ],
      canRetry: true,
      retryDelayMs: 1000,
      originalError,
    }
  }

  // 上游响应体解析失败（JSON Parse error: Unable to parse JSON string 等）：
  // 网关返回 HTML 错误页 / SSE 流截断 / 代理注入脏数据导致 SDK 解析非 JSON 体失败，
  // Pi adapter 常标记为 errorType='unknown'。归类为可重试的 service_error（已在重试白名单内）。
  const looksLikeMalformedResponse =
    (!errorMap[errorCode]) &&
    isMalformedResponseError(detailedMessage, originalError)
  if (looksLikeMalformedResponse) {
    return {
      code: 'service_error',
      title: '响应解析失败',
      message: '上游返回了无法解析的响应，通常为网关瞬时异常，请重试',
      actions: [
        { key: 's', label: '设置', action: 'settings' },
        { key: 'r', label: '重试', action: 'retry' },
      ],
      canRetry: true,
      retryDelayMs: 1000,
      originalError,
    }
  }

  const httpStatus = extractHttpStatusFromErrorText(detailedMessage, originalError)
  if (httpStatus != null && (httpStatus === 429 || httpStatus >= 500)) {
    const isRateLimited = httpStatus === 429
    const isUnavailable = httpStatus === 503
    const isOverloaded = httpStatus === 529
    const isBadGateway = httpStatus === 502
    return {
      code: isRateLimited
        ? 'rate_limited'
        : (isOverloaded ? 'provider_error' : (isUnavailable ? 'service_unavailable' : 'service_error')),
      title: isRateLimited
        ? '请求频率限制'
        : (isOverloaded ? '服务繁忙' : (isUnavailable ? '服务暂时不可用' : (isBadGateway ? '网关异常' : '服务错误'))),
      message: detailedMessage || (
        isRateLimited
          ? '请求过于频繁，请稍后再试'
          : isOverloaded
            ? 'API 服务当前过载 (529)，通常很快恢复'
            : isBadGateway
              ? 'API 网关暂时异常 (502)，通常很快恢复'
              : `API 服务暂时异常 (${httpStatus})，请稍后再试`
      ),
      actions: [
        { key: 's', label: '设置', action: 'settings' },
        { key: 'r', label: '重试', action: 'retry' },
      ],
      canRetry: true,
      retryDelayMs: 1000,
      originalError,
    }
  }

  const mapped = errorMap[errorCode] || {
    code: 'unknown_error' as ErrorCode,
    title: '',
    message: detailedMessage || errorCode,
    canRetry: false,
  }

  // “未选择正确渠道/模型”场景：友好化后的文案已固定，无法登录多半是渠道或模型配置有误，
  // 引导用户直接重新选择模型，而非跳转设置页面
  const isInvalidChannelOrModel = /不支持的供应商:|请检查是否选择了正确的 pi-agent 供应渠道和模型/.test(mapped.message)

  return {
    code: mapped.code,
    title: mapped.title,
    message: detailedMessage || mapped.message,
    actions: [
      isInvalidChannelOrModel
        ? { key: 'm', label: '重新选择模型', action: 'select_model' }
        : { key: 's', label: '设置', action: 'settings' },
      ...(mapped.canRetry ? [{ key: 'r', label: '重试', action: 'retry' }] : []),
      ...(mapped.code === 'prompt_too_long' ? [{ key: 'c', label: '压缩上下文', action: 'compact' }] : []),
    ],
    canRetry: mapped.canRetry,
    retryDelayMs: mapped.canRetry ? 1000 : undefined,
    originalError,
  }
}

// ============================================================================
// #40 响应流截断（OpenAI Responses / SSE 在 terminal response 前结束）
// ============================================================================

/**
 * `stream_truncated` 错误码。
 *
 * #40：流在结束事件（terminal response）前中断，必须与「服务繁忙」区分。
 * 该成员已正式加入 `@proma/shared` 的 `ErrorCode` union，这里直接以同类型赋值，
 * 分类结果、日志与会话落盘共用同一个字面量。
 */
const STREAM_TRUNCATED_ERROR_CODE: ErrorCode = 'stream_truncated'

/**
 * 流截断的强信号文案。
 *
 * pi-ai 的 Responses 共享实现在两种情况下抛错：
 * - 读到流末尾但没收到 terminal response 事件：`OpenAI Responses stream ended before a terminal response event`；
 * - 已收到 completed 但工具调用没收尾：`... stream completed with an unfinished tool call: <name> (<id>)`。
 *
 * 只匹配这两条强信号：普通网络错误（socket hang up / terminated / ETIMEDOUT）已有独立分类，
 * 不能被这里吞掉；反过来，也不能因为文案里出现 `stream` 就判定截断。
 */
export const PI_STREAM_TRUNCATION_PATTERN =
  /stream ended before (?:a )?terminal(?: response)? event|stream completed with an unfinished tool call/i

/** 是否属于「响应流在 terminal response 前结束」类错误（#40）。 */
export function isPiStreamTruncationError(message: string | undefined | null): boolean {
  return typeof message === 'string' && PI_STREAM_TRUNCATION_PATTERN.test(message)
}

/**
 * 流截断重试次数上限（不含首次请求）。
 *
 * 与 `PI_NATIVE_MAX_RETRIES = 14`（约 543 秒预算）无关：#40 只对**截断**这条路径收紧到 2 次，
 * 避免网关持续断流时用户白等十几分钟。
 */
export const PI_STREAM_TRUNCATION_MAX_RETRIES = 2

/**
 * 流截断重试的退避档位（毫秒），与 SDK 实际公式逐档一致：
 * `retryDelayMs(policy, attempt) = min(baseDelayMs * 2^(attempt-1), maxAgentDelayMs)`
 * = 1000、2000（base 1000 / 单次上限 60000）。
 */
export const PI_STREAM_TRUNCATION_RETRY_DELAYS_MS = [1_000, 2_000] as const

/**
 * 第 attempt 次重试（1 起）的实际退避毫秒。
 *
 * 与 pi-ai `retryDelayMs` 同一公式、同一 base/max 常量：保证「文案里写的退避」就是
 * SDK 真实 sleep 的时长，不会出现只改文案不改行为。
 */
export function getPiStreamTruncationRetryDelayMs(attempt: number): number {
  const normalized = Number.isFinite(attempt) && attempt >= 1 ? Math.floor(attempt) : 1
  return Math.min(AGENT_RETRY_BASE_DELAY_MS * 2 ** (normalized - 1), AGENT_RETRY_MAX_DELAY_MS)
}

/** 停止流截断重试的原因（#40）。 */
export type PiStreamTruncationStopReason =
  | 'partial_output'
  | 'tool_side_effect'
  | 'retry_limit_reached'

/** 停止原因 → 用户可读说明。 */
export const PI_STREAM_TRUNCATION_STOP_LABELS: Record<PiStreamTruncationStopReason, string> = {
  partial_output: '已有部分输出，重试会产生重复内容',
  tool_side_effect: '本轮工具已产生副作用，不能盲目重发请求',
  retry_limit_reached: '已达流截断重试上限',
}

/**
 * 流截断诊断（#40）。
 *
 * 所有字段都来自**可观测事实**：`onResponse` 给的状态码/响应头、`onProviderStreamEvent`
 * 给的事件序列、适配器记录的 tool_execution_start。缺失一律留空，绝不编造
 * request ID 或事件类型。
 */
export interface PiStreamTruncationDiagnostics {
  /** 收到 HTTP 响应头时的状态码；连接阶段就断时为 undefined */
  httpStatus?: number
  /** 上游 request ID（取自响应头）；缺失表示上游未返回 */
  requestId?: string
  /** 已接收的事件类型（去重保序，最多 PI_STREAM_EVENT_TYPES_LIMIT 条） */
  eventTypes: string[]
  /** 最后一个已接收的事件类型 */
  lastEventType?: string
  /** 是否收到 terminal response 事件（response.completed / response.incomplete / response.failed） */
  sawTerminalResponseEvent: boolean
  /** 是否已产出部分输出（文本 / 思考 / 工具调用参数增量） */
  partialOutput: boolean
  /** 本次尝试里模型是否请求了工具调用（截断可能发生在参数写到一半） */
  requestedToolCall: boolean
  /** 本轮是否已有工具真正执行（副作用已发生） */
  executedTool: boolean
  /** 已尝试的重试次数 */
  retryAttempt: number
  /** 允许的重试次数上限 */
  retryLimit: number
  /** 停止重试的原因（未停止时缺省） */
  retryStopReason?: PiStreamTruncationStopReason
  /** 每次重试的退避毫秒 */
  retryDelaysMs: readonly number[]
}

/** 诊断块起始标记：既供人读，也用于「重复附加」检测与解析。 */
export const PI_STREAM_DIAGNOSTICS_MARKER = '[流截断诊断]'

/** 把诊断渲染成单行中文（`；` 分隔），用于错误文案内联与会话落盘。 */
export function formatPiStreamTruncationDiagnostics(diagnostics: PiStreamTruncationDiagnostics): string {
  const retryField = diagnostics.retryStopReason
    ? `已停止（${PI_STREAM_TRUNCATION_STOP_LABELS[diagnostics.retryStopReason]}），上限 ${diagnostics.retryLimit} 次`
    : `已重试 ${diagnostics.retryAttempt}/${diagnostics.retryLimit} 次，退避 ${diagnostics.retryDelaysMs.join('/')}ms`
  const fields: Array<[string, string]> = [
    ['错误类别', 'stream_truncated'],
    ['request ID', diagnostics.requestId?.trim() || '未返回'],
    ['HTTP 状态', diagnostics.httpStatus != null ? String(diagnostics.httpStatus) : '未收到响应头'],
    ['terminal response', diagnostics.sawTerminalResponseEvent ? '已收到' : '未收到'],
    ['最后有效事件', diagnostics.lastEventType ?? '未收到任何事件'],
    ['已接收事件类型', diagnostics.eventTypes.length > 0 ? diagnostics.eventTypes.join('→') : '无'],
    ['部分输出', diagnostics.partialOutput ? '有' : '无'],
    ['工具调用', diagnostics.executedTool ? '已执行' : (diagnostics.requestedToolCall ? '已请求未执行' : '无')],
    ['重试', retryField],
  ]
  return fields.map(([label, value]) => `${label}: ${value}`).join('；')
}

/**
 * 把诊断块附加到错误文案末尾（已含标记时不重复附加）。
 *
 * 为什么内联进文本而不是只放 TypedError.details：Agent 路径的
 * `mapAgentErrorToTypedError` 只拿到错误字符串（orchestrator 不在 #40 写域），
 * 且会话 JSONL 里的失败消息本身就是用户可导出的证据——诊断必须跟着消息落盘。
 */
export function appendPiStreamTruncationDiagnostics(
  errorMessage: string,
  diagnostics: PiStreamTruncationDiagnostics,
): string {
  if (errorMessage.includes(PI_STREAM_DIAGNOSTICS_MARKER)) return errorMessage
  return `${errorMessage}\n${PI_STREAM_DIAGNOSTICS_MARKER} ${formatPiStreamTruncationDiagnostics(diagnostics)}`
}

/** 解析后的诊断字段（字段值原样保留，缺省为「未采集」语义）。 */
export interface ParsedPiStreamTruncationDiagnostics {
  requestId: string
  httpStatus: string
  terminalResponse: string
  lastEventType: string
  eventTypes: string
  partialOutput: string
  toolCalls: string
  retry: string
}

/** 从错误文案里解析内联诊断块；没有诊断块时返回 undefined（不猜测）。 */
export function parsePiStreamTruncationDiagnostics(
  text: string,
): ParsedPiStreamTruncationDiagnostics | undefined {
  if (typeof text !== 'string') return undefined
  const markerIndex = text.indexOf(PI_STREAM_DIAGNOSTICS_MARKER)
  if (markerIndex < 0) return undefined
  const block = text.slice(markerIndex + PI_STREAM_DIAGNOSTICS_MARKER.length)
  const fields = new Map<string, string>()
  for (const segment of block.split('；')) {
    const separator = segment.indexOf(':')
    if (separator <= 0) continue
    fields.set(segment.slice(0, separator).trim(), segment.slice(separator + 1).trim())
  }
  if (fields.size === 0) return undefined
  return {
    requestId: fields.get('request ID') ?? '未返回',
    httpStatus: fields.get('HTTP 状态') ?? '未收到响应头',
    terminalResponse: fields.get('terminal response') ?? '未收到',
    lastEventType: fields.get('最后有效事件') ?? '未收到任何事件',
    eventTypes: fields.get('已接收事件类型') ?? '无',
    partialOutput: fields.get('部分输出') ?? '无',
    toolCalls: fields.get('工具调用') ?? '无',
    retry: fields.get('重试') ?? '未记录',
  }
}

/**
 * 是否还能安全重试：截断前已产出内容或工具已执行时不得盲目重试（#40）。
 * 没有诊断块时按可重试处理——此时没有任何「已产生输出」的证据。
 */
export function isSafePiStreamTruncationRetry(text: string): boolean {
  const parsed = parsePiStreamTruncationDiagnostics(text)
  if (!parsed) return true
  if (parsed.partialOutput.startsWith('有')) return false
  if (parsed.toolCalls.startsWith('已执行')) return false
  return true
}

/** 构建流截断错误的诊断详情（reqest ID / 事件序列 / 最后有效事件 / 重试策略）。 */
function buildStreamTruncationDetails(detailedMessage: string, originalError: string): string[] {
  const rawText = `${detailedMessage}\n${originalError}`
  const parsed = parsePiStreamTruncationDiagnostics(rawText)
  const upstreamText = sanitizeUpstreamText((originalError || detailedMessage || '').trim()).slice(0, 200)
  const retryPolicy = `重试策略: 最多 ${PI_STREAM_TRUNCATION_MAX_RETRIES} 次有上限退避（${PI_STREAM_TRUNCATION_RETRY_DELAYS_MS.join('/')}ms），之后停止并保留诊断`
  if (!parsed) {
    // 没有内联诊断：只如实呈现已知部分，事件序列明确标为未采集，绝不编造。
    return [
      '错误类别: stream_truncated（响应流在 terminal response 事件前结束）',
      '上游 request ID: 未返回',
      '已接收事件类型: 未采集',
      '最后有效事件: 未采集',
      'terminal response: 未收到',
      retryPolicy,
      upstreamText ? `上游原文: ${upstreamText}` : '上游原文: 未提供',
    ]
  }
  return [
    '错误类别: stream_truncated（响应流在 terminal response 事件前结束）',
    `上游 request ID: ${parsed.requestId === '未返回' ? '未返回（上游响应头未携带 request id）' : parsed.requestId}`,
    `HTTP 状态: ${parsed.httpStatus}`,
    `已接收事件类型: ${parsed.eventTypes}`,
    `最后有效事件: ${parsed.lastEventType}`,
    `terminal response: ${parsed.terminalResponse}`,
    `部分输出: ${parsed.partialOutput}；工具调用: ${parsed.toolCalls}`,
    `${retryPolicy}；本轮实际: ${parsed.retry}`,
    upstreamText ? `上游原文: ${upstreamText}` : '上游原文: 未提供',
  ]
}
