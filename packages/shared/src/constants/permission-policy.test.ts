import { describe, expect, test } from 'bun:test'
import { PROMA_DEFAULT_PERMISSION_MODE, migratePermissionMode, resolveInitialPermissionMode } from '../types/agent'
import { classifyPowerShellCommand } from './permission-rules'

describe('交互默认权限与 PowerShell 辅助分类', () => {
  test('Given 交互新会话 When 读取默认权限 Then 使用计划模式', () => {
    expect(PROMA_DEFAULT_PERMISSION_MODE).toBe('plan')
  })

  test('Given 历史 auto 或非法模式 When 迁移 Then 仍落到完全自动而不是交互默认值', () => {
    expect(migratePermissionMode('auto')).toBe('bypassPermissions')
    expect(migratePermissionMode('unknown')).toBe('bypassPermissions')
    expect(migratePermissionMode('plan')).toBe('plan')
  })

  test('Given 已持久化的完全自动 When 下一轮没有覆盖 Then 保持完全自动', () => {
    expect(resolveInitialPermissionMode({ persisted: 'bypassPermissions' })).toBe('bypassPermissions')
    expect(resolveInitialPermissionMode({})).toBe('plan')
    expect(resolveInitialPermissionMode({ override: 'bypassPermissions', persisted: 'plan' })).toBe('bypassPermissions')
  })

  test('Given Get-Content -Raw When 分类 Then 不因 rm 前缀误判为变更', () => {
    expect(classifyPowerShellCommand('Get-Content -Raw README.md')).toBe('read-only-hint')
  })

  test('Given 显式只读 cmdlet When 分类 Then 给出只读提示', () => {
    expect(classifyPowerShellCommand('Get-Content README.md')).toBe('read-only-hint')
    expect(classifyPowerShellCommand('git status')).toBe('read-only-hint')
  })

  test('Given 变更 cmdlet、管道或别名 When 分类 Then 不声称只读', () => {
    expect(classifyPowerShellCommand('Remove-Item tmp')).toBe('mutating-hint')
    expect(classifyPowerShellCommand('Get-Content a | Remove-Item')).toBe('unclassified')
    expect(classifyPowerShellCommand('gci')).toBe('unclassified')
    expect(classifyPowerShellCommand('git push')).toBe('mutating-hint')
    expect(classifyPowerShellCommand('rm file')).toBe('mutating-hint')
  })
})
