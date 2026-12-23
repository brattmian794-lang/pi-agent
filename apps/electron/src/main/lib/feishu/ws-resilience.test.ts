import { describe, expect, test } from 'bun:test'
import {
  closeLarkChannel,
  FEISHU_RECONNECT_GRACE_MS,
  FEISHU_WS_CLIENT_OPTIONS,
  FEISHU_WS_HANDSHAKE_TIMEOUT_MS,
  FEISHU_WS_PING_TIMEOUT_SEC,
} from './ws-resilience'

describe('飞书长连接自愈配置', () => {
  test('Given SDK 默认不限制握手耗时也不检测半开连接 When 读取客户端选项 Then 启用握手超时与心跳宽限', () => {
    expect(FEISHU_WS_CLIENT_OPTIONS.handshakeTimeoutMs).toBe(FEISHU_WS_HANDSHAKE_TIMEOUT_MS)
    expect(FEISHU_WS_HANDSHAKE_TIMEOUT_MS).toBe(15_000)
    expect(FEISHU_WS_CLIENT_OPTIONS.wsConfig.pingTimeout).toBe(FEISHU_WS_PING_TIMEOUT_SEC)
    expect(FEISHU_WS_PING_TIMEOUT_SEC).toBe(30)
    expect(FEISHU_RECONNECT_GRACE_MS).toBe(180_000)
  })

  test('Given 已连接的 channel When 关闭 Then 断开 channel 并关闭底层 WSClient', () => {
    const calls: string[] = []
    const channel = {
      disconnect: async () => { calls.push('disconnect') },
      rawWsClient: { close: () => { calls.push('close') } },
    }
    closeLarkChannel(channel)
    expect(calls).toEqual(['disconnect', 'close'])
  })

  test('Given 首次握手未成功的 channel When 关闭 Then 即使 disconnect 是空操作也关闭底层 WSClient 以停止后台重连', async () => {
    let closeCount = 0
    const channel = {
      disconnect: async () => {},
      rawWsClient: { close: () => { closeCount += 1 } },
    }
    closeLarkChannel(channel)
    await Promise.resolve()
    expect(closeCount).toBe(1)
  })

  test('Given 关闭过程中 disconnect 拒绝、抛错或底层 close 抛错 When 关闭 Then 不向调用方抛出且仍尝试关闭底层实例', async () => {
    let closeCount = 0
    const rejecting = {
      disconnect: () => Promise.reject(new Error('断开失败')),
      rawWsClient: { close: () => { closeCount += 1 } },
    }
    expect(() => closeLarkChannel(rejecting)).not.toThrow()
    await Promise.resolve()
    expect(closeCount).toBe(1)

    const throwing = {
      disconnect: () => { throw new Error('断开异常') },
      rawWsClient: { close: () => { closeCount += 1 } },
    }
    expect(() => closeLarkChannel(throwing)).not.toThrow()
    expect(closeCount).toBe(2)

    const closeThrows = {
      disconnect: async () => {},
      rawWsClient: { close: () => { throw new Error('底层关闭异常') } },
    }
    expect(() => closeLarkChannel(closeThrows)).not.toThrow()
    expect(() => closeLarkChannel(null)).not.toThrow()
  })
})
