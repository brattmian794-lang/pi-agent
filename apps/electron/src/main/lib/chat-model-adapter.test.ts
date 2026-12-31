/**
 * Chat 模式按模型选择适配器的服务接线测试。
 *
 * 直接验证 chat-service 使用的 resolveChatStreamAdapter，覆盖普通请求与工具续接请求。
 */
import { describe, expect, test } from 'bun:test'
import type { StreamRequestInput } from '@proma/core'
import { resolveChatStreamAdapter } from './chat-model-adapter'

function buildInput(modelId: string): StreamRequestInput {
  return {
    baseUrl: 'https://api.moonshot.cn/anthropic',
    apiKey: 'test-key',
    modelId,
    history: [],
    userMessage: '帮我查一下',
    readImageAttachments: () => [],
  }
}

describe('Chat 普通对话与工具续接的协议路由', () => {
  test('Given kimi-api + kimi-k3.2-flash When 首轮与工具续接 Then 均打到 /v1/chat/completions', () => {
    const adapter = resolveChatStreamAdapter('kimi-api', 'kimi-k3.2-flash')

    const first = adapter.buildStreamRequest(buildInput('kimi-k3.2-flash'))
    expect(new URL(first.url).pathname).toBe('/v1/chat/completions')

    const continuationInput = buildInput('kimi-k3.2-flash')
    continuationInput.continuationMessages = [
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call_1', name: 'search', arguments: { q: 'moonshot' } }],
      },
      {
        role: 'tool',
        results: [{ toolCallId: 'call_1', content: 'ok' }],
      },
    ]
    const continued = adapter.buildStreamRequest(continuationInput)
    const body = JSON.parse(continued.body) as {
      messages: Array<{ role: string; reasoning_content?: string }>
      max_tokens?: number
    }
    expect(new URL(continued.url).pathname).toBe('/v1/chat/completions')
    expect(body.messages.find((m) => m.role === 'assistant')?.reasoning_content).toBe('')
    expect(body.max_tokens).toBeUndefined()
  })

  test('Given kimi-api + kimi-k3 When 构建请求 Then 仍走 Anthropic /v1/messages', () => {
    const adapter = resolveChatStreamAdapter('kimi-api', 'kimi-k3')
    const request = adapter.buildStreamRequest(buildInput('kimi-k3'))
    expect(new URL(request.url).pathname).toBe('/anthropic/v1/messages')
    const body = JSON.parse(request.body) as Record<string, unknown>
    expect(body.max_tokens).toBeDefined()
  })
})
