/**
 * AskUserBanner 等待状态 / 刷新恢复 / 超时后续答的 BDD 测试
 *
 * 组件用服务端渲染（不挂载 effect），因此等待计时必须在纯函数与原子合并层完成，
 * 这样「刷新后已等待多久」「是否重复插入」都可以直接断言。
 */

import { describe, expect, test } from 'bun:test'
import { createStore, Provider } from 'jotai'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AskUserQuestion, AskUserRequest, AskUserTerminalState } from '@proma/shared'
import {
  allPendingAskUserRequestsAtom,
  askUserWaitingEntriesAtom,
  mergeAskUserWaitingEntries,
  mergeRetainedAskUserRequests,
  retainedAskUserRequestsAtom,
  toRetainedAskUserRequest,
  type AskUserWaitingEntry,
} from '@/atoms/agent-atoms'
import {
  AskUserBanner,
  describeAskUserWaiting,
  describeRetainedAskUser,
  formatAskUserWait,
} from './AskUserBanner'

const SESSION_ID = 'session-ask-user'

const QUESTIONS: AskUserQuestion[] = [
  {
    question: '你希望我先修哪个 issue？',
    header: '范围',
    options: [{ label: '#42 等待状态' }, { label: '#44 时间戳' }],
  },
]

/** 构造等待中的请求（含主进程下发的等待上限） */
function makeRequest(overrides: Partial<AskUserRequest> = {}): AskUserRequest {
  return {
    requestId: 'req-1',
    sessionId: SESSION_ID,
    questions: QUESTIONS,
    toolInput: { questions: QUESTIONS },
    timeoutMs: 15 * 60_000,
    ...overrides,
  }
}

/** 构造已保留（终态）的提问 */
function makeRetained(overrides: Partial<AskUserTerminalState> = {}): AskUserTerminalState {
  return {
    requestId: 'req-1',
    sessionId: SESSION_ID,
    outcome: 'timeout',
    message: '等待用户回答超时',
    waitedMs: 15 * 60_000,
    timeoutMs: 15 * 60_000,
    questions: QUESTIONS,
    toolInput: { questions: QUESTIONS },
    ...overrides,
  }
}

/** 服务端渲染横幅，断言真实输出文案（不挂载 effect） */
function renderBanner(options: {
  requests?: readonly AskUserRequest[]
  waitingEntries?: Map<string, AskUserWaitingEntry>
  retained?: readonly AskUserTerminalState[]
}): string {
  const store = createStore()
  if (options.requests && options.requests.length > 0) {
    store.set(allPendingAskUserRequestsAtom, new Map([[SESSION_ID, options.requests]]))
  }
  if (options.waitingEntries) {
    store.set(askUserWaitingEntriesAtom, options.waitingEntries)
  }
  if (options.retained && options.retained.length > 0) {
    store.set(retainedAskUserRequestsAtom, new Map([[SESSION_ID, options.retained]]))
  }
  return renderToStaticMarkup(
    <Provider store={store}>
      <AskUserBanner sessionId={SESSION_ID} />
    </Provider>,
  )
}

describe('formatAskUserWait', () => {
  test('不足一分钟时只显示秒', () => {
    expect(formatAskUserWait(0)).toBe('0 秒')
    expect(formatAskUserWait(45_400)).toBe('45 秒')
  })

  test('超过一分钟时显示分与秒', () => {
    expect(formatAskUserWait(90_000)).toBe('1 分 30 秒')
    expect(formatAskUserWait(15 * 60_000)).toBe('15 分 0 秒')
  })

  test('负数按 0 处理，不显示倒退的计时', () => {
    expect(formatAskUserWait(-5_000)).toBe('0 秒')
  })
})

describe('describeAskUserWaiting', () => {
  test('同时给出已等待与剩余', () => {
    expect(describeAskUserWaiting(60_000, 15 * 60_000)).toBe('已等待 1 分 0 秒 · 剩余 14 分 0 秒')
  })

  test('没有等待上限时只给已等待，不编造剩余', () => {
    expect(describeAskUserWaiting(60_000, undefined)).toBe('已等待 1 分 0 秒')
  })

  test('已超过上限时剩余归零而不是负数', () => {
    expect(describeAskUserWaiting(16 * 60_000, 15 * 60_000)).toBe('已等待 16 分 0 秒 · 剩余 0 秒')
  })
})

describe('等待状态与保留状态的文案区分', () => {
  test('四种非回答终态标签互不相同', () => {
    const labels = (['timeout', 'cancelled', 'interrupted', 'session_closed'] as const).map(
      (outcome) => describeRetainedAskUser(makeRetained({ outcome })),
    )
    expect(new Set(labels).size).toBe(4)
    expect(labels[0]).toContain('等待超时')
    expect(labels[1]).toContain('用户主动取消')
    expect(labels[2]).toContain('运行时中断')
    expect(labels[3]).toContain('会话结束')
  })

  test('保留态文案说明可以继续回答，不与等待混淆', () => {
    expect(describeRetainedAskUser(makeRetained())).toBe(
      '等待超时（已等待 15 分 0 秒）· 填写后可继续回答',
    )
  })
})

describe('mergeAskUserWaitingEntries（刷新恢复去重）', () => {
  const resolved = new Set<string>()

  test('首次入队时按主进程 waitedMs 反推等待起点', () => {
    const request = makeRequest()
    const now = 1_000_000
    const merged = mergeAskUserWaitingEntries(
      new Map(),
      [request],
      [{ ...makeWaitingState(), requestId: request.requestId, waitedMs: 120_000 }],
      resolved,
      now,
    )
    const entry = merged.get(request.requestId)
    expect(entry?.startedAt).toBe(now - 120_000)
    expect(entry?.state.waitedMs).toBe(120_000)
  })

  test('已有计时不会被快照重置（不重复插入、时长不跳变）', () => {
    const request = makeRequest()
    const existing = new Map([[request.requestId, { state: makeWaitingState(), startedAt: 1 }]])
    const merged = mergeAskUserWaitingEntries(existing, [request], undefined, resolved, 999_999)
    expect(merged).toBe(existing)
  })

  test('已 resolved 的请求不会被迟到快照复活', () => {
    const request = makeRequest()
    const merged = mergeAskUserWaitingEntries(
      new Map(),
      [request],
      undefined,
      new Set([request.requestId]),
      1_000,
    )
    expect(merged.size).toBe(0)
  })

  test('缺少等待快照时以当前时刻为起点，并回退请求自带的上限', () => {
    const request = makeRequest()
    const merged = mergeAskUserWaitingEntries(new Map(), [request], undefined, resolved, 500_000)
    const entry = merged.get(request.requestId)
    expect(entry?.startedAt).toBe(500_000)
    expect(entry?.state.timeoutMs).toBe(15 * 60_000)
    expect(entry?.state.waitedMs).toBe(0)
  })
})

describe('mergeRetainedAskUserRequests', () => {
  test('已回答的提问不进「继续回答」列表', () => {
    const merged = mergeRetainedAskUserRequests([
      makeRetained({ requestId: 'a', outcome: 'timeout' }),
      makeRetained({ requestId: 'b', outcome: 'answered' }),
    ])
    expect(merged.get(SESSION_ID)?.map((state) => state.requestId)).toEqual(['a'])
  })

  test('同一会话的多个终态按到达顺序保留，便于逐个继续回答', () => {
    const merged = mergeRetainedAskUserRequests([
      makeRetained({ requestId: 'a', outcome: 'timeout' }),
      makeRetained({ requestId: 'b', outcome: 'interrupted' }),
    ])
    expect(merged.get(SESSION_ID)?.map((state) => state.outcome)).toEqual(['timeout', 'interrupted'])
  })
})

describe('toRetainedAskUserRequest', () => {
  test('保留原问题、选项、上下文与等待上限', () => {
    const state = makeRetained({ outcome: 'interrupted' })
    const request = toRetainedAskUserRequest(state)
    expect(request.requestId).toBe(state.requestId)
    expect(request.questions).toEqual(QUESTIONS)
    expect(request.toolInput).toEqual(state.toolInput)
    expect(request.timeoutMs).toBe(state.timeoutMs)
  })
})

describe('AskUserBanner 渲染', () => {
  test('等待期间显示「正在等待用户回答」与已等待/剩余，不再只显示静态提示', () => {
    const request = makeRequest()
    const html = renderBanner({
      requests: [request],
      waitingEntries: new Map([
        [request.requestId, { state: makeWaitingState({ waitedMs: 60_000 }), startedAt: Date.now() - 60_000 }],
      ]),
    })
    expect(html).toContain('正在等待用户回答')
    expect(html).toContain('已等待')
    expect(html).toContain('剩余')
    expect(html).not.toContain('pi-agent Agent 需要你的输入')
    expect(html).toContain('确认')
  })

  test('没有等待快照时仍显示「正在等待用户回答」，只是不显示剩余', () => {
    const html = renderBanner({ requests: [makeRequest()] })
    expect(html).toContain('正在等待用户回答')
    expect(html).not.toContain('剩余')
  })

  test('已保留的超时提问显示终态与「继续回答」入口', () => {
    const html = renderBanner({ retained: [makeRetained({ outcome: 'timeout' })] })
    expect(html).toContain('已保留的问题，可以继续回答')
    expect(html).toContain('等待超时')
    expect(html).toContain('继续回答')
    expect(html).not.toContain('正在等待用户回答')
    // 保留态背后没有运行中的 Agent，关闭动作不应宣传成「终止 Agent」
    expect(html).not.toContain('关闭并终止 Agent')
  })

  test('同时存在等待中与保留提问时，优先展示仍在等待的那一条', () => {
    const html = renderBanner({
      requests: [makeRequest({ requestId: 'pending' })],
      retained: [makeRetained({ requestId: 'retained' })],
    })
    expect(html).toContain('正在等待用户回答')
    expect(html).not.toContain('继续回答')
  })
})

/** 等待快照夹具：默认刚好开始等待 */
function makeWaitingState(overrides: Partial<import('@proma/shared').AskUserWaitingState> = {}): import('@proma/shared').AskUserWaitingState {
  return {
    requestId: 'req-1',
    sessionId: SESSION_ID,
    message: '正在等待用户回答',
    waitedMs: 0,
    remainingMs: 15 * 60_000,
    timeoutMs: 15 * 60_000,
    questions: QUESTIONS,
    ...overrides,
  }
}
