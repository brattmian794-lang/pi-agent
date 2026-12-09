/**
 * DiffChangesList 的 Git 扫描进度（issue #45）BDD 测试
 *
 * 组件依赖 DOM 与 effect，本仓库的渲染测试只用 renderToStaticMarkup（不跑 effect），
 * 因此这里验证进度归约与订阅的纯逻辑：文案口径、会话隔离、阶段只能前进、卸载退订。
 */

import { describe, expect, test } from 'bun:test'
import type { GitScanProgress, GitScanProgressEvent } from '@proma/shared'
import {
  formatGitScanProgress,
  INITIAL_GIT_SCAN_PROGRESS_STATE,
  reduceGitScanProgress,
  subscribeGitScanProgress,
} from './DiffChangesList'

const scanProgress: GitScanProgress = {
  phase: 'scan',
  changedFiles: 128,
  untrackedFiles: 3_000,
  durationMs: 2_540,
}

const untrackedProgress: GitScanProgress = {
  phase: 'untracked',
  changedFiles: 128,
  untrackedFiles: 3_000,
  processedUntrackedFiles: 1_500,
}

function event(sessionId: string, progress: GitScanProgress): GitScanProgressEvent {
  return { sessionId, progress }
}

describe('formatGitScanProgress', () => {
  test('scan 阶段显示已变更数、未追踪总数与解析耗时', () => {
    const text = formatGitScanProgress(scanProgress)
    expect(text).toContain('变更 128 个文件')
    expect(text).toContain('未追踪 3000 个')
    expect(text).toContain('解析耗时 2.5s')
  })

  test('untracked 阶段显示已处理/总数，而不是把人晾在「加载中…」', () => {
    const text = formatGitScanProgress(untrackedProgress)
    expect(text).toContain('正在统计未追踪文件')
    expect(text).toContain('1500/3000')
    expect(text).toContain('变更 128 个文件')
  })

  test('文案不含本机绝对 gitRoot', () => {
    const leaked: GitScanProgress = { ...scanProgress }
    // 事件类型本身没有 gitRoot 字段；即使上游误塞也绝不出现在文案里
    const text = formatGitScanProgress({ ...leaked, ...( { gitRoot: 'E:\\项目开发\\pi-agent' } as object) })
    expect(text).not.toContain('E:\\')
    expect(text).not.toContain('pi-agent')
  })

  test('毫秒级解析耗时按毫秒展示', () => {
    expect(formatGitScanProgress({ ...scanProgress, durationMs: 320 })).toContain('解析耗时 320ms')
  })
})

describe('reduceGitScanProgress', () => {
  test('其他会话的事件被完全忽略（引用不变，不触发重渲染）', () => {
    const next = reduceGitScanProgress(INITIAL_GIT_SCAN_PROGRESS_STATE, event('other-session', scanProgress), 'session-1')
    expect(next).toBe(INITIAL_GIT_SCAN_PROGRESS_STATE)
    expect(next.progress).toBeNull()
  })

  test('本会话的 scan 进度被接受', () => {
    const next = reduceGitScanProgress(INITIAL_GIT_SCAN_PROGRESS_STATE, event('session-1', scanProgress), 'session-1')
    expect(next.progress).toEqual(scanProgress)
    expect(next.sawUntracked).toBe(false)
  })

  test('阶段前进：scan → untracked 会更新已处理数', () => {
    const scanning = reduceGitScanProgress(INITIAL_GIT_SCAN_PROGRESS_STATE, event('session-1', scanProgress), 'session-1')
    const next = reduceGitScanProgress(scanning, event('session-1', untrackedProgress), 'session-1')
    expect(next.progress?.phase).toBe('untracked')
    expect(next.progress?.processedUntrackedFiles).toBe(1_500)
    expect(next.sawUntracked).toBe(true)
  })

  test('阶段倒退：见过 untracked 后到达的 scan 事件被丢弃（乱序/缓存命中不显示陈旧状态）', () => {
    const scanning = reduceGitScanProgress(INITIAL_GIT_SCAN_PROGRESS_STATE, event('session-1', scanProgress), 'session-1')
    const untracking = reduceGitScanProgress(scanning, event('session-1', untrackedProgress), 'session-1')
    const stale = reduceGitScanProgress(untracking, event('session-1', scanProgress), 'session-1')
    expect(stale).toBe(untracking)
    expect(stale.progress?.phase).toBe('untracked')
  })

  test('进度为空的事件被忽略', () => {
    const state = reduceGitScanProgress(INITIAL_GIT_SCAN_PROGRESS_STATE, event('session-1', scanProgress), 'session-1')
    const next = reduceGitScanProgress(state, { sessionId: 'session-1', progress: null as unknown as GitScanProgress }, 'session-1')
    expect(next).toBe(state)
  })
})

describe('subscribeGitScanProgress', () => {
  test('只把本会话的事件交给回调，并原样透出进度', () => {
    const received: GitScanProgress[] = []
    const listeners: Array<(e: GitScanProgressEvent) => void> = []
    const unsubscribe = subscribeGitScanProgress(
      'session-1',
      (progress) => received.push(progress),
      (listener) => {
        listeners.push(listener)
        return () => { listeners.length = 0 }
      },
    )

    listeners[0]?.(event('other-session', untrackedProgress))
    expect(received).toHaveLength(0)

    listeners[0]?.(event('session-1', scanProgress))
    expect(received).toEqual([scanProgress])

    unsubscribe()
    expect(listeners).toHaveLength(0)
  })

  test('返回的退订函数直接转发给桥接实现（组件卸载时停止接收）', () => {
    let unsubscribed = false
    const unsubscribe = subscribeGitScanProgress(
      'session-1',
      () => {},
      () => () => { unsubscribed = true },
    )
    unsubscribe()
    expect(unsubscribed).toBe(true)
  })
})
