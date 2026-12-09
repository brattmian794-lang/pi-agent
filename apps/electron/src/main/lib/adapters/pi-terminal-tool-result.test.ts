import { describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createShellRunMonitor,
  createSupervisedShellOperations,
  createTerminalToolResultMessage,
  formatShellRunSummary,
  settleInFlightToolCalls,
  type SupervisedShellOptions,
} from './pi-agent-adapter'

const isWindows = process.platform === 'win32'

/** 被测命令必须真的派生孙进程，并且父 shell 自己也保持存活，否则测不到「整棵树」。 */
function writeHeartbeatFixture(): { dir: string; command: string; heartbeat: string } {
  const dir = mkdtempSync(join(tmpdir(), 'proma-tree-'))
  const heartbeat = join(dir, 'heartbeat.log')
  // 临时目录路径不含空格，用绝对路径避免内层 Shell 解析相对路径失败。
  if (isWindows) {
    const script = join(dir, 'heartbeat.bat')
    // 批处理不间断追加心跳；被终止后文件立即停止增长。
    writeFileSync(script, '@echo off\r\n:loop\r\necho x>>heartbeat.log\r\ngoto loop\r\n')
    return {
      dir,
      heartbeat,
      command: `start /b cmd /c ${script} & ping -n 600 127.0.0.1 >nul`,
    }
  }
  const script = join(dir, 'heartbeat.sh')
  writeFileSync(script, 'while true; do echo x >> heartbeat.log; sleep 0.05; done\n')
  return { dir, heartbeat, command: `sh ${script} & echo started; wait` }
}

/** 只用系统自带 shell；参数里不带引号，避免监督器的命令行转义破坏嵌套命令。 */
function shellOptions(): SupervisedShellOptions {
  return isWindows
    ? { resolveShellConfig: () => ({ shell: 'cmd.exe', args: ['/c'] }) }
    : { resolveShellConfig: () => ({ shell: '/bin/sh', args: ['-c'] }) }
}

function exec(
  command: string,
  cwd: string,
  options: { timeout?: number; signal?: AbortSignal } = {},
): Promise<{ exitCode: number | null }> {
  return createSupervisedShellOperations(shellOptions()).exec(command, cwd, {
    onData: () => { /* 输出内容由日志断言覆盖 */ },
    timeout: options.timeout,
    signal: options.signal,
  })
}

/** 心跳文件仍在增长说明子树还活着；停止增长说明整棵树已被终止。 */
function isStillGrowing(heartbeat: string, sampleMs: number): boolean {
  if (!existsSync(heartbeat)) return false
  const before = statSync(heartbeat).size
  const deadline = Date.now() + sampleMs
  while (Date.now() < deadline) { /* 采样窗口内持续观察 */ }
  return statSync(heartbeat).size > before
}

/** 等心跳文件出现，证明孙进程确实被派生出来了（否则「已终止」是空断言）。 */
async function waitForHeartbeat(heartbeat: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(heartbeat) && statSync(heartbeat).size > 0) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

describe('工具调用终态 toolResult', () => {
  it('Given 用户中止 When 补写终态 Then 生成唯一一条 is_error 的 tool_result', () => {
    const message = createTerminalToolResultMessage('call-1', 'Bash', 'session-1', 'aborted') as unknown as {
      type: string
      message: { content: Array<{ type: string; tool_use_id: string; is_error: boolean; content: Array<{ text: string }> }> }
      session_id: string
    }
    expect(message.type).toBe('user')
    expect(message.session_id).toBe('session-1')
    expect(message.message.content).toHaveLength(1)
    expect(message.message.content[0]!.type).toBe('tool_result')
    expect(message.message.content[0]!.tool_use_id).toBe('call-1')
    expect(message.message.content[0]!.is_error).toBe(true)
    expect(message.message.content[0]!.content[0]!.text).toContain('中止')
  })

  it('Given 新消息接管 When 补写终态 Then 文案区分接管与中止', () => {
    const message = createTerminalToolResultMessage('call-2', 'Bash', 'session-1', 'interrupted') as unknown as {
      message: { content: Array<{ content: Array<{ text: string }> }> }
    }
    expect(message.message.content[0]!.content[0]!.text).toContain('接管')
  })

  it('Given 仍有未收尾的工具调用 When 收敛终态 Then 每个调用只补写一次', () => {
    const pushed: unknown[] = []
    const active = {
      inFlightToolCalls: new Map([['call-a', 'Bash'], ['call-b', 'PowerShell']]),
      settledToolCallIds: new Set<string>(),
      sdkSessionId: 'session-1',
      eventQueue: { push: (value: unknown) => { pushed.push(value) } },
    }
    expect(settleInFlightToolCalls(active, 'aborted')).toEqual(['call-a', 'call-b'])
    expect(pushed).toHaveLength(2)
    expect(active.inFlightToolCalls.size).toBe(0)
    // abort 与 agent_end 可能先后触发，重复收敛不得产生重复结果。
    expect(settleInFlightToolCalls(active, 'aborted')).toEqual([])
    expect(pushed).toHaveLength(2)
  })

  it('Given 已正常结束的调用 When 收敛终态 Then 不重复补写', () => {
    const pushed: unknown[] = []
    const active = {
      inFlightToolCalls: new Map<string, string>(),
      settledToolCallIds: new Set<string>(),
      sdkSessionId: 'session-1',
      eventQueue: { push: (value: unknown) => { pushed.push(value) } },
    }
    expect(settleInFlightToolCalls(active, 'interrupted')).toEqual([])
    expect(pushed).toEqual([])
  })
})

describe('前台 Shell 运行期信息', () => {
  it('Given 命令产生输出 When 结束运行 Then 日志与文案包含 PID、时长、日志路径与最后输出时间', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proma-shell-'))
    const monitor = createShellRunMonitor('echo hello', dir)
    monitor.record(Buffer.from('hello\n', 'utf8'))
    const summary = monitor.finish(4242)
    expect(summary.pid).toBe(4242)
    expect(summary.outputBytes).toBe(6)
    expect(summary.lastOutputAt).toBeGreaterThan(0)
    // 日志流是异步落盘的，等写完再断言内容。
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(existsSync(summary.logPath)).toBe(true)
    expect(readFileSync(summary.logPath, 'utf8')).toContain('hello')
    const text = formatShellRunSummary(summary)
    expect(text).toContain('PID：4242')
    expect(text).toContain('已运行时长：')
    expect(text).toContain(`日志路径：${summary.logPath}`)
    expect(text).toContain('最后输出时间：')
  })

  it('Given 尚未输出 When 结束运行 Then 最后输出时间如实标注为尚无输出', () => {
    const monitor = createShellRunMonitor('true', mkdtempSync(join(tmpdir(), 'proma-shell-')))
    expect(formatShellRunSummary(monitor.finish())).toContain('最后输出时间：尚无输出')
  })
})

describe('派生子进程树的终止', () => {
  it('Given 派生子进程树 When 超时 Then 抛出 timeout 终态且整棵子树被终止', async () => {
    const fixture = writeHeartbeatFixture()
    await expect(exec(fixture.command, fixture.dir, { timeout: 12 })).rejects.toThrow(/^timeout:12$/)
    // 先证明子树确实被派生过，再断言它已消失，避免「从未启动」伪装成「已终止」。
    expect(await waitForHeartbeat(fixture.heartbeat, 1_500)).toBe(true)
    expect(isStillGrowing(fixture.heartbeat, 1_500)).toBe(false)
  }, 60_000)

  it('Given 派生子进程树 When 用户中止 Then 抛出 aborted 终态且整棵子树被终止', async () => {
    const fixture = writeHeartbeatFixture()
    const controller = new AbortController()
    const running = exec(fixture.command, fixture.dir, { signal: controller.signal })
    const abortTimer = setTimeout(() => controller.abort(), 12_000)
    try {
      await expect(running).rejects.toThrow('aborted')
    } finally {
      clearTimeout(abortTimer)
    }
    expect(await waitForHeartbeat(fixture.heartbeat, 1_500)).toBe(true)
    expect(isStillGrowing(fixture.heartbeat, 1_500)).toBe(false)
  }, 60_000)

  it('Given 已中止的信号 When 执行前台命令 Then 立即返回 aborted 终态', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proma-tree-'))
    await expect(exec('echo hello', dir, { signal: AbortSignal.abort() })).rejects.toThrow('aborted')
  }, 30_000)
})
