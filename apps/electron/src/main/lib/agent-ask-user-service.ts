/**
 * Agent AskUserQuestion 交互式问答服务
 *
 * 核心职责：
 * - 拦截 AskUserQuestion 工具调用
 * - 解析问题列表，发送到渲染进程展示交互 UI
 * - 等待用户回答，通过 updatedInput 注入 answers 字段
 * - 管理 pending 请求生命周期
 *
 * 复用权限系统的 Promise + Map 异步等待模式。
 */

import { randomUUID } from 'node:crypto'
import {
  ASK_USER_OUTCOME_LABELS,
  ASK_USER_QUESTION_REPEAT_COOLDOWN_MS,
  ASK_USER_QUESTION_TIMEOUT_ENV,
  ASK_USER_QUESTION_WAITING_MESSAGE,
  resolveAskUserQuestionTimeoutMs,
} from '@proma/shared'
import type {
  AskUserOutcome,
  AskUserRequest,
  AskUserQuestion,
  AskUserQuestionOption,
  AskUserTerminalState,
  AskUserWaitingState,
} from '@proma/shared'

/** canUseTool 返回的权限结果 */
type PermissionResult = {
  behavior: 'allow'
  updatedInput: Record<string, unknown>
} | {
  behavior: 'deny'
  message: string
}

/** 待处理的 AskUser 请求 */
interface PendingAskUser {
  resolve: (result: PermissionResult) => void
  request: AskUserRequest
  /** 登记时间，用于计算已等待时长 */
  startedAt: number
  /** 本次等待的时长上限（登记时快照，配置中途变更不影响已发出的提问） */
  timeoutMs: number
  /** 权威超时定时器；收尾时清理，避免二次结算 */
  timer: ReturnType<typeof setTimeout> | null
  /** 问题指纹：用于识别「超时后又问同一组问题」 */
  fingerprint: string
}

/** 服务构造选项（测试与配置入口） */
export interface AgentAskUserServiceOptions {
  /** 等待时长；缺省读取环境变量与 shared 默认值 */
  timeoutMs?: number
  /** 超时后重复提问的冷却窗口 */
  repeatCooldownMs?: number
  /** 时钟注入，便于测试 */
  now?: () => number
}

/**
 * Agent AskUserQuestion 交互式问答服务
 *
 * 单例模式，管理所有会话的 AskUser 请求。
 */
export class AgentAskUserService {
  /** 待处理的 AskUser 请求 Map（requestId → PendingAskUser） */
  private pendingRequests = new Map<string, PendingAskUser>()
  /** 已收尾但保留上下文的提问（requestId → 终态记录）：超时/中断后仍可从此继续 */
  private retainedRequests = new Map<string, AskUserTerminalState>()
  /** 最近一次超时（sessionId → 问题指纹 + 时间），用于超时后的重复提问冷却 */
  private recentTimeouts = new Map<string, { fingerprint: string; at: number }>()
  /** 终态观察者：编排层用它广播 ask_user_resolved，避免横幅残留 */
  private terminalObserver: ((state: AskUserTerminalState) => void) | null = null
  private readonly timeoutMs: number
  private readonly repeatCooldownMs: number
  private readonly now: () => number

  constructor(options: AgentAskUserServiceOptions = {}) {
    // 优先级：显式配置 → 环境变量 → shared 默认值（15 分钟），不再硬编码。
    this.timeoutMs = options.timeoutMs ?? resolveAskUserQuestionTimeoutMs(process.env[ASK_USER_QUESTION_TIMEOUT_ENV])
    this.repeatCooldownMs = options.repeatCooldownMs ?? ASK_USER_QUESTION_REPEAT_COOLDOWN_MS
    this.now = options.now ?? Date.now
  }

  /** 注册终态观察者（传 null 取消） */
  setTerminalObserver(observer: ((state: AskUserTerminalState) => void) | null): void {
    this.terminalObserver = observer
  }

  /**
   * 处理 AskUserQuestion 工具调用
   *
   * 解析问题列表，发送到渲染进程，阻塞等待用户回答，
   * 回答后通过 updatedInput 注入 answers 字段。
   */
  handleAskUserQuestion(
    sessionId: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
    sendToRenderer: (request: AskUserRequest) => void,
    options: { bypassRepeatCooldown?: boolean } = {},
  ): Promise<PermissionResult> {
    const questions = this.parseQuestions(input)
    const fingerprint = fingerprintQuestions(questions)
    const repeatHint = options.bypassRepeatCooldown ? null : this.getRepeatCooldownHint(sessionId, fingerprint)

    // 超时后同一组问题在冷却窗口内再次提问：不打断用户，也不再弹一次横幅。
    if (repeatHint) {
      return Promise.resolve({ behavior: 'deny' as const, message: repeatHint })
    }

    const request: AskUserRequest = {
      requestId: randomUUID(),
      sessionId,
      questions,
      toolInput: input,
      // 把本次等待上限随请求下发给 renderer，避免 UI 侧硬编码 15 分钟。
      timeoutMs: this.timeoutMs,
    }

    return new Promise<PermissionResult>((resolve) => {
      const pending: PendingAskUser = {
        resolve,
        request,
        startedAt: this.now(),
        timeoutMs: this.timeoutMs,
        timer: null,
        fingerprint,
      }

      // 权威定时器在主进程：超时也要收尾并广播 ask_user_resolved，否则横幅永久残留。
      pending.timer = setTimeout(() => {
        this.settleRequest(request.requestId, 'timeout')
      }, this.timeoutMs)
      unrefTimer(pending.timer)

      this.pendingRequests.set(request.requestId, pending)

      signal.addEventListener('abort', () => {
        this.settleRequest(request.requestId, 'interrupted')
      }, { once: true })

      // 运行已被中止时不再发横幅，直接以中断终态收尾。
      if (signal.aborted) {
        this.settleRequest(request.requestId, 'interrupted')
        return
      }

      // 先登记再通知，避免事件监听方同步提交答案时找不到 pending request。
      sendToRenderer(request)
    })
  }

  /**
   * 响应 AskUser 请求（由 IPC handler 调用）
   *
   * @returns 对应的 sessionId，用于向渲染进程发送 resolved 事件；未找到返回 null
   */
  respondToAskUser(requestId: string, answers: Record<string, string>): string | null {
    return this.settleAnswered(requestId, answers)
  }

  /**
   * 取消一个待处理请求（外部交互过期或无法投递时）
   *
   * 终态记为 cancelled，与超时（timeout）、运行时中断（interrupted）互不混淆。
   * 自定义 message 会保留，但仍追加「已保留上下文 / 勿立即重复提问」提示。
   */
  cancelAskUser(requestId: string, message?: string): string | null {
    if (!this.pendingRequests.has(requestId)) return null
    const custom = message
      ? `${message}（问题、选项与上下文已保留，请勿立即重复提问）`
      : undefined
    return this.settleRequest(requestId, 'cancelled', custom)?.sessionId ?? null
  }

  /**
   * 获取当前所有待处理的 AskUser 请求（用于渲染进程重载后恢复状态）
   */
  getPendingRequests(): AskUserRequest[] {
    return [...this.pendingRequests.values()].map((p) => p.request)
  }

  /**
   * 等待中的提问快照（用于「正在等待用户回答」文案与已等待/剩余时长展示）
   */
  getWaitingStates(): AskUserWaitingState[] {
    const at = this.now()
    return [...this.pendingRequests.values()].map((pending) => {
      const waitedMs = Math.max(0, at - pending.startedAt)
      return {
        requestId: pending.request.requestId,
        sessionId: pending.request.sessionId,
        message: ASK_USER_QUESTION_WAITING_MESSAGE,
        waitedMs,
        remainingMs: Math.max(0, pending.timeoutMs - waitedMs),
        timeoutMs: pending.timeoutMs,
        questions: pending.request.questions,
      }
    })
  }

  /** 单个等待中的提问快照；不在等待中返回 null */
  getWaitingState(requestId: string): AskUserWaitingState | null {
    return this.getWaitingStates().find((state) => state.requestId === requestId) ?? null
  }

  /**
   * 已收尾提问的终态记录（含保留的问题、选项与上下文）
   *
   * 超时/中断/取消后仍保留，供「从原状态继续」与审计使用。
   */
  getRetainedRequests(sessionId?: string): AskUserTerminalState[] {
    const all = [...this.retainedRequests.values()]
    return sessionId ? all.filter((state) => state.sessionId === sessionId) : all
  }

  /** 从保留的终态原样续问：同一组问题与选项，新 requestId */
  resumeRetainedRequest(
    requestId: string,
    signal: AbortSignal,
    sendToRenderer: (request: AskUserRequest) => void,
  ): Promise<PermissionResult> | null {
    const retained = this.retainedRequests.get(requestId)
    if (!retained) return null
    // 续问本身就是用户主动继续，跳过重复提问冷却。
    return this.handleAskUserQuestion(retained.sessionId, retained.toolInput, signal, sendToRenderer, {
      bypassRepeatCooldown: true,
    })
  }

  /** 丢弃一条保留的终态记录 */
  clearRetainedRequest(requestId: string): void {
    this.retainedRequests.delete(requestId)
  }

  /**
   * 清除指定会话的所有待处理 AskUser 请求（会话被删除时收尾）
   */
  clearSessionPending(sessionId: string): void {
    for (const requestId of [...this.pendingRequests.keys()]) {
      const pending = this.pendingRequests.get(requestId)
      if (pending?.request.sessionId === sessionId) {
        this.settleRequest(requestId, 'session_closed')
      }
    }
  }

  /**
   * 中断指定会话的所有待处理 AskUser 请求（用户停止 / 运行被中止）
   *
   * 与 clearSessionPending 的区别：终态是 interrupted 而不是 session_closed，
   * 便于区分「运行时被打断」与「会话被关掉」。
   */
  interruptSessionPending(sessionId: string): void {
    for (const requestId of [...this.pendingRequests.keys()]) {
      const pending = this.pendingRequests.get(requestId)
      if (pending?.request.sessionId === sessionId) {
        this.settleRequest(requestId, 'interrupted')
      }
    }
  }

  /**
   * 统一收尾（非 answered）：清定时器 → 保留上下文 → 记录终态 → 结算 Promise → 通知观察者
   */
  private settleRequest(
    requestId: string,
    outcome: Exclude<AskUserOutcome, 'answered'>,
    messageOverride?: string,
  ): AskUserTerminalState | null {
    const pending = this.pendingRequests.get(requestId)
    if (!pending) return null

    this.pendingRequests.delete(requestId)
    if (pending.timer) clearTimeout(pending.timer)

    const waitedMs = Math.max(0, this.now() - pending.startedAt)
    const message = messageOverride ?? buildTerminalMessage(outcome, waitedMs, pending.timeoutMs)
    const state: AskUserTerminalState = {
      requestId,
      sessionId: pending.request.sessionId,
      outcome,
      message,
      waitedMs,
      timeoutMs: pending.timeoutMs,
      questions: pending.request.questions,
      toolInput: pending.request.toolInput,
    }

    // 保留问题、选项与上下文：超时/中断后从原状态继续，而不是把问题丢掉重问。
    this.retainedRequests.set(requestId, state)
    if (outcome === 'timeout') {
      this.recentTimeouts.set(state.sessionId, { fingerprint: pending.fingerprint, at: this.now() })
    }

    pending.resolve({ behavior: 'deny' as const, message })
    this.terminalObserver?.(state)
    return state
  }

  /**
   * 收尾（answered）：注入 answers 后结算 Promise
   */
  private settleAnswered(requestId: string, answers: Record<string, string>): string | null {
    const pending = this.pendingRequests.get(requestId)
    if (!pending) return null

    this.pendingRequests.delete(requestId)
    if (pending.timer) clearTimeout(pending.timer)

    const waitedMs = Math.max(0, this.now() - pending.startedAt)
    // 构建 updatedInput：保留原始输入 + 注入 answers
    const updatedInput: Record<string, unknown> = {
      ...pending.request.toolInput,
      answers,
    }
    const state: AskUserTerminalState = {
      requestId,
      sessionId: pending.request.sessionId,
      outcome: 'answered',
      message: buildTerminalMessage('answered', waitedMs, pending.timeoutMs),
      waitedMs,
      timeoutMs: pending.timeoutMs,
      questions: pending.request.questions,
      toolInput: pending.request.toolInput,
    }

    this.retainedRequests.set(requestId, state)
    pending.resolve({ behavior: 'allow' as const, updatedInput })
    this.terminalObserver?.(state)
    return state.sessionId
  }

  /**
   * 超时后的重复提问冷却：同一组问题在冷却窗口内再次提出时返回拒绝文案。
   * 返回 null 表示可以正常提问。
   */
  private getRepeatCooldownHint(sessionId: string, fingerprint: string): string | null {
    const record = this.recentTimeouts.get(sessionId)
    if (!record || record.fingerprint !== fingerprint) return null

    const elapsedMs = this.now() - record.at
    if (elapsedMs >= this.repeatCooldownMs) {
      this.recentTimeouts.delete(sessionId)
      return null
    }
    if (elapsedMs < 0) return null

    const remainingSec = Math.ceil((this.repeatCooldownMs - elapsedMs) / 1000)
    return `上一组问题刚在 ${formatDuration(elapsedMs)}前等待超时，${remainingSec} 秒内不重复提问：`
      + '请先向用户说明情况并等待用户主动继续；如需再次询问，请复用已保留的同一组问题与选项。'
  }

  /**
   * 从工具输入中解析问题列表
   *
   * SDK AskUserQuestion 工具输入格式：
   * { questions: [{ question, header, options: [{ label, description, preview }], multiSelect }] }
   */
  private parseQuestions(input: Record<string, unknown>): AskUserQuestion[] {
    const rawQuestions = input.questions
    if (!Array.isArray(rawQuestions)) return []

    return rawQuestions.map((q: unknown): AskUserQuestion => {
      const raw = q as Record<string, unknown>
      const options = Array.isArray(raw.options)
        ? (raw.options as Array<Record<string, unknown>>).map((o): AskUserQuestionOption => ({
            label: typeof o.label === 'string' ? o.label : '',
            description: typeof o.description === 'string' ? o.description : undefined,
            preview: typeof o.preview === 'string' ? o.preview.slice(0, 10_000) : undefined,
          }))
        : []

      return {
        question: typeof raw.question === 'string' ? raw.question : '',
        header: typeof raw.header === 'string' ? raw.header : undefined,
        options,
        multiSelect: raw.multiSelect === true,
      }
    })
  }
}

/**
 * 问题指纹：只取问题正文与选项标签，用于识别「超时后又问同一组问题」。
 * 不把 requestId/toolInput 计入，避免同一组问题因上下文差异绕过冷却。
 */
function fingerprintQuestions(questions: AskUserQuestion[]): string {
  return JSON.stringify(questions.map((q) => ({ question: q.question, options: q.options.map((o) => o.label) })))
}

/** setTimeout 返回的 Timer 在 Node 下可 unref，避免等待中的提问阻止进程退出。 */
function unrefTimer(timer: ReturnType<typeof setTimeout> | null): void {
  const maybeUnref = (timer as unknown as { unref?: () => void } | null)?.unref
  if (typeof maybeUnref === 'function') maybeUnref.call(timer)
}

/** 把毫秒格式化成中文时长，用于终态文案里的「已等待 X」。 */
function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000))
  if (totalSeconds < 60) return `${totalSeconds} 秒`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds === 0 ? `${minutes} 分钟` : `${minutes} 分 ${seconds} 秒`
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  return restMinutes === 0 ? `${hours} 小时` : `${hours} 小时 ${restMinutes} 分钟`
}

/**
 * 按终态生成工具结果文案。
 *
 * 四种终态互不混淆，且都写清「问题与选项已保留」「勿立即重复提问」，
 * 避免模型把超时当成普通失败后马上再问一遍。
 */
function buildTerminalMessage(outcome: AskUserOutcome, waitedMs: number, timeoutMs: number): string {
  const waited = formatDuration(waitedMs)
  switch (outcome) {
    case 'timeout':
      return `提问已超时：${ASK_USER_QUESTION_WAITING_MESSAGE} ${waited}，达到配置的等待上限 ${formatDuration(timeoutMs)}。`
        + '问题、选项与上下文已保留，请勿立即重复提问——先向用户说明情况并等待用户主动继续；'
        + '如需再次询问，请复用同一组问题与选项。'
    case 'cancelled':
      return `用户主动取消了本次提问（已等待 ${waited}）。问题、选项与上下文已保留，请勿立即重复提问。`
    case 'interrupted':
      return `运行时已中断：${ASK_USER_QUESTION_WAITING_MESSAGE} ${waited} 后本次运行被停止。`
        + '问题、选项与上下文已保留，被中断的运行不会自动重试提问，请等待用户重新发起。'
    case 'session_closed':
      return `会话已结束，本次提问已失效（已等待 ${waited}）。问题、选项与上下文已保留。`
    case 'answered':
      return `用户已回答（已等待 ${waited}）`
  }
}

/**
 * 把「已保留提问 + 用户补答」编译成一条明确的新用户消息。
 *
 * 超时/中断后原工具调用已终结，无法再结算旧 Promise，因此续答不能调用
 * resumeRetainedRequest 假装恢复原运行：而是把原问题、选项、答案与上下文
 * 带进一次新运行，并要求模型不要再重复提问。
 */
export function buildRetainedResumeMessage(
  state: AskUserTerminalState,
  answers: Record<string, string>,
): string {
  const label = ASK_USER_OUTCOME_LABELS[state.outcome]
  const lines: string[] = [
    `[继续回答] 上一组 AskUserQuestion 提问因${label}未得到回答，用户现在补充了答案。`,
    `已等待 ${formatDuration(state.waitedMs)}（等待上限 ${formatDuration(state.timeoutMs)}）。`,
  ]

  state.questions.forEach((question, index) => {
    const answer = answers[question.question]?.trim()
    lines.push(`问题 ${index + 1}：${question.question || '（未提供问题文本）'}`)
    if (question.options.length > 0) {
      lines.push(`  选项：${question.options.map((option) => option.label).join(' / ')}`)
    }
    lines.push(`  用户回答：${answer && answer.length > 0 ? answer : '（用户未填写）'}`)
  })

  lines.push('请直接依据上述回答继续原有工作，不要再次调用 AskUserQuestion 重复同一组问题；'
    + '如确有必要补充信息，请先说明理由再提问。')
  return lines.join('\n')
}

/** 全局 AskUser 服务实例 */
export const askUserService = new AgentAskUserService()
