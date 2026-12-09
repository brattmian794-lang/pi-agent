import { describe, expect, test } from 'bun:test'
import {
  buildWindowsCommandLine,
  buildWslBashArgs,
  buildWslProcessGroupBashArgs,
  resolveWindowsExecutable,
  windowsPathToWslPath,
} from './pi-agent-adapter'

describe('Pi WSL Bash', () => {
  test('Given a Windows workspace path When building WSL Bash arguments Then uses its mounted Linux path', () => {
    expect(buildWslBashArgs(
      { wslDistro: 'Ubuntu-24.04' },
      'C:\\Users\\alice\\Workspace\\project',
      'pwd',
      undefined,
    )).toEqual([
      '--distribution',
      'Ubuntu-24.04',
      '--cd',
      '/mnt/c/Users/alice/Workspace/project',
      '--exec',
      'bash',
      '-lc',
      'pwd',
    ])
  })

  test('Given a Linux path When converting for WSL Then leaves it unchanged', () => {
    expect(windowsPathToWslPath('/home/alice/project')).toBe('/home/alice/project')
  })

  test('Given 需要终止进程树 When 构建参数 Then 用 setsid 建立独立进程组并回报组 ID', () => {
    const args = buildWslProcessGroupBashArgs(
      { wslDistro: 'Ubuntu-24.04' },
      'C:\\Users\\alice\\Workspace\\project',
      'sleep 60',
      undefined,
      'PROMA_WSL_PGID_abc',
    )
    expect(args).toContain('setsid')
    expect(args).toContain('--wait')
    expect(args[args.indexOf('--exec') + 1]).toBe('setsid')
    expect(args[args.length - 1]).toContain('PROMA_WSL_PGID_abc')
  })
})

describe('Windows Job Object 命令行', () => {
  test('Given cmd.exe When 拼命令行 Then 命令部分不加引号，避免 cmd 把引号当成命令名', () => {
    expect(buildWindowsCommandLine('C:\\Windows\\System32\\cmd.exe', ['/c', 'echo hello']))
      .toBe('"C:\\Windows\\System32\\cmd.exe" /c echo hello')
  })

  test('Given 其他 Shell When 拼命令行 Then 逐参数加引号以保留空格', () => {
    expect(buildWindowsCommandLine('C:\\Program Files\\Git\\bin\\bash.exe', ['-c', 'echo hello world']))
      .toBe('"C:\\Program Files\\Git\\bin\\bash.exe" "-c" "echo hello world"')
  })

  test('Given 裸可执行名 When 解析 Then 在 PATH 中找到绝对路径', () => {
    const resolved = resolveWindowsExecutable('cmd.exe', { PATH: 'C:\\Windows\\System32' })
    expect(resolved.toLowerCase()).toBe('c:\\windows\\system32\\cmd.exe')
  })

  test('Given 已是绝对路径 When 解析 Then 原样返回', () => {
    expect(resolveWindowsExecutable('C:\\tools\\bash.exe', {})).toBe('C:\\tools\\bash.exe')
  })

  test('Given PATH 中找不到 When 解析 Then 回退到原名以便上层报错', () => {
    expect(resolveWindowsExecutable('proma-missing-shell.exe', { PATH: 'C:\\nonexistent' }))
      .toBe('proma-missing-shell.exe')
  })
})
