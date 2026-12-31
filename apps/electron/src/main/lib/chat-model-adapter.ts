/**
 * Chat 模式的模型适配器选择。
 *
 * Kimi K3.2 Flash 在 kimi-api 渠道下走 OpenAI Chat Completions，
 * 其余模型沿用渠道默认协议（kimi-api 为 Anthropic Messages）。
 */

import type { ProviderType } from '@proma/shared'
import { getAdapterForModel } from '@proma/core'
import type { ProviderAdapter } from '@proma/core'

export function resolveChatStreamAdapter(provider: ProviderType, modelId: string | undefined): ProviderAdapter {
  return getAdapterForModel(provider, modelId)
}
