import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Dirent, Stats } from 'node:fs'
import { listShallowDirectory } from './directory-listing'

function dirent(name: string, kind: 'file' | 'dir'): Dirent {
  return { name, isDirectory: () => kind === 'dir', isFile: () => kind === 'file' } as unknown as Dirent
}

function makeError(code: string): Error & { code: string } {
  return Object.assign(new Error(`${code}: 模拟文件系统错误`), { code })
}

/** 可注入的假 fs：用于稳定复现权限错误、共享冲突与保留文件名的组合。 */
function fakeFs(config: {
  items?: Dirent[]
  readdirError?: unknown
  sizes?: Record<string, number | Error>
}) {
  return {
    readdirSync: (_path: string, _options: { withFileTypes: true }): Dirent[] => {
      if (config.readdirError) throw config.readdirError
      return config.items ?? []
    },
    statSync: (path: string): Stats => {
      const size = config.sizes?.[path]
      if (size instanceof Error) throw size
      return { size: size ?? 0 } as unknown as Stats
    },
  }
}

describe('浅层目录列出的健壮性', () => {
  test('正常路径：目录优先、隐藏名靠后，系统文件与保留文件名不进入结果', () => {
    const directoryPath = resolve('fake-root')
    const fs = fakeFs({
      items: [
        dirent('b.txt', 'file'),
        dirent('a-dir', 'dir'),
        dirent('.hidden', 'file'),
        dirent('.DS_Store', 'file'),
        dirent('Thumbs.db', 'file'),
        dirent('nul', 'file'),
      ],
      sizes: { [join(directoryPath, 'b.txt')]: 3, [join(directoryPath, '.hidden')]: 1 },
    })

    const diagnostics: string[] = []
    const entries = listShallowDirectory(directoryPath, fs, { onDiagnostic: (message) => diagnostics.push(message) })

    expect(entries.map((entry) => entry.name)).toEqual(['a-dir', 'b.txt', '.hidden'])
    expect(entries[1]?.size).toBe(3)
    // 保留文件名只跳过并诊断，不抛错、不影响其它条目。
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]).toContain('Windows 保留文件名')
    expect(diagnostics[0]).toContain(join(directoryPath, 'nul'))
  })

  test('边界：根目录 ENOENT 仍退化为空列表（原有语义不变），且不产生诊断', () => {
    const diagnostics: string[] = []
    const entries = listShallowDirectory(resolve('missing-root'), fakeFs({ readdirError: makeError('ENOENT') }), {
      onDiagnostic: (message) => diagnostics.push(message),
    })

    expect(entries).toEqual([])
    expect(diagnostics).toEqual([])
  })

  test('边界：条目 stat 抛非 ENOENT（权限/共享冲突）时只跳过该条目并记录 error.code', () => {
    const directoryPath = resolve('fake-root')
    const fs = fakeFs({
      items: [dirent('locked.txt', 'file'), dirent('ok.txt', 'file')],
      sizes: {
        [join(directoryPath, 'locked.txt')]: makeError('EPERM'),
        [join(directoryPath, 'ok.txt')]: 2,
      },
    })

    const diagnostics: string[] = []
    const entries = listShallowDirectory(directoryPath, fs, { onDiagnostic: (message) => diagnostics.push(message) })

    expect(entries.map((entry) => entry.name)).toEqual(['ok.txt'])
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]).toContain('EPERM')
    expect(diagnostics[0]).toContain(join(directoryPath, 'locked.txt'))
  })

  test('边界：保留文件名大小写与带扩展名写法都被跳过，相似普通名不受影响', () => {
    const directoryPath = resolve('fake-root')
    const fs = fakeFs({
      items: [
        dirent('NUL', 'file'),
        dirent('con.txt', 'file'),
        dirent('com1', 'file'),
        dirent('lpt9.log', 'file'),
        dirent('nullish.txt', 'file'),
        dirent('console.md', 'file'),
      ],
      sizes: {
        [join(directoryPath, 'nullish.txt')]: 1,
        [join(directoryPath, 'console.md')]: 1,
      },
    })

    const diagnostics: string[] = []
    const entries = listShallowDirectory(directoryPath, fs, { onDiagnostic: (message) => diagnostics.push(message) })

    expect(entries.map((entry) => entry.name)).toEqual(['console.md', 'nullish.txt'])
    expect(diagnostics).toHaveLength(4)
  })

  test('边界：非 ENOENT 的 readdir 错误保留抛错语义但先留下诊断', () => {
    const diagnostics: string[] = []
    const directoryPath = resolve('fake-root')

    expect(() => listShallowDirectory(directoryPath, fakeFs({ readdirError: makeError('EACCES') }), {
      onDiagnostic: (message) => diagnostics.push(message),
    })).toThrow()

    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]).toContain('EACCES')
    expect(diagnostics[0]).toContain(directoryPath)
  })

  test('边界：真实文件系统下保留文件名的 stat 形态不可判定，目录列举不受影响', () => {
    // 实测（Windows + Bun 1.4.4）记录 #45 的前提事实：
    // - 裸 `nul` 命中 NUL 字符设备：statSync 成功、size 0、isFile()===false；
    // - 带目录前缀的 `<dir>\nul` 反而是 ENOENT。
    // 两种形态都不能用来判断「仓库里是否真的存在这个条目」，所以必须先按名字识别再跳过，
    // 而不是先 stat 再决定——先 stat 的写法在两种形态下都会误判。
    const bare: Stats | { code?: string } = (() => {
      try {
        return statSync('nul')
      } catch (error) {
        return error as { code?: string }
      }
    })()
    if (bare instanceof Error) {
      // POSIX（以及部分 Windows 配置）走抛错分支。
      expect((bare as { code?: string }).code).toBe('ENOENT')
    } else {
      expect((bare as Stats).isFile()).toBe(false)
    }

    const directoryPath = mkdtempSync(join(tmpdir(), 'proma-directory-listing-'))
    try {
      expect(() => statSync(join(directoryPath, 'nul'))).toThrow()
      writeFileSync(join(directoryPath, 'normal.txt'), 'ok\n')
      const entries = listShallowDirectory(directoryPath)
      expect(entries.map((entry) => entry.name)).toEqual(['normal.txt'])
    } finally {
      rmSync(directoryPath, { recursive: true, force: true })
    }
  })
})
