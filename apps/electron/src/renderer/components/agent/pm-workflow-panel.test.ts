import { describe, expect, test } from 'bun:test'
import type { PmSkillsPackWorkflow } from '@proma/shared'
import {
  buildPmWorkflowSendPreview,
  buildPmWorkflowTopicPlaceholder,
  buildPmWorkflowUserMessage,
  selectEnabledPmWorkflows,
} from './pm-workflow-panel'

function workflow(overrides: Partial<PmSkillsPackWorkflow> = {}): PmSkillsPackWorkflow {
  return {
    id: 'pm-product-discovery/write-prd',
    slug: 'pm-wf-write-prd',
    name: 'write-prd',
    domain: 'pm-product-discovery',
    description: 'Write a product requirements document',
    argumentHint: '<topic>',
    label: '写需求说明',
    summary: '把想法整理成可以开工的需求说明。',
    inputLabel: '要写的主题',
    installed: true,
    updateAvailable: false,
    enabled: true,
    ...overrides,
  }
}

describe('会话工作流面板', () => {
  test('只保留已安装且已启用的工作流', () => {
    const enabled = workflow()
    const disabled = workflow({ slug: 'pm-wf-disabled', installed: true, enabled: false })
    const missing = workflow({ slug: 'pm-wf-missing', installed: false, enabled: true })
    const unspecified = workflow({ slug: 'pm-wf-unknown', enabled: undefined })

    expect(selectEnabledPmWorkflows([enabled, disabled, missing, unspecified]).map((item) => item.slug))
      .toEqual(['pm-wf-write-prd'])
    expect(selectEnabledPmWorkflows([])).toEqual([])
  })

  test('可见消息使用中文名和主题，不包含 slug', () => {
    const message = buildPmWorkflowUserMessage(' 写需求说明 ', ' 企业客户 SSO ')
    expect(message).toBe('用工作流「写需求说明」处理：企业客户 SSO')
    expect(message).not.toContain('pm-wf-')
    expect(message).not.toContain('/skill:')
  })

  test('空主题不能组成可发送消息', () => {
    expect(buildPmWorkflowUserMessage('写需求说明', '   ').endsWith('：')).toBe(true)
    expect(buildPmWorkflowUserMessage('写需求说明', '   ').split('：')[1]).toBe('')
  })

  test('发送前确认展示中文名和完整消息，空主题不能确认', () => {
    const preview = buildPmWorkflowSendPreview(' 写需求说明 ', ' 企业客户 SSO ')
    expect(preview).toEqual({
      label: '写需求说明',
      topic: '企业客户 SSO',
      message: '用工作流「写需求说明」处理：企业客户 SSO',
    })
    expect(preview?.message).not.toContain('pm-wf-')
    expect(buildPmWorkflowSendPreview('写需求说明', '   ')).toBeNull()
    expect(buildPmWorkflowSendPreview('  ', '企业客户 SSO')).toBeNull()
  })

  test('占位提示去掉尖括号英文，没有提示时回退到输入标签', () => {
    expect(buildPmWorkflowTopicPlaceholder('<topic>', '要写的主题')).toBe('填写要写的主题')
    expect(buildPmWorkflowTopicPlaceholder('例如 <feature name>', '主题')).toBe('例如')
    expect(buildPmWorkflowTopicPlaceholder(undefined, '会议记录')).toBe('填写会议记录')
    expect(buildPmWorkflowTopicPlaceholder('  ', '主题')).toBe('填写主题')
  })
})
