/**
 * 将 phuryn/pm-skills 的 commands 编译为 pi-agent 可独立加载的 Pi Skills。
 * 运行：bun scripts/pm-skills/build.ts [--check] [--upstream <dir>] [--out <dir>]
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { WORKFLOW_CATALOG, type WorkflowCatalogCopy } from './catalog'

export const PACK_ID = 'pm-skills'
export const PACK_VERSION = '2.3.0'
export const SOURCE = {
  repository: 'https://github.com/phuryn/pm-skills',
  tag: 'v2.3.0',
  commit: '9af7bfd0bc47fdad43c2eaa7a43cd13918e7aaef',
  license: 'MIT',
} as const
export const SKIPPED_DOMAIN = 'pm-ai-shipping'
const SAFE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SAFE_SLUG = /^pm-wf-[a-z0-9]+(?:-[a-z0-9]+)*$/

export interface ParsedDocument {
  attributes: Record<string, string>
  body: string
}

export interface CompiledWorkflow {
  id: string
  slug: string
  name: string
  domain: string
  description: string
  argumentHint?: string
  label: string
  summary: string
  inputLabel: string
  sourceSha256: string
  dependencies: string[]
}

export interface SkippedCommand {
  id: string
  domain: string
  name: string
  reason: 'upstream-moved'
}

export interface PackManifest {
  schemaVersion: 1
  packId: string
  version: string
  source: typeof SOURCE
  workflows: CompiledWorkflow[]
  skipped: SkippedCommand[]
}

export interface CompiledPack {
  manifest: PackManifest
  files: Map<string, string>
}

function normalizeText(raw: string): string {
  return raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

function unquoteYaml(value: string): string {
  const trimmed = value.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed
    } catch {
      // 非 JSON 风格的双引号 YAML 字符串，退回去掉外层引号。
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  return trimmed
}

export function parseDocument(raw: string, label: string): ParsedDocument {
  const text = normalizeText(raw)
  if (!text.startsWith('---\n')) throw new Error(`${label}: 缺少 frontmatter`)
  const closing = text.indexOf('\n---', 4)
  if (closing < 0) throw new Error(`${label}: frontmatter 未闭合`)
  const after = text.slice(closing + 4)
  if (after.length > 0 && !after.startsWith('\n')) throw new Error(`${label}: frontmatter 结束标记无效`)
  const attributes: Record<string, string> = {}
  for (const line of text.slice(4, closing).split('\n')) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const match = /^([A-Za-z0-9_-]+):(?:\s*(.*))?$/.exec(line)
    if (!match) continue
    const key = match[1]!
    attributes[key] = unquoteYaml(match[2] ?? '')
  }
  const body = after.replace(/^\n+/, '').replace(/\s+$/, '') + '\n'
  return { attributes, body }
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function sortedDirectories(path: string): string[] {
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en'))
}

function sortedMarkdown(path: string): string[] {
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en'))
}

/**
 * 上游用 Markdown 粗体或行内代码标出 skill 名，并常在附近写明 skill(s)。
 * 只接受完整名称，避免把正文里的普通英文单词当成依赖。
 */
export function referencedSkills(text: string, knownNames: ReadonlySet<string>): string[] {
  const found = new Set<string>()
  const marked = /\*\*([^*\n]+)\*\*|`([^`\n]+)`/g
  for (const match of text.matchAll(marked)) {
    const candidate = (match[1] ?? match[2] ?? '').trim()
    if (knownNames.has(candidate)) found.add(candidate)
  }
  return [...found].sort((a, b) => a.localeCompare(b, 'en'))
}

/**
 * Pi 的 Skills 只把调用后的文字追加给模型，不会像 prompt templates 那样替换变量。
 * 在编译期把上游 Claude 风格的参数占位符改写为模型可理解的输入描述。
 */
export function adaptArguments(text: string): string {
  const input = 'the user-supplied subject or context'
  const namedInput = (name: string): string => `the user-supplied ${name.toLowerCase().replace(/_/g, ' ')} value`
  return text
    .replace(/Use \$ARGUMENTS to pass:/g, 'Provide the following information in your request after invoking this skill:')
    .replace(/\bthe \$ARGUMENTS team\b/g, `the team described in ${input}`)
    .replace(/\bthe\s+\$ARGUMENTS\b/g, input)
    .replace(/\$ARGUMENTS\b/g, input)
    .replace(/\b(?:a|an|the)\s+\$([A-Z][A-Z0-9_]*)\b/g, (_match, name: string) => namedInput(name))
    .replace(/\$([A-Z][A-Z0-9_]*)\b/g, (_match, name: string) => namedInput(name))
}

const CJK = /\p{Script=Han}/u

function catalogCopy(): Map<string, WorkflowCatalogCopy> {
  const copies = new Map<string, WorkflowCatalogCopy>()
  for (const item of WORKFLOW_CATALOG) {
    if (copies.has(item.slug)) throw new Error(`展示文案 slug 重复: ${item.slug}`)
    for (const key of ['label', 'summary', 'inputLabel'] as const) {
      const value = item[key].trim()
      if (!value || !CJK.test(value)) throw new Error(`展示文案 ${item.slug} 的 ${key} 必须是非空中文`)
    }
    copies.set(item.slug, item)
  }
  return copies
}

function loadSkills(upstreamDir: string): Map<string, ParsedDocument> {
  const skills = new Map<string, ParsedDocument>()
  for (const domain of sortedDirectories(upstreamDir).filter((name) => name.startsWith('pm-'))) {
    const skillsDir = join(upstreamDir, domain, 'skills')
    if (!existsSync(skillsDir)) continue
    for (const skillName of sortedDirectories(skillsDir)) {
      if (!SAFE_NAME.test(skillName)) throw new Error(`${domain}/skills/${skillName}: 技能名称不安全`)
      if (skills.has(skillName)) throw new Error(`技能名称重复: ${skillName}`)
      const path = join(skillsDir, skillName, 'SKILL.md')
      if (!existsSync(path)) throw new Error(`${domain}/skills/${skillName}: 缺少 SKILL.md`)
      const doc = parseDocument(readFileSync(path, 'utf8'), relative(upstreamDir, path))
      if (!doc.body.trim()) throw new Error(`${domain}/skills/${skillName}: 正文为空`)
      skills.set(skillName, doc)
    }
  }
  return skills
}

function renderSkillSections(
  names: readonly string[],
  skills: ReadonlyMap<string, ParsedDocument>,
): string {
  return names.map((name) => {
    const skill = skills.get(name)
    if (!skill) throw new Error(`缺少内嵌参考技能: ${name}`)
    return [
      '---',
      '',
      `# 内嵌参考技能：${name}`,
      '',
      `> 以下内容来自上游 pm-skills ${PACK_VERSION} 的 \`${name}\` skill，已随本工作流打包。请直接按本文档执行，无需再寻找或调用外部 skill。`,
      '',
      adaptArguments(skill.body).trimEnd(),
      '',
    ].join('\n')
  }).join('\n')
}

export function compilePack(upstreamDir: string): CompiledPack {
  const root = resolve(upstreamDir)
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`上游目录不存在: ${root}`)
  const licensePath = join(root, 'LICENSE')
  if (!existsSync(licensePath)) throw new Error('上游缺少 LICENSE')
  const license = normalizeText(readFileSync(licensePath, 'utf8')).trimEnd() + '\n'
  const skills = loadSkills(root)
  const copies = catalogCopy()
  const knownNames = new Set(skills.keys())
  const workflows: CompiledWorkflow[] = []
  const skipped: SkippedCommand[] = []
  const files = new Map<string, string>()

  for (const domain of sortedDirectories(root).filter((name) => name.startsWith('pm-'))) {
    const commandsDir = join(root, domain, 'commands')
    if (!existsSync(commandsDir)) continue
    for (const filename of sortedMarkdown(commandsDir)) {
      const name = filename.slice(0, -3)
      if (!SAFE_NAME.test(name)) throw new Error(`${domain}/commands/${filename}: 命令名称不安全`)
      const id = `${domain}/${name}`
      if (domain === SKIPPED_DOMAIN) {
        skipped.push({ id, domain, name, reason: 'upstream-moved' })
        continue
      }
      const slug = `pm-wf-${name}`
      if (!SAFE_SLUG.test(slug) || workflows.some((item) => item.slug === slug)) {
        throw new Error(`命令 slug 重复或非法: ${slug}`)
      }
      const commandPath = join(commandsDir, filename)
      const command = parseDocument(readFileSync(commandPath, 'utf8'), relative(root, commandPath))
      if (!command.body.trim()) throw new Error(`${id}: 命令正文为空`)
      const description = command.attributes.description?.trim()
      if (!description) throw new Error(`${id}: 缺少 description`)

      const dependencies = new Set<string>()
      const visit = (text: string): void => {
        for (const reference of referencedSkills(text, knownNames)) {
          if (dependencies.has(reference)) continue
          dependencies.add(reference)
          const referenced = skills.get(reference)
          if (referenced) visit(referenced.body)
        }
      }
      visit(command.body)
      const dependencyNames = [...dependencies].sort((a, b) => a.localeCompare(b, 'en'))
      const argumentHint = command.attributes['argument-hint']?.trim()
      const adaptedCommand = adaptArguments(command.body)
      const adapted = adaptedCommand !== command.body || dependencyNames.some((name) => {
        const referenced = skills.get(name)
        return referenced !== undefined && adaptArguments(referenced.body) !== referenced.body
      })
      const frontmatter = [
        '---',
        `name: ${slug}`,
        `description: ${JSON.stringify(description)}`,
        ...(argumentHint ? [`argument-hint: ${JSON.stringify(argumentHint)}`] : []),
        `version: ${JSON.stringify(PACK_VERSION)}`,
        'group: "PM 工作流"',
        'disable-model-invocation: true',
        '---',
        '',
      ].join('\n')
      const introduction = [
        `# ${slug}`,
        '',
        `> 本文件由 phuryn/pm-skills ${SOURCE.tag}（${SOURCE.commit.slice(0, 12)}）的 \`${id}\` command 编译而来，MIT 许可见包根目录 LICENSE。`,
        '> 请直接使用本文件及其后的同名内嵌参考技能完成工作流，不依赖上游 Claude Code 插件或其他外部 skill。',
        ...(adapted ? ['> 调用约定：下文中的 **the user-supplied subject or context** 和 **the user-supplied &lt;name&gt; value** 指用户在调用本技能后附带的任务主题、背景、资料或对应命名参数（例如 **the user-supplied product value** 表示产品信息）；若未提供且无法从当前对话确定，先询问缺少的信息，不要让用户填写模板变量。'] : []),
        '',
        '## 上游命令指令',
        '',
        adaptedCommand.trimEnd(),
        '',
      ].join('\n')
      const embedded = renderSkillSections(dependencyNames, skills)
      const content = `${frontmatter}${introduction}${embedded ? `\n## 内嵌参考技能\n\n${embedded}` : ''}`
      files.set(`skills/${slug}/SKILL.md`, content)
      const copy = copies.get(slug)
      if (!copy) throw new Error(`缺少展示文案: ${slug}`)
      copies.delete(slug)
      workflows.push({
        id, slug, name, domain, description,
        ...(argumentHint ? { argumentHint } : {}),
        label: copy.label.trim(),
        summary: copy.summary.trim(),
        inputLabel: copy.inputLabel.trim(),
        sourceSha256: sha256(content),
        dependencies: dependencyNames,
      })
    }
  }
  if (copies.size > 0) throw new Error(`展示文案没有对应工作流: ${[...copies.keys()].join(', ')}`)
  if (workflows.length === 0) throw new Error('上游未发现可编译的 commands')
  const manifest: PackManifest = {
    schemaVersion: 1,
    packId: PACK_ID,
    version: PACK_VERSION,
    source: SOURCE,
    workflows,
    skipped,
  }
  const notice = [
    '# 第三方内容声明',
    '',
    '本目录内的 PM 工作流技能由 Pawel Huryn 的 phuryn/pm-skills 编译而来，遵循 MIT License（见同目录 LICENSE）。',
    '',
    `- 来源仓库：${SOURCE.repository}`,
    `- 固定版本：${SOURCE.tag}`,
    `- 提交：${SOURCE.commit}`,
    `- 编译内容：${workflows.length} 个有效 command；${skipped.length} 个已迁移占位 command 未打包。`,
    '- 修改说明：仅重组为自包含 Pi Skills，将上游 `$ARGUMENTS` 与大写命名调用参数占位符改写为自然语言调用约定，加入内嵌参考技能；原始工作流指令与引用的技能正文保留在上游许可范围内。',
    '',
  ].join('\n')
  files.set('LICENSE', license)
  files.set('NOTICE.md', notice)
  files.set('manifest.json', `${JSON.stringify(manifest, null, 2)}\n`)
  return { manifest, files }
}

function listFiles(dir: string, prefix = ''): string[] {
  const names: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) names.push(...listFiles(join(dir, entry.name), rel))
    else if (entry.isFile()) names.push(rel)
  }
  return names
}

export function writePack(pack: CompiledPack, outputDir: string): void {
  const out = resolve(outputDir)
  mkdirSync(out, { recursive: true })
  rmSync(join(out, 'skills'), { recursive: true, force: true })
  for (const [rel, content] of pack.files) {
    if (rel.startsWith('..') || rel.includes('..') || rel.startsWith('/') || rel.includes('\\')) {
      throw new Error(`非法产物路径: ${rel}`)
    }
    const target = resolve(out, ...rel.split('/'))
    if (!target.startsWith(out + sep)) throw new Error(`产物越界: ${rel}`)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }
}

export function checkPack(pack: CompiledPack, outputDir: string): string[] {
  const out = resolve(outputDir)
  if (!existsSync(out)) return ['产物目录不存在']
  const actual = listFiles(out)
  const expected = [...pack.files.keys()].sort((a, b) => a.localeCompare(b, 'en'))
  const drift: string[] = []
  for (const rel of expected) {
    if (!actual.includes(rel)) drift.push(`缺少: ${rel}`)
    else if (readFileSync(join(out, ...rel.split('/')), 'utf8') !== pack.files.get(rel)) drift.push(`内容漂移: ${rel}`)
  }
  for (const rel of actual) if (!pack.files.has(rel)) drift.push(`多余: ${rel}`)
  return drift
}

function parseArgs(argv: string[]): { check: boolean; upstream: string; out: string } {
  const here = import.meta.dir
  let check = false
  let upstream = join(here, 'upstream')
  let out = resolve(here, '../../apps/electron/resources/pm-skills')
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--check') check = true
    else if (arg === '--upstream' || arg === '--out') {
      const value = argv[++index]
      if (!value) throw new Error(`${arg} 缺少路径`)
      if (arg === '--upstream') upstream = resolve(value)
      else out = resolve(value)
    } else throw new Error(`未知参数: ${arg}`)
  }
  return { check, upstream, out }
}

if (import.meta.main) {
  try {
    const args = parseArgs(process.argv.slice(2))
    const pack = compilePack(args.upstream)
    if (args.check) {
      const drift = checkPack(pack, args.out)
      if (drift.length > 0) {
        console.error(`PM 工作流产物已漂移，请运行 bun scripts/pm-skills/build.ts 重新生成：\n${drift.join('\n')}`)
        process.exit(1)
      }
      console.log(`PM 工作流产物一致：${pack.manifest.workflows.length} 个工作流`)
    } else {
      writePack(pack, args.out)
      const embedded = pack.manifest.workflows.reduce((total, item) => total + item.dependencies.length, 0)
      console.log(`已生成 ${pack.manifest.workflows.length} 个 PM 工作流（跳过 ${pack.manifest.skipped.length} 个迁移占位），内嵌参考 ${embedded} 次`)
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
