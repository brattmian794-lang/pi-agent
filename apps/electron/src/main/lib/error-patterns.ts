/**
 * 瞬时网络错误模式
 *
 * 覆盖上游 API 偶发断流/抖动：API SSE 流中途 terminated、TCP 连接被重置、
 * DNS 抖动、fetch 层超时、连接被中止（undici "The operation was aborted" /
 * AbortError）、对端提前关闭等。这些错误无 HTTP 状态码，SDK HTTP 客户端层
 * 内置的 2 次重试无法完全消化时，会穿透到 Orchestrator 应用层兜底。
 * 命中此模式的错误会走「保留 resume 的自动重试」，不会清除 sdkSessionId（#903）。
 *
 * 同时覆盖 OpenAI/Anthropic provider 的流中断错误：
 * - "stream ended before a terminal [response] event"（OpenAI-compatible Responses API）
 * - "stream ended before message_stop"（Anthropic Messages API）
 * - "peer closed connection ... (incomplete chunked read)"（HTTP chunked/SSE 响应中断）
 * 这些都是 provider 连接被 CDN/网关切断的同类瞬时错误，与 ECONNRESET 性质一致。
 */
export const TRANSIENT_NETWORK_PATTERN =
  /terminated|socket hang up|ECONNRESET|ETIMEDOUT|ECONNABORTED|EPIPE|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|fetch failed|failed to fetch|network error|peer closed connection|connection (?:error|closed|reset)|other side closed|incomplete chunked read|AbortError|(?:operation|request) was aborted|(?:request )?timed out|stream (?:closed|ended|disconnected) prematurely|premature close|stream ended before (?:a )?(?:terminal(?: response)? event|message_stop)/i

/** 判断错误消息/stderr 是否为瞬时网络错误 */
export function isTransientNetworkError(message?: string, stderr?: string): boolean {
  if (!message && !stderr) return false
  return (
    (!!message && TRANSIENT_NETWORK_PATTERN.test(message)) ||
    (!!stderr && TRANSIENT_NETWORK_PATTERN.test(stderr))
  )
}

/**
 * 上游响应体解析失败模式
 *
 * SDK native CLI（Bun/JavaScriptCore）将上游响应解析为 JSON 失败时抛出，
 * 典型形如 "API Error: JSON Parse error: Unable to parse JSON string"。
 * 成因多为网关返回 HTML 错误页、SSE 流被截断、代理注入脏数据等瞬时异常，
 * 与瞬时网络错误同属上游抖动，重试通常即可恢复。
 * 同时覆盖 V8 引擎措辞（Unexpected end of JSON input / is not valid JSON）和
 * JavaScriptCore 在完整 JSON 后收到脏数据时的 "Unexpected non-whitespace character after JSON"。
 */
export const MALFORMED_RESPONSE_PATTERN =
  /JSON Parse error|Unable to parse JSON|Unexpected end of JSON input|Unexpected token.*JSON|Unexpected non-whitespace character after JSON|is not valid JSON/i

/** 判断错误消息/stderr 是否为上游响应体解析失败 */
export function isMalformedResponseError(message?: string, stderr?: string): boolean {
  if (!message && !stderr) return false
  return (
    (!!message && MALFORMED_RESPONSE_PATTERN.test(message)) ||
    (!!stderr && MALFORMED_RESPONSE_PATTERN.test(stderr))
  )
}

/**
 * 模型网关后端基础设施故障模式（#39）
 *
 * 覆盖网关自身依赖的 PostgreSQL 数据库链路故障（DNS / TCP / TLS / 查询执行），
 * 典型上游文案：
 * - `query_data_error`（网关查询数据失败）
 * - `lookup postgres ... i/o timeout`（数据库主机 DNS/TCP 不可达）
 * - `tls error: server refused TLS connection`（数据库 TLS 握手被拒）
 *
 * 这类故障与「上游模型服务繁忙」根因完全不同：重试不会在短时间内自愈，
 * 且客户端无法自行修复，必须让用户看到独立类别而不是笼统的「服务繁忙」。
 *
 * 注意：故意**不**并入 TRANSIENT_NETWORK_PATTERN —— `feishu-bridge.ts` 依赖
 * 瞬时网络判定做自愈重连，把网关 DB 故障算进去会误导重连策略。
 */
export const GATEWAY_BACKEND_UNAVAILABLE_PATTERN =
  /query_data_error|lookup\s+postgres[^\n]*i\/o\s*timeout|i\/o\s*timeout[^\n]*postgres|server\s+refused\s+TLS\s+connection|tls\s+error\s*:\s*server\s+refused|postgres(?:ql)?\s+(?:connection|query|server)\s+(?:error|failed|refused|timed\s*out)|getaddrinfo\s+(?:EAI_AGAIN|ENOTFOUND)\s+postgres|dial\s+tcp[^\n]*postgres/i

/** 判断错误消息/stderr 是否为模型网关后端（PostgreSQL 链路）不可用 */
export function isGatewayBackendUnavailableError(...messages: Array<string | undefined>): boolean {
  return messages.some((message) => !!message && GATEWAY_BACKEND_UNAVAILABLE_PATTERN.test(message))
}

/**
 * 上游 request ID 提取模式（#39）
 *
 * 只提取上游**显式给出**的标识，不做任何推断：
 * - 响应头形态：`x-request-id: 9f2c...`
 * - JSON 字段形态：`"request_id":"9f2c..."` / `"requestId": "..."`
 * - 纯文本形态：`request id: 9f2c...`
 */
export const REQUEST_ID_PATTERN =
  /(?:x-request-id|x-requestid|request[\s_-]?id|trace[\s_-]?id)\b["'\s:=]{1,6}([A-Za-z0-9][A-Za-z0-9._:-]{5,127})/i

/** 从错误文本中提取上游 request ID；上游未提供时返回 undefined（绝不猜测） */
export function extractRequestIdFromText(...messages: Array<string | undefined>): string | undefined {
  for (const message of messages) {
    if (!message) continue
    const match = message.match(REQUEST_ID_PATTERN)
    if (match?.[1]) return match[1]
  }
  return undefined
}

/**
 * 网关后端故障的有上限指数退避（#39）
 *
 * 初始间隔 2000ms，每次翻倍，单次等待上限 30000ms。
 * 上限存在的意义：网关 DB 故障通常不会在数秒内自愈，
 * 无限拉长等待只会让用户长时间卡在无反馈的重试里。
 */
export const GATEWAY_BACKOFF_INITIAL_MS = 2000
export const GATEWAY_BACKOFF_MAX_MS = 30_000

/**
 * 计算第 attempt 次（1-based，不含初始请求）的退避等待毫秒数。
 *
 * @param attempt 第几次重试（1-based）
 * @returns 等待毫秒数，恒满足 `GATEWAY_BACKOFF_INITIAL_MS <= 结果 <= GATEWAY_BACKOFF_MAX_MS`
 */
export function getGatewayBackoffDelayMs(attempt: number): number {
  const normalized = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1
  const raw = GATEWAY_BACKOFF_INITIAL_MS * 2 ** (normalized - 1)
  return Math.min(raw, GATEWAY_BACKOFF_MAX_MS)
}

/**
 * 网关请求转换失败模式（#41）
 *
 * 覆盖网关把 OpenAI Responses 协议请求转换到上游模型时**确定性不支持**的情况：
 * 典型上游文案为 HTTP 500 + `{"error":{"code":"convert_request_failed","message":"not implemented","type":"new_api_error"}}`
 * （MiniMax-M4 走 Responses 兼容入口时实测，#41 会话 00b8a3a5 连续 8 次）。
 *
 * 关键判定依据：`convert_request_failed` / `not implemented` 是**确定性**错误——
 * 同一请求重发多少次都是同样结果，重试只会让用户白等约 2 分钟。
 * 因此它必须与「上游服务繁忙」（可重试）严格区分，并且**优先于**任何
 * 基于 HTTP 状态码的判定（网关把该错误包成了 500）。
 *
 * 注意：故意**不**匹配泛化的 `new_api_error`——那是网关对大量不同上游错误的
 * 统一错误类型（#39 的 query_data_error 也带 new_api_error），单独用它判定会把
 * 可重试的网关故障误判成不可重试。必须带 convert_request_failed / not implemented。
 */
export const REQUEST_CONVERSION_FAILED_PATTERN =
  /convert[\s_-]?request[\s_-]?failed|request[\s_-]?conversion[\s_-]?(?:failed|not[\s_-]?implemented)/i

/**
 * 弱信号：上游只回了泛化的 `not implemented`。
 *
 * 单独出现不足以判定（本地/其它错误也可能这么说），必须同时出现网关错误标记
 * （`new_api_error` 或 `convert`）才认定为网关请求转换失败，避免误杀无关错误。
 */
const REQUEST_CONVERSION_WEAK_PATTERN = /\bnot[\s_-]?implemented\b/i
const GATEWAY_ERROR_MARKER_PATTERN = /new_api_error|\bconvert\b/i

/**
 * 判断错误消息是否为网关请求转换失败（确定性不可重试）。
 *
 * @param messages 错误消息、原始错误、stderr 等任意文本
 */
export function isRequestConversionFailedError(...messages: Array<string | undefined>): boolean {
  return messages.some((message) => {
    if (!message) return false
    if (REQUEST_CONVERSION_FAILED_PATTERN.test(message)) return true
    return REQUEST_CONVERSION_WEAK_PATTERN.test(message) && GATEWAY_ERROR_MARKER_PATTERN.test(message)
  })
}

// ============================================================================
// 上游拒绝类错误分类（#1–#10）
// ============================================================================

/**
 * 上游拒绝类错误类别（#1–#10）。
 *
 * 与「上游服务繁忙」严格区分：以下每一类都**不能靠重试解决**（除网关后端故障外），
 * 必须在错误卡片里给出各自的原因与可执行动作。
 */
export type UpstreamErrorCategory =
  | 'insufficient_balance'
  | 'group_access_denied'
  | 'group_disabled'
  | 'model_no_channel'
  | 'model_rejected_request'
  | 'content_filtered'
  | 'unpaired_tool_calls'
  | 'upstream_invalid_request'
  | 'upstream_rejected_unknown'

/** #2 账户余额/额度不足（通常伴随 HTTP 403） */
export const INSUFFICIENT_BALANCE_PATTERN =
  /wallet\s+balance\s+exhausted|balance\s+(?:is\s+)?exhausted|insufficient\s+(?:balance|quota|credits?|funds)|available\s+balance|recharge\s+your\s+account|余额不足|额度不足|账户余额|欠费/i

/** #3 无权访问所选分组（HTTP 403） */
export const GROUP_ACCESS_DENIED_PATTERN =
  /无权访问[^\n]{0,40}?分组|没有[^\n]{0,20}?分组的[^\n]{0,10}?访问权限|no\s+permission\s+to\s+access[^\n]{0,40}?group|not\s+authori[sz]ed\s+to\s+access[^\n]{0,40}?group|group\s+access\s+denied/i

/** #4 API Key 所属分组已停用（HTTP 403） */
export const GROUP_DISABLED_PATTERN =
  /分组已停用|所属分组[^\n]{0,20}停用|分组[^\n]{0,20}(?:已|被)禁用|group[^\n]{0,40}(?:has\s+been\s+|is\s+)disabled|api[\s_-]?key[^\n]{0,30}group[^\n]{0,20}disabled/i

/**
 * #6 所选模型在当前分组下无可用渠道。
 *
 * 判定依据是上游**显式**中文语义「无可用渠道」（#6 实测文案：
 * 「分组 default 下模型 gemini-4-argon 无可用渠道」）。故意不匹配泛化的英文
 * `no available channel` 句子 —— t14 已用它作为「普通 503 不误吞」的保护用例，
 * 泛化匹配既会打破那条回归用例，也无法区分「网关在报渠道缺失」与「服务真的暂时不可用」。
 *
 * 只带 `model_not_found` 错误码、没有渠道文案的响应由 {@link isModelNotFoundError}
 * 单独识别，走既有的「模型不可用」映射（同样不可重试）。
 */
export const MODEL_NO_CHANNEL_PATTERN = /无可用渠道|没有可用渠道/

/** #6 上游显式返回 `model_not_found`（模型不存在或当前分组没有可用渠道） */
export const MODEL_NOT_FOUND_PATTERN = /model_not_found|model\s+not\s+found/i

/** 上游是否显式返回了 model_not_found 语义 */
export function isModelNotFoundError(...messages: Array<string | undefined>): boolean {
  return messages.some(
    (message) => typeof message === 'string' && message.length > 0 && MODEL_NOT_FOUND_PATTERN.test(message),
  )
}

/** #5 模型无法处理该请求（HTTP 400，上游建议重试或缩短输入但没有证据支持） */
export const MODEL_REJECTED_REQUEST_PATTERN =
  /could\s+not\s+be\s+processed\s+by\s+the\s+model/i

/** #7 响应因内容过滤而中止 */
export const CONTENT_FILTERED_PATTERN =
  /content[_\s-]?filter|content[_\s-]?policy[_\s-]?violation|blocked\s+by\s+(?:the\s+)?safety|safety\s+(?:policy|filter)|内容(?:被)?(?:安全策略|过滤)/i

/** #9 历史消息中工具调用缺少配对响应（HTTP 400）
 * 上游对这种残缺序列的两种拒绝原文都归到这里：
 * - `must be followed by tool messages responding to each 'tool_call_id'`（缺 toolResult）；
 * - `Invalid request: tool_call_id ... is not found`（toolResult 找不到对应 tool_call，#47）。
 * 第二条必须在 `invalid_request_error` 之前命中，否则会被泛化成「原因未知」。
 */
export const UNPAIRED_TOOL_CALLS_PATTERN =
  /must\s+be\s+followed\s+by\s+tool\s+messages|responding\s+to\s+each\s+['"]?tool_call_id|tool_calls['"]?[^\n]{0,40}must\s+be\s+followed|tool_call_id\b[^\n]{0,120}\bis\s+not\s+found|未配对|缺少对应(?:的)?工具(?:调用)?(?:响应|结果)/i

/**
 * #10 上游只回泛化的 `invalid_request_error` / `Invalid request Error`，未指出具体字段。
 *
 * 注意：本模式必须在 #5/#9 之后判定——它们的响应体同样可能带 `invalid_request_error`
 * 类型，先命中更具体的类别才能避免退化成「原因未知」。
 */
export const UPSTREAM_INVALID_REQUEST_PATTERN = /invalid_request_error|invalid\s+request\s+error/i

/**
 * #47：上游错误体里具体的字段级原因。
 *
 * 只提取上游**显式写出**的 `message` / `param`，不补全、不推断。
 * `message` 为泛化的 `Invalid request` / `Invalid request Error` 时视为未提供具体原因。
 */
export const UPSTREAM_INVALID_REQUEST_DETAIL_PATTERN =
  /"(?:message|param)"\s*:\s*"((?:[^"\\]|\\.)*)"/gi

const GENERIC_INVALID_REQUEST_MESSAGE = /^invalid\s+request(?:\s+error)?$/i

/** 从上游错误体提取具体的 message / param；没有具体原因时返回 undefined。 */
export function extractUpstreamInvalidRequestDetail(...messages: Array<string | undefined>): string | undefined {
  for (const message of messages) {
    if (!message) continue
    for (const match of message.matchAll(UPSTREAM_INVALID_REQUEST_DETAIL_PATTERN)) {
      const raw = match[1]
      if (!raw) continue
      const value = raw.replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim()
      if (!value || GENERIC_INVALID_REQUEST_MESSAGE.test(value)) continue
      return value
    }
  }
  return undefined
}

/** #1 上游只回 "Upstream rejected the request"，没有给出任何拒绝原因 */
export const UPSTREAM_REJECTED_PATTERN = /upstream\s+rejected\s+the\s+request|upstream\s+reject(?:ed|ion)|上游拒绝/i

/** 分类规则的判定顺序（越具体的类别越靠前） */
const UPSTREAM_ERROR_RULES: ReadonlyArray<{ category: UpstreamErrorCategory; pattern: RegExp }> = [
  { category: 'insufficient_balance', pattern: INSUFFICIENT_BALANCE_PATTERN },
  { category: 'group_disabled', pattern: GROUP_DISABLED_PATTERN },
  { category: 'group_access_denied', pattern: GROUP_ACCESS_DENIED_PATTERN },
  { category: 'model_no_channel', pattern: MODEL_NO_CHANNEL_PATTERN },
  { category: 'model_rejected_request', pattern: MODEL_REJECTED_REQUEST_PATTERN },
  { category: 'content_filtered', pattern: CONTENT_FILTERED_PATTERN },
  { category: 'unpaired_tool_calls', pattern: UNPAIRED_TOOL_CALLS_PATTERN },
  { category: 'upstream_invalid_request', pattern: UPSTREAM_INVALID_REQUEST_PATTERN },
  { category: 'upstream_rejected_unknown', pattern: UPSTREAM_REJECTED_PATTERN },
]

/**
 * 把上游错误文本归入 #1–#10 的具体类别；无匹配返回 null。
 *
 * @param messages 错误消息、原始错误、stderr 等任意文本
 */
export function classifyUpstreamError(...messages: Array<string | undefined>): UpstreamErrorCategory | null {
  const texts = messages.filter((message): message is string => typeof message === 'string' && message.length > 0)
  if (texts.length === 0) return null
  for (const rule of UPSTREAM_ERROR_RULES) {
    if (texts.some((text) => rule.pattern.test(text))) return rule.category
  }
  return null
}

/**
 * 上游错误类型/代码提取模式。
 *
 * 只提取上游**显式写出**的标识，三种形态：
 * - JSON 字段：`"code":"convert_request_failed"` / `"type":"new_api_error"`
 * - 裸 snake_case 错误类型：`invalid_request_error`
 * - 网关语义化错误码：`model_not_found` / `content_filter` / `query_data_error`
 */
export const UPSTREAM_ERROR_TYPE_PATTERN =
  /"?(?:code|type)"?\s*[:=]\s*"([A-Za-z0-9_.-]{3,64})"|(?:^|[\s"'(\[:])([a-z][a-z0-9]*(?:_[a-z0-9]+){1,4}_error)\b|\b(model_not_found|content_filter|convert_request_failed|query_data_error)\b/i

/** 从错误文本中提取上游错误类型/代码；上游未提供时返回 undefined（绝不猜测） */
export function extractUpstreamErrorType(...messages: Array<string | undefined>): string | undefined {
  for (const message of messages) {
    if (!message) continue
    const match = message.match(UPSTREAM_ERROR_TYPE_PATTERN)
    const value = match?.[1] ?? match?.[2] ?? match?.[3]
    if (value) return value
  }
  return undefined
}

/** 分组名允许的字符（排除空白与中英文标点） */
const GROUP_NAME_CHARS = '[^\\s「」"\'“”，,。；;:：]{1,64}'

/**
 * 分组名不能是指代性词（「无权访问该分组」「所选分组」里的「该」「所选」不是名字）。
 *
 * 用于避免把指示代词当成上游显式给出的分组名——宁可不写名字，也不编造。
 */
const GROUP_NAME_DISALLOWED = '(?!(?:该|此|所选|当前|上述|本|这|那|其|指定))'

/**
 * 从「无权访问 X 分组」中提取分组名（#3）。
 *
 * 只提取上游显式写出的名字，取不到时返回 undefined。
 */
export function extractDeniedGroupName(...messages: Array<string | undefined>): string | undefined {
  const patterns = [
    new RegExp(`无权访问\\s*[「"'“]?${GROUP_NAME_DISALLOWED}(${GROUP_NAME_CHARS})[」"'”]?\\s*分组`),
    /(?:to\s+access|access\s+to)\s+[`'"]?([^\s,;:`'"]{1,64})[`'"]?\s+group/i,
  ]
  for (const message of messages) {
    if (!message) continue
    for (const pattern of patterns) {
      const name = message.match(pattern)?.[1]
      if (name) return name
    }
  }
  return undefined
}

/**
 * 从「分组 X 下模型 Y 无可用渠道」中提取分组名与模型名（#6）。
 *
 * 两者都可缺省；完全没有可用信息时返回 null（调用方不得编造）。
 */
export function extractNoChannelTarget(
  ...messages: Array<string | undefined>
): { group?: string; model?: string } | null {
  const chinese = new RegExp(
    `分组\\s*[「"'“]?(${GROUP_NAME_CHARS})[」"'”]?\\s*下?模型\\s*[「"'“]?(${GROUP_NAME_CHARS})[」"'”]?\\s*无可用渠道`,
  )
  const english = /model\s+[`'"]?([^\s,;:`'"]{1,64})[`'"]?\s+(?:has\s+)?no\s+available\s+(?:provider\s+)?channels?/i
  for (const message of messages) {
    if (!message) continue
    const chineseMatch = message.match(chinese)
    if (chineseMatch?.[2]) return { group: chineseMatch[1], model: chineseMatch[2] }
    const englishMatch = message.match(english)
    if (englishMatch?.[1]) return { model: englishMatch[1] }
  }
  return null
}

/**
 * SDK resume 指向的会话不存在。
 *
 * Claude Agent SDK 不同版本/路径的错误文案不完全一致，线上已见到：
 * - "No conversation found with session ID: ..."
 * - "No conversation found withsessionID: ..."
 * 第二种少了空格，不能依赖逐字匹配。
 */
export function isSessionNotFoundError(...messages: Array<string | undefined>): boolean {
  return messages.some((message) => {
    if (!message) return false
    const compact = message.replace(/\s+/g, '').toLowerCase()
    return /noconversationfound(?:with)?session(?:id)?/.test(compact)
  })
}
