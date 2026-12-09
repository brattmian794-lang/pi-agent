/**
 * OpenAI Responses API 适配器。
 *
 * 用于支持 `/v1/responses` 协议的渠道：
 * - Chat 模式直接按 Responses API 构建 input / tools / SSE 解析
 * - Pi-Agent 模式通过 pi-model-registry 注册为 `openai-responses` 协议
 */

import type { ProviderType } from '@proma/shared'
import type {
  ContinuationMessage,
  ImageAttachmentData,
  ProviderAdapter,
  ProviderRequest,
  StreamEvent,
  StreamRequestInput,
  TitleRequestInput,
  ToolDefinition,
} from './types.ts'
import { resolveOpenAIResponsesUrl } from './url-utils.ts'
import { extractFinalTitleText } from './title-text.ts'

// ===== Responses API 类型（只声明 Proma 需要的字段） =====

interface ResponsesInputTextPart {
  type: 'input_text' | 'output_text'
  text: string
}

interface ResponsesInputImagePart {
  type: 'input_image'
  image_url: string
  detail: 'auto'
}

type ResponsesContentPart = ResponsesInputTextPart | ResponsesInputImagePart

interface ResponsesMessageInputItem {
  role: 'system' | 'developer' | 'user' | 'assistant'
  content: string | ResponsesContentPart[]
}

interface ResponsesFunctionCallInputItem {
  type: 'function_call'
  call_id: string
  name: string
  arguments: string
  id?: string
}

interface ResponsesFunctionCallOutputInputItem {
  type: 'function_call_output'
  call_id: string
  output: string
}

type ResponsesInputItem =
  | ResponsesMessageInputItem
  | ResponsesFunctionCallInputItem
  | ResponsesFunctionCallOutputInputItem

interface ResponsesTool {
  type: 'function'
  name: string
  description: string
  parameters: ToolDefinition['parameters']
  strict: false
}

interface ResponsesStreamItem {
  type?: string
  role?: string
  id?: string
  call_id?: string
  name?: string
  arguments?: string
  content?: Array<{ type?: string; text?: string; refusal?: string }>
  summary?: Array<{ text?: string }>
}

interface ResponsesStreamData {
  type?: string
  delta?: string
  output_index?: number
  item?: ResponsesStreamItem
  arguments?: string
  response?: {
    status?: string
    output?: ResponsesStreamItem[]
    error?: { code?: string; message?: string }
    incomplete_details?: { reason?: string }
  }
  code?: string
  message?: string
  /**
   * 网关在 200 流内下发的错误对象（#41）。
   *
   * 形如 `{"type":"error","error":{"code":"convert_request_failed","message":"not implemented","type":"new_api_error"}}`。
   * 此前只读顶层 `message`/`code`，对嵌套形态会退化成「OpenAI Responses 流式错误」，
   * 把网关错误码整段丢掉——下游分类层因此再也无法识别 convert_request_failed。
   */
  error?: { code?: string; message?: string; type?: string }
}

interface ResponsesTitleResponse {
  status?: string
  output_text?: string
  output?: ResponsesStreamItem[]
}

// ===== 消息转换 =====

function buildInputImageParts(imageData: ImageAttachmentData[]): ResponsesInputImagePart[] {
  return imageData.map((img) => ({
    type: 'input_image' as const,
    image_url: `data:${img.mediaType};base64,${img.data}`,
    detail: 'auto' as const,
  }))
}

function buildUserContent(text: string, imageData: ImageAttachmentData[]): string | ResponsesContentPart[] {
  if (imageData.length === 0) return text

  const content: ResponsesContentPart[] = []
  if (text) content.push({ type: 'input_text', text })
  content.push(...buildInputImageParts(imageData))
  return content
}

function splitResponsesToolCallId(toolCallId: string): { callId: string; itemId?: string } {
  const [callId, itemId] = toolCallId.split('|')
  return { callId: callId || toolCallId, ...(itemId ? { itemId } : {}) }
}

function buildResponsesToolCallId(item: ResponsesStreamItem, outputIndex?: number): string {
  const callId = item.call_id || item.id || `call_${outputIndex ?? 0}`
  return item.id ? `${callId}|${item.id}` : callId
}

function buildResponsesToolCallMetadata(item: ResponsesStreamItem, outputIndex?: number): Record<string, unknown> | undefined {
  const metadata: Record<string, unknown> = {}
  if (item.id) metadata.itemId = item.id
  if (outputIndex !== undefined) metadata.outputIndex = outputIndex
  return Object.keys(metadata).length > 0 ? metadata : undefined
}

function toResponsesInput(input: StreamRequestInput): ResponsesInputItem[] {
  const { history, userMessage, systemMessage, attachments, readImageAttachments } = input
  const items: ResponsesInputItem[] = []

  if (systemMessage) {
    items.push({ role: 'system', content: systemMessage })
  }

  for (const msg of history) {
    if (msg.role === 'system') continue
    if (msg.role === 'assistant') {
      if (msg.content) {
        items.push({ role: 'assistant', content: msg.content })
      }
      continue
    }

    if (msg.attachments && msg.attachments.length > 0) {
      items.push({ role: 'user', content: buildUserContent(msg.content, readImageAttachments(msg.attachments)) })
    } else {
      items.push({ role: 'user', content: msg.content })
    }
  }

  const currentImages = readImageAttachments(attachments)
  items.push({ role: 'user', content: buildUserContent(userMessage, currentImages) })

  return items
}

function toResponsesTools(tools: ToolDefinition[]): ResponsesTool[] {
  return tools.map((tool) => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    strict: false,
  }))
}

function appendContinuationMessages(
  items: ResponsesInputItem[],
  continuationMessages: ContinuationMessage[],
): void {
  for (const contMsg of continuationMessages) {
    if (contMsg.role === 'assistant') {
      if (contMsg.content) {
        items.push({ role: 'assistant', content: contMsg.content })
      }
      for (const tc of contMsg.toolCalls) {
        const { callId, itemId } = splitResponsesToolCallId(tc.id)
        items.push({
          type: 'function_call',
          ...(itemId ? { id: itemId } : {}),
          call_id: callId,
          name: tc.name,
          arguments: JSON.stringify(tc.arguments),
        })
      }
    } else if (contMsg.role === 'tool') {
      for (const result of contMsg.results) {
        const { callId } = splitResponsesToolCallId(result.toolCallId)
        items.push({
          type: 'function_call_output',
          call_id: callId,
          output: result.content,
        })
      }
    }
  }
}

function collectOutputText(items: ResponsesStreamItem[] | undefined): string | null {
  if (!items) return null
  const text = items
    .flatMap((item) => item.content ?? [])
    .map((content) => content.type === 'output_text' ? content.text ?? '' : content.refusal ?? '')
    .join('')
    .trim()
  return text || null
}

function mapResponsesStatusToStopReason(status: string | undefined): string | undefined {
  switch (status) {
    // completed 不主动设置 stopReason：如果本轮产生了工具调用，sse-reader 会根据
    // toolCalls 自动推断为 tool_use；没有工具调用时 Chat 流程也无需依赖 end_turn。
    case 'completed':
      return undefined
    case 'incomplete':
      return 'max_tokens'
    case 'failed':
    case 'cancelled':
      return 'error'
    default:
      return undefined
  }
}

// ===== 请求转换能力闸门（#41） =====

/**
 * 已知无法被模型网关转换到 OpenAI Responses 协议的上游模型族（#41）。
 *
 * MiniMax（MiniMax-M2/M4、abab 系列）只提供 Anthropic 兼容与 OpenAI Chat 兼容端点，
 * 网关（new-api 等）没有实现「OpenAI Responses → MiniMax」的请求转换，会直接返回
 * `HTTP 500 {"error":{"code":"convert_request_failed","message":"not implemented","type":"new_api_error"}}`。
 *
 * 这类组合在客户端就应被拦下：同一请求重发多少次都是同样的确定性失败
 * （#41 会话 00b8a3a5 实测连续 8 次、约 2 分钟白等），既不该发出去，也不该被当成可重试错误。
 */
const RESPONSES_UNSUPPORTED_MODEL_PATTERN = /^(?:minimax|abab)/i

/** 一次「模型 × 协议」能力缺口 */
export interface ResponsesConversionGap {
  /** 命中的模型 ID（保留调用方传入的原始大小写） */
  modelId: string
  /** 该模型实际支持的协议（用于向用户指出可用的替代路径） */
  upstreamProtocol: string
  /** 网关缺失的转换能力描述 */
  missingCapability: string
}

/**
 * 检测模型是否走在网关未实现的 Responses 请求转换路径上。
 *
 * @param modelId 渠道里的模型 ID（大小写不敏感，允许 `MiniMax-M4` / `minimax-m2` 等形态）
 * @returns 存在能力缺口时返回缺口描述；否则返回 null
 */
export function detectResponsesConversionGap(modelId: string): ResponsesConversionGap | null {
  const id = (modelId ?? '').trim()
  if (!RESPONSES_UNSUPPORTED_MODEL_PATTERN.test(id)) return null
  return {
    modelId: id,
    upstreamProtocol: 'Anthropic 兼容 / OpenAI Chat 兼容协议',
    missingCapability: 'OpenAI Responses → MiniMax 请求转换',
  }
}

/**
 * 发送前的「模型 × 协议」能力闸门（#41）。
 *
 * 在真正发出 HTTP 请求之前拦截网关未实现的协议转换组合，避免：
 * 1. 用户白等一串必然失败的 HTTP 500（实测 8 次、约 2 分钟）；
 * 2. 网关把该错误包成 500 后被当成瞬时错误反复重发。
 *
 * 错误文案同时带上 `convert_request_failed` 与 `not implemented`，
 * 使下游分类层（error-patterns.ts / agent-error-utils.ts）能把它识别为确定性不可重试；
 * 同时明确指出具体缺失的转换能力与可用的替代协议路径，而不是笼统的 HTTP 500。
 *
 * @throws Error 当模型走在网关未实现的 Responses 转换路径上
 */
export function assertResponsesConversionSupported(modelId: string): void {
  const gap = detectResponsesConversionGap(modelId)
  if (!gap) return
  throw new Error(
    `模型 ${gap.modelId} 不支持 OpenAI Responses 协议：网关未实现「${gap.missingCapability}」`
    + `（convert_request_failed: not implemented）。该错误是确定性的，重试不会成功；`
    + `请改用该模型的原生协议渠道（${gap.upstreamProtocol}）或改选其他模型。`,
  )
}

// ===== 流终态事件（#40） =====

/**
 * Responses 协议的终态事件类型（#40）。
 *
 * 只有这三个事件代表一次流式响应的正常收尾：`completed`（正常完成）、`incomplete`（被 token
 * 上限截断但有明确终态）、`failed`（模型侧失败但有明确终态）。流在它们之前关闭即
 * `OpenAI Responses stream ended before a terminal response event`（issue #40），
 * 必须显式区分于普通 HTTP 500 或模型错误。
 */
const RESPONSES_TERMINAL_EVENT_TYPES: ReadonlySet<string> = new Set([
  'response.completed',
  'response.incomplete',
  'response.failed',
])

/**
 * 判断事件类型是否为 Responses 协议的终态事件（#40）。
 *
 * @param eventType SSE 事件里的 `type` 字段
 */
export function isResponsesTerminalEventType(eventType: string | undefined): boolean {
  return eventType !== undefined && RESPONSES_TERMINAL_EVENT_TYPES.has(eventType)
}

// ===== 适配器实现 =====

export class OpenAIResponsesAdapter implements ProviderAdapter {
  readonly providerType: ProviderType

  constructor(providerType: ProviderType = 'openai-responses') {
    this.providerType = providerType
  }

  buildStreamRequest(input: StreamRequestInput): ProviderRequest {
    // 发送前的能力闸门（#41）：MiniMax 等模型走 Responses 入口时网关未实现请求转换，
    // 必须在发出请求前拦下，而不是等网关连回 8 次 HTTP 500。
    assertResponsesConversionSupported(input.modelId)
    const url = resolveOpenAIResponsesUrl(input.baseUrl, this.providerType)
    const bodyObj: Record<string, unknown> = {
      model: input.modelId,
      input: toResponsesInput(input),
      stream: true,
    }

    if (input.tools && input.tools.length > 0) {
      bodyObj.tools = toResponsesTools(input.tools)
    }

    if (input.continuationMessages && input.continuationMessages.length > 0) {
      appendContinuationMessages(bodyObj.input as ResponsesInputItem[], input.continuationMessages)
    }

    return {
      url,
      headers: {
        Authorization: `Bearer ${input.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(bodyObj),
    }
  }

  parseSSELine(jsonLine: string): StreamEvent[] {
    try {
      const event = JSON.parse(jsonLine) as ResponsesStreamData
      const events: StreamEvent[] = []

      switch (event.type) {
        case 'response.output_text.delta':
        case 'response.refusal.delta':
          if (event.delta) events.push({ type: 'chunk', delta: event.delta })
          break

        case 'response.reasoning_summary_text.delta':
        case 'response.reasoning_text.delta':
          if (event.delta) events.push({ type: 'reasoning', delta: event.delta })
          break

        case 'response.reasoning_summary_part.done':
          events.push({ type: 'reasoning', delta: '\n\n' })
          break

        case 'response.output_item.added':
          if (event.item?.type === 'function_call') {
            events.push({
              type: 'tool_call_start',
              toolCallId: buildResponsesToolCallId(event.item, event.output_index),
              toolName: event.item.name || 'function',
              metadata: buildResponsesToolCallMetadata(event.item, event.output_index),
            })
            if (event.item.arguments) {
              events.push({
                type: 'tool_call_delta',
                toolCallId: '',
                argumentsDelta: event.item.arguments,
                metadata: buildResponsesToolCallMetadata(event.item, event.output_index),
              })
            }
          }
          break

        case 'response.function_call_arguments.delta':
          if (event.delta) {
            events.push({
              type: 'tool_call_delta',
              toolCallId: '',
              argumentsDelta: event.delta,
              metadata: event.output_index !== undefined ? { outputIndex: event.output_index } : undefined,
            })
          }
          break

        case 'response.function_call_arguments.done':
          if (event.arguments !== undefined) {
            events.push({
              type: 'tool_call_delta',
              toolCallId: '',
              argumentsDelta: '',
              finalArguments: event.arguments,
              metadata: event.output_index !== undefined ? { outputIndex: event.output_index } : undefined,
            })
          }
          break

        case 'response.output_item.done':
          if (event.item?.type === 'function_call') {
            events.push({
              type: 'tool_call_start',
              toolCallId: buildResponsesToolCallId(event.item, event.output_index),
              toolName: event.item.name || 'function',
              metadata: buildResponsesToolCallMetadata(event.item, event.output_index),
            })
            if (event.item.arguments !== undefined) {
              events.push({
                type: 'tool_call_delta',
                toolCallId: buildResponsesToolCallId(event.item, event.output_index),
                argumentsDelta: '',
                finalArguments: event.item.arguments,
                metadata: buildResponsesToolCallMetadata(event.item, event.output_index),
              })
            }
          }
          break

        case 'response.completed':
        case 'response.incomplete': {
          const stopReason = mapResponsesStatusToStopReason(event.response?.status)
          if (stopReason) events.push({ type: 'done', stopReason })
          break
        }

        case 'response.failed': {
          const error = event.response?.error
          const details = event.response?.incomplete_details
          const message = error?.message ?? details?.reason ?? 'OpenAI Responses 请求失败'
          events.push({ type: 'error', error: error?.code ? `${error.code}: ${message}` : message })
          events.push({ type: 'done', stopReason: 'error' })
          break
        }

        case 'error': {
          // 网关可能在 200 流内用嵌套 error 对象下发错误（#41 形态：convert_request_failed / not implemented）。
          // 必须把 code 与 message 都保留下来，否则下游分类层只能看到一句泛化文案，
          // 既认不出「确定性不可重试的转换失败」，也无法向用户展示网关原话与错误码。
          const nested = event.error
          const code = nested?.code ?? event.code
          const message = nested?.message ?? event.message ?? 'OpenAI Responses 流式错误'
          events.push({ type: 'error', error: code ? `${code}: ${message}` : message })
          events.push({ type: 'done', stopReason: 'error' })
          break
        }
      }

      return events
    } catch {
      return []
    }
  }

  /**
   * 是否为 Responses 协议的终态事件（#40）。
   *
   * 实现该方法即向 sse-reader 声明「本协议有明确的流终态标志」（契约见
   * `TerminalStreamEventAwareAdapter`）：reader 会在流结束时校验是否收到过终态事件，
   * 缺失即判定为流截断并保留最后事件类型 / request ID 等诊断信息，
   * 而不是让上层把它归成笼统的「服务繁忙」。
   *
   * 只做 JSON 解析与类型比对，不产生任何 StreamEvent，因此不影响 parseSSELine 的既有输出
   * （`response.completed` 仍返回空数组，工具调用推断逻辑不变）。
   */
  isTerminalStreamEvent(jsonLine: string): boolean {
    try {
      const event = JSON.parse(jsonLine) as { type?: unknown }
      return isResponsesTerminalEventType(typeof event.type === 'string' ? event.type : undefined)
    } catch {
      return false
    }
  }

  buildTitleRequest(input: TitleRequestInput): ProviderRequest {
    const url = resolveOpenAIResponsesUrl(input.baseUrl, this.providerType)

    return {
      url,
      headers: {
        Authorization: `Bearer ${input.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: input.modelId,
        input: [{ role: 'user', content: input.prompt }],
        // 部分推理模型的预算同时包含推理与最终文本。
        max_output_tokens: 1024,
      }),
    }
  }

  parseTitleResponse(responseBody: unknown): string | null {
    const data = responseBody as ResponsesTitleResponse | null | undefined
    if (data?.status && data.status !== 'completed') return null
    const outputText = extractFinalTitleText(data?.output_text)
    if (outputText) return outputText
    if (!Array.isArray(data?.output)) return null
    const content = data.output
      .filter((item) => item?.type === 'message' && (!item.role || item.role === 'assistant'))
      .flatMap((item) => Array.isArray(item.content) ? item.content : [])
      .filter((part) => part?.type === 'output_text')
    return extractFinalTitleText(content)
  }
}
