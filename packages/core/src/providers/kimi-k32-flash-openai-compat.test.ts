/**
 * Kimi K3.2 Flash 的 OpenAI 兼容适配测试
 *
 * 覆盖：kimi-api 渠道地址还原、按模型选适配器、标题请求字段名、
 * 续接 assistant 消息原样回传 reasoning_content。
 */

import { describe, expect, it } from 'bun:test'
import {
  AnthropicAdapter,
  OpenAIAdapter,
  getAdapterForModel,
  resolveOpenAIChatCompletionsUrl,
} from './index.ts'
import type { StreamRequestInput, TitleRequestInput } from './types.ts'

function buildStreamInput(modelId: string): StreamRequestInput {
  return {
    baseUrl: 'https://api.moonshot.cn/anthropic',
    apiKey: 'test-key',
    modelId,
    history: [],
    userMessage: '你好',
    readImageAttachments: () => [],
  }
}

function buildTitleInput(modelId: string): TitleRequestInput {
  return {
    baseUrl: 'https://api.moonshot.cn/anthropic',
    apiKey: 'test-key',
    modelId,
    prompt: '生成标题',
  }
}

interface RequestBodyShape {
  messages?: Array<Record<string, unknown>>
  max_tokens?: number
  max_completion_tokens?: number
}

function parseBody(body: string): RequestBodyShape {
  return JSON.parse(body) as RequestBodyShape
}

describe('resolveOpenAIChatCompletionsUrl（kimi-api 地址还原）', () => {
  it('Anthropic 协议根还原为 OpenAI 兼容端点', () => {
    expect(resolveOpenAIChatCompletionsUrl('https://api.moonshot.cn/anthropic', 'kimi-api'))
      .toBe('https://api.moonshot.cn/v1/chat/completions')
  })

  it('带版本后缀的 Anthropic 协议根同样还原', () => {
    expect(resolveOpenAIChatCompletionsUrl('https://api.moonshot.cn/anthropic/v1', 'kimi-api'))
      .toBe('https://api.moonshot.cn/v1/chat/completions')
  })

  it('已经是 /v1 的地址只补 /chat/completions', () => {
    expect(resolveOpenAIChatCompletionsUrl('https://api.moonshot.cn/v1', 'kimi-api'))
      .toBe('https://api.moonshot.cn/v1/chat/completions')
  })

  it('大小写混写的 Anthropic 协议根同样还原', () => {
    expect(resolveOpenAIChatCompletionsUrl('https://api.moonshot.cn/ANTHROPIC', 'kimi-api'))
      .toBe('https://api.moonshot.cn/v1/chat/completions')
    expect(resolveOpenAIChatCompletionsUrl('https://api.moonshot.cn/Anthropic/V1', 'kimi-api'))
      .toBe('https://api.moonshot.cn/v1/chat/completions')
  })

  it('带 query 的协议根不会把 query 拼进路径中间', () => {
    const url = new URL(resolveOpenAIChatCompletionsUrl('https://api.moonshot.cn/anthropic?x=1', 'kimi-api'))
    expect(url.pathname).toBe('/v1/chat/completions')
    expect(url.search).toBe('')
  })

  it('非默认 /anthropic/v2 不被强行改写成 /v1', () => {
    expect(resolveOpenAIChatCompletionsUrl('https://api.moonshot.cn/anthropic/v2', 'kimi-api'))
      .toBe('https://api.moonshot.cn/anthropic/v2/chat/completions')
  })

  it('根域名自动补齐官方 /v1 前缀，已是完整端点则原样返回', () => {
    expect(resolveOpenAIChatCompletionsUrl('https://api.moonshot.cn', 'kimi-api'))
      .toBe('https://api.moonshot.cn/v1/chat/completions')
    expect(resolveOpenAIChatCompletionsUrl('https://api.moonshot.cn/v1/chat/completions', 'kimi-api'))
      .toBe('https://api.moonshot.cn/v1/chat/completions')
  })

  it('回归：其它 provider 行为不变', () => {
    expect(resolveOpenAIChatCompletionsUrl('https://api.example.com/v1', 'openai'))
      .toBe('https://api.example.com/v1/chat/completions')
  })
})

describe('getAdapterForModel（按模型选适配器）', () => {
  it('kimi-api + kimi-k3.2-flash 走 OpenAIAdapter 且 providerType 为 kimi-api', () => {
    const adapter = getAdapterForModel('kimi-api', 'kimi-k3.2-flash')
    expect(adapter).toBeInstanceOf(OpenAIAdapter)
    expect(adapter.providerType).toBe('kimi-api')
  })

  it('kimi-api + 其它 Kimi 模型仍是 AnthropicAdapter', () => {
    expect(getAdapterForModel('kimi-api', 'kimi-k3')).toBeInstanceOf(AnthropicAdapter)
  })

  it('不误伤其它 provider', () => {
    const adapter = getAdapterForModel('openai', 'kimi-k3.2-flash')
    expect(adapter).toBeInstanceOf(OpenAIAdapter)
    expect(adapter.providerType).toBe('openai')
  })
})

describe('buildTitleRequest（输出上限字段）', () => {
  it('kimi-k3.2-flash 使用 max_completion_tokens', () => {
    const adapter = new OpenAIAdapter('kimi-api')
    const body = parseBody(adapter.buildTitleRequest(buildTitleInput('kimi-k3.2-flash')).body)
    expect(body.max_completion_tokens).toBe(512)
    expect(body).not.toHaveProperty('max_tokens')
  })

  it('其它模型保持 max_tokens', () => {
    const adapter = new OpenAIAdapter('kimi-api')
    const body = parseBody(adapter.buildTitleRequest(buildTitleInput('kimi-k3')).body)
    expect(body.max_tokens).toBe(512)
    expect(body).not.toHaveProperty('max_completion_tokens')
  })
})

describe('buildStreamRequest（续接消息原样回传）', () => {
  it('带 reasoning 的 assistant 续接消息回传 reasoning_content 与 tool_calls', () => {
    const adapter = new OpenAIAdapter('kimi-api')
    const input = buildStreamInput('kimi-k3.2-flash')
    input.continuationMessages = [
      {
        role: 'assistant',
        content: '调用工具',
        reasoning: '先想一下',
        toolCalls: [{ id: 'call_1', name: 'search', arguments: { q: 'kimi' } }],
      },
    ]

    const body = parseBody(adapter.buildStreamRequest(input).body)
    const assistant = body.messages?.find((m) => m.role === 'assistant')
    expect(assistant?.reasoning_content).toBe('先想一下')
    expect(assistant?.tool_calls).toEqual([
      {
        id: 'call_1',
        type: 'function',
        function: { name: 'search', arguments: JSON.stringify({ q: 'kimi' }) },
      },
    ])
  })

  it('K3.2 Flash 缺少 reasoning 时仍回传 reasoning_content 空串，空白串原样保留', () => {
    const adapter = new OpenAIAdapter('kimi-api')
    for (const reasoning of [undefined, '', '   ']) {
      const input = buildStreamInput('kimi-k3.2-flash')
      input.continuationMessages = [
        {
          role: 'assistant',
          content: '调用工具',
          ...(reasoning !== undefined ? { reasoning } : {}),
          toolCalls: [{ id: 'call_1', name: 'search', arguments: {} }],
        },
      ]

      const body = parseBody(adapter.buildStreamRequest(input).body)
      const assistant = body.messages?.find((m) => m.role === 'assistant')
      expect(assistant).toBeDefined()
      expect(assistant?.reasoning_content).toBe(reasoning ?? '')
    }
  })

  it('非 Flash 模型缺少 reasoning 时不额外添加 reasoning_content 键', () => {
    const adapter = new OpenAIAdapter('openai')
    const input = buildStreamInput('gpt-test')
    input.continuationMessages = [
      {
        role: 'assistant',
        content: '调用工具',
        toolCalls: [{ id: 'call_1', name: 'search', arguments: {} }],
      },
    ]

    const body = parseBody(adapter.buildStreamRequest(input).body)
    const assistant = body.messages?.find((m) => m.role === 'assistant')
    expect(assistant).toBeDefined()
    expect(assistant).not.toHaveProperty('reasoning_content')
  })
})
