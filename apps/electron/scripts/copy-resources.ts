/**
 * 把 resources 复制到 dist/resources。
 * Windows 上 Bun 的 `cp -r` 不复制目录，且 `|| true` 会把失败当成成功。
 */
import { cpSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const appDir = resolve(import.meta.dir, '..')
const source = resolve(appDir, 'resources')
const destination = resolve(appDir, 'dist', 'resources')

mkdirSync(dirname(destination), { recursive: true })
rmSync(destination, { recursive: true, force: true })
cpSync(source, destination, { recursive: true })
console.log(`[copy-resources] 已复制 ${source} -> ${destination}`)
