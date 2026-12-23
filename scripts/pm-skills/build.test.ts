import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { adaptArguments, checkPack, compilePack, parseDocument, referencedSkills, writePack } from './build'

const tempDirs: string[] = []
function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pm-skills-build-'))
  tempDirs.push(dir)
  return dir
}
function put(root: string, rel: string, content: string): void {
  const path = join(root, ...rel.split('/'))
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf8')
}
function fixture(): string {
  const root = makeTemp()
  put(root, 'LICENSE', 'MIT License\n\nTest fixture\n')
  put(root, 'pm-demo/commands/alpha.md', '---\ndescription: "Alpha: 主流程"\nargument-hint: "<topic>"\n---\n# Alpha\n\nApply the **skill-a** skill and `skill-b` skill for **$ARGUMENTS**.\n')
  put(root, 'pm-demo/commands/beta.md', '---\ndescription: Beta flow\n---\n# Beta\n\nApply the **skill-c** skill.\n')
  put(root, 'pm-demo/skills/skill-a/SKILL.md', '---\nname: skill-a\ndescription: A\n---\n# A\n\nUse $ARGUMENTS to pass:\n- context\n\nUse the **skill-b** skill for details.\n')
  put(root, 'pm-demo/skills/skill-b/SKILL.md', '---\nname: skill-b\ndescription: B\n---\n# B\n\nNever mention ordinary skills as names here.\n')
  put(root, 'pm-demo/skills/skill-c/SKILL.md', '---\nname: skill-c\ndescription: C\n---\n# C\n\nReview $PRODUCT and keep $15M.\n')
  put(root, 'pm-ai-shipping/commands/moved.md', '---\ndescription: moved\n---\nMoved placeholder.\n')
  return root
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('PM 工作流编译', () => {
  test('参数占位符应改写为自然语言并避开双冠词与普通美元金额', () => {
    expect(adaptArguments('Design for **$ARGUMENTS**.')).toBe('Design for **the user-supplied subject or context**.')
    expect(adaptArguments('for the $ARGUMENTS team.')).toBe('for the team described in the user-supplied subject or context.')
    expect(adaptArguments('for the $ARGUMENTS.')).toBe('for the user-supplied subject or context.')
    expect(adaptArguments('Use $ARGUMENTS to pass:')).toBe('Provide the following information in your request after invoking this skill:')
    expect(adaptArguments('Use $PRODUCT and the $JOB_POSTING.')).toBe('Use the user-supplied product value and the user-supplied job posting value.')
    expect(adaptArguments('Budget: $15M and literal $ARGUMENTSs.')).toBe('Budget: $15M and literal $ARGUMENTSs.')
  })

  test('给定有效上游，应生成稳定 manifest、自包含技能与许可声明', () => {
    const root = fixture()
    const first = compilePack(root)
    const second = compilePack(root)
    expect([...first.files.entries()]).toEqual([...second.files.entries()])
    expect(first.manifest.workflows.map((item) => item.slug)).toEqual(['pm-wf-alpha', 'pm-wf-beta'])
    expect(first.manifest.skipped).toEqual([{ id: 'pm-ai-shipping/moved', domain: 'pm-ai-shipping', name: 'moved', reason: 'upstream-moved' }])
    const alpha = first.manifest.workflows[0]!
    expect(alpha.argumentHint).toBe('<topic>')
    expect(alpha.dependencies).toEqual(['skill-a', 'skill-b'])
    expect(first.manifest.workflows[1]!.dependencies).toEqual(['skill-c'])
    expect('argumentHint' in first.manifest.workflows[1]!).toBe(false)
    const content = first.files.get('skills/pm-wf-alpha/SKILL.md')!
    expect(content).toContain('name: pm-wf-alpha')
    expect(content).toContain('disable-model-invocation: true')
    expect(content).toContain('# 内嵌参考技能：skill-a')
    expect(content).toContain('# 内嵌参考技能：skill-b')
    expect(content).toContain('Use the **skill-b** skill for details.')
    expect(content).toContain('for **the user-supplied subject or context**.')
    expect(content).toContain('Provide the following information in your request after invoking this skill:')
    expect(content).toContain('调用约定：')
    expect(content).not.toContain('$ARGUMENTS')
    const betaContent = first.files.get('skills/pm-wf-beta/SKILL.md')!
    expect(betaContent).toContain('Review the user-supplied product value and keep $15M.')
    expect(betaContent).toContain('调用约定：')
    expect(betaContent).not.toContain('$PRODUCT')
    expect(content).not.toContain('name: skill-a\ndescription: A')
    expect(alpha.sourceSha256).toBe(createHash('sha256').update(content, 'utf8').digest('hex'))
    expect(first.files.get('LICENSE')).toBe('MIT License\n\nTest fixture\n')
    expect(first.files.get('NOTICE.md')).toContain('phuryn/pm-skills')
  })

  test('引用解析应只接受完整名称并容忍循环引用', () => {
    const names = new Set(['skill-a', 'skill-b'])
    expect(referencedSkills('Apply **skill-a** or `skill-b`. Ignore **skill-a-extra** and skill-a plain.', names)).toEqual(['skill-a', 'skill-b'])
    const root = fixture()
    put(root, 'pm-demo/skills/skill-b/SKILL.md', '---\nname: skill-b\n---\nSee the **skill-a** skill.\n')
    const pack = compilePack(root)
    expect(pack.manifest.workflows[0]!.dependencies).toEqual(['skill-a', 'skill-b'])
    expect(pack.files.get('skills/pm-wf-alpha/SKILL.md')!.match(/# 内嵌参考技能：skill-a/g)).toHaveLength(1)
  })

  test('给定输出目录，应检测一致、内容漂移与多余文件', () => {
    const root = fixture()
    const out = join(makeTemp(), 'pack')
    const pack = compilePack(root)
    expect(checkPack(pack, out)).toEqual(['产物目录不存在'])
    writePack(pack, out)
    expect(checkPack(pack, out)).toEqual([])
    expect(existsSync(join(out, 'skills', 'pm-wf-alpha', 'SKILL.md'))).toBe(true)
    writeFileSync(join(out, 'skills', 'pm-wf-beta', 'SKILL.md'), 'tampered', 'utf8')
    put(out, 'skills/pm-wf-old/SKILL.md', 'stale')
    expect(checkPack(pack, out)).toEqual(['内容漂移: skills/pm-wf-beta/SKILL.md', '多余: skills/pm-wf-old/SKILL.md'])
    writePack(pack, out)
    expect(existsSync(join(out, 'skills', 'pm-wf-old'))).toBe(false)
    expect(checkPack(pack, out)).toEqual([])
  })

  test('给定危险命令名、缺失描述或损坏 frontmatter，应拒绝编译', () => {
    const unsafe = fixture()
    put(unsafe, 'pm-demo/commands/Bad_Name.md', '---\ndescription: unsafe\n---\nBody\n')
    expect(() => compilePack(unsafe)).toThrow('命令名称不安全')
    const noDescription = fixture()
    put(noDescription, 'pm-demo/commands/no-desc.md', '---\nname: no-desc\n---\nBody\n')
    expect(() => compilePack(noDescription)).toThrow('缺少 description')
    expect(() => parseDocument('no frontmatter', 'fixture')).toThrow('缺少 frontmatter')
    expect(() => parseDocument('---\ndescription: open', 'fixture')).toThrow('frontmatter 未闭合')
  })

  test('固定上游应产出 37 个有效工作流并排除 5 个迁移占位', () => {
    const pack = compilePack(join(import.meta.dir, 'upstream'))
    expect(pack.manifest.workflows).toHaveLength(37)
    expect(pack.manifest.skipped).toHaveLength(5)
    expect(new Set(pack.manifest.workflows.map((item) => item.slug)).size).toBe(37)
    expect(pack.manifest.workflows.every((item) => item.dependencies.length > 0)).toBe(true)
    const skillFiles = [...pack.files.entries()].filter(([path]) => path.endsWith('/SKILL.md'))
    expect(skillFiles).toHaveLength(37)
    expect(skillFiles.every(([, content]) => !/\$[A-Z][A-Z0-9_]*\b/.test(content))).toBe(true)
    expect(skillFiles.every(([, content]) => content.includes('the user-supplied') ? content.includes('调用约定：') : true)).toBe(true)
    expect(skillFiles.filter(([, content]) => content.includes('调用约定：'))).toHaveLength(34)
    expect(readFileSync(join(import.meta.dir, '../../apps/electron/resources/pm-skills/manifest.json'), 'utf8')).toBe(pack.files.get('manifest.json'))
  })
})
