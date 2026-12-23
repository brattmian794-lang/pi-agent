import type { LarkChannelOptions } from '@larksuiteoapi/node-sdk'

/** 握手超时：与 LarkChannel 外层的 15s 等待对齐，让卡死的握手由 SDK 主动终止并重试。 */
export const FEISHU_WS_HANDSHAKE_TIMEOUT_MS = 15_000
/** 心跳宽限：发出 ping 后超过该秒数仍无任何入站帧，就判定为半开连接并触发重连。 */
export const FEISHU_WS_PING_TIMEOUT_SEC = 30
/** 长连接断开后等待 SDK 自行恢复的上限，超时后落 error 交回 bridge-registry 重建。 */
export const FEISHU_RECONNECT_GRACE_MS = 3 * 60_000

export const FEISHU_WS_CLIENT_OPTIONS = {
  handshakeTimeoutMs: FEISHU_WS_HANDSHAKE_TIMEOUT_MS,
  wsConfig: { pingTimeout: FEISHU_WS_PING_TIMEOUT_SEC },
} satisfies Pick<LarkChannelOptions, 'handshakeTimeoutMs' | 'wsConfig'>

interface ClosableLarkChannel {
  disconnect(): Promise<void>
  rawWsClient?: { close(params?: { force?: boolean }): void }
}

/**
 * 关闭飞书长连接。SDK 的 disconnect() 在首次握手未成功时直接返回，
 * 但内部 WSClient 仍可能按服务端间隔无限重连，所以还要显式关闭底层实例。
 */
export function closeLarkChannel(channel: ClosableLarkChannel | null | undefined): void {
  if (!channel) return
  try {
    void channel.disconnect().catch(() => { /* 关闭旧连接失败不应阻断重建 */ })
  } catch {
    // 同上：关闭是尽力而为
  }
  try {
    channel.rawWsClient?.close({ force: true })
  } catch {
    // 同上：关闭是尽力而为
  }
}
