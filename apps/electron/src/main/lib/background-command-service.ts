import { randomUUID } from 'node:crypto'
import { createWriteStream, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, dirname, join } from 'node:path'
import type { AgentBackgroundCommand, AgentBackgroundCommandDetails, AgentBackgroundCommandStartInput, AgentBackgroundCommandStopResult } from '@proma/shared'
import { isAgentBackgroundCommandActive } from '@proma/shared'
import type { AgentRuntimeEnv } from './agent-runtime-env'
import { executeBackgroundCommand, type BackgroundCommandExecution, type BackgroundCommandExecutionInput } from './background-command-executor'
import type { BackgroundCommandStore } from './background-command-store'

interface ManagedEntry extends AgentBackgroundCommandDetails {
  execution?: BackgroundCommandExecution
  stopPromise?: Promise<AgentBackgroundCommandStopResult>
  /** 最后一次收到输出的时间；用户据此判断命令是否仍在推进。 */
  lastOutputAt?: number
  /** 该命令的完整输出日志路径；截断后的内存输出无法覆盖长任务排查需求。 */
  logPath: string
  /** 打开的日志流；teardown 必须显式关闭，否则会留下打开的文件句柄。 */
  log?: ReturnType<typeof createWriteStream>
  /** 该命令启动瞬间同会话的活动命令数（含本命令），用于并发记录。 */
  concurrency?: number
}

/** 后台命令的运行期观测信息：PID、已运行时长、日志路径、最后输出时间。 */
export type BackgroundCommandRun = AgentBackgroundCommand & { logPath: string; lastOutputAt?: number }

/**
 * 单条后台命令的并发与资源记录。
 *
 * 默认写入 console，由诊断日志（`installDiagnosticConsole` → `DiagnosticLog`）落盘，
 * 用户可在诊断导出中查看。资源信息只是观察值：RSS 与活动句柄数不能单独证明资源争用，
 * 只能作为高概率诱因的线索。
 */
export interface BackgroundCommandResourceRecord {
  phase: 'start' | 'end'
  sessionId: string
  commandId: string
  command: string
  /** 本命令启动瞬间该会话的活动命令数（含本命令）。 */
  concurrency: number
  /** 该会话观测到的并发峰值（应用重启后重新计数）。 */
  peakConcurrency: number
  /** 同会话并发上限；默认串行是 Agent 侧行为约定，此上限只是兜底护栏。 */
  concurrencyLimit: number
  /**
   * 该命令承载的验证档位（test:changed / test:targeted / test:full）。
   * 用于在诊断里区分「受影响测试」与「全量回归」的耗时与退出码；普通命令不设置。
   */
  verificationTier?: AgentBackgroundCommand['verificationTier']
  pid?: number
  exitCode?: number | null
  /** 从启动到结束的耗时；仅结束记录提供。 */
  durationMs?: number
  /** 主进程 RSS（MB）。 */
  rssMb: number
  /** 结束时仍在活动的事件循环资源数（句柄、定时器等），用于发现 teardown 残留。 */
  activeResourceCount: number
}

export interface BackgroundCommandServiceOptions {
  store?: BackgroundCommandStore
  execute?: (input: BackgroundCommandExecutionInput) => BackgroundCommandExecution
  onChanged?: (sessionId: string, commands: AgentBackgroundCommand[]) => void
  /** 运行日志目录；缺省使用系统临时目录。 */
  logDirectory?: string
  /** 同会话可同时运行的后台命令上限；缺省 12。 */
  maxConcurrentCommands?: number
  /** 并发与资源记录出口；缺省写入 console，由诊断日志采集。 */
  recordResource?: (record: BackgroundCommandResourceRecord) => void
}

/**
 * 合法验证档位；与 Agent 行为指引的 test:changed / test:targeted / test:full 三档一一对应。
 * 档位只影响记录与展示，不改变调度：是否串行由 Agent 侧行为约定决定。
 */
const VERIFICATION_TIERS: readonly NonNullable<AgentBackgroundCommand['verificationTier']>[] = ['changed', 'targeted', 'full']

/** 应用级服务是后台命令的唯一所有者，Agent 回合结束不释放服务进程。 */
export class BackgroundCommandService {
  private readonly sessions = new Map<string, Map<string, ManagedEntry>>()
  private readonly saveTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** 会话 → 观测到的并发峰值；只用于记录，不参与调度决策。 */
  private readonly peakConcurrency = new Map<string, number>()
  private readonly concurrencyLimit: number
  private readonly recordResource: (record: BackgroundCommandResourceRecord) => void
  /** 已请求关闭但尚未 flush 完成的日志流；shutdown 会等它们，避免退出时丢尾部记录。 */
  private readonly logClosings = new Set<Promise<void>>()
  private closing = false
  constructor(private readonly options: BackgroundCommandServiceOptions = {}) {
    const limit = options.maxConcurrentCommands ?? 12
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('后台命令并发上限无效')
    this.concurrencyLimit = limit
    this.recordResource = options.recordResource ?? ((record) => {
      const text = `[后台命令] 并发/资源记录 ${JSON.stringify(record)}`
      if (record.phase === 'end' && record.exitCode !== 0) console.warn(text)
      else console.info(text)
    })
  }

  /** 记录一次并发观测，返回该会话的并发峰值。 */
  private observeConcurrency(sessionId: string, concurrency: number): number {
    const peak = Math.max(concurrency, this.peakConcurrency.get(sessionId) ?? 0)
    this.peakConcurrency.set(sessionId, peak)
    return peak
  }

  /**
   * 组装并发与资源记录。资源值只是观察：主进程 RSS 与活动句柄数不能单独证明资源争用。
   * `typeof` 守卫兼容不实现 `getActiveResourcesInfo` 的运行时（记为 -1）。
   */
  private resourceRecord(
    sessionId: string,
    command: AgentBackgroundCommand,
    phase: 'start' | 'end',
    concurrency: number,
  ): BackgroundCommandResourceRecord {
    return {
      phase,
      sessionId,
      commandId: command.id,
      command: command.command,
      concurrency,
      peakConcurrency: this.peakConcurrency.get(sessionId) ?? concurrency,
      concurrencyLimit: this.concurrencyLimit,
      ...(command.verificationTier !== undefined && { verificationTier: command.verificationTier }),
      ...(command.pid !== undefined && { pid: command.pid }),
      ...(command.exitCode !== undefined && { exitCode: command.exitCode }),
      ...(command.endedAt !== undefined && { durationMs: command.endedAt - command.startedAt }),
      rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      activeResourceCount: typeof process.getActiveResourcesInfo === 'function'
        ? process.getActiveResourcesInfo().length
        : -1,
    }
  }

  /** 写日志；流已关闭时静默丢弃，避免 teardown 之后写入触发 ERR_STREAM_WRITE_AFTER_END。 */
  private writeLog(entry: ManagedEntry, text: string): void {
    entry.log?.write(text)
  }

  /** 结束日志流；重复调用安全，保证 teardown 不会留下打开的文件句柄。 */
  private closeLog(entry: ManagedEntry, trailer?: string): void {
    const stream = entry.log
    if (!stream) return
    entry.log = undefined
    // 记录关闭结果：shutdown 需要等日志真正落盘，否则退出时可能丢失尾部记录。
    const closed = new Promise<void>((resolve) => {
      stream.once('close', () => resolve())
      stream.once('error', () => resolve())
    })
    this.logClosings.add(closed)
    void closed.then(() => this.logClosings.delete(closed))
    stream.end(trailer)
  }

  /** 等待所有日志流关闭（teardown 用）；不改变命令状态。 */
  private async flushLogs(): Promise<void> {
    await Promise.all([...this.logClosings])
  }

  private entries(sessionId: string): Map<string, ManagedEntry> {
    let entries = this.sessions.get(sessionId)
    if (!entries) {
      entries = new Map((this.options.store?.read(sessionId) ?? []).map((entry) => [entry.command.id, {
        ...entry,
        // 恢复的历史条目没有进程控制权，日志文件可能已不存在；路径仍按约定给出以便用户定位。
        logPath: this.resolveLogPath(entry.command.id),
      }]))
      this.sessions.set(sessionId, entries)
    }
    return entries
  }

  private resolveLogPath(commandId: string): string {
    return join(this.options.logDirectory ?? tmpdir(), `proma-background-${commandId}.log`)
  }

  /** 供工具结果与 UI 使用的运行期观测信息。 */
  run(sessionId: string, commandId: string): BackgroundCommandRun | null {
    const entry = this.entries(sessionId).get(commandId)
    if (!entry) return null
    return { ...entry.command, logPath: entry.logPath, ...(entry.lastOutputAt !== undefined && { lastOutputAt: entry.lastOutputAt }) }
  }

  list(sessionId: string): AgentBackgroundCommand[] {
    return [...this.entries(sessionId).values()].map((entry) => ({ ...entry.command })).reverse()
  }

  details(sessionId: string, commandId: string): AgentBackgroundCommandDetails | null {
    const entry = this.entries(sessionId).get(commandId)
    return entry ? { command: { ...entry.command }, output: entry.output, truncated: entry.truncated } : null
  }

  async start(sessionId: string, input: AgentBackgroundCommandStartInput, runtimeEnv?: AgentRuntimeEnv): Promise<AgentBackgroundCommand> {
    if (this.closing) throw new Error('应用正在退出，无法启动后台命令')
    if (!sessionId || !input.command.trim() || input.command.length > 100_000 || !isAbsolute(input.cwd)) throw new Error('后台命令或工作目录无效')
    if (input.verificationTier !== undefined && !VERIFICATION_TIERS.includes(input.verificationTier)) {
      throw new Error(`验证档位无效：${String(input.verificationTier)}（可选 ${VERIFICATION_TIERS.join(' / ')}）`)
    }
    const entries = this.entries(sessionId)
    const activeCount = [...entries.values()].filter((entry) => isAgentBackgroundCommandActive(entry.command)).length
    if (activeCount >= this.concurrencyLimit) throw new Error(`当前会话最多同时运行 ${this.concurrencyLimit} 条后台命令`)
    const concurrency = activeCount + 1
    this.observeConcurrency(sessionId, concurrency)
    const command: AgentBackgroundCommand = {
      id: randomUUID(),
      sessionId,
      command: input.command,
      cwd: input.cwd,
      startedAt: Date.now(),
      status: 'starting',
      ...(input.verificationTier !== undefined && { verificationTier: input.verificationTier }),
    }
    const logPath = this.resolveLogPath(command.id)
    mkdirSync(dirname(logPath), { recursive: true })
    const log = createWriteStream(logPath, { flags: 'a' })
    log.on('error', () => { /* 日志写入失败不影响命令执行 */ })
    // 档位写进命令日志头部，便于把「受影响测试」与「全量回归」的耗时/退出码对照出来。
    const tierLine = command.verificationTier ? `# verificationTier: ${command.verificationTier}\n` : ''
    log.write(`# command: ${input.command}\n# cwd: ${input.cwd}\n${tierLine}# startedAt: ${new Date(command.startedAt).toISOString()}\n`)
    const entry: ManagedEntry = { command, output: '', truncated: false, logPath, log, concurrency }
    entries.set(command.id, entry)
    this.publish(sessionId)
    try {
      const execution = (this.options.execute ?? executeBackgroundCommand)({ ...input, runtimeEnv, onOutput: (text) => {
        entry.output += text
        entry.lastOutputAt = Date.now()
        this.writeLog(entry, text)
        if (entry.output.length > 65_536) { entry.output = entry.output.slice(-65_536); entry.truncated = true }
        this.scheduleSave(sessionId)
      } })
      entry.execution = execution
      void execution.exited.then(({ exitCode, error }) => {
        command.exitCode = exitCode
        command.endedAt = Date.now()
        command.status = command.status === 'stopping' || command.status === 'stop_failed' ? 'stopped' : exitCode === 0 && !error ? 'exited' : 'failed'
        command.error = error ?? (command.status === 'failed' ? `命令退出（${exitCode ?? '未知'}），请查看输出。` : undefined)
        entry.execution = undefined
        const endRecord = this.resourceRecord(sessionId, command, 'end', entry.concurrency ?? 1)
        this.closeLog(entry, `\n# endedAt: ${new Date(command.endedAt).toISOString()}\n# exitCode: ${exitCode ?? '未知'}\n`
          + `# durationMs: ${endRecord.durationMs ?? 0}\n`
          + `# concurrency: ${endRecord.concurrency} (peak ${endRecord.peakConcurrency}, limit ${endRecord.concurrencyLimit})\n`
          + `# resource: rss=${endRecord.rssMb}MB, activeResources=${endRecord.activeResourceCount}\n`)
        this.recordResource(endRecord)
        this.publish(sessionId)
      })
      command.pid = await execution.ready
      if (command.status === 'starting') command.status = 'running'
      this.writeLog(entry, `# pid: ${command.pid}\n`)
      const startRecord = this.resourceRecord(sessionId, command, 'start', concurrency)
      this.writeLog(entry, `# concurrency: ${startRecord.concurrency} (peak ${startRecord.peakConcurrency}, limit ${startRecord.concurrencyLimit})\n`)
      this.recordResource(startRecord)
      this.publish(sessionId)
    } catch (error) {
      const startError = error instanceof Error ? error.message : String(error)
      command.error = startError
      if (entry.execution) {
        try { await entry.execution.stop() } catch { command.status = 'stop_failed'; this.closeLog(entry); this.publish(sessionId); return { ...command } }
      }
      command.error = startError
      command.status = 'failed'
      command.endedAt = Date.now()
      this.closeLog(entry)
      this.publish(sessionId)
    }
    return { ...command }
  }

  async stop(sessionId: string, commandId: string): Promise<AgentBackgroundCommandStopResult> {
    const entry = this.entries(sessionId).get(commandId)
    if (!entry || !entry.execution || !isAgentBackgroundCommandActive(entry.command)) return { accepted: false, reason: 'not_running', command: entry ? { ...entry.command } : undefined }
    if (entry.stopPromise) return { accepted: false, reason: 'already_stopping', command: { ...entry.command } }
    entry.command.status = 'stopping'
    entry.command.error = undefined
    this.publish(sessionId)
    const execution = entry.execution
    entry.stopPromise = (async () => {
      try {
        await execution.stop()
        const result = await execution.exited
        entry.command.status = 'stopped'
        entry.command.exitCode = result.exitCode
        entry.command.endedAt = Date.now()
        entry.command.error = undefined
        entry.execution = undefined
        this.publish(sessionId)
        return { accepted: true, command: { ...entry.command } }
      } catch (error) {
        entry.command.status = 'stop_failed'
        entry.command.error = error instanceof Error ? error.message : String(error)
        this.publish(sessionId)
        return { accepted: false, reason: 'stop_failed' as const, command: { ...entry.command } }
      } finally { entry.stopPromise = undefined }
    })()
    return entry.stopPromise
  }

  /**
   * 会话被 abort / 新 turn 接管 / 运行时关闭时，终止该会话仍在运行的全部后台命令。
   * 后台命令的子进程树由执行器持有（Job Object / 进程组），只有显式 stop 才能保证不残留。
   */
  async stopAllForSession(sessionId: string): Promise<void> {
    const entries = this.entries(sessionId)
    await Promise.all([...entries.values()]
      .filter((entry) => entry.execution)
      .map((entry) => entry.stopPromise ?? this.stop(sessionId, entry.command.id)))
  }

  async shutdown(permanent = true): Promise<void> {
    if (permanent) this.closing = true
    await Promise.all([...this.sessions.entries()].flatMap(([sessionId, entries]) => [...entries.values()]
      .filter((entry) => entry.execution).map((entry) => entry.stopPromise ?? this.stop(sessionId, entry.command.id))))
    // 停止动作可能因执行器丢失控制权而未走到退出回调；这里兜底关闭日志流，避免残留打开的文件句柄。
    for (const entries of this.sessions.values()) {
      for (const entry of entries.values()) this.closeLog(entry, '\n# closed: 服务关闭时兜底关闭日志流\n')
    }
    // 等日志真正落盘再返回：退出流程紧随其后，未 flush 的尾部记录会直接丢失。
    await this.flushLogs()
    for (const sessionId of this.sessions.keys()) this.save(sessionId)
  }

  private publish(sessionId: string): void {
    const entries = this.entries(sessionId)
    const finished = [...entries.values()].filter((entry) => !isAgentBackgroundCommandActive(entry.command))
    for (const entry of finished.slice(0, Math.max(0, finished.length - 30))) entries.delete(entry.command.id)
    this.options.onChanged?.(sessionId, this.list(sessionId))
    this.save(sessionId)
  }

  private scheduleSave(sessionId: string): void {
    if (this.saveTimers.has(sessionId)) return
    const timer = setTimeout(() => { this.saveTimers.delete(sessionId); this.save(sessionId) }, 1_000)
    timer.unref()
    this.saveTimers.set(sessionId, timer)
  }

  private save(sessionId: string): void {
    const timer = this.saveTimers.get(sessionId)
    if (timer) clearTimeout(timer)
    this.saveTimers.delete(sessionId)
    try {
      this.options.store?.write(sessionId, [...this.entries(sessionId).values()].map(({ command, output, truncated }) => ({ command: { ...command }, output, truncated })))
    } catch (error) { console.error('[后台命令] 保存状态失败', error) }
  }
}
