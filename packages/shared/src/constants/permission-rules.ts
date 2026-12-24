/**
 * 工具分类规则 — Agent 权限系统
 *
 * 定义安全工具白名单、安全 Bash 命令模式和危险命令列表。
 * 用于智能模式下的自动允许/询问判断。
 */

/** 始终安全的工具（免询问） */
export const SAFE_TOOLS: readonly string[] = [
  'Read',            // 文件读取
  'Glob',            // 文件名搜索
  'Grep',            // 内容搜索
  // Pi 受管浏览器：网页隔离、下载与弹窗策略已在主进程处理，网页权限默认拒绝。
  'BrowserObserve',
  'BrowserFind',
  'BrowserNavigate',
  'BrowserClick',
  'BrowserAct',
  'BrowserFill',
  'BrowserPress',
  'BrowserHover',
  'BrowserDrag',
  'BrowserScroll',
  'BrowserExtract',
  'BrowserSelectOption',
  'BrowserScreenshot',
  'BrowserListTabs',
  'BrowserNewTab',
  'BrowserSelectTab',
  'BrowserCloseTab',
  'BrowserClose',
  'BrowserPreviewOpen',
  'TodoRead',        // Todo 列表读取

  'TaskOutput',      // 后台任务输出
  // 注意：AskUserQuestion 不在此列表 — 由 canUseTool 拦截并展示交互式 UI
]

/** 安全的 Bash 命令模式（只读操作） */
export const SAFE_BASH_PATTERNS: readonly RegExp[] = [
  /^git\s+(status|log|diff|show|branch|remote|tag)\b/,
  /^ls\b/,
  /^head\b/,
  /^tail\b/,
  /^grep\b/,
  /^rg\b/,
  /^which\b/,
  /^pwd$/,
  /^env$/,
  /^whoami$/,
  /^uname\b/,
  /^tree\b/,
  /^wc\b/,
  /^file\b/,
  /^stat\b/,
  /^du\b/,
  /^df\b/,
  /^node\s+--version$/,
  /^bun\s+--version$/,
  /^npm\s+(list|ls|view|info|outdated)\b/,
  /^bun\s+(pm\s+ls)\b/,
  // 注意：cat/echo/find 不在此列表中
  // - cat 可读取敏感文件（~/.ssh/id_rsa 等）
  // - echo 可通过重定向写入文件
  // - find 的 -exec/-delete 可执行任意命令/删除文件
]

/** 危险命令前缀（需特别标记⚠️） */
export const DANGEROUS_COMMANDS: readonly string[] = [
  'rm', 'rmdir',
  'sudo', 'su',
  'chmod', 'chown',
  'mv',
  'dd',
  'kill', 'killall', 'pkill',
  'git push', 'git reset', 'git rebase', 'git checkout',
  'git clean', 'git branch -D', 'git branch -d',
  'npm publish',
  'curl', 'wget',
  'ssh', 'scp',
]

/**
 * 检测 Bash 命令是否包含危险结构
 *
 * 检测管道、输出重定向、exec 子命令等危险模式。
 * MVP 阶段使用简单字符串检测，后续可升级为 shell AST 解析。
 */
export function hasDangerousStructure(command: string): boolean {
  // 管道操作
  if (/[|]/.test(command)) return true
  // 输出重定向
  if (/>{1,2}/.test(command)) return true
  // find -exec / -delete（可执行任意命令/删除文件）
  if (/\b-exec\b/.test(command) || /\b-delete\b/.test(command)) return true
  // 命令链接操作符（&&、;）
  if (/[;&]/.test(command)) return true
  // 子 shell / 命令替换（$(...) 和反引号）
  if (/\$\(/.test(command) || /`/.test(command)) return true
  return false
}

/**
 * 判断 Bash 命令是否匹配安全模式
 */
export function isSafeBashCommand(command: string): boolean {
  const trimmed = command.trim()
  if (hasDangerousStructure(trimmed)) return false
  return SAFE_BASH_PATTERNS.some((pattern) => pattern.test(trimmed))
}

/**
 * 判断命令是否为危险命令
 */
export function isDangerousCommand(command: string): boolean {
  const normalized = command.trim().toLowerCase()
  const firstWord = normalized.split(/\s+/, 1)[0] ?? ''
  return DANGEROUS_COMMANDS.some((dc) => {
    const danger = dc.toLowerCase()
    if (danger.includes(' ')) return normalized === danger || normalized.startsWith(`${danger} `)
    return firstWord === danger
  })
}

/**
 * PowerShell 辅助分类。
 *
 * 这不是安全边界：别名、编码、动态调用、模块与执行策略都可以绕过字符串匹配。
 * 分类只用于提示危险等级和计划模式的辅助拒绝；真正的授权仍由权限模式决定。
 */
export type PowerShellCommandClass = 'read-only-hint' | 'mutating-hint' | 'unclassified'

const POWERSHELL_READ_ONLY_HINTS = new Set([
  'get-childitem', 'get-content', 'get-item', 'get-location', 'get-command', 'get-help',
  'get-process', 'get-date', 'get-culture', 'get-module', 'measure-object',
  'resolve-path', 'select-string', 'test-path',
])

const POWERSHELL_MUTATING_HINTS = new Set([
  'remove-item', 'move-item', 'copy-item', 'rename-item', 'new-item', 'set-content',
  'add-content', 'clear-content', 'set-item', 'set-location', 'start-process',
  'stop-process', 'invoke-expression', 'invoke-webrequest', 'invoke-restmethod',
  'set-executionpolicy',
])

export function classifyPowerShellCommand(command: string): PowerShellCommandClass {
  const trimmed = command.trim()
  if (!trimmed || /[;`|<>]/.test(trimmed) || /&&|\|\|/.test(trimmed) || /\$\(/.test(trimmed)) {
    return 'unclassified'
  }
  const [commandName] = trimmed.split(/\s+/, 1)
  const normalizedName = commandName?.toLowerCase()
  if (!normalizedName) return 'unclassified'
  if (POWERSHELL_READ_ONLY_HINTS.has(normalizedName)) return 'read-only-hint'
  if (POWERSHELL_MUTATING_HINTS.has(normalizedName)) return 'mutating-hint'
  if (/^(git|bun|npm|pnpm|yarn)\s/.test(trimmed) && isSafeBashCommand(trimmed)) return 'read-only-hint'
  if (isDangerousCommand(trimmed)) return 'mutating-hint'
  return 'unclassified'
}
