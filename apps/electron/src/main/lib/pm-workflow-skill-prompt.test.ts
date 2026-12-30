import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { preparePmWorkflowSkillPrompt } from './pm-workflow-skill-prompt'

const WORKFLOW_BODY = `---
name: pm-wf-write-prd
description: 写一份精简需求说明
disable-model-invocation: true
---
# 写需求说明

先确认问题、用户和成功指标，再写 PRD。
`

function skillsRoot(): string {
  const workspace = mkdtempSync(join(tmpdir(), 'pm-wf-workspace-'))
  const root = join(workspace, 'skills')
  mkdirSync(root)
  return root
}

function writeWorkflow(root: string, slug = 'pm-wf-write-prd', content = WORKFLOW_BODY): string {
  const dir = join(root, slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), content, 'utf8')
  return dir
}

describe('PM 工作流正文注入', () => {
  test('Given 面板只给中文任务和 skillMentions When 工作流已安装 Then 正文出现在用户消息前面', () => {
    const root = skillsRoot()
    const skillDir = writeWorkflow(root)
    const prompt = '用工作流「写需求说明」处理：企业客户 SSO'

    const prepared = preparePmWorkflowSkillPrompt(prompt, ['pm-wf-write-prd'], root, 'notes')

    expect(prepared.content.startsWith('<skill name="pm-wf-write-prd"')).toBe(true)
    expect(prepared.content).toContain('先确认问题、用户和成功指标，再写 PRD。')
    expect(prepared.content.endsWith(prompt)).toBe(true)
    expect(prepared.content).not.toContain('disable-model-invocation')
    expect(prepared.activations).toEqual([
      expect.objectContaining({
        slug: 'pm-wf-write-prd',
        name: 'pm-wf-write-prd',
        sources: ['explicit'],
        workspaceSlug: 'notes',
        workspaceSkillPath: 'pm-wf-write-prd/SKILL.md',
      }),
    ])
    const activation = prepared.activations[0]
    expect(activation?.filePath?.startsWith(skillDir)).toBe(true)
  })

  test('Given 用户消息里没有 /skill 前缀 When 也没有显式 skillMentions Then 保持原文', () => {
    const root = skillsRoot()
    writeWorkflow(root)
    const prompt = '用工作流「写需求说明」处理：企业客户 SSO'

    expect(preparePmWorkflowSkillPrompt(prompt, undefined, root)).toEqual({
      content: prompt,
      activations: [],
    })
    expect(preparePmWorkflowSkillPrompt(prompt, [], root).content).toBe(prompt)
  })

  test('Given 工作流未安装或目录不存在 When 注入 Then 静默保留用户原文', () => {
    const root = skillsRoot()
    const prompt = '用工作流「写需求说明」处理：企业客户 SSO'

    expect(preparePmWorkflowSkillPrompt(prompt, ['pm-wf-write-prd'], root)).toEqual({
      content: prompt,
      activations: [],
    })
    expect(preparePmWorkflowSkillPrompt(prompt, ['pm-wf-write-prd'], join(root, 'missing'))).toEqual({
      content: prompt,
      activations: [],
    })
  })

  test('Given 普通 skill 或非法名称 When 注入 Then 不读取、不改写 prompt', () => {
    const root = skillsRoot()
    writeWorkflow(root, 'brainstorming', '---\nname: brainstorming\ndescription: 头脑风暴\n---\n# 不要注入\n')
    const prompt = '帮我看看这个功能'

    const prepared = preparePmWorkflowSkillPrompt(prompt, ['brainstorming', 'pm-wf-', '../pm-wf-write-prd'], root)

    expect(prepared).toEqual({ content: prompt, activations: [] })
  })

  test('Given 点名里夹了目录穿越 When 注入 Then 不改写 prompt', () => {
    const root = skillsRoot()
    writeWorkflow(root)
    const prompt = '用工作流「写需求说明」处理：企业客户 SSO'

    expect(preparePmWorkflowSkillPrompt(prompt, ['../pm-wf-write-prd', 'pm-wf-write-prd/../../outside'], root)).toEqual({
      content: prompt,
      activations: [],
    })
  })

  test('Given 同一工作流被点名两次 When 注入 Then 正文只出现一次', () => {
    const root = skillsRoot()
    writeWorkflow(root)
    const prompt = '用工作流「写需求说明」处理：企业客户 SSO'

    const prepared = preparePmWorkflowSkillPrompt(prompt, ['pm-wf-write-prd', 'pm-wf-write-prd'], root)

    expect(prepared.content.match(/<skill /g)).toHaveLength(1)
    expect(prepared.activations).toHaveLength(1)
  })
})
