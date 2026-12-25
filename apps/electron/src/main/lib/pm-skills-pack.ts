/**
 * PM 工作流包：校验随应用分发的资源，按工作区原子安装，并保留用户自建 Skill。
 * 包资源只读；每个已安装工作流用独立 marker 记录来源，不占用跨工作区导入元数据。
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  PmSkillsPackInfo,
  PmSkillsPackInstallItem,
  PmSkillsPackInstallResult,
  PmSkillsPackWorkflow,
} from '@proma/shared'
import { getAgentWorkspacePath, getInactiveSkillsDir, getWorkspaceSkillsDir } from './config-paths'
import { writeTextFileAtomic } from './safe-file'

const PACK_ID = 'pm-skills'
const SOURCE_URL = 'https://github.com/phuryn/pm-skills'
const MARKER_FILE = '.pm-skills.json'
const SAFE_SLUG = /^pm-wf-[a-z0-9]+(?:-[a-z0-9]+)*$/
const SAFE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SAFE_DOMAIN = /^pm-[a-z0-9]+(?:-[a-z0-9]+)*$/
const SAFE_WORKSPACE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SHA256 = /^[a-f0-9]{64}$/

interface PackedWorkflow {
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
  content: string
}

interface BundledPack {
  version: string
  sourceCommit: string
  workflows: PackedWorkflow[]
}

interface PackMarker {
  packId: typeof PACK_ID
  version: string
  workflowId: string
  sourceSha256: string
}

interface InstallPaths {
  packDir: string
  activeDir: string
  inactiveDir: string
  tempDir: string
}

interface CommitTarget {
  path: string
  state: 'active' | 'inactive'
}

type WorkflowState = 'missing' | 'current' | 'update' | 'conflict'

interface DirectoryInspection {
  exists: boolean
  managed: boolean
  current: boolean
}

let installQueue: Promise<void> = Promise.resolve()

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} 格式无效`)
  return value as Record<string, unknown>
}

function requireString(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${label} 缺少有效字段 ${key}`)
  return value
}

const CJK = /\p{Script=Han}/u

function requireChineseCopy(record: Record<string, unknown>, key: 'label' | 'summary' | 'inputLabel', slug: string): string {
  const value = record[key]
  if (typeof value !== 'string' || !CJK.test(value.trim())) throw new Error(`PM 工作流 ${slug} 缺少有效字段 ${key}`)
  return value.trim()
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function readRegularFile(path: string, label: string): Buffer {
  let stats: ReturnType<typeof lstatSync>
  try {
    stats = lstatSync(path)
  } catch {
    throw new Error(`${label} 不存在`)
  }
  if (!stats.isFile()) throw new Error(`${label} 不是普通文件`)
  return readFileSync(path)
}

/** 与编译器同一规范：BOM 去掉，CRLF/CR 折成 LF。摘要和安装都用这份文本，不认磁盘上的换行字节。 */
function normalizeLf(bytes: Buffer): string {
  return bytes.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function readMarker(targetDir: string): PackMarker | null {
  const path = join(targetDir, MARKER_FILE)
  try {
    if (!lstatSync(path).isFile()) return null
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const record = asRecord(parsed, 'PM 工作流标记')
    if (
      record.packId !== PACK_ID ||
      typeof record.version !== 'string' ||
      typeof record.workflowId !== 'string' ||
      typeof record.sourceSha256 !== 'string' ||
      !SHA256.test(record.sourceSha256)
    ) return null
    return {
      packId: PACK_ID,
      version: record.version,
      workflowId: record.workflowId,
      sourceSha256: record.sourceSha256,
    }
  } catch {
    return null
  }
}

function inspectDirectory(dir: string, workflow: PackedWorkflow): DirectoryInspection {
  const target = join(dir, workflow.slug)
  let targetStats: ReturnType<typeof lstatSync>
  try {
    targetStats = lstatSync(target)
  } catch {
    return { exists: false, managed: false, current: false }
  }
  // 自建目录、文件或符号链接都归用户所有，不能凭其中的 marker 视为可替换副本。
  if (!targetStats.isDirectory()) return { exists: true, managed: false, current: false }
  const marker = readMarker(target)
  if (marker === null || marker.workflowId !== workflow.id) {
    return { exists: true, managed: false, current: false }
  }
  let entries: string[]
  try {
    entries = readdirSync(target).sort()
  } catch {
    return { exists: true, managed: false, current: false }
  }
  // 新增的说明、脚本或参考资料也是本地修改；只接管与分发内容完全一致的副本。
  if (entries.length !== 2 || entries[0] !== MARKER_FILE || entries[1] !== 'SKILL.md') {
    return { exists: true, managed: false, current: false }
  }
  let actualSha256: string
  try {
    actualSha256 = sha256Text(normalizeLf(readRegularFile(join(target, 'SKILL.md'), '已安装 PM 工作流的 SKILL.md')))
  } catch {
    return { exists: true, managed: false, current: false }
  }
  if (actualSha256 !== marker.sourceSha256) {
    return { exists: true, managed: false, current: false }
  }
  return { exists: true, managed: true, current: marker.sourceSha256 === workflow.sourceSha256 }
}

function workflowState(workflow: PackedWorkflow, activeDir: string, inactiveDir: string): WorkflowState {
  const active = inspectDirectory(activeDir, workflow)
  const inactive = inspectDirectory(inactiveDir, workflow)
  if (!active.exists && !inactive.exists) return 'missing'
  if ((active.exists && !active.managed) || (inactive.exists && !inactive.managed)) return 'conflict'
  if ((active.exists && !active.current) || (inactive.exists && !inactive.current)) return 'update'
  return 'current'
}

function loadBundledPack(packDir: string): BundledPack {
  const manifestBytes = readRegularFile(join(packDir, 'manifest.json'), 'PM 工作流包清单')
  let manifestValue: unknown
  try {
    manifestValue = JSON.parse(manifestBytes.toString('utf8'))
  } catch {
    throw new Error('PM 工作流包清单不是有效 JSON')
  }
  const manifest = asRecord(manifestValue, 'PM 工作流包清单')
  if (manifest.schemaVersion !== 1) throw new Error('不支持的 PM 工作流包清单版本')
  if (manifest.packId !== PACK_ID) throw new Error('PM 工作流包标识不匹配')
  const version = requireString(manifest, 'version', 'PM 工作流包清单')
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error('PM 工作流包版本格式无效')
  const source = asRecord(manifest.source, 'PM 工作流包来源')
  const sourceRepository = requireString(source, 'repository', 'PM 工作流包来源')
  const sourceCommit = requireString(source, 'commit', 'PM 工作流包来源')
  if (sourceRepository !== SOURCE_URL || !/^[a-f0-9]{40}$/.test(sourceCommit)) throw new Error('PM 工作流包来源校验失败')
  if (!Array.isArray(manifest.workflows) || manifest.workflows.length === 0) throw new Error('PM 工作流包没有可安装的工作流')
  if (!Array.isArray(manifest.skipped)) throw new Error('PM 工作流包缺少 skipped 清单')

  const workflows: PackedWorkflow[] = []
  const ids = new Set<string>()
  const slugs = new Set<string>()
  for (const raw of manifest.workflows) {
    const item = asRecord(raw, 'PM 工作流条目')
    const id = requireString(item, 'id', 'PM 工作流条目')
    const slug = requireString(item, 'slug', 'PM 工作流条目')
    const name = requireString(item, 'name', 'PM 工作流条目')
    const domain = requireString(item, 'domain', 'PM 工作流条目')
    const description = requireString(item, 'description', 'PM 工作流条目')
    const label = requireChineseCopy(item, 'label', slug)
    const summary = requireChineseCopy(item, 'summary', slug)
    const inputLabel = requireChineseCopy(item, 'inputLabel', slug)
    const sourceSha256 = requireString(item, 'sourceSha256', 'PM 工作流条目')
    if (!SAFE_SLUG.test(slug) || slug !== `pm-wf-${name}`) throw new Error(`PM 工作流 slug 非法: ${slug}`)
    if (!SAFE_NAME.test(name) || !SAFE_DOMAIN.test(domain) || id !== `${domain}/${name}`) throw new Error(`PM 工作流标识非法: ${id}`)
    if (!SHA256.test(sourceSha256)) throw new Error(`PM 工作流摘要非法: ${slug}`)
    if (ids.has(id) || slugs.has(slug)) throw new Error(`PM 工作流重复: ${slug}`)
    const argumentHint = item.argumentHint
    if (argumentHint !== undefined && typeof argumentHint !== 'string') throw new Error(`PM 工作流参数提示非法: ${slug}`)
    if (!Array.isArray(item.dependencies) || !item.dependencies.every((dependency) => typeof dependency === 'string')) {
      throw new Error(`PM 工作流内嵌依赖清单非法: ${slug}`)
    }
    const content = normalizeLf(readRegularFile(join(packDir, 'skills', slug, 'SKILL.md'), `PM 工作流 ${slug} 的 SKILL.md`))
    const actualSha256 = sha256Text(content)
    if (actualSha256 !== sourceSha256) throw new Error(`PM 工作流 ${slug} 的 SKILL.md 摘要不匹配`)
    if (!content.startsWith(`---\nname: ${slug}\n`) || !content.includes('\ndisable-model-invocation: true\n')) {
      throw new Error(`PM 工作流 ${slug} 的前置元数据无效`)
    }
    ids.add(id)
    slugs.add(slug)
    workflows.push({
      id, slug, name, domain, description, label, summary, inputLabel, sourceSha256, content,
      ...(typeof argumentHint === 'string' ? { argumentHint } : {}),
    })
  }
  return { version, sourceCommit, workflows }
}

function unavailableInfo(error: string): PmSkillsPackInfo {
  return {
    available: false,
    packId: PACK_ID,
    version: '',
    sourceUrl: SOURCE_URL,
    sourceCommit: '',
    workflowCount: 0,
    installedCount: 0,
    updatableCount: 0,
    workflows: [],
    error,
  }
}

/** 读取安装状态；包资源缺失或损坏时以 available=false 呈现，不阻断 Skills 页面。 */
export function getPmSkillsPackInfoFromPaths(paths: InstallPaths): PmSkillsPackInfo {
  let pack: BundledPack
  try {
    pack = loadBundledPack(paths.packDir)
  } catch (error) {
    return unavailableInfo(errorMessage(error))
  }
  const workflows: PmSkillsPackWorkflow[] = []
  let installedCount = 0
  let updatableCount = 0
  for (const workflow of pack.workflows) {
    const active = inspectDirectory(paths.activeDir, workflow)
    const inactive = inspectDirectory(paths.inactiveDir, workflow)
    const state = workflowState(workflow, paths.activeDir, paths.inactiveDir)
    const installed = state === 'current' || state === 'update'
    const updateAvailable = state === 'update'
    if (installed) installedCount++
    if (updateAvailable) updatableCount++
    workflows.push({
      id: workflow.id,
      slug: workflow.slug,
      name: workflow.name,
      domain: workflow.domain,
      description: workflow.description,
      label: workflow.label,
      summary: workflow.summary,
      inputLabel: workflow.inputLabel,
      ...(workflow.argumentHint !== undefined ? { argumentHint: workflow.argumentHint } : {}),
      installed,
      updateAvailable,
      ...(state === 'conflict' ? { conflict: true } : {}),
      ...(installed ? { enabled: active.exists && active.managed } : {}),
    })
  }
  return {
    available: true,
    packId: PACK_ID,
    version: pack.version,
    sourceUrl: SOURCE_URL,
    sourceCommit: pack.sourceCommit,
    workflowCount: pack.workflows.length,
    installedCount,
    updatableCount,
    workflows,
  }
}

function createTransactionDir(tempDir: string): string {
  mkdirSync(tempDir, { recursive: true })
  for (let attempt = 0; attempt < 16; attempt++) {
    const candidate = join(tempDir, randomBytes(8).toString('hex'))
    if (existsSync(candidate)) continue
    mkdirSync(candidate, { recursive: false })
    return candidate
  }
  throw new Error('无法为 PM 工作流安装创建唯一临时目录')
}

function removeEmptyDirectory(path: string): void {
  try { rmdirSync(path) } catch { /* 非空事务目录仍需保留恢复数据 */ }
}

function writeStagedWorkflow(workflow: PackedWorkflow, version: string, stagingDir: string): void {
  mkdirSync(stagingDir, { recursive: false })
  writeFileSync(join(stagingDir, 'SKILL.md'), workflow.content, 'utf8')
  const marker: PackMarker = {
    packId: PACK_ID,
    version,
    workflowId: workflow.id,
    sourceSha256: workflow.sourceSha256,
  }
  writeTextFileAtomic(join(stagingDir, MARKER_FILE), JSON.stringify(marker, null, 2))
}

/** 恢复崩溃时留在独立事务目录中的备份；事务目录不位于任何 Skill 扫描根内。 */
function recoverInterruptedInstalls(paths: InstallPaths, pack: BundledPack): void {
  if (!existsSync(paths.tempDir)) return
  for (const entry of readdirSync(paths.tempDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{16}$/.test(entry.name)) continue
    const transactionDir = join(paths.tempDir, entry.name)
    rmSync(join(transactionDir, 'staging'), { recursive: true, force: true })
    for (const state of ['active', 'inactive'] as const) {
      const backup = join(transactionDir, `backup-${state}`)
      if (!existsSync(backup)) continue
      const marker = readMarker(backup)
      const workflow = pack.workflows.find((item) => item.id === marker?.workflowId)
      if (!workflow) throw new Error('无法识别 PM 工作流备份来源，已保留事务目录')
      const targetRoot = state === 'active' ? paths.activeDir : paths.inactiveDir
      const target = join(targetRoot, workflow.slug)
      if (existsSync(target)) {
        rmSync(backup, { recursive: true, force: true })
      } else {
        mkdirSync(targetRoot, { recursive: true })
        renameSync(backup, target)
      }
    }
    removeEmptyDirectory(transactionDir)
  }
  removeEmptyDirectory(paths.tempDir)
}

/**
 * 在同一工作区文件系统内 staging → 原子 rename；替换前备份旧目录，多目标任一失败会恢复已替换项。
 * 事务目录位于 Skills 扫描根之外，半写状态和异常残留都不会被识别为正式 Skill。
 */
function commitWorkflow(workflow: PackedWorkflow, version: string, targets: CommitTarget[], tempDir: string): void {
  const transactionDir = createTransactionDir(tempDir)
  const committed: Array<{ target: string; backup: string | null }> = []
  let pendingStaging: string | null = null
  try {
    for (const item of targets) {
      const target = item.path
      const exists = existsSync(target)
      if (exists) {
        const inspection = inspectDirectory(dirname(target), workflow)
        if (join(dirname(target), workflow.slug) !== target || !inspection.managed) {
          throw new Error('目标位置存在非本包管理的同名 Skill')
        }
      }
      mkdirSync(dirname(target), { recursive: true })
      const staging = join(transactionDir, 'staging')
      pendingStaging = staging
      writeStagedWorkflow(workflow, version, staging)
      let backup: string | null = null
      if (exists) {
        backup = join(transactionDir, `backup-${item.state}`)
        renameSync(target, backup)
      }
      try {
        renameSync(staging, target)
        pendingStaging = null
      } catch (error) {
        if (backup !== null && existsSync(backup)) renameSync(backup, target)
        throw error
      }
      committed.push({ target, backup })
    }
    for (const record of committed) {
      if (record.backup === null) continue
      try {
        rmSync(record.backup, { recursive: true, force: true })
      } catch (error) {
        console.warn(`[PM 工作流] 清理旧版本备份失败: ${errorMessage(error)}`)
      }
    }
  } catch (error) {
    if (pendingStaging !== null) {
      try { rmSync(pendingStaging, { recursive: true, force: true }) } catch { /* 保留独立事务目录供下次安装恢复 */ }
    }
    for (const record of committed.reverse()) {
      try {
        rmSync(record.target, { recursive: true, force: true })
        if (record.backup !== null && existsSync(record.backup)) renameSync(record.backup, record.target)
      } catch (rollbackError) {
        console.error(`[PM 工作流] 回滚 ${workflow.slug} 失败: ${errorMessage(rollbackError)}`)
      }
    }
    throw error
  } finally {
    removeEmptyDirectory(transactionDir)
    removeEmptyDirectory(tempDir)
  }
}

function installOne(pack: BundledPack, workflow: PackedWorkflow, paths: InstallPaths): PmSkillsPackInstallItem {
  const state = workflowState(workflow, paths.activeDir, paths.inactiveDir)
  if (state === 'conflict') {
    return { slug: workflow.slug, status: 'skipped', reason: '存在同名非本包管理或已被修改的 Skill，已保留且未覆盖' }
  }
  if (state === 'current') {
    return { slug: workflow.slug, status: 'skipped', reason: '已安装当前版本' }
  }
  try {
    if (state === 'missing') {
      commitWorkflow(workflow, pack.version, [{ path: join(paths.activeDir, workflow.slug), state: 'active' }], paths.tempDir)
      return { slug: workflow.slug, status: 'installed' }
    }
    const active = inspectDirectory(paths.activeDir, workflow)
    const inactive = inspectDirectory(paths.inactiveDir, workflow)
    const targets: CommitTarget[] = []
    if (active.managed) targets.push({ path: join(paths.activeDir, workflow.slug), state: 'active' })
    if (inactive.managed) targets.push({ path: join(paths.inactiveDir, workflow.slug), state: 'inactive' })
    commitWorkflow(workflow, pack.version, targets, paths.tempDir)
    return { slug: workflow.slug, status: 'updated' }
  } catch (error) {
    return { slug: workflow.slug, status: 'failed', reason: errorMessage(error) }
  }
}

function summarize(items: PmSkillsPackInstallItem[]): PmSkillsPackInstallResult {
  const result: PmSkillsPackInstallResult = { installed: 0, updated: 0, skipped: 0, failed: 0, items }
  for (const item of items) {
    if (item.status === 'installed') result.installed++
    else if (item.status === 'updated') result.updated++
    else if (item.status === 'skipped') result.skipped++
    else result.failed++
  }
  return result
}

/** 将安装串行化，避免连点或不同工作区同时写入时争用临时目录。 */
function enqueueInstall<T>(task: () => T | Promise<T>): Promise<T> {
  const run = installQueue.then(task, task)
  installQueue = run.then(() => undefined, () => undefined)
  return run
}

/** 可注入目录的安装入口，供主进程测试使用；只操作传入的工作区目录。 */
export async function installPmSkillsPackFromPaths(paths: InstallPaths): Promise<PmSkillsPackInstallResult> {
  return enqueueInstall(() => {
    const pack = loadBundledPack(paths.packDir)
    recoverInterruptedInstalls(paths, pack)
    mkdirSync(paths.activeDir, { recursive: true })
    mkdirSync(paths.inactiveDir, { recursive: true })
    const items = pack.workflows.map((workflow) => installOne(pack, workflow, paths))
    return summarize(items)
  })
}

function assertWorkspaceSlug(workspaceSlug: string): void {
  if (!SAFE_WORKSPACE_SLUG.test(workspaceSlug)) throw new Error('工作区标识无效')
}

function resolvePackDir(): string {
  const electron = require('electron') as { app?: { isPackaged?: boolean } }
  if (electron.app?.isPackaged) return join(process.resourcesPath, 'pm-skills')
  return join(__dirname, '../resources/pm-skills')
}

function resolveWorkspacePaths(workspaceSlug: string): InstallPaths {
  assertWorkspaceSlug(workspaceSlug)
  return {
    packDir: resolvePackDir(),
    activeDir: getWorkspaceSkillsDir(workspaceSlug),
    inactiveDir: getInactiveSkillsDir(workspaceSlug),
    tempDir: join(getAgentWorkspacePath(workspaceSlug), '.pm-skills-install'),
  }
}

export function getPmSkillsPackInfo(workspaceSlug: string): PmSkillsPackInfo {
  let paths: InstallPaths
  try {
    paths = resolveWorkspacePaths(workspaceSlug)
  } catch (error) {
    return unavailableInfo(errorMessage(error))
  }
  return getPmSkillsPackInfoFromPaths(paths)
}

export function installPmSkillsPack(workspaceSlug: string): Promise<PmSkillsPackInstallResult> {
  return enqueueInstall(() => {
    const paths = resolveWorkspacePaths(workspaceSlug)
    const pack = loadBundledPack(paths.packDir)
    recoverInterruptedInstalls(paths, pack)
    mkdirSync(paths.activeDir, { recursive: true })
    mkdirSync(paths.inactiveDir, { recursive: true })
    const items = pack.workflows.map((workflow) => installOne(pack, workflow, paths))
    return summarize(items)
  })
}
