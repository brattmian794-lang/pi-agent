import { describe, expect, it } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackgroundCommandService, type BackgroundCommandResourceRecord } from './background-command-service'
import { BackgroundCommandStore } from './background-command-store'
import type { BackgroundCommandExecution, BackgroundCommandExecutionInput } from './background-command-executor'

function fixture() {
  let resolveExit!: (value: { exitCode: number | null }) => void
  let resolveReady!: (value: number) => void
  let rejectReady!: (error: Error) => void
  let attempts = 0
  let failure = false
  let output: ((text: string) => void) | undefined
  const execution: BackgroundCommandExecution = {
    ready: new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject }),
    exited: new Promise((resolve) => { resolveExit = resolve }),
    stop: async () => { attempts++; if (failure) throw new Error('控制通道失败'); resolveExit({ exitCode: 143 }) },
  }
  return {
    execute: (input: BackgroundCommandExecutionInput) => { output = input.onOutput; return execution },
    ready: () => resolveReady(12345), failStart: () => rejectReady(new Error('启动失败')),
    exit: resolveExit, write: (text: string) => output?.(text), failStop: (value: boolean) => { failure = value },
    get attempts() { return attempts },
  }
}
const request = { command: 'python -m http.server', cwd: process.cwd() }

describe('独立后台命令服务', () => {
  it('Given 启动中命令 When 启动确认、确认停止 Then 发布完整状态并保留已停止终态', async () => {
    const child = fixture()
    const states: string[] = []
    const service = new BackgroundCommandService({ execute: child.execute, onChanged: (_session, commands) => states.push(commands[0]!.status) })
    const starting = service.start('a', request)
    expect(service.list('a')[0]!.status).toBe('starting')
    child.ready()
    const command = await starting
    expect(command.status).toBe('running')
    child.write('ready\n')
    const result = await service.stop('a', command.id)
    expect(result).toMatchObject({ accepted: true, command: { id: command.id, status: 'stopped' } })
    expect(service.list('a')[0]!.status).toBe('stopped')
    expect(service.details('a', command.id)?.output).toBe('ready\n')
    expect(states).toContain('stopping')
    expect(child.attempts).toBe(1)
    expect((await service.stop('a', command.id)).reason).toBe('not_running')
    await service.shutdown()
  })

  it('Given 用户未确认或其他会话访问 When 查询和停止 Then 不发送停止信号、不泄露输出', async () => {
    const child = fixture()
    const service = new BackgroundCommandService({ execute: child.execute })
    child.ready()
    const command = await service.start('a', request)
    expect(child.attempts).toBe(0)
    expect(service.list('b')).toEqual([])
    expect(service.details('b', command.id)).toBeNull()
    expect(await service.stop('b', command.id)).toMatchObject({ accepted: false, reason: 'not_running' })
    expect(child.attempts).toBe(0)
    await service.shutdown()
  })

  it('Given 停止失败 When 重试 Then 保留错误与控制权，成功后转为已停止', async () => {
    const child = fixture()
    const service = new BackgroundCommandService({ execute: child.execute })
    child.ready()
    const command = await service.start('a', request)
    child.failStop(true)
    expect(await service.stop('a', command.id)).toMatchObject({ accepted: false, reason: 'stop_failed', command: { status: 'stop_failed', error: '控制通道失败' } })
    child.failStop(false)
    expect(await service.stop('a', command.id)).toMatchObject({ accepted: true, command: { status: 'stopped' } })
    expect(child.attempts).toBe(2)
    await service.shutdown()
  })

  it('Given 两个停止请求竞争 When 第一次尚未结束 Then 第二次不会重复发送控制信号', async () => {
    const child = fixture()
    let finishStop!: () => void
    let calls = 0
    const service = new BackgroundCommandService({ execute: (input) => {
      const execution = child.execute(input)
      return { ...execution, stop: async () => { calls++; await new Promise<void>((resolve) => { finishStop = resolve }); child.exit({ exitCode: 143 }) } }
    } })
    child.ready()
    const command = await service.start('a', request)
    const first = service.stop('a', command.id)
    expect(await service.stop('a', command.id)).toMatchObject({ accepted: false, reason: 'already_stopping' })
    finishStop()
    expect((await first).command?.status).toBe('stopped')
    expect(calls).toBe(1)
    await service.shutdown()
  })

  it('Given 自然退出与启动失败 When 服务接收退出 Then 保留退出码、输出和准确终态', async () => {
    const child = fixture()
    const service = new BackgroundCommandService({ execute: child.execute })
    child.ready()
    const command = await service.start('a', request)
    child.exit({ exitCode: 7 })
    await Promise.resolve()
    expect(service.details('a', command.id)?.command).toMatchObject({ status: 'failed', exitCode: 7 })
    await service.shutdown()
    const broken = fixture()
    const failed = new BackgroundCommandService({ execute: broken.execute })
    const starting = failed.start('a', request)
    broken.failStart()
    expect(await starting).toMatchObject({ status: 'failed', error: '启动失败' })
    await failed.shutdown()
  })

  it('Given 输出持续增长且应用重启 When 读取历史 Then 截断输出且旧活动记录变为已中断，不能停止旧PID', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'proma-background-store-'))
    try {
      const store = new BackgroundCommandStore(directory)
      const child = fixture()
      const service = new BackgroundCommandService({ store, execute: child.execute })
      child.ready()
      const command = await service.start('a', request)
      child.write('x'.repeat(100_000))
      const failedStop = service.stop('b', command.id)
      await failedStop
      // 显式写入运行快照，模拟进程意外结束前最后一次持久化。
      const details = service.details('a', command.id)!
      store.write('a', [details])
      expect(details.output).toHaveLength(65_536)
      expect(details.truncated).toBe(true)
      const restored = new BackgroundCommandService({ store })
      expect(restored.list('a')[0]!.status).toBe('interrupted')
      expect((await restored.stop('a', command.id)).reason).toBe('not_running')
      expect(child.attempts).toBe(0)
      await service.shutdown()
      await restored.shutdown()
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
})

it('Given 用户停止仍在进行 When 应用退出 Then 等待原停止请求完成且不重复发信号', async () => {
  const child = fixture()
  let finishStop!: () => void
  let calls = 0
  const service = new BackgroundCommandService({ execute: (input) => ({
    ...child.execute(input),
    stop: async () => {
      calls++
      await new Promise<void>((resolve) => { finishStop = resolve })
      child.exit({ exitCode: 143 })
    },
  }) })
  child.ready()
  const command = await service.start('a', request)
  const stopping = service.stop('a', command.id)
  let closed = false
  const shutdown = service.shutdown().then(() => { closed = true })
  await Promise.resolve()
  expect(closed).toBe(false)
  expect(calls).toBe(1)
  finishStop()
  await stopping
  await shutdown
  expect(closed).toBe(true)
  expect(service.list('a')[0]!.status).toBe('stopped')
})

describe('重量级验证的并发护栏与资源记录', () => {
  it('Given 同会话依次启动两条命令 When 一条正常退出、一条失败 Then 记录并发数、峰值、退出码与资源信息', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'proma-background-concurrency-'))
    try {
      const records: BackgroundCommandResourceRecord[] = []
      const children: ReturnType<typeof fixture>[] = []
      const service = new BackgroundCommandService({
        logDirectory: directory,
        recordResource: (record) => records.push(record),
        execute: (input) => { const child = fixture(); children.push(child); return child.execute(input) },
      })
      const firstStarting = service.start('a', request)
      children[0]!.ready()
      const first = await firstStarting
      const secondStarting = service.start('a', request)
      children[1]!.ready()
      await secondStarting

      const starts = records.filter((record) => record.phase === 'start')
      expect(starts.map((record) => record.concurrency)).toEqual([1, 2])
      expect(starts[starts.length - 1]!.peakConcurrency).toBe(2)
      expect(starts[0]!.concurrencyLimit).toBe(12)
      expect(starts.every((record) => record.rssMb > 0 && Number.isInteger(record.activeResourceCount))).toBe(true)

      children[1]!.exit({ exitCode: 0 })
      children[0]!.exit({ exitCode: 7 })
      await Promise.resolve()
      await Promise.resolve()

      const ends = records.filter((record) => record.phase === 'end')
      expect(ends).toHaveLength(2)
      const failedEnd = ends.find((record) => record.commandId === first.id)!
      expect(failedEnd.exitCode).toBe(7)
      expect(failedEnd.durationMs).toBeGreaterThanOrEqual(0)
      expect(failedEnd.activeResourceCount).toBeGreaterThanOrEqual(-1)
      expect(service.list('a').map((command) => command.status)).toEqual(['exited', 'failed'])

      // shutdown 会等日志落盘，因此可直接断言并发与退出码记录已经写进日志文件。
      await service.shutdown()
      const log = await readFile(join(directory, `proma-background-${first.id}.log`), 'utf8')
      expect(log).toContain('# concurrency: 1 (peak 2, limit 12)')
      expect(log).toContain('# exitCode: 7')
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it('Given 受控并发上限为 1 When 启动第二条命令 Then 拒绝启动、不派生进程且不产生新的并发记录', async () => {
    const records: BackgroundCommandResourceRecord[] = []
    const children: ReturnType<typeof fixture>[] = []
    const service = new BackgroundCommandService({
      maxConcurrentCommands: 1,
      recordResource: (record) => records.push(record),
      execute: (input) => { const child = fixture(); children.push(child); return child.execute(input) },
    })
    const starting = service.start('a', request)
    children[0]!.ready()
    await starting
    await expect(service.start('a', request)).rejects.toThrow('最多同时运行 1 条后台命令')
    expect(children).toHaveLength(1)
    expect(records).toHaveLength(1)
    expect(records[0]!.concurrencyLimit).toBe(1)
    await service.shutdown()
    expect(() => new BackgroundCommandService({ maxConcurrentCommands: 0 })).toThrow(RangeError)
  })

  it('Given 应用退出时仍有运行中命令 When 关闭服务 Then 日志流关闭并记录退出码与资源信息', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'proma-background-teardown-'))
    try {
      const records: BackgroundCommandResourceRecord[] = []
      const child = fixture()
      const service = new BackgroundCommandService({
        logDirectory: directory,
        recordResource: (record) => records.push(record),
        execute: child.execute,
      })
      const starting = service.start('a', request)
      child.ready()
      const command = await starting
      await service.shutdown()
      expect(service.list('a')[0]!.status).toBe('stopped')
      const log = await readFile(join(directory, `proma-background-${command.id}.log`), 'utf8')
      expect(log).toContain('# exitCode: 143')
      expect(log).toMatch(/# resource: rss=\d+MB, activeResources=-?\d+/)
      expect(records.filter((record) => record.phase === 'end')).toHaveLength(1)
      // 兜底关闭是幂等的：重复 shutdown 不抛错、不重复记录、不残留待关闭日志。
      await service.shutdown()
      expect(records.filter((record) => record.phase === 'end')).toHaveLength(1)
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it('Given 会话内两条命令仍在运行 When 终止该会话全部命令 Then 两条都转为已停止且各只发一次停止信号', async () => {
    const children: ReturnType<typeof fixture>[] = []
    const service = new BackgroundCommandService({
      maxConcurrentCommands: 4,
      recordResource: () => { /* 本用例只关心终态 */ },
      execute: (input) => { const child = fixture(); children.push(child); return child.execute(input) },
    })
    const firstStarting = service.start('a', request)
    children[0]!.ready()
    await firstStarting
    const secondStarting = service.start('a', request)
    children[1]!.ready()
    await secondStarting
    await service.stopAllForSession('a')
    expect(service.list('a').map((command) => command.status)).toEqual(['stopped', 'stopped'])
    expect(children.map((child) => child.attempts)).toEqual([1, 1])
    await service.shutdown()
  })
})

describe('验证档位记录（test:changed / test:targeted / test:full）', () => {
  it('Given 带档位的验证命令 When 启动并退出 Then 档位进入命令状态、资源记录与命令日志', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'proma-background-tier-'))
    try {
      const records: BackgroundCommandResourceRecord[] = []
      const children: ReturnType<typeof fixture>[] = []
      const service = new BackgroundCommandService({
        logDirectory: directory,
        recordResource: (record) => records.push(record),
        execute: (input) => { const child = fixture(); children.push(child); return child.execute(input) },
      })
      const starting = service.start('a', { ...request, verificationTier: 'full' })
      children[0]!.ready()
      const command = await starting
      expect(command.verificationTier).toBe('full')
      expect(service.list('a')[0]!.verificationTier).toBe('full')
      expect(records[0]!.verificationTier).toBe('full')

      children[0]!.exit({ exitCode: 1 })
      await Promise.resolve()
      await Promise.resolve()
      expect(records.filter((record) => record.phase === 'end')[0]!.verificationTier).toBe('full')
      expect(service.list('a')[0]!.status).toBe('failed')

      await service.shutdown()
      const log = await readFile(join(directory, `proma-background-${command.id}.log`), 'utf8')
      expect(log).toContain('# verificationTier: full')
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it('Given 普通命令（不带档位）When 启动 Then 不产生档位字段，避免把非验证命令算进分层统计', async () => {
    const records: BackgroundCommandResourceRecord[] = []
    const child = fixture()
    const service = new BackgroundCommandService({ recordResource: (record) => records.push(record), execute: child.execute })
    const starting = service.start('a', request)
    child.ready()
    const command = await starting
    expect(command.verificationTier).toBeUndefined()
    expect(records[0]).not.toHaveProperty('verificationTier')
    await service.shutdown()
  })

  it('Given 非法档位 When 启动 Then 抛错且不派生进程、不产生记录', async () => {
    const records: BackgroundCommandResourceRecord[] = []
    const children: ReturnType<typeof fixture>[] = []
    const service = new BackgroundCommandService({
      recordResource: (record) => records.push(record),
      execute: (input) => { const child = fixture(); children.push(child); return child.execute(input) },
    })
    const invalidTier = 'quick' as unknown as 'full'
    await expect(service.start('a', { ...request, verificationTier: invalidTier })).rejects.toThrow('验证档位无效')
    expect(children).toHaveLength(0)
    expect(records).toHaveLength(0)
    await service.shutdown()
  })
})
