/**
 * Kimi K3.2 Flash 在 Pi runtime 与视觉/标题路由中的真实请求参数验证（离线）。
 *
 * 通过 pi-ai 的真实 `stream`（内部调用 `buildParams` + OpenAI SDK）构造请求，
 * 用自定义 fetch 截获 HTTP body，不访问任何公网上游。
 */
import { describe, expect, test } from 'bun:test'
import { stream } from '@earendil-works/pi-ai/api/openai-completions'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import type { Model } from '@earendil-works/pi-ai/compat'
import { getAdapterForModel } from '@proma/core'
import {
  normalizePiBaseUrl,
  resolvePiApiForModel,
  resolvePiModelDefaults,
  resolvePiVisionRelayRoute,
} from './pi-model-registry'

async function buildFlashPiModel(): Promise<Model<'openai-completions'>> {
  const defaults = await resolvePiModelDefaults({
    provider: 'kimi-api',
    model: 'kimi-k3.2-flash',
    sessionId: 'offline-test',
    cwd: process.cwd(),
  } as Parameters<typeof resolvePiModelDefaults>[0])
  const baseUrl = normalizePiBaseUrl('https://api.moonshot.cn/anthropic', 'kimi-api', defaults.api)
  if (!baseUrl) throw new Error('baseUrl 不应为空')
  return {
    id: 'kimi-k3.2-flash',
    name: 'Kimi K3.2 Flash',
    api: 'openai-completions',
    provider: 'kimi-api',
    baseUrl,
    reasoning: defaults.reasoning,
    ...(defaults.thinkingLevelMap ? { thinkingLevelMap: defaults.thinkingLevelMap } : {}),
    compat: defaults.compat,
    input: [...defaults.input] as ('text' | 'image')[],
    cost: defaults.cost,
    contextWindow: defaults.contextWindow,
    maxTokens: defaults.maxTokens,
  } as Model<'openai-completions'>
}

describe('Kimi K3.2 Flash URL 还原在 Pi 与 OpenAI 适配器间一致', () => {
  test('大写、query 与 /anthropic/v2 边界两边规则一致', () => {
    const cases = [
      'https://api.moonshot.cn/anthropic',
      'https://api.moonshot.cn/ANTHROPIC/',
      'https://api.moonshot.cn/Anthropic/V1',
      'https://api.moonshot.cn/anthropic?x=1',
      'https://api.moonshot.cn/anthropic/v2',
      'https://api.moonshot.cn/v1',
      'https://api.moonshot.cn',
    ]
    for (const baseUrl of cases) {
      const piBase = normalizePiBaseUrl(baseUrl, 'kimi-api', 'openai-completions')
      const adapter = getAdapterForModel('kimi-api', 'kimi-k3.2-flash')
      const request = adapter.buildStreamRequest({
        baseUrl,
        apiKey: 'sk-test',
        modelId: 'kimi-k3.2-flash',
        history: [],
        userMessage: 'hi',
        readImageAttachments: () => [],
      })
      expect(piBase).toBeDefined()
      expect(new URL(request.url).pathname).toBe(`${new URL(piBase!).pathname}/chat/completions`)
    }
  })
})

describe('Pi SDK 真实 buildParams / HTTP body（离线 fetch 截获）', () => {
  test('真实请求体包含 max_completion_tokens=131072、reasoning_effort=high 与空 reasoning_content', async () => {
    const model = await buildFlashPiModel()
    let capturedUrl = ''
    let capturedBody = ''

    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = input instanceof Request ? input.url : String(input)
      capturedBody = typeof init?.body === 'string' ? init.body : ''
      const sse = [
        'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"kimi-k3.2-flash","choices":[{"index":0,"delta":{"content":"完成"},"finish_reason":null}]}',
        'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"kimi-k3.2-flash","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        'data: [DONE]',
      ].join('\n\n') + '\n\n'
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch

    const usage = {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    }
    const context = {
      messages: [
        { role: 'user' as const, content: '查一下', timestamp: 1 },
        {
          role: 'assistant' as const,
          api: 'openai-completions' as const,
          provider: 'kimi-api',
          model: model.id,
          content: [{ type: 'toolCall' as const, id: 'call_1', name: 'search', arguments: { q: 'x' } }],
          usage,
          stopReason: 'toolUse' as const,
          timestamp: 2,
        },
        {
          role: 'toolResult' as const,
          toolCallId: 'call_1',
          toolName: 'search',
          content: [{ type: 'text' as const, text: 'ok' }],
          isError: false,
          timestamp: 3,
        },
      ],
    }

    const events = stream(model, normalizeContext({ messages: context.messages }), {
      apiKey: 'sk-test',
      maxTokens: model.maxTokens,
      reasoningEffort: 'high',
      fetch: fakeFetch,
    })
    for await (const event of events) {
      if (event.type === 'error') throw new Error(`Pi stream 失败: ${event.error.errorMessage}`)
    }

    expect(capturedUrl).toBe('https://api.moonshot.cn/v1/chat/completions')
    const body = JSON.parse(capturedBody) as {
      messages: Array<{ role: string; reasoning_content?: string }>
      max_completion_tokens?: number
      max_tokens?: number
      reasoning_effort?: string
    }
    expect(body.max_completion_tokens).toBe(131072)
    expect(body.max_tokens).toBeUndefined()
    expect(body.reasoning_effort).toBe('high')
    expect(body.messages.find((m) => m.role === 'assistant')?.reasoning_content).toBe('')
  })

  test('默认上下文上限与兼容标记符合 K3.2 Flash 规格', async () => {
    const defaults = await resolvePiModelDefaults({
      provider: 'kimi-api',
      model: 'kimi-k3.2-flash',
      sessionId: 'offline-test',
      cwd: process.cwd(),
    } as Parameters<typeof resolvePiModelDefaults>[0])
    expect(resolvePiApiForModel('kimi-api', 'kimi-k3.2-flash')).toBe('openai-completions')
    expect(defaults.contextWindow).toBe(1_000_000)
    expect(defaults.maxTokens).toBe(131_072)
    expect(defaults.compat).toMatchObject({
      supportsReasoningEffort: true,
      maxTokensField: 'max_completion_tokens',
      requiresReasoningContentOnAssistantMessages: true,
    })
  })
})

describe('标题与视觉路由服务使用的适配器解析', () => {
  test('视觉中继路由解析到 kimi-api 后仍按 K3.2 Flash 走 Chat Completions 并支持图片块', async () => {
    const route = await resolvePiVisionRelayRoute('kimi-api', 'kimi-k3.2-flash')
    expect(route).toBeDefined()
    const adapter = getAdapterForModel(route!.adapterProvider, 'kimi-k3.2-flash')
    const request = adapter.buildStreamRequest({
      baseUrl: 'https://api.moonshot.cn/anthropic',
      apiKey: 'sk-test',
      modelId: 'kimi-k3.2-flash',
      history: [],
      userMessage: '描述图片',
      readImageAttachments: () => [{ mediaType: 'image/png', data: 'aGVsbG8=' }],
    })
    expect(new URL(request.url).pathname).toBe('/v1/chat/completions')
    expect(request.body).toContain('data:image/png;base64,aGVsbG8=')
  })
})
