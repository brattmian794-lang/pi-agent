import { describe, expect, test } from 'bun:test'
import { buildSystemPrompt } from './agent-prompt-builder'

/** 最小可用上下文：不涉及工作区，只验证静态提示词段落的装配结果。 */
const baseContext = {
  sessionId: 'verification-tier-test',
  permissionMode: 'bypassPermissions' as const,
  productivityTools: { todosEnabled: false, calendarEnabled: false, obsidianEnabled: false },
}

describe('验证分层与回归基线', () => {
  test('正常路径：系统提示词给出 test:changed / test:targeted / test:full 三档', () => {
    const prompt = buildSystemPrompt(baseContext)

    expect(prompt).toContain('## 验证分层与回归基线')
    expect(prompt).toContain('test:changed')
    expect(prompt).toContain('test:targeted')
    expect(prompt).toContain('test:full')
    // 三档必须各自绑定命令形态，否则模型无法区分档位。
    expect(prompt).toContain('bun test <受影响文件…>')
    expect(prompt).toContain("bun run --filter='<包名>' typecheck")
    expect(prompt).toContain('bun test --isolate')
  })

  test('拉取冲突类任务默认只跑受影响测试，全量回归是独立阶段', () => {
    const prompt = buildSystemPrompt(baseContext)

    expect(prompt).toContain('拉取冲突类任务默认只执行受影响测试与必要构建')
    expect(prompt).toContain('不默认升级为全量回归')
    expect(prompt).toContain('全量回归作为独立阶段或独立任务')
  })

  test('修改历史失败前要求与 HEAD 基线对照并标注归属', () => {
    const prompt = buildSystemPrompt(baseContext)

    expect(prompt).toContain('修改历史失败前先与 HEAD 基线对照')
    expect(prompt).toContain('本次回归')
    expect(prompt).toContain('既有失败')
    // 基线对照必须给出可执行手段，避免退化成口号。
    expect(prompt).toContain('git worktree')
  })

  test('边界：全量验证需用户单独确认，验证范围外失败即停', () => {
    const prompt = buildSystemPrompt(baseContext)

    expect(prompt).toContain('耗时较长的全量验证由用户单独确认')
    expect(prompt).toContain('用户未确认时按已完成档位收束')
    expect(prompt).toContain('验证范围外的失败即停')
  })

  test('边界：分层段落只出现一次，且与重量级验证并发段共存不重复', () => {
    const prompt = buildSystemPrompt(baseContext)
    const occurrences = prompt.split('## 验证分层与回归基线').length - 1

    expect(occurrences).toBe(1)
    // #37 的并发护栏段落仍在，两段各自负责「怎么并行」与「跑哪一档」。
    expect(prompt).toContain('## 重量级验证与并发')
    expect(prompt).toContain('默认串行')
    expect(prompt.split('## 重量级验证与并发').length - 1).toBe(1)
  })
})

describe('搜索范围与生成目录', () => {
  test('正常路径：默认排除依赖与生成目录，并给出 .ignore/.gitignore 的正确分工', () => {
    const prompt = buildSystemPrompt(baseContext)

    expect(prompt).toContain('## 搜索范围与生成目录')
    expect(prompt).toContain('搜索默认排除依赖与构建/生成目录')
    expect(prompt).toContain('node_modules')
    expect(prompt).toContain('.ignore')
    expect(prompt).toContain('与 `.gitignore` 的跟踪忽略语义独立')
  })

  test('边界：Windows 保留文件名按名字跳过、不自动清理、必须给出诊断', () => {
    const prompt = buildSystemPrompt(baseContext)

    expect(prompt).toContain('Windows 保留文件名')
    expect(prompt).toContain('按名字安全跳过')
    expect(prompt).toContain('不得自动删除或重命名')
    expect(prompt).toContain('exit code/`error.code`')
  })

  test('边界：禁止 --no-ignore 全量扫描与改动第三方依赖实现', () => {
    const prompt = buildSystemPrompt(baseContext)

    expect(prompt).toContain('--no-ignore')
    expect(prompt).toContain('不得为绕过限制修改 `node_modules`')
    expect(prompt.split('## 搜索范围与生成目录').length - 1).toBe(1)
  })
})
