import { describe, expect, it } from 'bun:test'
import {
  resolveReasoningCapability,
  resolveReasoningProfile,
  normalizeReasoningCapabilityLevel,
} from './reasoning-profile'

describe('Kimi K3.2 Flash reasoning profile', () => {
  it('命中专属 profile（openai-completions）', () => {
    const profile = resolveReasoningProfile({ modelId: 'kimi-k3.2-flash', transport: 'openai-completions' })
    expect(profile?.id).toBe('kimi-k3.2-flash')
  })

  it('未声明 anthropic-messages 编码时不误命中', () => {
    expect(resolveReasoningProfile({ modelId: 'kimi-k3.2-flash', transport: 'anthropic-messages' })).toBeUndefined()
  })

  it('不误伤 kimi-k3 / k3 / k3-256k', () => {
    for (const modelId of ['kimi-k3', 'k3', 'k3-256k']) {
      const profile = resolveReasoningProfile({ modelId, transport: 'openai-completions' })
      expect(profile?.id).toBe('kimi-k3')
    }
  })

  it('不暴露 off，且档位为官方五档', () => {
    const profile = resolveReasoningProfile({ modelId: 'kimi-k3.2-flash', transport: 'openai-completions' })
    expect(profile?.levels).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(profile?.levels).not.toContain('off')
    expect(profile?.defaultLevel).toBe('high')
  })

  it('产品档位映射到官方五档', () => {
    const profile = resolveReasoningProfile({ modelId: 'kimi-k3.2-flash', transport: 'openai-completions' })
    const effortMap = profile?.encodings['openai-completions']?.effortMap
    expect(effortMap?.minimal).toBe('low')
    expect(effortMap?.low).toBe('low')
    expect(effortMap?.medium).toBe('medium')
    expect(effortMap?.high).toBe('high')
    expect(effortMap?.xhigh).toBe('xhigh')
    expect(effortMap?.max).toBe('max')
    expect(effortMap?.off).toBeNull()
  })

  it('历史 off 设置归一到最低档而不是关闭思考', () => {
    const profile = resolveReasoningProfile({ modelId: 'kimi-k3.2-flash', transport: 'openai-completions' })
    expect(profile?.normalize('off')).toBe('low')
    expect(profile?.normalize(undefined)).toBe('high')
  })

  it('capability 取 profile 档位，off 请求被抬到 high', () => {
    const profile = resolveReasoningProfile({ modelId: 'kimi-k3.2-flash', transport: 'openai-completions' })
    const capability = resolveReasoningCapability({ profile })
    expect(capability?.source).toBe('profile')
    expect(normalizeReasoningCapabilityLevel(capability, 'off')).toBe('high')
    expect(normalizeReasoningCapabilityLevel(capability, 'medium')).toBe('medium')
  })
})
