import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const orchestratorSource = readFileSync(new URL('./agent-orchestrator.ts', import.meta.url), 'utf-8')

describe('计划模式 PowerShell 不自动放行', () => {
  test('Given 计划模式 PowerShell When 只读或未分类 Then 逐次确认，变更提示拒绝', () => {
    const branch = orchestratorSource.slice(
      orchestratorSource.indexOf("if (toolName === 'PowerShell' && currentMode !== 'bypassPermissions')"),
      orchestratorSource.indexOf('// ── 普通工具的权限分派'),
    )
    expect(branch).toContain("classifyPowerShellCommand(command) === 'mutating-hint'")
    expect(branch).toContain('requestSingleApproval')
    expect(branch).not.toContain("behavior: 'allow'")
    expect(orchestratorSource).toContain('resolveInitialPermissionMode({')
    expect(orchestratorSource).toContain('persisted: sessionMeta?.permissionMode')
  })
})
