/**
 * 开发态启动 Electron，并在 main / preload 产物变化后重启。
 *
 * electronmon 2.0.4 通过 `--require hook.js` 注入异常钩子。Electron 43 的
 * process 入口里 `require('electron')` 不再是带 app 的 API，钩子在未捕获异常时
 * 读取 `electron.app` 会再次抛错，开发窗口起不来。这里只保留产物监听和重启。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, watch, type FSWatcher } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'

const appDir = resolve(import.meta.dir, '..')
const watched = ['dist/main.cjs', 'dist/preload.cjs'].map((file) => resolve(appDir, file))
const require = createRequire(import.meta.url)
const electronPath = require('electron') as string
if (!electronPath || dirname(electronPath) === '' || !existsSync(electronPath)) {
  console.error('[dev-electron] 未找到 Electron 可执行文件。请先在 apps/electron 安装依赖。')
  process.exit(1)
}
const restartDelayMs = 300
let child: ChildProcess | null = null
let restartTimer: ReturnType<typeof setTimeout> | null = null
let stopping = false

function start(): void {
  const env = { ...process.env }
  // DSH 等宿主会设置该变量，使 Electron 以普通 Node 运行。此时 require('electron')
  // 不再返回带 app 的 API，主进程会在启动期崩溃。开发窗口必须作为 GUI 进程启动。
  delete env.ELECTRON_RUN_AS_NODE
  child = spawn(electronPath, ['.'], {
    cwd: appDir,
    stdio: 'inherit',
    env,
    windowsHide: false,
  })
  child.on('error', (error) => {
    console.error(`[dev-electron] Electron 启动失败：${error.message}`)
  })
  child.on('exit', (code, signal) => {
    child = null
    if (stopping || restartTimer) return
    const reason = signal ? `signal ${signal}` : `code ${code ?? 0}`
    console.log(`[dev-electron] Electron 退出（${reason}），等待产物变化后重启`)
  })
}

function restart(file: string): void {
  if (stopping || restartTimer) return
  restartTimer = setTimeout(() => {
    restartTimer = null
    const current = child
    console.log(`[dev-electron] ${file} 已变化，重启 Electron`)
    if (!current) {
      start()
      return
    }
    current.once('exit', () => {
      if (!stopping) start()
    })
    current.kill()
  }, restartDelayMs)
}

function watchFile(file: string): FSWatcher {
  return watch(file, () => restart(file))
}

const watchers = watched.map(watchFile)
start()

function stop(): void {
  if (stopping) return
  stopping = true
  if (restartTimer) clearTimeout(restartTimer)
  for (const watcher of watchers) watcher.close()
  child?.kill()
}

process.on('SIGINT', stop)
process.on('SIGTERM', stop)
process.on('exit', () => {
  if (!stopping) stop()
})
