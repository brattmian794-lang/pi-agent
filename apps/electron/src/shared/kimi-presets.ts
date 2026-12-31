/**
 * Kimi API 预设模型（主进程与设置表单共用，避免新建渠道与后端预设漂移）。
 */

import type { ChannelModel } from '@proma/shared'

export const KIMI_K32_FLASH_PRESET_ID = 'kimi-k3.2-flash'

export const KIMI_API_PRESET_MODELS: readonly ChannelModel[] = [
  { id: 'kimi-k3', name: 'Kimi K3', enabled: true },
  { id: KIMI_K32_FLASH_PRESET_ID, name: 'Kimi K3.2 Flash', enabled: true },
  { id: 'kimi-k2.6', name: 'Kimi K2.6', enabled: true },
]

export function createKimiApiPresetModels(): ChannelModel[] {
  return KIMI_API_PRESET_MODELS.map((model) => ({ ...model }))
}

/**
 * 解析 Kimi 连接测试使用的模型。
 *
 * 未配置模型列表时回落到 K3.2 Flash（OpenAI Chat Completions），
 * 不再只打到 `kimi-k3` 的 Anthropic Messages 端点。
 */
export function resolveKimiApiTestModelId(modelId?: string, models?: ChannelModel[]): string {
  const explicitModelId = modelId?.trim()
  if (explicitModelId) return explicitModelId
  const configured = models?.find((model) => model.enabled)?.id ?? models?.[0]?.id
  return configured ?? KIMI_K32_FLASH_PRESET_ID
}
