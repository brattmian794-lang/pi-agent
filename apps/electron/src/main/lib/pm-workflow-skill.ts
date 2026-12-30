/**
 * PM 工作流 skill 只通过 skillMentions 注入 SKILL.md 正文。
 * 它们带 disable-model-invocation，没有对应的可调用工具，不能写进 mentioned_tools。
 * 正文注入另见 pm-workflow-skill-prompt.ts：面板用户消息不含 /skill: 前缀。
 */
const PM_WORKFLOW_SKILL_SLUG = /^pm-wf-[a-z0-9]+(?:-[a-z0-9]+)*$/

export function isPmWorkflowSkillSlug(slug: string): boolean {
  return PM_WORKFLOW_SKILL_SLUG.test(slug)
}

/**
 * 把用户显式引用的普通 Skill / MCP 编成 mentioned_tools。
 * 正文由 preparePmWorkflowSkillPrompt 从工作区 skills 目录直接注入，不要求模型二次调用。
 */
export function buildMentionedToolsPrompt(
  mentionedSkills: string[] | undefined,
  mentionedMcpServers: string[] | undefined,
  workspaceSlug?: string,
): string {
  const callableSkills = (mentionedSkills ?? []).filter((slug) => !isPmWorkflowSkillSlug(slug))
  const mcpServers = mentionedMcpServers ?? []
  if (callableSkills.length === 0 && mcpServers.length === 0) return ''

  const toolLines: string[] = ['用户在消息中明确引用了以下工具，请在本次回复中主动调用：']
  for (const slug of callableSkills) {
    const qualifiedName = workspaceSlug
      ? `proma-workspace-${workspaceSlug}:${slug}`
      : slug
    toolLines.push(`- Skill: ${qualifiedName}（请立即调用此 Skill）`)
  }
  for (const name of mcpServers) {
    toolLines.push(`- MCP 服务器: ${name}（请使用此 MCP 服务器的工具来完成任务）`)
  }
  return `<mentioned_tools>\n${toolLines.join('\n')}\n</mentioned_tools>`
}
