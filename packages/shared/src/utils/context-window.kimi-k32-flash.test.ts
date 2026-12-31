import { describe, expect, it } from 'bun:test'
import { inferContextWindow, isKimiK32FlashModel, supports1MContext } from './context-window'

describe('Kimi K3.2 Flash 上下文窗口', () => {
  it('精确识别为 1M 上下文', () => {
    expect(supports1MContext('kimi-k3.2-flash')).toBe(true)
    expect(inferContextWindow('kimi-k3.2-flash')).toBe(1_000_000)
  })

  it('旧 Kimi K3 仍是 1M', () => {
    expect(supports1MContext('kimi-k3')).toBe(true)
    expect(supports1MContext('k3')).toBe(true)
  })

  it('精确 ID 判定不误伤未来 ID', () => {
    expect(isKimiK32FlashModel('kimi-k3.2-flash')).toBe(true)
    expect(isKimiK32FlashModel(' KIMI-K3.2-FLASH ')).toBe(true)
    expect(isKimiK32FlashModel('kimi-k3.2')).toBe(false)
    expect(isKimiK32FlashModel('kimi-k3.2-flash-pro')).toBe(false)
    expect(isKimiK32FlashModel(undefined)).toBe(false)
    // 中间带点的邻近 ID 不应被子串规则抬到 1M
    expect(supports1MContext('kimi-k3.20-flash')).toBe(false)
  })
})
