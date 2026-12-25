import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  getPmSkillsPackInfoFromPaths,
  installPmSkillsPackFromPaths,
} from './pm-skills-pack'

const bundledPack = resolve(import.meta.dir, '../../../resources/pm-skills')
const tempDirs: string[] = []

function makePaths(packDir = bundledPack): { packDir: string; activeDir: string; inactiveDir: string; tempDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'pm-skills-pack-'))
  tempDirs.push(root)
  return {
    packDir,
    activeDir: join(root, 'workspace', 'skills'),
    inactiveDir: join(root, 'workspace', 'skills-inactive'),
    tempDir: join(root, 'workspace', '.pm-skills-install'),
  }
}

function copyPack(): string {
  const root = mkdtempSync(join(tmpdir(), 'pm-skills-upstream-'))
  tempDirs.push(root)
  const target = join(root, 'pack')
  cpSync(bundledPack, target, { recursive: true })
  return target
}

function updatePackedWorkflow(packDir: string, slug: string, suffix: string): string {
  const manifestPath = join(packDir, 'manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    version: string
    workflows: Array<{ slug: string; sourceSha256: string }>
  }
  const workflow = manifest.workflows.find((item) => item.slug === slug)
  if (!workflow) throw new Error(`fixture missing workflow: ${slug}`)
  const skillPath = join(packDir, 'skills', slug, 'SKILL.md')
  const content = `${readFileSync(skillPath, 'utf8').replace(/\r\n?/g, '\n')}${suffix}`
  writeFileSync(skillPath, content, 'utf8')
  workflow.sourceSha256 = createHash('sha256').update(content, 'utf8').digest('hex')
  manifest.version = '2.3.1'
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return content
}

function crlfPack(): string {
  const packDir = copyPack()
  for (const slug of readdirSync(join(packDir, 'skills'))) {
    const skillPath = join(packDir, 'skills', slug, 'SKILL.md')
    const lf = readFileSync(skillPath, 'utf8').replace(/\r\n?/g, '\n')
    writeFileSync(skillPath, lf.replace(/\n/g, '\r\n'), 'utf8')
  }
  return packDir
}

function put(root: string, rel: string, content: string): void {
  const path = join(root, ...rel.split('/'))
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf8')
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('PM 工作流包主进程安装器', () => {
  test('给定空工作区，应报告 37 个待安装工作流且读取不创建目录', () => {
    const paths = makePaths()
    const info = getPmSkillsPackInfoFromPaths(paths)
    expect(info.available).toBe(true)
    expect(info.packId).toBe('pm-skills')
    expect(info.version).toBe('2.3.0')
    expect(info.sourceUrl).toBe('https://github.com/phuryn/pm-skills')
    expect(info.sourceCommit).toBe('9af7bfd0bc47fdad43c2eaa7a43cd13918e7aaef')
    expect(info.workflowCount).toBe(37)
    expect(info.installedCount).toBe(0)
    expect(info.updatableCount).toBe(0)
    expect(info.workflows).toHaveLength(37)
    expect(info.workflows.every((item) => (
      /\p{Script=Han}/u.test(item.label) &&
      /\p{Script=Han}/u.test(item.summary) &&
      /\p{Script=Han}/u.test(item.inputLabel)
    ))).toBe(true)
    expect(info.workflows.find((item) => item.slug === 'pm-wf-write-prd')).toMatchObject({
      label: '写需求说明',
      summary: '把一个想法或问题写成简明的产品需求说明。',
      inputLabel: '功能想法或要解决的问题',
    })
    expect(info.workflows.every((item) => !item.installed && !item.updateAvailable)).toBe(true)
    expect(existsSync(paths.activeDir)).toBe(false)
    expect(existsSync(paths.inactiveDir)).toBe(false)
  })

  test('给定空工作区，应一次安装全部自包含技能并写入可识别标记', async () => {
    const paths = makePaths()
    const result = await installPmSkillsPackFromPaths(paths)
    expect(result).toMatchObject({ installed: 37, updated: 0, skipped: 0, failed: 0 })
    expect(result.items).toHaveLength(37)
    expect(result.items.every((item) => item.status === 'installed')).toBe(true)
    for (const slug of ['pm-wf-write-prd', 'pm-wf-red-team-prd', 'pm-wf-business-model', 'pm-wf-sprint']) {
      const source = readFileSync(join(bundledPack, 'skills', slug, 'SKILL.md'), 'utf8')
      const installed = readFileSync(join(paths.activeDir, slug, 'SKILL.md'), 'utf8')
      expect(installed).toBe(source)
      const marker = JSON.parse(readFileSync(join(paths.activeDir, slug, '.pm-skills.json'), 'utf8')) as Record<string, unknown>
      expect(marker.packId).toBe('pm-skills')
      expect(marker.version).toBe('2.3.0')
      expect(marker.workflowId).toBeString()
      expect(marker.sourceSha256).toBe(createHash('sha256').update(installed, 'utf8').digest('hex'))
      expect(existsSync(join(paths.activeDir, slug, '.source.json'))).toBe(false)
    }
    const content = readFileSync(join(paths.activeDir, 'pm-wf-write-prd', 'SKILL.md'), 'utf8')
    expect(content).toContain('disable-model-invocation: true')
    expect(content).toContain('# 内嵌参考技能：')
    const info = getPmSkillsPackInfoFromPaths(paths)
    expect(info.installedCount).toBe(37)
    expect(info.updatableCount).toBe(0)
    expect(info.workflows.every((item) => item.installed && item.enabled)).toBe(true)
  })

  test('给定已安装工作区，重复或并发安装应幂等且不重复写入', async () => {
    const paths = makePaths()
    const [first, second] = await Promise.all([
      installPmSkillsPackFromPaths(paths),
      installPmSkillsPackFromPaths(paths),
    ])
    expect(first.installed).toBe(37)
    expect(second.installed).toBe(0)
    expect(first.installed + second.installed).toBe(37)
    expect(second.skipped).toBe(37)
    expect(second.failed).toBe(0)
    const third = await installPmSkillsPackFromPaths(paths)
    expect(third).toMatchObject({ installed: 0, updated: 0, skipped: 37, failed: 0 })
    expect(third.items.every((item) => item.reason === '已安装当前版本')).toBe(true)
    expect(existsSync(paths.tempDir)).toBe(false)
    expect(readdirSync(paths.activeDir).filter((name) => name.startsWith('.pm-skills-'))).toEqual([])
  })

  test('给定停用工作流和同名自建技能，应保留启用状态与用户内容', async () => {
    const paths = makePaths()
    await installPmSkillsPackFromPaths(paths)
    renameSync(join(paths.activeDir, 'pm-wf-sprint'), join(paths.inactiveDir, 'pm-wf-sprint'))
    rmSync(join(paths.activeDir, 'pm-wf-write-prd'), { recursive: true })
    const custom = '---\nname: pm-wf-write-prd\ndescription: 我的自建流程\n---\n# 不覆盖我\n'
    put(paths.activeDir, 'pm-wf-write-prd/SKILL.md', custom)
    put(paths.inactiveDir, 'pm-wf-analyze-cohorts/SKILL.md', '用户停用目录里的自建版本')

    const info = getPmSkillsPackInfoFromPaths(paths)
    expect(info.installedCount).toBe(35)
    expect(info.workflows.find((item) => item.slug === 'pm-wf-sprint')).toMatchObject({ installed: true, enabled: false })
    expect(info.workflows.find((item) => item.slug === 'pm-wf-write-prd')).toMatchObject({ installed: false, updateAvailable: false, conflict: true })
    const inactiveConflict = info.workflows.find((item) => item.slug === 'pm-wf-analyze-cohorts')
    expect(inactiveConflict?.installed).toBe(false)
    expect(inactiveConflict?.conflict).toBe(true)
    expect(inactiveConflict?.enabled).toBeUndefined()

    const result = await installPmSkillsPackFromPaths(paths)
    expect(result).toMatchObject({ installed: 0, updated: 0, skipped: 37, failed: 0 })
    expect(result.items.find((item) => item.slug === 'pm-wf-write-prd')?.reason).toContain('同名非本包管理')
    expect(result.items.find((item) => item.slug === 'pm-wf-analyze-cohorts')?.reason).toContain('同名非本包管理')
    expect(readFileSync(join(paths.activeDir, 'pm-wf-write-prd', 'SKILL.md'), 'utf8')).toBe(custom)
    expect(readFileSync(join(paths.inactiveDir, 'pm-wf-analyze-cohorts', 'SKILL.md'), 'utf8')).toBe('用户停用目录里的自建版本')
    expect(existsSync(join(paths.activeDir, 'pm-wf-sprint'))).toBe(false)
    expect(existsSync(join(paths.inactiveDir, 'pm-wf-sprint', '.pm-skills.json'))).toBe(true)
  })

  test('给定 CRLF 资源包，应加载并安装全部 37 个工作流且安装副本为 LF', async () => {
    const paths = makePaths(crlfPack())
    const info = getPmSkillsPackInfoFromPaths(paths)
    expect(info.available).toBe(true)
    expect(info.workflowCount).toBe(37)
    expect(info.error).toBeUndefined()

    const result = await installPmSkillsPackFromPaths(paths)
    expect(result).toMatchObject({ installed: 37, updated: 0, skipped: 0, failed: 0 })
    for (const slug of readdirSync(join(bundledPack, 'skills'))) {
      const expected = readFileSync(join(bundledPack, 'skills', slug, 'SKILL.md'), 'utf8').replace(/\r\n?/g, '\n')
      const installedPath = join(paths.activeDir, slug, 'SKILL.md')
      const installed = readFileSync(installedPath, 'utf8')
      expect(installed).toBe(expected)
      expect(readFileSync(installedPath).includes(0x0d)).toBe(false)
      const marker = JSON.parse(readFileSync(join(paths.activeDir, slug, '.pm-skills.json'), 'utf8')) as { sourceSha256: string }
      expect(marker.sourceSha256).toBe(createHash('sha256').update(installed, 'utf8').digest('hex'))
    }
  })

  test('给定 CRLF 安装副本只有换行不同，应视为当前版本且不覆盖', async () => {
    const paths = makePaths()
    await installPmSkillsPackFromPaths(paths)
    const activePath = join(paths.activeDir, 'pm-wf-write-prd', 'SKILL.md')
    const crlf = readFileSync(activePath, 'utf8').replace(/\n/g, '\r\n')
    writeFileSync(activePath, crlf, 'utf8')

    const info = getPmSkillsPackInfoFromPaths(paths)
    expect(info.workflows.find((item) => item.slug === 'pm-wf-write-prd')).toMatchObject({
      installed: true,
      updateAvailable: false,
    })
    expect(info.workflows.find((item) => item.slug === 'pm-wf-write-prd')?.conflict).toBeUndefined()

    const result = await installPmSkillsPackFromPaths(paths)
    expect(result.items.find((item) => item.slug === 'pm-wf-write-prd')).toMatchObject({
      status: 'skipped',
      reason: '已安装当前版本',
    })
    expect(readFileSync(activePath, 'utf8')).toBe(crlf)
  })

  test('给定已安装副本被本地修改，应标记保留且重新安装不覆盖', async () => {
    const paths = makePaths()
    await installPmSkillsPackFromPaths(paths)
    const activePath = join(paths.activeDir, 'pm-wf-write-prd', 'SKILL.md')
    const inactivePath = join(paths.inactiveDir, 'pm-wf-sprint', 'SKILL.md')
    const editedActive = `${readFileSync(activePath, 'utf8')}\n<!-- 我的本地调整 -->\n`
    const editedInactive = `${readFileSync(join(paths.activeDir, 'pm-wf-sprint', 'SKILL.md'), 'utf8')}\n<!-- 停用后调整 -->\n`
    writeFileSync(activePath, editedActive, 'utf8')
    renameSync(join(paths.activeDir, 'pm-wf-sprint'), join(paths.inactiveDir, 'pm-wf-sprint'))
    writeFileSync(inactivePath, editedInactive, 'utf8')

    const info = getPmSkillsPackInfoFromPaths(paths)
    expect(info.installedCount).toBe(35)
    expect(info.workflows.find((item) => item.slug === 'pm-wf-write-prd')).toMatchObject({ installed: false, updateAvailable: false, conflict: true })
    expect(info.workflows.find((item) => item.slug === 'pm-wf-sprint')).toMatchObject({ installed: false, updateAvailable: false, conflict: true })

    const result = await installPmSkillsPackFromPaths(paths)
    expect(result).toMatchObject({ installed: 0, updated: 0, skipped: 37, failed: 0 })
    expect(result.items.find((item) => item.slug === 'pm-wf-write-prd')?.reason).toContain('已被修改')
    expect(result.items.find((item) => item.slug === 'pm-wf-sprint')?.reason).toContain('已被修改')
    expect(readFileSync(activePath, 'utf8')).toBe(editedActive)
    expect(readFileSync(inactivePath, 'utf8')).toBe(editedInactive)
  })

  test('给定包管理副本新增或替换了内容，应视为本地修改且更新不删除', async () => {
    const packDir = copyPack()
    const paths = makePaths(packDir)
    await installPmSkillsPackFromPaths(paths)
    const activeDir = join(paths.activeDir, 'pm-wf-write-prd')
    const inactiveDir = join(paths.inactiveDir, 'pm-wf-sprint')
    put(activeDir, 'notes.md', '# 我的产品背景\n')
    put(inactiveDir, 'references/checklist.md', '# 我的检查项\n')
    const newPrd = updatePackedWorkflow(packDir, 'pm-wf-write-prd', '\n\n<!-- 2.3.1 测试更新 -->\n')
    updatePackedWorkflow(packDir, 'pm-wf-sprint', '\n\n<!-- 2.3.1 停用更新 -->\n')

    const info = getPmSkillsPackInfoFromPaths(paths)
    expect(info.workflows.find((item) => item.slug === 'pm-wf-write-prd')).toMatchObject({ installed: false, updateAvailable: false, conflict: true })
    expect(info.workflows.find((item) => item.slug === 'pm-wf-sprint')).toMatchObject({ installed: false, updateAvailable: false, conflict: true })

    const result = await installPmSkillsPackFromPaths(paths)
    expect(result).toMatchObject({ installed: 0, updated: 0, skipped: 37, failed: 0 })
    expect(result.items.find((item) => item.slug === 'pm-wf-write-prd')?.reason).toContain('已被修改')
    expect(readFileSync(join(activeDir, 'notes.md'), 'utf8')).toBe('# 我的产品背景\n')
    expect(readFileSync(join(inactiveDir, 'references/checklist.md'), 'utf8')).toBe('# 我的检查项\n')
    expect(readFileSync(join(activeDir, 'SKILL.md'), 'utf8')).not.toBe(newPrd)
  })

  test('给定新版本包，应只更新包管理的活跃与停用副本并保留停用状态', async () => {
    const packDir = copyPack()
    const paths = makePaths(packDir)
    await installPmSkillsPackFromPaths(paths)
    renameSync(join(paths.activeDir, 'pm-wf-sprint'), join(paths.inactiveDir, 'pm-wf-sprint'))
    const newPrd = updatePackedWorkflow(packDir, 'pm-wf-write-prd', '\n\n<!-- 2.3.1 测试更新 -->\n')
    const newSprint = updatePackedWorkflow(packDir, 'pm-wf-sprint', '\n\n<!-- 2.3.1 停用更新 -->\n')

    const before = getPmSkillsPackInfoFromPaths(paths)
    expect(before.version).toBe('2.3.1')
    expect(before.installedCount).toBe(37)
    expect(before.updatableCount).toBe(2)
    expect(before.workflows.find((item) => item.slug === 'pm-wf-write-prd')).toMatchObject({ installed: true, updateAvailable: true, enabled: true })
    expect(before.workflows.find((item) => item.slug === 'pm-wf-sprint')).toMatchObject({ installed: true, updateAvailable: true, enabled: false })

    const result = await installPmSkillsPackFromPaths(paths)
    expect(result).toMatchObject({ installed: 0, updated: 2, skipped: 35, failed: 0 })
    expect(readFileSync(join(paths.activeDir, 'pm-wf-write-prd', 'SKILL.md'), 'utf8')).toBe(newPrd)
    expect(readFileSync(join(paths.inactiveDir, 'pm-wf-sprint', 'SKILL.md'), 'utf8')).toBe(newSprint)
    expect(existsSync(join(paths.activeDir, 'pm-wf-sprint'))).toBe(false)
    const marker = JSON.parse(readFileSync(join(paths.inactiveDir, 'pm-wf-sprint', '.pm-skills.json'), 'utf8')) as Record<string, unknown>
    expect(marker.version).toBe('2.3.1')
    const after = getPmSkillsPackInfoFromPaths(paths)
    expect(after.updatableCount).toBe(0)
    expect(after.workflows.find((item) => item.slug === 'pm-wf-sprint')?.enabled).toBe(false)
    expect(existsSync(paths.tempDir)).toBe(false)
    expect(readdirSync(paths.activeDir).filter((name) => name.startsWith('.pm-skills-'))).toEqual([])
    expect(readdirSync(paths.inactiveDir).filter((name) => name.startsWith('.pm-skills-'))).toEqual([])
  })

  test('给定崩溃留下的事务目录，应恢复缺失副本、清理已提交备份且不产生重复 Skill', async () => {
    const packDir = copyPack()
    const paths = makePaths(packDir)
    await installPmSkillsPackFromPaths(paths)
    renameSync(join(paths.activeDir, 'pm-wf-sprint'), join(paths.inactiveDir, 'pm-wf-sprint'))
    const newPrd = updatePackedWorkflow(packDir, 'pm-wf-write-prd', '\n\n<!-- 崩溃恢复后更新 -->\n')
    const newSprint = updatePackedWorkflow(packDir, 'pm-wf-sprint', '\n\n<!-- 停用副本崩溃恢复后更新 -->\n')

    const interrupted = join(paths.tempDir, '0123456789abcdef')
    mkdirSync(interrupted, { recursive: true })
    renameSync(join(paths.activeDir, 'pm-wf-write-prd'), join(interrupted, 'backup-active'))
    put(interrupted, 'staging/SKILL.md', '尚未完成的暂存内容')

    const committed = join(paths.tempDir, 'fedcba0987654321')
    mkdirSync(committed, { recursive: true })
    renameSync(join(paths.inactiveDir, 'pm-wf-sprint'), join(committed, 'backup-inactive'))
    cpSync(join(committed, 'backup-inactive'), join(paths.inactiveDir, 'pm-wf-sprint'), { recursive: true })

    const result = await installPmSkillsPackFromPaths(paths)
    expect(result).toMatchObject({ installed: 0, updated: 2, skipped: 35, failed: 0 })
    expect(readFileSync(join(paths.activeDir, 'pm-wf-write-prd', 'SKILL.md'), 'utf8')).toBe(newPrd)
    expect(readFileSync(join(paths.inactiveDir, 'pm-wf-sprint', 'SKILL.md'), 'utf8')).toBe(newSprint)
    expect(existsSync(paths.tempDir)).toBe(false)
    expect(readdirSync(paths.activeDir)).toHaveLength(36)
    expect(readdirSync(paths.activeDir).filter((name) => name.startsWith('.pm-skills-'))).toEqual([])
    expect(readdirSync(paths.inactiveDir).filter((name) => name.startsWith('.pm-skills-'))).toEqual([])
    expect(getPmSkillsPackInfoFromPaths(paths).updatableCount).toBe(0)
  })

  test('给定缺失或摘要不匹配的资源包，应返回不可用且安装不写入工作区', async () => {
    const missing = makePaths(join(tmpdir(), `pm-skills-absent-${Date.now()}`))
    const missingInfo = getPmSkillsPackInfoFromPaths(missing)
    expect(missingInfo.available).toBe(false)
    expect(missingInfo.workflowCount).toBe(0)
    expect(missingInfo.error).toContain('不存在')
    await expect(installPmSkillsPackFromPaths(missing)).rejects.toThrow('不存在')
    expect(existsSync(missing.activeDir)).toBe(false)

    const packDir = copyPack()
    writeFileSync(join(packDir, 'skills', 'pm-wf-write-prd', 'SKILL.md'), '被篡改的内容', 'utf8')
    const corrupt = makePaths(packDir)
    const corruptInfo = getPmSkillsPackInfoFromPaths(corrupt)
    expect(corruptInfo.available).toBe(false)
    expect(corruptInfo.error).toContain('摘要不匹配')
    await expect(installPmSkillsPackFromPaths(corrupt)).rejects.toThrow('摘要不匹配')
    expect(existsSync(corrupt.activeDir)).toBe(false)
  })

  test('给定路径穿越或缺失清单字段的包，应拒绝安装', async () => {
    const packDir = copyPack()
    const manifestPath = join(packDir, 'manifest.json')
    const original = JSON.parse(readFileSync(manifestPath, 'utf8')) as { workflows: Array<Record<string, unknown>> }
    original.workflows[0]!.slug = '../escape'
    writeFileSync(manifestPath, JSON.stringify(original), 'utf8')
    const paths = makePaths(packDir)
    expect(getPmSkillsPackInfoFromPaths(paths).error).toContain('slug 非法')
    await expect(installPmSkillsPackFromPaths(paths)).rejects.toThrow('slug 非法')

    const noDescription = copyPack()
    const missingPath = join(noDescription, 'manifest.json')
    const manifest = JSON.parse(readFileSync(missingPath, 'utf8')) as { workflows: Array<Record<string, unknown>> }
    delete manifest.workflows[0]!.description
    writeFileSync(missingPath, JSON.stringify(manifest), 'utf8')
    expect(getPmSkillsPackInfoFromPaths(makePaths(noDescription)).error).toContain('description')

    const noLabel = copyPack()
    const noLabelPath = join(noLabel, 'manifest.json')
    const noLabelManifest = JSON.parse(readFileSync(noLabelPath, 'utf8')) as { workflows: Array<Record<string, unknown>> }
    delete noLabelManifest.workflows[0]!.label
    writeFileSync(noLabelPath, JSON.stringify(noLabelManifest), 'utf8')
    expect(getPmSkillsPackInfoFromPaths(makePaths(noLabel)).error).toContain('label')
    await expect(installPmSkillsPackFromPaths(makePaths(noLabel))).rejects.toThrow('label')

    const blankSummary = copyPack()
    const blankPath = join(blankSummary, 'manifest.json')
    const blankManifest = JSON.parse(readFileSync(blankPath, 'utf8')) as { workflows: Array<Record<string, unknown>> }
    blankManifest.workflows[0]!.summary = 'English only'
    writeFileSync(blankPath, JSON.stringify(blankManifest), 'utf8')
    expect(getPmSkillsPackInfoFromPaths(makePaths(blankSummary)).error).toContain('summary')
  })
})
