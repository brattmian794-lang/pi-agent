import { describe, expect, it } from 'bun:test'
import { resolvePiImageInputCapability, resolvePiVisionRelayRoute, supportsPiNativeImageInput } from './pi-model-registry'

describe('Kimi K3.2 Flash 视觉能力声明', () => {
  it('Given 官方声明支持图片输入的 K3.2 Flash When 判断原生视觉能力 Then 视为已确认支持', () => {
    expect(supportsPiNativeImageInput('kimi-k3.2-flash')).toBe(true)
    expect(supportsPiNativeImageInput('  KIMI-K3.2-Flash  ')).toBe(true)
  })

  it('Given 名称相近的其他 Kimi 模型 When 判断原生视觉能力 Then 不误判为已确认支持', () => {
    expect(supportsPiNativeImageInput('kimi-k3.2-flash-preview')).toBe(false)
    expect(supportsPiNativeImageInput('kimi-k3.1-pro')).toBe(false)
    expect(supportsPiNativeImageInput(undefined)).toBe(false)
  })

  it('Given Kimi API 渠道上的 K3.2 Flash When 解析视觉中继路由 Then 返回同协议路由', async () => {
    expect(await resolvePiVisionRelayRoute('kimi-api', 'kimi-k3.2-flash')).toEqual({ adapterProvider: 'kimi-api' })
  })

  it('Given Kimi API 渠道上的 K3.2 Flash When 解析图片输入能力 Then 返回 supported', async () => {
    expect(await resolvePiImageInputCapability('kimi-api', 'kimi-k3.2-flash')).toBe('supported')
  })

  it('Given 订阅登录渠道 When 解析视觉中继路由 Then 仍拒绝', async () => {
    expect(await resolvePiVisionRelayRoute('opencode-go-openai', 'kimi-k3.2-flash')).toBeUndefined()
  })
})
