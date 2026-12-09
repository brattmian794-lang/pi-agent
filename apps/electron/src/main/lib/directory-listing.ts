import { readdirSync, statSync, type Dirent, type Stats } from 'node:fs'
import { resolve } from 'node:path'
import type { FileEntry } from '@proma/shared'

/** 文件浏览器中不展示的系统文件。 */
const HIDDEN_FS_ENTRIES = new Set(['.DS_Store', 'Thumbs.db'])

/**
 * Windows 保留设备名（含带扩展名的写法，如 `nul.txt`）。
 *
 * 这些名字在 Windows 上是设备而不是普通文件：裸 `statSync('nul')` 会抛 ENOENT，
 * 带目录前缀的 `dir\nul` 又可能落到设备上。跨平台统一跳过并给出诊断，
 * 保证文件面板与 Agent 工具看到同一套结果；改名/删除属于用户数据变更，不自动执行。
 */
const WINDOWS_RESERVED_NAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

/** 跳过条目的诊断出口；文案含路径与 error.code，便于在诊断日志中定位。 */
export type DirectoryListingDiagnostic = (message: string) => void

export interface DirectoryListingOptions {
  /** 覆盖诊断出口；缺省写 console.warn，由诊断日志采集。 */
  onDiagnostic?: DirectoryListingDiagnostic
}

const defaultListingDiagnostic: DirectoryListingDiagnostic = (message) => console.warn(message)

interface DirectoryListingFs {
  readdirSync(path: string, options: { withFileTypes: true }): Dirent[]
  statSync(path: string): Stats
}

const nativeFs: DirectoryListingFs = { readdirSync, statSync }

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && error.code === code
}

/** 读取 error.code；非 Error 对象返回 undefined，避免诊断里出现 `undefined`。 */
function readErrorCode(error: unknown): string | undefined {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && typeof error.code === 'string'
    ? error.code
    : undefined
}

/**
 * 浅层列出目录内容。
 *
 * 目录在枚举后可能被 Git、构建工具或同步服务修改；悬空符号链接也会在 stat 时返回
 * ENOENT。此时跳过失效条目，避免一个无效条目阻断整个文件面板。
 *
 * Windows 保留文件名（`nul`、`con`、`com1` 等）不 stat，直接跳过并给出诊断：它们在
 * Windows 上是设备，`git add -A` 与 `rg` 都会因此整体失败，但清理属于用户决定。
 * 条目级非 ENOENT 错误（权限、共享冲突）同样只跳过该条目并记录 `error.code`。
 */
export function listShallowDirectory(
  directoryPath: string,
  fs: DirectoryListingFs = nativeFs,
  options: DirectoryListingOptions = {},
): FileEntry[] {
  const diagnose = options.onDiagnostic ?? defaultListingDiagnostic
  let items: Dirent[]
  try {
    items = fs.readdirSync(directoryPath, { withFileTypes: true })
  } catch (error) {
    // 根目录在请求期间被删除时，文件面板应退化为空列表。
    if (hasErrorCode(error, 'ENOENT')) return []
    // 非 ENOENT（权限、共享冲突、设备错误）无法靠跳过条目解决：保留抛错语义，但先留下可定位的诊断。
    diagnose(`[文件列表] 无法读取目录：${directoryPath}（error.code=${readErrorCode(error) ?? '未知'}）`)
    throw error
  }

  const entries: FileEntry[] = []
  for (const item of items) {
    if (HIDDEN_FS_ENTRIES.has(item.name)) continue

    const fullPath = resolve(directoryPath, item.name)
    if (WINDOWS_RESERVED_NAME_PATTERN.test(item.name)) {
      diagnose(
        `[文件列表] 跳过 Windows 保留文件名：${fullPath}（该名字在 Windows 上是设备，stat 会失败或落到设备；请由用户决定是否改名，工具不自动删除或重命名）`,
      )
      continue
    }
    const isDirectory = item.isDirectory()
    let size: number | undefined

    if (!isDirectory) {
      try {
        size = fs.statSync(fullPath).size
      } catch (error) {
        // readdir 与 stat 之间条目可能消失；悬空符号链接也属于该情况。
        if (hasErrorCode(error, 'ENOENT')) continue
        // 权限不足、共享冲突等非 ENOENT 错误只影响单条目：安全跳过并诊断，避免一个条目阻断整个面板。
        diagnose(`[文件列表] 跳过无法 stat 的条目：${fullPath}（error.code=${readErrorCode(error) ?? '未知'}）`)
        continue
      }
    }

    entries.push({
      name: item.name,
      path: fullPath,
      isDirectory,
      size,
    })
  }

  entries.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
    const aHidden = a.name.startsWith('.')
    const bHidden = b.name.startsWith('.')
    if (aHidden !== bHidden) return aHidden ? 1 : -1
    return a.name.localeCompare(b.name)
  })

  return entries
}
