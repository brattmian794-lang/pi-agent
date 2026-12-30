/**
 * 把面板显式点名的 PM 工作流 SKILL.md 展开进本轮 prompt。
 *
 * Pi 对 disable-model-invocation 的技能不进系统提示，也不提供可调用工具。
 * 面板用户消息故意不含 /skill:slug，所以不能靠命令前缀发现。
 * 这里只接受编排层已经归一化的 skillMentions，并且只读工作区 skills 目录。
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import type { SkillActivation } from '@proma/shared'
import { createSkillActivationFromPath } from '@proma/shared'
import { isPmWorkflowSkillSlug } from './pm-workflow-skill'

interface WorkflowSkillFile {
  name: string
  filePath: string
  baseDir: string
  body: string
}

export interface PreparedWorkflowSkillPrompt {
  content: string
  activations: SkillActivation[]
}

function isPathWithinRoot(path: string, root: string): boolean {
  if (path === root) return true
  const rel = relative(root, path)
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel)
}

function realpathIfExists(path: string): string | undefined {
  try {
    return realpathSync.native(path)
  } catch {
    return undefined
  }
}

/** 目录必须是已存在的真实目录，拒绝符号链接跳出工作区 skills 根。 */
function resolveExistingDirectory(path: string): string | undefined {
  const resolved = resolve(path)
  let stat
  try {
    stat = lstatSync(resolved)
  } catch {
    return undefined
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined
  return realpathIfExists(resolved)
}

function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function stripSkillFrontmatter(content: string): string {
  const normalized = content.replace(/^\uFEFF/, '')
  const frontmatter = normalized.match(/^---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/)
  return frontmatter ? normalized.slice(frontmatter[0].length) : content
}

function readWorkflowSkillFile(skillsDir: string, slug: string): WorkflowSkillFile | undefined {
  const root = resolveExistingDirectory(skillsDir)
  if (!root || !isPmWorkflowSkillSlug(slug)) return undefined

  const baseDir = resolve(root, slug)
  const filePath = resolve(baseDir, 'SKILL.md')
  if (!isPathWithinRoot(baseDir, root) || !isPathWithinRoot(filePath, root)) return undefined

  let fileStat
  try {
    fileStat = lstatSync(filePath)
  } catch {
    return undefined
  }
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) return undefined

  const realFile = realpathIfExists(filePath)
  const realBase = realpathIfExists(baseDir)
  if (!realFile || !realBase || !isPathWithinRoot(realFile, root) || !isPathWithinRoot(realBase, root)) return undefined
  if (!existsSync(realFile)) return undefined

  let raw: string
  try {
    raw = readFileSync(realFile, 'utf8')
  } catch {
    return undefined
  }
  const frontmatter = raw.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/)
  if (!frontmatter) return undefined
  const name = frontmatter[1]?.match(/^name:\s*([a-z0-9]+(?:-[a-z0-9]+)*)\s*$/m)?.[1]
  if (!name || !isPmWorkflowSkillSlug(name)) return undefined

  return {
    name,
    filePath: realFile,
    baseDir: realBase,
    body: stripSkillFrontmatter(raw).trim(),
  }
}

function formatWorkflowSkill(skill: WorkflowSkillFile): string | undefined {
  if (!skill.body) return undefined
  return `<skill name="${escapeXmlAttribute(skill.name)}" location="${escapeXmlAttribute(skill.filePath)}">\nReferences are relative to ${skill.baseDir}.\n\n${skill.body}\n</skill>`
}

/**
 * 把显式点名且能在工作区 skills 目录读到的工作流正文放到 prompt 前面。
 * 找不到、读失败或不是 pm-wf-* 时静默跳过，不改用户原文。
 */
export function preparePmWorkflowSkillPrompt(
  prompt: string,
  explicitSkillNames: string[] | undefined,
  skillsDir: string | undefined,
  workspaceSlug?: string,
): PreparedWorkflowSkillPrompt {
  if (!skillsDir || !explicitSkillNames?.length) return { content: prompt, activations: [] }

  const blocks: string[] = []
  const activations: SkillActivation[] = []
  const injected = new Set<string>()

  for (const requestedName of explicitSkillNames) {
    if (!isPmWorkflowSkillSlug(requestedName) || injected.has(requestedName)) continue
    const skill = readWorkflowSkillFile(skillsDir, requestedName)
    if (!skill || injected.has(skill.name)) continue
    const block = formatWorkflowSkill(skill)
    if (!block) continue
    injected.add(requestedName)
    injected.add(skill.name)
    const activation = createSkillActivationFromPath(skill.filePath, 'explicit', skill.name, workspaceSlug)
    if (activation) activations.push(activation)
    blocks.push(block)
  }

  if (blocks.length === 0) return { content: prompt, activations: [] }
  return {
    content: `${blocks.join('\n\n')}\n\n${prompt}`,
    activations,
  }
}
