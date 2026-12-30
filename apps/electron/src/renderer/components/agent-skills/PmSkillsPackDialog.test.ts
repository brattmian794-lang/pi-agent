import { describe, expect, test } from 'bun:test'
import type { PmSkillsPackInfo, PmSkillsPackWorkflow } from '@proma/shared'
import { getInstallButtonLabel, getPmSkillsPackPendingCounts, groupByDomain } from './PmSkillsPackDialog'

function workflow(name: string, domain: string, overrides: Partial<PmSkillsPackWorkflow> = {}): PmSkillsPackWorkflow {
  return {
    id: `${domain}/${name}`,
    slug: `pm-wf-${name}`,
    name,
    domain,
    description: `${name} description`,
    label: name,
    summary: `${name} 说明`,
    inputLabel: '主题',
    installed: false,
    updateAvailable: false,
    ...overrides,
  }
}

function info(workflows: PmSkillsPackWorkflow[]): PmSkillsPackInfo {
  return {
    available: true,
    packId: 'pm-skills',
    version: '2.3.0',
    sourceUrl: 'https://github.com/phuryn/pm-skills',
    sourceCommit: '9af7bfd0bc47fdad43c2eaa7a43cd13918e7aaef',
    workflowCount: workflows.length,
    installedCount: workflows.filter((item) => item.installed).length,
    updatableCount: workflows.filter((item) => item.updateAvailable).length,
    workflows,
  }
}

describe('PM 工作流弹窗状态', () => {
  test('给定跨领域工作流，应按首次出现顺序分组并保持组内顺序', () => {
    const groups = groupByDomain([
      workflow('sprint', 'pm-execution'),
      workflow('write-prd', 'pm-execution'),
      workflow('write-query', 'pm-data-analytics'),
      workflow('plan-okrs', 'pm-execution'),
    ])
    expect(groups.map((group) => group.domain)).toEqual(['pm-execution', 'pm-data-analytics'])
    expect(groups[0]?.workflows.map((item) => item.name)).toEqual(['sprint', 'write-prd', 'plan-okrs'])
    expect(groups[1]?.workflows.map((item) => item.name)).toEqual(['write-query'])
    expect(groupByDomain([])).toEqual([])
  })

  test('给定空项目或仅有当前版本，应提示安装全部或已全部安装', () => {
    const missing = [workflow('sprint', 'pm-execution'), workflow('write-query', 'pm-data-analytics')]
    expect(getInstallButtonLabel(info(missing))).toBe('安装 2 个工作流')
    const current = missing.map((item) => ({ ...item, installed: true, enabled: true }))
    expect(getPmSkillsPackPendingCounts(info(current))).toEqual({ installable: 0, updatable: 0, blocked: 0 })
    expect(getInstallButtonLabel(info(current))).toBe('已全部安装')
  })

  test('给定新增与可更新项，应合并计数并分别提示安装、更新或同步', () => {
    const mixed = [
      workflow('sprint', 'pm-execution', { installed: true, enabled: true }),
      workflow('write-prd', 'pm-execution', { installed: true, enabled: true, updateAvailable: true }),
      workflow('write-query', 'pm-data-analytics'),
    ]
    expect(getPmSkillsPackPendingCounts(info(mixed))).toEqual({ installable: 1, updatable: 1, blocked: 0 })
    expect(getInstallButtonLabel(info(mixed))).toBe('同步 2 个工作流')
    expect(getInstallButtonLabel(info([mixed[0]!, mixed[1]!]))).toBe('更新 1 个工作流')
    expect(getInstallButtonLabel(info([mixed[0]!, mixed[2]!]))).toBe('安装 1 个工作流')
  })

  test('给定同名自建 Skill，应将其排除出待安装数量并单独计数', () => {
    const conflicts = [
      workflow('sprint', 'pm-execution', { installed: true, enabled: true }),
      workflow('write-prd', 'pm-execution', { conflict: true }),
    ]
    expect(getPmSkillsPackPendingCounts(info(conflicts))).toEqual({ installable: 0, updatable: 0, blocked: 1 })
    expect(getInstallButtonLabel(info(conflicts))).toBe('没有可同步项')

    const mixed = [...conflicts, workflow('write-query', 'pm-data-analytics')]
    expect(getPmSkillsPackPendingCounts(info(mixed))).toEqual({ installable: 1, updatable: 0, blocked: 1 })
    expect(getInstallButtonLabel(info(mixed))).toBe('安装 1 个工作流')
  })
})
