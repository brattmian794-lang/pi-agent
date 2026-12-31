/**
 * Kimi 新建渠道预设、连接测试与端点预览的一致性测试。
 */
import { describe, expect, test } from 'bun:test'
import {
  KIMI_API_PRESET_MODELS,
  KIMI_K32_FLASH_PRESET_ID,
  createKimiApiPresetModels,
  resolveKimiApiTestModelId,
} from '../../shared/kimi-presets'
import { buildKimiConnectionTestRequest } from './channel-test-kimi'
import {
  PROVIDER_TEST_MODEL_PRESETS,
  buildPreviewUrl,
  resolveDirectTestModelId,
} from '../../renderer/components/settings/ChannelForm'

const DEFAULT_KIMI_BASE_URL = 'https://api.moonshot.cn/anthropic'

describe('Kimi 新建渠道表单与后端预设对齐', () => {
  test('Given 空模型切换到 kimi-api When 生成预设 Then 含已启用的 kimi-k3.2-flash 且与后端预设同源', () => {
    const created = createKimiApiPresetModels()
    expect(created).toEqual([...KIMI_API_PRESET_MODELS])
    expect(created.find((m) => m.id === KIMI_K32_FLASH_PRESET_ID)).toEqual({
      id: 'kimi-k3.2-flash',
      name: 'Kimi K3.2 Flash',
      enabled: true,
    })
    expect(PROVIDER_TEST_MODEL_PRESETS['kimi-api']).toEqual(KIMI_API_PRESET_MODELS.map((m) => m.id))
  })

  test('Given 空模型列表 When 选择测试模型 Then 回落到 kimi-k3.2-flash 而不是只打 kimi-k3', () => {
    expect(resolveKimiApiTestModelId(undefined, [])).toBe('kimi-k3.2-flash')
    expect(resolveDirectTestModelId('kimi-api', [])).toBe('kimi-k3.2-flash')
  })

  test('Given 已有启用模型 When 选择测试模型 Then 优先使用已启用模型与显式指定模型', () => {
    expect(resolveKimiApiTestModelId(undefined, [{ id: 'kimi-k3', name: 'K3', enabled: true }])).toBe('kimi-k3')
    expect(resolveKimiApiTestModelId('  kimi-k3.2-flash  ', [])).toBe('kimi-k3.2-flash')
  })
})

describe('Kimi 连接测试请求构建', () => {
  test('K3.2 Flash 走 /v1/chat/completions、Bearer 与 max_completion_tokens=8（探测预算）', () => {
    const request = buildKimiConnectionTestRequest(DEFAULT_KIMI_BASE_URL, 'sk-test', 'kimi-k3.2-flash')
    const body = JSON.parse(String(request.init.body)) as Record<string, unknown>

    expect(new URL(request.url).pathname).toBe('/v1/chat/completions')
    expect(request.init.headers).toEqual({
      'content-type': 'application/json',
      Authorization: 'Bearer sk-test',
    })
    expect(body.max_completion_tokens).toBe(8)
    expect(body).not.toHaveProperty('max_tokens')
  })

  test('kimi-k3 仍走 /anthropic/v1/messages、x-api-key 与 max_tokens=8', () => {
    const request = buildKimiConnectionTestRequest(DEFAULT_KIMI_BASE_URL, 'sk-test', 'kimi-k3')
    const body = JSON.parse(String(request.init.body)) as Record<string, unknown>
    const headers = request.init.headers as Record<string, string>

    expect(new URL(request.url).pathname).toBe('/anthropic/v1/messages')
    expect(headers['x-api-key']).toBe('sk-test')
    expect(body.max_tokens).toBe(8)
    expect(body).not.toHaveProperty('max_completion_tokens')
  })
})

describe('Kimi 端点预览与真实请求一致', () => {
  test('选中或测试目标为 K3.2 Flash 时预览 Chat Completions 端点', () => {
    expect(buildPreviewUrl(DEFAULT_KIMI_BASE_URL, 'kimi-api', 'kimi-k3.2-flash'))
      .toBe('https://api.moonshot.cn/v1/chat/completions')
    expect(buildPreviewUrl(DEFAULT_KIMI_BASE_URL, 'kimi-api', 'kimi-k3'))
      .toBe('https://api.moonshot.cn/anthropic/v1/messages')
  })
})
