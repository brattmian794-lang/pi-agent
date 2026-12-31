import { describe, expect, test } from 'bun:test'
import {
  isTransientNetworkError,
  isMalformedResponseError,
  isSessionNotFoundError,
  isGatewayBackendUnavailableError,
  isRequestConversionFailedError,
  isModelNotFoundError,
  classifyUpstreamError,
  extractUpstreamErrorType,
  extractUpstreamInvalidRequestDetail,
  extractDeniedGroupName,
  extractNoChannelTarget,
  extractRequestIdFromText,
  getGatewayBackoffDelayMs,
  type UpstreamErrorCategory,
  GATEWAY_BACKOFF_INITIAL_MS,
  GATEWAY_BACKOFF_MAX_MS,
} from './error-patterns'

describe('isTransientNetworkError', () => {
  // 原有覆盖：确保扩展正则未回归
  test.each([
    'terminated',
    'socket hang up',
    'read ECONNRESET',
    'connect ETIMEDOUT 1.2.3.4:443',
    'write EPIPE',
    'getaddrinfo ENOTFOUND api.anthropic.com',
    'getaddrinfo EAI_AGAIN api.anthropic.com',
    'connect ECONNREFUSED 127.0.0.1:443',
    'TypeError: fetch failed',
    'TypeError: Failed to fetch',
    'network error',
    'stream closed prematurely',
    'premature close',
    'OpenAI Responses stream ended before a terminal response event',
    'Error Code undefined: Upstream Responses stream ended before a terminal event',
    'Anthropic stream ended before message_stop',
    'peer closed connection',
    'incomplete chunked read',
    'peer closed connection without sending complete message body (incomplete chunked read)',
  ])('Given 已知瞬时网络错误 "%s" Then 判定为可重试', (msg) => {
    expect(isTransientNetworkError(msg)).toBe(true)
  })

  // #903 新增覆盖：这些断连此前会绕过自动重试、误入终止分支并清除 sdkSessionId
  test.each([
    'The operation was aborted',
    'This operation was aborted',
    'AbortError: The operation was aborted',
    'Connection error.',
    'connection closed',
    'Connection reset by peer',
    'other side closed',
    'request was aborted',
    'request timed out',
    'connect ECONNABORTED',
  ])('Given #903 断连错误 "%s" Then 也判定为可重试', (msg) => {
    expect(isTransientNetworkError(msg)).toBe(true)
  })

  test('Given stderr 含瞬时网络错误 Then 判定为可重试', () => {
    expect(isTransientNetworkError(undefined, 'undici: other side closed')).toBe(true)
  })

  test('Given 普通业务错误 Then 不判定为瞬时网络错误', () => {
    expect(isTransientNetworkError('invalid api key')).toBe(false)
    expect(isTransientNetworkError('400 Bad Request: model not found')).toBe(false)
    expect(isTransientNetworkError('stream ended before an unrelated local marker')).toBe(false)
    expect(isTransientNetworkError()).toBe(false)
  })
})

describe('isMalformedResponseError', () => {
  test('Given JSON 解析失败 Then 判定为响应体解析失败', () => {
    expect(isMalformedResponseError('API Error: JSON Parse error: Unable to parse JSON string')).toBe(true)
    expect(isMalformedResponseError('Unexpected end of JSON input')).toBe(true)
    expect(isMalformedResponseError('Unexpected non-whitespace character after JSON at position 199 (line 2 column 1)')).toBe(true)
  })

  test('Given 普通错误 Then 不判定为响应体解析失败', () => {
    expect(isMalformedResponseError('socket hang up')).toBe(false)
    expect(isMalformedResponseError('Unexpected non-whitespace character in local config')).toBe(false)
  })
})

describe('isSessionNotFoundError', () => {
  test.each([
    'No conversation found with session ID: 4465917d-d054-4a5e-b29e-cc9f7d571810',
    'No conversation found withsessionID:4465917d-d054-4a5e-b29e-cc9f7d571810',
    '任务执行出错：No conversation found withsessionID:4465917d-d054-4a5e-b29e-cc9f7d571810',
    'No conversation found sessionID: 4465917d-d054-4a5e-b29e-cc9f7d571810',
  ])('Given SDK resume 会话丢失文案 "%s" Then 判定为 session-not-found', (msg) => {
    expect(isSessionNotFoundError(msg)).toBe(true)
  })

  test('Given stderr 含 session-not-found Then 判定为 session-not-found', () => {
    expect(isSessionNotFoundError(undefined, 'No conversation found withsessionID:abc')).toBe(true)
  })

  test('Given 普通错误 Then 不判定为 session-not-found', () => {
    expect(isSessionNotFoundError('conversation request failed with 502')).toBe(false)
    expect(isSessionNotFoundError('No model found with id claude')).toBe(false)
    expect(isSessionNotFoundError()).toBe(false)
  })
})

describe('isGatewayBackendUnavailableError（#39 网关后端故障）', () => {
  test.each([
    '500: {"error":{"message":"query_data_error","type":"new_api_error"}}',
    'OpenAI API error (500): {"error":{"message":"query_data_error"}}',
    'dial tcp: lookup postgres-gateway.internal on 10.0.0.2:53: i/o timeout',
    'tls error: server refused TLS connection',
    'tls error: server refused tls connection (postgres)',
    'postgres connection refused',
    'getaddrinfo EAI_AGAIN postgres-primary.internal',
  ])('Given 网关 PostgreSQL 链路故障 "%s" Then 判定为网关后端不可用', (msg) => {
    expect(isGatewayBackendUnavailableError(msg)).toBe(true)
  })

  test('Given stderr 含网关后端故障 Then 判定为网关后端不可用', () => {
    expect(isGatewayBackendUnavailableError(undefined, 'query_data_error: lookup postgres i/o timeout')).toBe(true)
  })

  test.each([
    '500: {"error":{"message":"upstream connect error or disconnect/reset before headers"}}',
    '503 Service Unavailable: model_not_found',
    '429 Too Many Requests',
    'invalid api key',
    'i/o timeout while reading local cache',
    'request timed out',
  ])('Given 非网关后端故障 "%s" Then 不误判为网关后端不可用', (msg) => {
    expect(isGatewayBackendUnavailableError(msg)).toBe(false)
  })

  test('Given 未提供任何消息 Then 返回 false', () => {
    expect(isGatewayBackendUnavailableError()).toBe(false)
    expect(isGatewayBackendUnavailableError(undefined, undefined)).toBe(false)
  })

  test('Given 网关后端故障文案 Then 不应被当作瞬时网络错误重连', () => {
    // feishu-bridge 依赖 isTransientNetworkError 做自愈重连，网关 DB 故障不应混入
    expect(isTransientNetworkError('tls error: server refused TLS connection')).toBe(false)
    expect(isTransientNetworkError('query_data_error')).toBe(false)
  })
})

describe('isRequestConversionFailedError（#41 网关请求转换失败）', () => {
  test.each([
    // #41 会话 00b8a3a5 实测形态：HTTP 500 + convert_request_failed + not implemented
    '500: {"error":{"message":"not implemented","type":"new_api_error","code":"convert_request_failed"}}',
    'OpenAI API error (500): {"error":{"code":"convert_request_failed","message":"not implemented"}}',
    'convert_request_failed',
    'convert request failed',
    'convert-request-failed',
    'request conversion not implemented',
    'request conversion failed',
    // 弱信号 + 网关错误标记（上游只回 not implemented，但带 new_api_error）
    '500: {"error":{"message":"not implemented","type":"new_api_error"}}',
  ])('Given 网关请求转换失败文案 "%s" Then 判定为确定性转换失败', (msg) => {
    expect(isRequestConversionFailedError(msg)).toBe(true)
  })

  test('Given 原始错误参数含转换失败 Then 判定为确定性转换失败', () => {
    expect(isRequestConversionFailedError(undefined, 'convert_request_failed')).toBe(true)
  })

  test.each([
    // 关键边界：new_api_error 是网关统一错误类型（#39 的 query_data_error 也带它），
    // 单独出现绝不能判定为不可重试的转换失败，否则会把可重试故障误杀。
    '500: {"error":{"message":"query_data_error","type":"new_api_error"}}',
    '500: {"error":{"message":"upstream connect error","type":"new_api_error"}}',
    '503: {"error":{"message":"no available channel for model"}}',
    '429 Too Many Requests',
    'invalid api key',
    'the request could not be processed by the model',
    // 裸 not implemented 不带任何网关标记，不能判定为确定性转换失败（避免误杀）
    'not implemented',
    'the tool is not implemented in this workspace yet',
  ])('Given 非转换失败错误 "%s" Then 不误判为转换失败', (msg) => {
    expect(isRequestConversionFailedError(msg)).toBe(false)
  })

  test('Given 未提供任何消息 Then 返回 false', () => {
    expect(isRequestConversionFailedError()).toBe(false)
    expect(isRequestConversionFailedError(undefined, '')).toBe(false)
  })
})

describe('extractRequestIdFromText（#39 上游 request ID）', () => {
  test.each([
    ['响应头形态', 'x-request-id: 9f2c1a4b7d8e4f01', '9f2c1a4b7d8e4f01'],
    ['JSON 字段形态', '{"error":{"message":"query_data_error"},"request_id":"req-88a1c0"}', 'req-88a1c0'],
    ['驼峰字段形态', '{"requestId": "abc123def456"}', 'abc123def456'],
    ['纯文本形态', 'request id: 7f3a9b2c1d4e', '7f3a9b2c1d4e'],
  ])('Given %s When 提取 Then 返回上游 request ID', (_label, msg, expected) => {
    expect(extractRequestIdFromText(msg)).toBe(expected)
  })

  test('Given 上游未提供 request ID Then 返回 undefined（不做推断）', () => {
    expect(extractRequestIdFromText('500: {"error":{"message":"query_data_error"}}')).toBeUndefined()
    expect(extractRequestIdFromText()).toBeUndefined()
    expect(extractRequestIdFromText(undefined, '')).toBeUndefined()
  })

  test('Given 多个消息参数 Then 取第一个含 request ID 的消息', () => {
    expect(extractRequestIdFromText('无标识', 'x-request-id: abcd1234efgh')).toBe('abcd1234efgh')
  })
})

describe('getGatewayBackoffDelayMs（#39 有上限指数退避）', () => {
  test('Given 第 1 次重试 Then 等待初始间隔', () => {
    expect(getGatewayBackoffDelayMs(1)).toBe(GATEWAY_BACKOFF_INITIAL_MS)
  })

  test('Given 重试次数递增 Then 间隔按 2 的幂翻倍', () => {
    expect(getGatewayBackoffDelayMs(2)).toBe(GATEWAY_BACKOFF_INITIAL_MS * 2)
    expect(getGatewayBackoffDelayMs(3)).toBe(GATEWAY_BACKOFF_INITIAL_MS * 4)
    expect(getGatewayBackoffDelayMs(4)).toBe(GATEWAY_BACKOFF_INITIAL_MS * 8)
  })

  test('Given 重试次数足够多 Then 间隔被上限截断', () => {
    expect(getGatewayBackoffDelayMs(5)).toBe(GATEWAY_BACKOFF_MAX_MS)
    expect(getGatewayBackoffDelayMs(14)).toBe(GATEWAY_BACKOFF_MAX_MS)
    expect(getGatewayBackoffDelayMs(1000)).toBe(GATEWAY_BACKOFF_MAX_MS)
  })

  test('Given 非法或小于 1 的次数 Then 归一化为第 1 次', () => {
    expect(getGatewayBackoffDelayMs(0)).toBe(GATEWAY_BACKOFF_INITIAL_MS)
    expect(getGatewayBackoffDelayMs(-3)).toBe(GATEWAY_BACKOFF_INITIAL_MS)
    expect(getGatewayBackoffDelayMs(Number.NaN)).toBe(GATEWAY_BACKOFF_INITIAL_MS)
  })

  test('Given 任意合法次数 Then 恒满足初始间隔与上限之间', () => {
    for (let attempt = 1; attempt <= 20; attempt++) {
      const delay = getGatewayBackoffDelayMs(attempt)
      expect(delay).toBeGreaterThanOrEqual(GATEWAY_BACKOFF_INITIAL_MS)
      expect(delay).toBeLessThanOrEqual(GATEWAY_BACKOFF_MAX_MS)
    }
  })
})

describe('classifyUpstreamError（#1–#10 上游拒绝类错误）', () => {
  const CASES: Array<{ text: string; expected: UpstreamErrorCategory; issue: string }> = [
    // #2 403 余额不足
    { issue: '#2', text: '403: {"error":{"message":"Wallet balance exhausted. Recharge your account before retrying."}}', expected: 'insufficient_balance' },
    // #3 403 无权访问分组
    { issue: '#3', text: '403: 无权访问 Gemini-Vercel 分组', expected: 'group_access_denied' },
    // #4 403 API Key 所属分组已停用
    { issue: '#4', text: '403: API Key 所属分组已停用', expected: 'group_disabled' },
    // #6 503 model_not_found 无可用渠道
    { issue: '#6', text: '503: 分组 default 下模型 gemini-4-argon 无可用渠道', expected: 'model_no_channel' },
    // #5 400 模型无法处理请求
    {
      issue: '#5',
      text: '400: The request could not be processed by the model. Please retry; if the error persists, reduce the size of the prompt',
      expected: 'model_rejected_request',
    },
    // #7 内容过滤中止
    { issue: '#7', text: 'Response incomplete: content_filter', expected: 'content_filtered' },
    // #9 未配对工具调用
    {
      issue: '#9',
      text: "400: an assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'",
      expected: 'unpaired_tool_calls',
    },
    // #10 泛化 invalid_request_error
    { issue: '#10', text: '400: {"error":{"message":"Invalid request Error","type":"invalid_request_error"}}', expected: 'upstream_invalid_request' },
    // #1 上游拒绝但无原因
    { issue: '#1', text: 'Upstream rejected the request', expected: 'upstream_rejected_unknown' },
  ]

  for (const { issue, text, expected } of CASES) {
    test(`Given ${issue} 上游拒绝文案 When 分类 Then 归入 ${expected}`, () => {
      expect(classifyUpstreamError(text)).toBe(expected)
    })
  }

  test.each([
    // 网关 DB 故障（#39）与请求转换失败（#41）不属上游拒绝类，必须保持原分类
    '500: {"error":{"message":"query_data_error","type":"new_api_error"}}',
    '500: {"error":{"code":"convert_request_failed","message":"not implemented"}}',
    // t14 的保护用例：泛化英文渠道缺失句子 + 普通 5xx / 网络 / 解析失败都不归类
    '503: {"error":{"message":"no available channel for model"}}',
    '500: {"error":{"message":"upstream connect error or disconnect/reset before headers"}}',
    '529 overloaded',
    'Connection error. Failed to fetch',
    'Unexpected non-whitespace character after JSON at position 199',
    '429 Too Many Requests',
  ])('Given 非上游拒绝类文案 "%s" Then 不归类（避免误吞）', (text) => {
    expect(classifyUpstreamError(text)).toBeNull()
  })

  test('Given 未提供任何消息 Then 返回 null', () => {
    expect(classifyUpstreamError()).toBeNull()
    expect(classifyUpstreamError(undefined, '')).toBeNull()
  })

  test('Given 同时出现泛化拒绝与具体原因 When 分类 Then 取更具体的类别', () => {
    expect(classifyUpstreamError('Upstream rejected the request: Wallet balance exhausted.')).toBe('insufficient_balance')
  })

  test('Given 响应体同时带 invalid_request_error 与未配对工具调用 When 分类 Then 取未配对工具调用', () => {
    const text =
      '400: {"error":{"message":"an assistant message with \'tool_calls\' must be followed by tool messages","type":"invalid_request_error"}}'
    expect(classifyUpstreamError(text)).toBe('unpaired_tool_calls')
  })
})

describe('上游错误类型与目标提取（#1–#10）', () => {
  test('Given JSON 错误码 When 提取上游错误类型 Then 返回上游显式 code', () => {
    expect(
      extractUpstreamErrorType('500: {"error":{"code":"convert_request_failed","type":"new_api_error"}}'),
    ).toBe('convert_request_failed')
  })

  test('Given 裸 snake_case 错误类型 When 提取 Then 返回该类型', () => {
    expect(extractUpstreamErrorType('400: Invalid request Error: invalid_request_error')).toBe('invalid_request_error')
  })

  test('Given 上游未提供错误类型 When 提取 Then 返回 undefined（不猜测）', () => {
    expect(extractUpstreamErrorType('tls error: server refused TLS connection')).toBeUndefined()
    expect(extractUpstreamErrorType()).toBeUndefined()
  })

  test('Given 无权访问分组 When 提取 Then 返回分组名', () => {
    expect(extractDeniedGroupName('403: 无权访问 Gemini-Vercel 分组')).toBe('Gemini-Vercel')
    expect(extractDeniedGroupName('403: 无权访问「default」分组')).toBe('default')
  })

  test('Given 上游未给出分组名 When 提取 Then 返回 undefined（不编造）', () => {
    expect(extractDeniedGroupName('403: 无权访问该分组')).toBeUndefined()
  })

  test('Given 无可用渠道文案 When 提取 Then 返回分组名与模型名', () => {
    expect(extractNoChannelTarget('分组 default 下模型 gemini-4-argon 无可用渠道')).toEqual({
      group: 'default',
      model: 'gemini-4-argon',
    })
  })

  test('Given 上游只写无可用渠道 When 提取 Then 返回 null（不编造模型名）', () => {
    expect(extractNoChannelTarget('无可用渠道')).toBeNull()
  })

  test('Given model_not_found 错误码 When 判定 Then 识别为模型不可用语义', () => {
    expect(isModelNotFoundError('503: {"error":{"code":"model_not_found"}}')).toBe(true)
    expect(isModelNotFoundError('Model not found: gemini-4-argon')).toBe(true)
    expect(isModelNotFoundError('529 overloaded')).toBe(false)
    expect(isModelNotFoundError()).toBe(false)
  })

  test('Given #47 上游错误体带具体 message 与 param When 提取 Then 返回 message 原文', () => {
    const text =
      'API error (400): {"message":"Invalid request: tool_call_id  is not found","type":"invalid_request_error","param":"tool_call_id","code":"invalid_request_error"}'
    expect(extractUpstreamInvalidRequestDetail(text)).toBe('Invalid request: tool_call_id  is not found')
  })

  test('Given 上游只给泛化 Invalid request Error When 提取 Then 返回 undefined（不编造）', () => {
    expect(extractUpstreamInvalidRequestDetail(
      '400: {"error":{"message":"Invalid request Error","type":"invalid_request_error"}}',
    )).toBeUndefined()
    expect(extractUpstreamInvalidRequestDetail()).toBeUndefined()
  })
})
