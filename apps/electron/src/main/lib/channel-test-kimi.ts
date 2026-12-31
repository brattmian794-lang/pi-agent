/**
 * Kimi API 连接测试请求构建（纯函数，便于离线测试端点、认证与 token 字段）。
 */

import {
  resolveAnthropicMessagesUrl,
  resolveOpenAIChatCompletionsUrl,
} from '@proma/core'
import { isKimiK32FlashModel } from '@proma/shared'

export interface KimiConnectionTestRequest {
  url: string
  init: RequestInit
}

export function buildKimiConnectionTestRequest(
  baseUrl: string,
  apiKey: string,
  modelId: string,
): KimiConnectionTestRequest {
  // K3.2 Flash 只支持 OpenAI 兼容 Chat Completions，且不接受 max_tokens 与采样参数。
  // 8 tokens 是连接探测预算，不是模型的输出上限默认值。
  if (isKimiK32FlashModel(modelId)) {
    return {
      url: resolveOpenAIChatCompletionsUrl(baseUrl, 'kimi-api'),
      init: {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: modelId,
          max_completion_tokens: 8,
          messages: [{ role: 'user', content: 'ping' }],
        }),
      },
    }
  }

  return {
    url: resolveAnthropicMessagesUrl(baseUrl, 'kimi-api'),
    init: {
      method: 'POST',
      headers: {
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        'x-api-key': apiKey,
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: modelId,
        max_tokens: 8,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    },
  }
}
