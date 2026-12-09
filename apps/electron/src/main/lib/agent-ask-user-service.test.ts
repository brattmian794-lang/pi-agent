import { describe, expect, test } from 'bun:test'
import { ASK_USER_QUESTION_WAITING_MESSAGE } from '@proma/shared'
import type { AskUserRequest, AskUserTerminalState } from '@proma/shared'
import { AgentAskUserService, buildRetainedResumeMessage } from './agent-ask-user-service'

const QUESTION_INPUT: Record<string, unknown> = {
  questions: [
    {
      question: '需要我继续修改这段代码吗？',
      header: '确认',
      options: [{ label: '继续', description: '继续修改' }, { label: '停止' }],
      multiSelect: false,
    },
  ],
}

/** 构造一个等待时长足够短、便于测试的实例（显式 timeoutMs 不再被上下限夹取） */
function createService(options: { timeoutMs?: number; repeatCooldownMs?: number; now?: () => number } = {}) {
  return new AgentAskUserService({ timeoutMs: 20, ...options })
}

/** 收集发往渲染进程的请求与终态广播 */
function createHarness(service: AgentAskUserService) {
  const requests: AskUserRequest[] = []
  const terminals: AskUserTerminalState[] = []
  service.setTerminalObserver((state) => terminals.push(state))
  return {
    requests,
    terminals,
    sendToRenderer: (request: AskUserRequest) => requests.push(request),
  }
}

describe('AskUserQuestion 四种终态（#42）', () => {
  test('Given 用户回答了提问 When 等待结束 Then 终态为 answered 并注入 answers', async () => {
    const service = createService()
    const harness = createHarness(service)
    const signal = new AbortController().signal

    const promise = service.handleAskUserQuestion('session-1', QUESTION_INPUT, signal, harness.sendToRenderer)
    const request = harness.requests[0]!
    const waiting = service.getWaitingState(request.requestId)

    // 等待期间用户可见文案明确显示「正在等待用户回答」。
    expect(waiting?.message).toBe(ASK_USER_QUESTION_WAITING_MESSAGE)
    expect(waiting?.questions).toHaveLength(1)

    const sessionId = service.respondToAskUser(request.requestId, { '需要我继续修改这段代码吗？': '继续' })
    const result = await promise

    expect(sessionId).toBe('session-1')
    expect(result).toEqual({
      behavior: 'allow',
      updatedInput: { ...QUESTION_INPUT, answers: { '需要我继续修改这段代码吗？': '继续' } },
    })
    expect(harness.terminals).toHaveLength(1)
    expect(harness.terminals[0]!.outcome).toBe('answered')
    expect(service.getWaitingStates()).toHaveLength(0)
    // 已回答后不允许再次结算
    expect(service.respondToAskUser(request.requestId, {})).toBeNull()
  })

  test('Given 用户主动取消 When 等待结束 Then 终态为 cancelled 且区别于超时与中断', async () => {
    const service = createService()
    const harness = createHarness(service)

    const promise = service.handleAskUserQuestion(
      'session-1',
      QUESTION_INPUT,
      new AbortController().signal,
      harness.sendToRenderer,
    )
    const request = harness.requests[0]!

    expect(service.cancelAskUser(request.requestId)).toBe('session-1')
    const result = await promise

    expect(result.behavior).toBe('deny')
    expect(result.behavior === 'deny' && result.message).toContain('用户主动取消')
    expect(result.behavior === 'deny' && result.message).toContain('请勿立即重复提问')
    expect(harness.terminals[0]!.outcome).toBe('cancelled')
  })

  test('Given 用户始终没有回答 When 到达配置的等待时长 Then 超时并保留问题、选项与上下文', async () => {
    const service = createService({ timeoutMs: 20 })
    const harness = createHarness(service)

    const promise = service.handleAskUserQuestion(
      'session-1',
      QUESTION_INPUT,
      new AbortController().signal,
      harness.sendToRenderer,
    )
    const request = harness.requests[0]!
    const result = await promise

    expect(result.behavior).toBe('deny')
    const message = result.behavior === 'deny' ? result.message : ''
    expect(message).toContain('提问已超时')
    expect(message).toContain(ASK_USER_QUESTION_WAITING_MESSAGE)
    expect(message).toContain('问题、选项与上下文已保留')
    expect(message).toContain('请勿立即重复提问')

    const retained = service.getRetainedRequests('session-1')
    expect(retained).toHaveLength(1)
    expect(retained[0]!.outcome).toBe('timeout')
    expect(retained[0]!.questions[0]!.question).toBe('需要我继续修改这段代码吗？')
    expect(retained[0]!.questions[0]!.options.map((option) => option.label)).toEqual(['继续', '停止'])
    expect(retained[0]!.toolInput).toEqual(QUESTION_INPUT)
    // 超时后不再有 pending，横幅可以收尾
    expect(service.getWaitingStates()).toHaveLength(0)
    expect(harness.terminals[0]!.outcome).toBe('timeout')
  })

  test('Given 运行被中止 When 等待结束 Then 终态为 interrupted 而不是「操作已中止」笼统文案', async () => {
    const service = createService({ timeoutMs: 10_000 })
    const harness = createHarness(service)
    const controller = new AbortController()

    const promise = service.handleAskUserQuestion('session-1', QUESTION_INPUT, controller.signal, harness.sendToRenderer)
    const request = harness.requests[0]!

    controller.abort()
    const result = await promise

    expect(result.behavior).toBe('deny')
    const message = result.behavior === 'deny' ? result.message : ''
    expect(message).toContain('运行时已中断')
    expect(message).toContain('请等待用户重新发起')
    expect(message).not.toContain('用户主动取消')
    expect(harness.terminals).toHaveLength(1)
    expect(harness.terminals[0]!.outcome).toBe('interrupted')
    // 中断后用户再点回答也不应二次结算
    expect(service.respondToAskUser(request.requestId, {})).toBeNull()
  })

  test('Given 运行已被中止 When 发起提问 Then 立即以 interrupted 收尾且不再弹横幅', async () => {
    const service = createService()
    const harness = createHarness(service)
    const controller = new AbortController()
    controller.abort()

    const result = await service.handleAskUserQuestion(
      'session-1',
      QUESTION_INPUT,
      controller.signal,
      harness.sendToRenderer,
    )

    expect(result.behavior).toBe('deny')
    expect(harness.requests).toHaveLength(0)
    expect(harness.terminals[0]!.outcome).toBe('interrupted')
  })

  test('Given 会话被删除 When 清理待处理提问 Then 终态为 session_closed，与其他三种终态区分', async () => {
    const service = createService({ timeoutMs: 10_000 })
    const harness = createHarness(service)

    const promise = service.handleAskUserQuestion(
      'session-1',
      QUESTION_INPUT,
      new AbortController().signal,
      harness.sendToRenderer,
    )
    service.clearSessionPending('session-1')
    const result = await promise

    expect(result.behavior).toBe('deny')
    expect(result.behavior === 'deny' && result.message).toContain('会话已结束')
    expect(harness.terminals[0]!.outcome).toBe('session_closed')
  })

  test('Given stop 中断会话 When 调用 interruptSessionPending Then 只中断该会话的提问', async () => {
    const service = createService({ timeoutMs: 10_000 })
    const harness = createHarness(service)

    const first = service.handleAskUserQuestion(
      'session-1',
      QUESTION_INPUT,
      new AbortController().signal,
      harness.sendToRenderer,
    )
    const second = service.handleAskUserQuestion(
      'session-2',
      QUESTION_INPUT,
      new AbortController().signal,
      harness.sendToRenderer,
    )

    service.interruptSessionPending('session-1')

    expect((await first).behavior).toBe('deny')
    expect(service.getWaitingStates().map((state) => state.sessionId)).toEqual(['session-2'])
    service.respondToAskUser(harness.requests[1]!.requestId, { '需要我继续修改这段代码吗？': '继续' })
    expect((await second).behavior).toBe('allow')
  })
})

describe('超时后不立即重复提问且可继续（#42）', () => {
  test('Given 上一组问题刚超时 When 模型立刻再问同一组问题 Then 直接拒绝且不再打扰用户', async () => {
    const service = createService({ timeoutMs: 20, repeatCooldownMs: 60_000 })
    const harness = createHarness(service)

    const first = service.handleAskUserQuestion(
      'session-1',
      QUESTION_INPUT,
      new AbortController().signal,
      harness.sendToRenderer,
    )
    await first
    expect(harness.requests).toHaveLength(1)

    const second = await service.handleAskUserQuestion(
      'session-1',
      QUESTION_INPUT,
      new AbortController().signal,
      harness.sendToRenderer,
    )

    expect(second.behavior).toBe('deny')
    const message = second.behavior === 'deny' ? second.message : ''
    expect(message).toContain('不重复提问')
    expect(message).toContain('复用已保留的同一组问题与选项')
    // 冷却期间不再向渲染进程发 ask_user_request，用户不会被重复打断
    expect(harness.requests).toHaveLength(1)
    expect(service.getWaitingStates()).toHaveLength(0)
  })

  test('Given 冷却窗口已过 When 模型再问同一组问题 Then 重新正常提问', async () => {
    let fakeNow = 1_000_000
    const service = createService({ timeoutMs: 20, repeatCooldownMs: 60_000, now: () => fakeNow })
    const harness = createHarness(service)

    await service.handleAskUserQuestion(
      'session-1',
      QUESTION_INPUT,
      new AbortController().signal,
      harness.sendToRenderer,
    )
    fakeNow += 61_000

    const promise = service.handleAskUserQuestion(
      'session-1',
      QUESTION_INPUT,
      new AbortController().signal,
      harness.sendToRenderer,
    )
    expect(harness.requests).toHaveLength(2)
    service.respondToAskUser(harness.requests[1]!.requestId, { '需要我继续修改这段代码吗？': '继续' })
    expect((await promise).behavior).toBe('allow')
  })

  test('Given 提问已超时并保留上下文 When 从保留状态续问 Then 复用同一组问题与选项', async () => {
    const service = createService({ timeoutMs: 20 })
    const harness = createHarness(service)

    await service.handleAskUserQuestion(
      'session-1',
      QUESTION_INPUT,
      new AbortController().signal,
      harness.sendToRenderer,
    )
    const retained = service.getRetainedRequests('session-1')[0]!

    const resumed = service.resumeRetainedRequest(
      retained.requestId,
      new AbortController().signal,
      harness.sendToRenderer,
    )
    expect(resumed).not.toBeNull()

    // 续问在同一次冷却窗口内进行，但属于用户主动继续，必须能正常弹出
    expect(harness.requests).toHaveLength(2)
    expect(harness.requests[1]!.questions).toEqual(retained.questions)
    expect(harness.requests[1]!.toolInput).toEqual(retained.toolInput)
    expect(harness.requests[1]!.requestId).not.toBe(retained.requestId)

    service.respondToAskUser(harness.requests[1]!.requestId, { '需要我继续修改这段代码吗？': '继续' })
    expect((await resumed)!.behavior).toBe('allow')
  })

  test('Given 没有保留记录的 requestId When 续问 Then 返回 null 而不是抛错', () => {
    const service = createService()
    expect(service.resumeRetainedRequest('missing', new AbortController().signal, () => {})).toBeNull()
  })

  test('Given 提问进行中 When 读取等待状态 Then 已等待与剩余时长基于配置上限计算', () => {
    let fakeNow = 5_000_000
    const service = new AgentAskUserService({ timeoutMs: 60_000, now: () => fakeNow })
    const harness = createHarness(service)

    const promise = service.handleAskUserQuestion(
      'session-1',
      QUESTION_INPUT,
      new AbortController().signal,
      harness.sendToRenderer,
    )
    fakeNow += 15_000
    const waiting = service.getWaitingStates()[0]!

    expect(waiting.message).toBe(ASK_USER_QUESTION_WAITING_MESSAGE)
    expect(waiting.waitedMs).toBe(15_000)
    expect(waiting.remainingMs).toBe(45_000)
    expect(waiting.timeoutMs).toBe(60_000)

    service.cancelAskUser(waiting.requestId)
    return promise
  })
})

describe('超时后续答（renderer「继续回答」走一次新运行）', () => {
  test('Given 一组超时后保留的提问 When 编译续答消息 Then 带原问题、选项、答案与终态', async () => {
    const service = createService({ timeoutMs: 20 })
    const harness = createHarness(service)

    await service.handleAskUserQuestion(
      'session-1',
      QUESTION_INPUT,
      new AbortController().signal,
      harness.sendToRenderer,
    )
    const retained = service.getRetainedRequests('session-1')[0]!
    const message = buildRetainedResumeMessage(retained, { '需要我继续修改这段代码吗？': '继续' })

    // 终态写清楚，避免与「仍在等待」混淆
    expect(message).toContain('等待超时')
    // 原问题、选项与用户补答必须原样带入，新运行才知道在回答什么
    expect(message).toContain('需要我继续修改这段代码吗？')
    expect(message).toContain('继续 / 停止')
    expect(message).toContain('用户回答：继续')
    // 明确要求不要重复提问，避免续答又触发同一组问题
    expect(message).toContain('不要再次调用 AskUserQuestion')
  })

  test('Given 保留提问没有任何补答 When 编译续答消息 Then 标注未填写而不是编造答案', async () => {
    const service = createService({ timeoutMs: 20 })
    const harness = createHarness(service)

    await service.handleAskUserQuestion(
      'session-1',
      QUESTION_INPUT,
      new AbortController().signal,
      harness.sendToRenderer,
    )
    const retained = service.getRetainedRequests('session-1')[0]!
    const message = buildRetainedResumeMessage(retained, {})

    expect(message).toContain('用户回答：（用户未填写）')
  })

  test('Given 刚超时 When 续答消息走新运行且模型再问同一组问题 Then 冷却仍然生效（续答不绕过 60s 冷却）', async () => {
    const service = createService({ timeoutMs: 20, repeatCooldownMs: 60_000 })
    const harness = createHarness(service)

    await service.handleAskUserQuestion(
      'session-1',
      QUESTION_INPUT,
      new AbortController().signal,
      harness.sendToRenderer,
    )
    const retained = service.getRetainedRequests('session-1')[0]!
    // 续答只负责编译消息，不触碰服务的冷却状态，也不会复活旧 Promise
    buildRetainedResumeMessage(retained, { '需要我继续修改这段代码吗？': '继续' })

    const again = await service.handleAskUserQuestion(
      'session-1',
      QUESTION_INPUT,
      new AbortController().signal,
      harness.sendToRenderer,
    )

    expect(again.behavior).toBe('deny')
    expect(again.behavior === 'deny' && again.message).toContain('不重复提问')
    // 冷却期间不再向渲染进程发请求
    expect(harness.requests).toHaveLength(1)
  })

  test('Given 四种非回答终态 When 编译续答消息 Then 文案互不相同', async () => {
    const service = createService({ timeoutMs: 20 })
    const harness = createHarness(service)

    const timedOut = service.handleAskUserQuestion(
      'session-1',
      QUESTION_INPUT,
      new AbortController().signal,
      harness.sendToRenderer,
    )
    await timedOut
    const retained = service.getRetainedRequests('session-1')[0]!

    const labels = (['timeout', 'cancelled', 'interrupted', 'session_closed'] as const).map(
      (outcome) => buildRetainedResumeMessage({ ...retained, outcome }, {}).split('\n')[0],
    )
    expect(new Set(labels).size).toBe(4)
  })
})
