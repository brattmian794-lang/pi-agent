import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getUnstagedChanges, invalidateGitDiffCache } from './git-diff-service'
import type { GitDiffScanProgress } from './git-diff-service'

let repoPath = ''

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' })
}

function createRepository(prefix: string, fileName: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix))
  execFileSync('git', ['init'], { cwd: path, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'test@proma.local'], { cwd: path, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Proma Test'], { cwd: path, stdio: 'pipe' })
  writeFileSync(join(path, fileName), 'base\n')
  execFileSync('git', ['add', fileName], { cwd: path, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'initial'], { cwd: path, stdio: 'pipe' })
  return path
}

beforeEach(() => {
  repoPath = createRepository('proma-git-diff-', 'tracked.txt')
})

afterEach(() => {
  invalidateGitDiffCache(repoPath)
  rmSync(repoPath, { recursive: true, force: true })
})

describe('git diff scan cache', () => {
  test('deduplicates concurrent scans and returns the cached snapshot until invalidated', async () => {
    const trackedPath = join(repoPath, 'tracked.txt')
    writeFileSync(trackedPath, 'base\nfirst\n')

    const results = await Promise.all(Array.from({ length: 8 }, () => getUnstagedChanges(repoPath)))
    expect(results.every((result) => result.files[0]?.additions === 1)).toBe(true)

    writeFileSync(trackedPath, 'base\nfirst\nsecond\n')
    const cached = await getUnstagedChanges(repoPath)
    expect(cached.files[0]?.additions).toBe(1)

    invalidateGitDiffCache(trackedPath)
    const refreshed = await getUnstagedChanges(repoPath)
    expect(refreshed.files[0]?.additions).toBe(2)
  })

  test('refreshes a linked worktree when its symbolic HEAD ref changes outside the watcher', async () => {
    const linkedParentPath = mkdtempSync(join(tmpdir(), 'proma-git-diff-linked-parent-'))
    const linkedWorktreePath = join(linkedParentPath, 'linked')
    try {
      execFileSync('git', ['worktree', 'add', '-b', 'linked-cache-test', linkedWorktreePath], { cwd: repoPath, stdio: 'pipe' })
      const linkedFile = join(linkedWorktreePath, 'tracked.txt')
      writeFileSync(linkedFile, 'base\ncommitted from linked worktree\n')
      execFileSync('git', ['add', 'tracked.txt'], { cwd: linkedWorktreePath, stdio: 'pipe' })
      execFileSync('git', ['commit', '-m', 'commit from linked worktree'], { cwd: linkedWorktreePath, stdio: 'pipe' })
      writeFileSync(linkedFile, 'base\ncommitted from linked worktree\nuncommitted\n')

      const cached = await getUnstagedChanges(linkedWorktreePath)
      expect(cached.files[0]?.additions).toBe(1)

      // 只移动 common git-dir 中的 branch ref，不改 linked worktree 的 HEAD 或 index。
      execFileSync('git', ['update-ref', 'refs/heads/linked-cache-test', 'HEAD~1'], { cwd: linkedWorktreePath, stdio: 'pipe' })

      const refreshed = await getUnstagedChanges(linkedWorktreePath)
      expect(refreshed.files[0]?.additions).toBe(2)
    } finally {
      invalidateGitDiffCache(linkedWorktreePath)
      execFileSync('git', ['worktree', 'remove', '--force', linkedWorktreePath], { cwd: repoPath, stdio: 'pipe' })
      rmSync(linkedParentPath, { recursive: true, force: true })
    }
  })

  test('keeps another repository cache valid after targeted invalidation', async () => {
    const secondRepo = createRepository('proma-git-diff-second-', 'other.txt')
    try {
      writeFileSync(join(repoPath, 'tracked.txt'), 'base\nfirst\n')
      writeFileSync(join(secondRepo, 'other.txt'), 'base\nfirst\n')
      const [, before] = await Promise.all([getUnstagedChanges(repoPath), getUnstagedChanges(secondRepo)])
      expect(before.files[0]?.additions).toBe(1)

      writeFileSync(join(repoPath, 'tracked.txt'), 'base\nfirst\nsecond\n')
      writeFileSync(join(secondRepo, 'other.txt'), 'base\nfirst\nsecond\n')
      invalidateGitDiffCache(join(repoPath, 'tracked.txt'))
      const [, after] = await Promise.all([getUnstagedChanges(repoPath), getUnstagedChanges(secondRepo)])

      expect(after.files[0]?.additions).toBe(1)

      invalidateGitDiffCache(join(secondRepo, 'other.txt'))
      const refreshedSecond = await getUnstagedChanges(secondRepo)
      expect(refreshedSecond.files[0]?.additions).toBe(2)
    } finally {
      invalidateGitDiffCache(secondRepo)
      rmSync(secondRepo, { recursive: true, force: true })
    }
  })
})

describe('git diff 扫描进度与文件规模', () => {
  test('正常路径：上报文件规模、耗时与未追踪计数进度', async () => {
    for (let index = 0; index < 5; index += 1) {
      writeFileSync(join(repoPath, `untracked-${index}.txt`), 'a\nb\n')
    }

    const records: GitDiffScanProgress[] = []
    const result = await getUnstagedChanges(repoPath, undefined, undefined, undefined, (progress) => {
      records.push(progress)
    })

    expect(result.untrackedFiles).toHaveLength(5)
    expect(result.untrackedFiles.every((file) => file.additions === 2)).toBe(true)

    const scanRecords = records.filter((record) => record.phase === 'scan')
    expect(scanRecords).toHaveLength(1)
    expect(scanRecords[0]!.changedFiles).toBe(0)
    expect(scanRecords[0]!.untrackedFiles).toBe(5)
    expect(typeof scanRecords[0]!.durationMs).toBe('number')
    // gitRoot 经 normalizeGitRoot 归一化为 POSIX 分隔符，比较时统一斜杠。
    expect(scanRecords[0]!.gitRoot.replaceAll('\\', '/')).toBe(repoPath.replaceAll('\\', '/'))

    const untrackedRecords = records.filter((record) => record.phase === 'untracked')
    expect(untrackedRecords.map((record) => record.processedUntrackedFiles)).toEqual([5])
  })

  test('边界：未追踪文件很多时按批次上报进度，收尾再上报一次完整进度', async () => {
    for (let index = 0; index < 60; index += 1) {
      writeFileSync(join(repoPath, `bulk-${index}.txt`), 'x\n')
    }

    const processed: number[] = []
    await getUnstagedChanges(repoPath, undefined, undefined, undefined, (progress) => {
      if (progress.phase === 'untracked') processed.push(progress.processedUntrackedFiles ?? -1)
    })

    // 批次阈值 50：只有跨过阈值和收尾各上报一次，不会按文件逐个刷屏。
    expect(processed).toEqual([50, 60])
  })

  test('边界：命中扫描缓存时不再重复上报，避免日志被刷新刷屏', async () => {
    writeFileSync(join(repoPath, 'untracked.txt'), 'a\n')

    const first: GitDiffScanProgress[] = []
    await getUnstagedChanges(repoPath, undefined, undefined, undefined, (progress) => first.push(progress))
    expect(first.length).toBeGreaterThan(0)

    const second: GitDiffScanProgress[] = []
    await getUnstagedChanges(repoPath, undefined, undefined, undefined, (progress) => second.push(progress))
    expect(second).toEqual([])
  })
})
