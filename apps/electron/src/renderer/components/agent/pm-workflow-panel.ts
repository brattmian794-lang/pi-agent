/**
 * 会话工作流面板的纯逻辑：过滤可发送项、生成用户可见消息。
 * slug 只进入 mentionedSkills，不出现在用户看到的文本里。
 */

import type { PmSkillsPackWorkflow } from '@proma/shared'

/** 已安装且启用的工作流才能从会话面板发送 */
export function selectEnabledPmWorkflows(workflows: readonly PmSkillsPackWorkflow[]): PmSkillsPackWorkflow[] {
  return workflows.filter((workflow) => workflow.installed && workflow.enabled === true)
}

/** 用户可见消息：中文工作流名 + 主题，不含 slug */
export function buildPmWorkflowUserMessage(label: string, topic: string): string {
  return `用工作流「${label.trim()}」处理：${topic.trim()}`
}

/** 发送前确认要展示的内容。主题为空时不能进入确认。 */
export interface PmWorkflowSendPreview {
  label: string
  topic: string
  message: string
}

export function buildPmWorkflowSendPreview(label: string, topic: string): PmWorkflowSendPreview | null {
  const trimmedLabel = label.trim()
  const trimmedTopic = topic.trim()
  if (!trimmedLabel || !trimmedTopic) return null
  return {
    label: trimmedLabel,
    topic: trimmedTopic,
    message: buildPmWorkflowUserMessage(trimmedLabel, trimmedTopic),
  }
}

/** 去掉尖括号英文占位，转成中文提示；没有可用内容时用输入标签 */
export function buildPmWorkflowTopicPlaceholder(argumentHint: string | undefined, inputLabel: string): string {
  const hint = (argumentHint ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!hint) return `填写${inputLabel.trim()}`
  return hint
}
