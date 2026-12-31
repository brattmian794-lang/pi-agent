import { describe, expect, test } from 'bun:test'
import {
  AGENT_RETRY_BASE_DELAY_MS,
  AGENT_RETRY_MAX_DELAY_MS,
  PI_STREAM_TRUNCATION_MAX_RETRIES,
  PI_STREAM_TRUNCATION_RETRY_DELAYS_MS,
  appendPiStreamTruncationDiagnostics,
  formatPiStreamTruncationDiagnostics,
  friendlyErrorMessage,
  getPiStreamTruncationRetryDelayMs,
  isPiStreamTruncationError,
  isSafePiStreamTruncationRetry,
  mapAgentErrorToTypedError,
  parsePiStreamTruncationDiagnostics,
  type PiStreamTruncationDiagnostics,
} from './agent-error-utils'
import { GATEWAY_BACKOFF_INITIAL_MS, GATEWAY_BACKOFF_MAX_MS } from './error-patterns'
import type { ErrorCode } from '@proma/shared'

describe('pi-agent 渠道错误提示', () => {
  test('Given 不支持的供应商 When 映射错误 Then 提供重新选择模型入口', () => {
    const result = mapAgentErrorToTypedError('unknown_error', '不支持的供应商: retired-provider', '')

    expect(result.actions[0]).toEqual({ key: 'm', label: '重新选择模型', action: 'select_model' })
  })

  test('Given 无关错误 When 映射错误 Then 仍提供设置入口', () => {
    const result = mapAgentErrorToTypedError('unknown_error', 'network connection failed', '')

    expect(result.actions[0]).toEqual({ key: 's', label: '设置', action: 'settings' })
  })

  test('Given 需要登录的错误 When 生成人类可读提示 Then 使用当前应用名称', () => {
    expect(friendlyErrorMessage('Please run /login')).toBe('请检查是否选择了正确的 pi-agent 供应渠道和模型')
  })

  test('Given model_not_found When 定时任务执行失败 Then 明确提示模型不可用且不可重试', () => {
    const result = mapAgentErrorToTypedError(
      'model_not_found',
      'gpt-6.1-terra 在当前渠道不可用',
      'model_not_found',
    )

    expect(result.code).toBe('invalid_model')
    expect(result.title).toBe('模型不可用')
    expect(result.canRetry).toBe(false)
  })
})

describe('mapAgentErrorToTypedError（#39 网关后端故障分类）', () => {
  test('Given query_data_error When 映射 Then 归为网关后端不可用而非服务繁忙', () => {
    const result = mapAgentErrorToTypedError(
      'unknown',
      '500: {"error":{"message":"query_data_error","type":"new_api_error"}}',
      'query_data_error',
    )

    expect(result.code).toBe('gateway_backend_unavailable')
    expect(result.title).toBe('网关后端不可用')
    expect(result.title).not.toBe('服务繁忙')
    expect(result.title).not.toBe('服务错误')
    expect(result.canRetry).toBe(true)
  })

  test('Given PostgreSQL i/o timeout When 映射 Then 归为网关后端不可用', () => {
    const result = mapAgentErrorToTypedError(
      'unknown',
      'dial tcp: lookup postgres-gateway.internal on 10.0.0.2:53: i/o timeout',
      '',
    )

    expect(result.code).toBe('gateway_backend_unavailable')
    expect(result.title).toBe('网关后端不可用')
  })

  test('Given TLS 握手被拒 When 映射 Then 归为网关后端不可用', () => {
    const result = mapAgentErrorToTypedError(
      'provider_error',
      'tls error: server refused TLS connection',
      '',
    )

    // 即使 errorCode 本身会命中 provider_error 的「服务繁忙」，网关后端判定必须优先
    expect(result.code).toBe('gateway_backend_unavailable')
    expect(result.title).toBe('网关后端不可用')
  })

  test('Given 网关后端故障 When 映射 Then 建议退避初始间隔写入 retryDelayMs', () => {
    const result = mapAgentErrorToTypedError('unknown', 'query_data_error', '')

    expect(result.retryDelayMs).toBe(GATEWAY_BACKOFF_INITIAL_MS)
  })

  test('Given 上游返回 request ID When 映射 Then 诊断详情保留 request ID', () => {
    const result = mapAgentErrorToTypedError(
      'unknown',
      '500: {"error":{"message":"query_data_error"},"request_id":"req-88a1c0"}',
      '',
    )

    expect(result.details?.some((d) => d.includes('错误类别') && d.includes('gateway_backend_unavailable'))).toBe(true)
    expect(result.details?.some((d) => d.includes('req-88a1c0'))).toBe(true)
  })

  test('Given 上游未返回 request ID When 映射 Then 诊断详情明确标注未返回而非编造', () => {
    const result = mapAgentErrorToTypedError('unknown', 'query_data_error', '')

    expect(result.details?.some((d) => d.includes('request ID: 未返回'))).toBe(true)
  })

  test('Given 诊断详情 When 检查 Then 文案描述 Pi SDK 真实生效的退避策略（不谎称建议值）', () => {
    const result = mapAgentErrorToTypedError('unknown', 'query_data_error', '')
    const backoffDetail = result.details?.find((d) => d.includes('重试策略'))

    // 整行文案用常量拼装锁定：真实生效策略（Pi SDK 1s 起 / 60s 上限）+ 明确标注的建议退避
    expect(backoffDetail).toBe(
      `重试策略: 由 Pi SDK 执行有上限的指数退避（${AGENT_RETRY_BASE_DELAY_MS}ms 起，单次等待上限 ${AGENT_RETRY_MAX_DELAY_MS}ms）；`
        + `网关后端故障的建议退避为 ${GATEWAY_BACKOFF_INITIAL_MS}ms 起、${GATEWAY_BACKOFF_MAX_MS}ms 上限（当前仅作建议，未接管 SDK 重试）`,
    )
  })

  test('Given 诊断详情 When 检查 Then 不得把建议退避说成当前生效策略', () => {
    const result = mapAgentErrorToTypedError('unknown', 'query_data_error', '')
    const backoffDetail = result.details?.find((d) => d.includes('重试策略')) ?? ''

    // 旧文案「指数退避，初始间隔 2000ms，单次等待上限 30000ms」会误导用户以为已在按 2s/30s 重试
    expect(backoffDetail).not.toContain(`初始间隔 ${GATEWAY_BACKOFF_INITIAL_MS}ms`)
    expect(backoffDetail).toContain('建议退避')
    expect(backoffDetail).toContain('未接管 SDK 重试')
  })

  test('Given 普通上游 500 When 映射 Then 仍归为服务错误（不误吞）', () => {
    const result = mapAgentErrorToTypedError(
      'unknown',
      '500: {"error":{"message":"upstream connect error or disconnect/reset before headers"}}',
      '',
    )

    expect(result.code).toBe('service_error')
    expect(result.title).toBe('服务错误')
  })

  test('Given 普通上游 503 When 映射 Then 仍归为服务暂时不可用（不误吞）', () => {
    const result = mapAgentErrorToTypedError(
      'unknown',
      '503: {"error":{"message":"no available channel for model"}}',
      '',
    )

    expect(result.code).toBe('service_unavailable')
  })

  test('Given pi-ai 形态 A 状态码 When 映射 Then 能提取 HTTP 500', () => {
    const result = mapAgentErrorToTypedError(
      'unknown',
      '500: {"error":{"message":"upstream connect error"}}',
      '',
    )

    expect(result.code).toBe('service_error')
    expect(result.retryDelayMs).toBe(1000)
  })

  test('Given pi-ai 形态 B 状态码 When 映射 Then 能提取 HTTP 500', () => {
    const result = mapAgentErrorToTypedError(
      'unknown',
      'OpenAI API error (500): {"error":{"message":"upstream connect error"}}',
      '',
    )

    expect(result.code).toBe('service_error')
  })
})

describe('mapAgentErrorToTypedError（#41 网关请求转换失败）', () => {
  // #41 会话 00b8a3a5 实测：MiniMax-M4 走 Responses 兼容入口连续 8 次 HTTP 500
  const CONVERSION_ERROR =
    '500: {"error":{"message":"not implemented","type":"new_api_error","code":"convert_request_failed"}}'

  test('Given convert_request_failed When 映射 Then 归为不可重试的转换失败而非服务错误', () => {
    const result = mapAgentErrorToTypedError('provider_error', CONVERSION_ERROR, 'convert_request_failed')

    expect(result.code).toBe('agent_provider_not_supported')
    expect(result.title).toBe('请求转换不受支持')
    expect(result.title).not.toBe('服务繁忙')
    expect(result.title).not.toBe('服务错误')
    expect(result.canRetry).toBe(false)
  })

  test('Given 确定性转换失败 When 映射 Then 不提供重试动作（避免再次触发必然失败的请求）', () => {
    const result = mapAgentErrorToTypedError('unknown', CONVERSION_ERROR, '')

    expect(result.actions.some((action) => action.action === 'retry')).toBe(false)
    expect(result.actions[0]).toEqual({ key: 'm', label: '重新选择模型', action: 'select_model' })
    expect(result.actions.some((action) => action.action === 'open_channel_settings')).toBe(true)
  })

  test('Given 上游返回 request ID When 映射 Then 诊断详情保留 request ID', () => {
    const result = mapAgentErrorToTypedError(
      'unknown',
      `${CONVERSION_ERROR} request_id: req-41a7c0d1`,
      '',
    )

    expect(result.details?.some((detail) => detail.includes('req-41a7c0d1'))).toBe(true)
  })

  test('Given 上游未返回 request ID When 映射 Then 诊断详情标注未返回而非编造', () => {
    const result = mapAgentErrorToTypedError('unknown', CONVERSION_ERROR, '')

    expect(result.details?.some((detail) => detail.includes('上游 request ID: 未返回'))).toBe(true)
  })

  test('Given 上游未说明未实现字段 When 映射 Then 详情明确需向网关确认而不猜测', () => {
    const result = mapAgentErrorToTypedError('unknown', CONVERSION_ERROR, '')

    expect(result.details?.some((detail) => detail.includes('需凭 request ID 向网关侧确认'))).toBe(true)
  })

  test('Given 转换失败 When 映射 Then 详情保留上游原文供排查', () => {
    const result = mapAgentErrorToTypedError('unknown', CONVERSION_ERROR, '')

    expect(result.details?.some((detail) => detail.includes('上游原文') && detail.includes('convert_request_failed'))).toBe(true)
  })

  test('Given 转换失败 When 映射 Then 详情写明不重试策略', () => {
    const result = mapAgentErrorToTypedError('unknown', CONVERSION_ERROR, '')

    expect(result.details?.some((detail) => detail.includes('重试策略') && detail.includes('不重试'))).toBe(true)
  })

  test('Given 普通上游 500 When 映射 Then 仍归为服务错误（不误吞）', () => {
    const result = mapAgentErrorToTypedError(
      'unknown',
      '500: {"error":{"message":"upstream connect error or disconnect/reset before headers","type":"new_api_error"}}',
      '',
    )

    expect(result.code).toBe('service_error')
    expect(result.canRetry).toBe(true)
  })

  test('Given 网关后端 DB 故障 When 映射 Then 仍归为网关后端不可用（不误吞）', () => {
    const result = mapAgentErrorToTypedError(
      'unknown',
      '500: {"error":{"message":"query_data_error","type":"new_api_error"}}',
      '',
    )

    expect(result.code).toBe('gateway_backend_unavailable')
  })
})

describe('mapAgentErrorToTypedError（#1–#10 上游拒绝类错误独立分类）', () => {
  // 逐 issue 的实测文案（`.research/issues-b1.md`）
  const BALANCE_TEXT = '403: {"error":{"message":"Wallet balance exhausted. Recharge your account before retrying."}}'
  const GROUP_DENIED_TEXT = '403: 无权访问 Gemini-Vercel 分组'
  const GROUP_DISABLED_TEXT = '403: API Key 所属分组已停用'
  const MODEL_REJECTED_TEXT =
    '400: The request could not be processed by the model. Please retry; if the error persists, reduce the size of the prompt'
  const NO_CHANNEL_TEXT = '503: {"error":{"message":"分组 default 下模型 gemini-4-argon 无可用渠道","code":"model_not_found"}}'
  const CONTENT_FILTER_TEXT = 'Response incomplete: content_filter'
  const UNPAIRED_TEXT =
    "400: an assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'"
  const INVALID_REQUEST_TEXT = '400: {"error":{"message":"Invalid request Error","type":"invalid_request_error"}}'
  const UPSTREAM_REJECTED_TEXT = 'Upstream rejected the request'

  const CASES: Array<{ issue: string; text: string; code: ErrorCode; title: string }> = [
    { issue: '#1', text: UPSTREAM_REJECTED_TEXT, code: 'upstream_rejected_unknown', title: '上游拒绝了请求' },
    { issue: '#2', text: BALANCE_TEXT, code: 'insufficient_balance', title: '账户余额不足' },
    { issue: '#3', text: GROUP_DENIED_TEXT, code: 'group_access_denied', title: '无权访问该分组' },
    { issue: '#4', text: GROUP_DISABLED_TEXT, code: 'group_disabled', title: 'API Key 所属分组已停用' },
    { issue: '#5', text: MODEL_REJECTED_TEXT, code: 'model_rejected_request', title: '模型未能处理该请求' },
    { issue: '#6', text: NO_CHANNEL_TEXT, code: 'model_no_channel', title: '所选模型无可用渠道' },
    { issue: '#7', text: CONTENT_FILTER_TEXT, code: 'content_filtered', title: '内容被安全策略拦截' },
    { issue: '#9', text: UNPAIRED_TEXT, code: 'unpaired_tool_calls', title: '工具调用缺少配对响应' },
    { issue: '#10', text: INVALID_REQUEST_TEXT, code: 'upstream_invalid_request', title: '请求被上游判为无效' },
  ]

  for (const { issue, text, code, title } of CASES) {
    test(`Given ${issue} 上游错误 When 映射 Then 产出独立 code/title 且不再显示服务繁忙`, () => {
      // errorCode 用 provider_error 模拟 adapter 历史三选一的结果：分类必须靠上游文案兜住
      const result = mapAgentErrorToTypedError('provider_error', text, '')

      expect(result.code).toBe(code)
      expect(result.title).toBe(title)
      expect(result.title).not.toBe('服务繁忙')
      expect(result.message.startsWith('服务繁忙')).toBe(false)
      expect(result.canRetry).toBe(false)
      expect((result.details ?? []).length).toBeGreaterThan(0)
    })
  }

  test('Given 只拿到已分类 errorCode 且上游文案已丢失 When 映射 Then 仍保留独立 code/title 不退化为服务繁忙', () => {
    for (const { code, title } of CASES) {
      // 模拟 adapter 已分类、但错误文案被截断/清洗掉的场景
      const result = mapAgentErrorToTypedError(code, 'no diagnostic text available', '')

      expect(result.code).toBe(code)
      expect(result.title).toBe(title)
      expect(result.title).not.toBe('服务繁忙')
      expect(result.canRetry).toBe(false)
    }
  })

  test('Given 上游返回状态码与 request ID When 映射 Then 诊断详情同时保留两者', () => {
    const result = mapAgentErrorToTypedError(
      'provider_error',
      '403: {"error":{"message":"Wallet balance exhausted."},"request_id":"req-9f8e7d"}',
      '',
    )

    expect(result.details).toContain('上游状态码: 403')
    expect(result.details?.some((detail) => detail.includes('req-9f8e7d'))).toBe(true)
    expect(result.details?.some((detail) => detail.includes('错误类别') && detail.includes('insufficient_balance'))).toBe(true)
  })

  test('Given 上游未返回状态码/类型/request ID When 映射 Then 详情写明未返回而不编造', () => {
    const result = mapAgentErrorToTypedError('unknown', UPSTREAM_REJECTED_TEXT, '')

    expect(result.details).toContain('上游状态码: 未返回')
    expect(result.details).toContain('上游错误类型: 未返回')
    expect(result.details?.some((detail) => detail.includes('上游 request ID: 未返回'))).toBe(true)
  })

  test('Given 上游显式给出错误类型 When 映射 Then 详情保留该类型', () => {
    const result = mapAgentErrorToTypedError('unknown', INVALID_REQUEST_TEXT, '')

    expect(result.details?.some((detail) => detail.includes('上游错误类型: invalid_request_error'))).toBe(true)
  })

  test('Given #10 泛化 invalid_request_error When 映射 Then 明确标注原因未知', () => {
    const result = mapAgentErrorToTypedError('unknown', INVALID_REQUEST_TEXT, '')

    expect(result.message).toContain('原因未知')
    expect(result.details?.some((detail) => detail.includes('上游未给出字段级原因'))).toBe(true)
  })

  test('Given #47 上游给出具体 message 与 param When 映射 Then 归为未配对并保留原文', () => {
    const text =
      'API error (400): {"message":"Invalid request: tool_call_id  is not found","type":"invalid_request_error","param":"tool_call_id","code":"invalid_request_error"}'
    const result = mapAgentErrorToTypedError('unknown', text, text)

    // `tool_call_id ... is not found` 是孤儿 toolResult 的上游原文，比泛化 invalid_request 更具体。
    expect(result.code).toBe('unpaired_tool_calls')
    expect(result.message).not.toContain('原因未知')
    expect(result.details?.some((detail) => detail.includes('上游原文:'))).toBe(true)
    expect(result.details?.some((detail) => detail.includes('原因定位: Invalid request: tool_call_id  is not found'))).toBe(true)
    expect(result.details?.join('\n')).toContain('tool_call_id  is not found')
    expect(result.details?.some((detail) => detail.includes('上游未给出字段级原因'))).toBe(false)
    expect(result.originalError).toBe(text)
  })

  test('Given #4 分组停用且原文带 API Key When 映射 Then 文案与诊断详情都不暴露密钥', () => {
    const result = mapAgentErrorToTypedError('provider_error', '403: API Key sk-live-9f8e7d6c5b4a 所属分组已停用', '')

    expect(result.code).toBe('group_disabled')
    expect(result.message).not.toContain('sk-live-9f8e7d6c5b4a')
    expect(result.details?.some((detail) => detail.includes('sk-live-9f8e7d6c5b4a'))).toBe(false)
    expect(result.details?.some((detail) => detail.includes('sk-***'))).toBe(true)
  })

  test('Given #5 模型无法处理请求 When 映射 Then 不归为上下文过长且写明无证据表明输入过长', () => {
    const result = mapAgentErrorToTypedError('unknown', MODEL_REJECTED_TEXT, '')

    expect(result.code).toBe('model_rejected_request')
    expect(result.code).not.toBe('prompt_too_long')
    expect(result.message).toContain('没有证据表明输入过长是根本原因')
  })

  test('Given #6 无可用渠道 When 映射 Then 文案带上分组名与模型名', () => {
    const result = mapAgentErrorToTypedError('provider_error', NO_CHANNEL_TEXT, '')

    expect(result.message).toContain('gemini-4-argon')
    expect(result.message).toContain('default')
    expect(result.details?.some((detail) => detail.includes('受影响模型: gemini-4-argon'))).toBe(true)
  })

  test('Given #3 无权访问分组 When 映射 Then 文案带上受限分组名', () => {
    const result = mapAgentErrorToTypedError('provider_error', GROUP_DENIED_TEXT, '')

    expect(result.message).toContain('Gemini-Vercel')
    expect(result.details?.some((detail) => detail.includes('受限分组: Gemini-Vercel'))).toBe(true)
  })

  test('Given #9 未配对工具调用 When 映射 Then 提供压缩上下文与在新对话继续', () => {
    const result = mapAgentErrorToTypedError('provider_error', UNPAIRED_TEXT, '')

    expect(result.actions.map((action) => action.action)).toEqual(['compact', 'retry_in_new_session'])
    expect(result.actions.some((action) => action.action === 'retry')).toBe(false)
  })

  test('Given 文案同时命中转换失败与上游拒绝 When 映射 Then #41 转换失败优先（不破坏 t15）', () => {
    const result = mapAgentErrorToTypedError(
      'unknown',
      '500: {"error":{"code":"convert_request_failed","message":"分组 default 下模型 x 无可用渠道"}}',
      '',
    )

    expect(result.code).toBe('agent_provider_not_supported')
  })

  test('Given 文案同时命中网关后端故障与上游拒绝 When 映射 Then #39 网关后端故障优先（不破坏 t14）', () => {
    const result = mapAgentErrorToTypedError(
      'unknown',
      '500: {"error":{"message":"query_data_error: Wallet balance exhausted."}}',
      '',
    )

    expect(result.code).toBe('gateway_backend_unavailable')
  })
})

describe('#40 响应流截断分类与诊断', () => {
  const TRUNCATION_TEXT = 'OpenAI Responses stream ended before a terminal response event'

  function diagnosticsWith(overrides: Partial<PiStreamTruncationDiagnostics> = {}): PiStreamTruncationDiagnostics {
    return {
      httpStatus: 200,
      requestId: 'req-abc',
      eventTypes: ['response.created', 'response.output_text.delta'],
      lastEventType: 'response.output_text.delta',
      sawTerminalResponseEvent: false,
      partialOutput: false,
      requestedToolCall: false,
      executedTool: false,
      retryAttempt: 2,
      retryLimit: PI_STREAM_TRUNCATION_MAX_RETRIES,
      retryStopReason: 'retry_limit_reached',
      retryDelaysMs: PI_STREAM_TRUNCATION_RETRY_DELAYS_MS,
      ...overrides,
    }
  }

  test('Given 流在 terminal response 前结束 When 映射 Then 分类为 stream_truncated 而非服务错误', () => {
    const result = mapAgentErrorToTypedError('unknown', TRUNCATION_TEXT, '')

    expect(result.code).toBe('stream_truncated')
    expect(result.title).toBe('响应流被截断')
    expect(result.message).not.toContain('服务繁忙')
    // 没有部分输出的证据 → 允许重试，且动作里给出重试入口
    expect(result.canRetry).toBe(true)
    expect(result.retryDelayMs).toBe(PI_STREAM_TRUNCATION_RETRY_DELAYS_MS[0])
    expect(result.actions.some((action) => action.action === 'retry')).toBe(true)
    expect(result.actions.some((action) => action.action === 'retry_in_new_session')).toBe(true)
  })

  test('Given 已产生部分输出 When 映射 Then 不可重试且不提供重试动作', () => {
    const text = appendPiStreamTruncationDiagnostics(TRUNCATION_TEXT, diagnosticsWith({ partialOutput: true }))
    const result = mapAgentErrorToTypedError('unknown', text, '')

    expect(result.code).toBe('stream_truncated')
    expect(result.canRetry).toBe(false)
    expect(result.actions.some((action) => action.action === 'retry')).toBe(false)
    expect(result.message).toContain('不会自动重试')
    expect(result.details?.join('\n')).toContain('部分输出: 有')
  })

  test('Given 工具已执行 When 映射 Then 判为不可重试（不得盲目重发请求）', () => {
    const text = appendPiStreamTruncationDiagnostics(TRUNCATION_TEXT, diagnosticsWith({ executedTool: true }))
    const result = mapAgentErrorToTypedError('unknown', text, '')

    expect(result.canRetry).toBe(false)
    expect(isSafePiStreamTruncationRetry(text)).toBe(false)
    expect(result.details?.join('\n')).toContain('工具调用: 已执行')
  })

  test('Given 上游带 request ID When 查看诊断 Then request ID 与事件序列进入 details', () => {
    const text = appendPiStreamTruncationDiagnostics(TRUNCATION_TEXT, diagnosticsWith())
    const result = mapAgentErrorToTypedError('unknown', text, '')
    const details = result.details?.join('\n') ?? ''

    expect(details).toContain('错误类别: stream_truncated')
    expect(details).toContain('上游 request ID: req-abc')
    expect(details).toContain('最后有效事件: response.output_text.delta')
    expect(details).toContain('已接收事件类型: response.created→response.output_text.delta')
    expect(details).toContain(`最多 ${PI_STREAM_TRUNCATION_MAX_RETRIES} 次有上限退避`)
  })

  test('Given 上游未返回 request ID When 查看诊断 Then 明确标注未返回而不编造', () => {
    const text = appendPiStreamTruncationDiagnostics(
      TRUNCATION_TEXT,
      diagnosticsWith({ requestId: undefined, httpStatus: undefined, eventTypes: [], lastEventType: undefined }),
    )
    const result = mapAgentErrorToTypedError('unknown', text, '')
    const details = result.details?.join('\n') ?? ''

    expect(details).toContain('上游 request ID: 未返回（上游响应头未携带 request id）')
    expect(details).toContain('HTTP 状态: 未收到响应头')
    expect(details).toContain('已接收事件类型: 无')
    expect(details).toContain('最后有效事件: 未收到任何事件')
  })

  test('Given 诊断块 When 解析 Then 字段可往返，且重复附加不产生第二个块', () => {
    const once = appendPiStreamTruncationDiagnostics(TRUNCATION_TEXT, diagnosticsWith())
    const twice = appendPiStreamTruncationDiagnostics(once, diagnosticsWith({ requestId: 'req-other' }))

    expect(twice).toBe(once)
    const parsed = parsePiStreamTruncationDiagnostics(twice)
    expect(parsed?.requestId).toBe('req-abc')
    expect(parsed?.terminalResponse).toBe('未收到')
    expect(parsed?.eventTypes).toBe('response.created→response.output_text.delta')
    expect(parsePiStreamTruncationDiagnostics(TRUNCATION_TEXT)).toBeUndefined()
    expect(formatPiStreamTruncationDiagnostics(diagnosticsWith())).toContain('request ID: req-abc')
  })

  test('Given 截断重试策略 When 断言常量 Then 次数与退避均有实际上限', () => {
    expect(PI_STREAM_TRUNCATION_MAX_RETRIES).toBe(2)
    expect([...PI_STREAM_TRUNCATION_RETRY_DELAYS_MS] as number[]).toEqual([
      AGENT_RETRY_BASE_DELAY_MS,
      AGENT_RETRY_BASE_DELAY_MS * 2,
    ])
    expect(getPiStreamTruncationRetryDelayMs(1)).toBe(1_000)
    expect(getPiStreamTruncationRetryDelayMs(2)).toBe(2_000)
    expect(getPiStreamTruncationRetryDelayMs(3)).toBe(4_000)
    // 上限截断：不会超过单次重试上限
    expect(getPiStreamTruncationRetryDelayMs(20)).toBe(AGENT_RETRY_MAX_DELAY_MS)
    // 非法入参归一化为第一次
    expect(getPiStreamTruncationRetryDelayMs(0)).toBe(1_000)
    expect(getPiStreamTruncationRetryDelayMs(Number.NaN)).toBe(1_000)
  })

  test('Given 普通网络错误 When 判定 Then 不被识别为流截断（不抢 #39/#16 分类）', () => {
    expect(isPiStreamTruncationError('socket hang up')).toBe(false)
    expect(mapAgentErrorToTypedError('unknown', 'socket hang up', '').code).not.toBe('stream_truncated')
  })
})
