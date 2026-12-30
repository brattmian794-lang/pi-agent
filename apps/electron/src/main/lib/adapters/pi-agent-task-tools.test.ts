import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { loadSessionTasks, resolveSessionTasksPath } from '../session-task-ledger'
import { createPromaTaskTools } from './pi-agent-adapter'

const tempDirs: string[] = []

function contextDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'proma-task-tools-'))
  tempDirs.push(dir)
  return dir
}

function tool(tools: ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((item) => item.name === name)
  if (!found) throw new Error(`缺少工具 ${name}`)
  return found
}

async function run(definition: ToolDefinition, params: Record<string, unknown>, id = 'call-1') {
  return definition.execute(id, params, new AbortController().signal, undefined, undefined as never)
}

function textOf(result: Awaited<ReturnType<typeof run>>): string {
  const block = result.content[0]
  if (!block || block.type !== 'text') throw new Error('工具结果不是文本')
  return block.text
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Task 工具会话账本', () => {
  test('Given 创建后更新再列出 When 重启加载同一账本 Then 恢复状态且 ID 由运行时分配', async () => {
    const dir = contextDir()
    const first = createPromaTaskTools({ sessionId: 's1', contextDir: dir })
    const created = JSON.parse(textOf(await run(tool(first, 'TaskCreate'), {
      subject: '核对契约',
      description: '只读',
      activeForm: '准备中',
    }, 'runtime-id-1'))) as { task: { id: string; status: string } }
    expect(created.task.id).toBe('runtime-id-1')
    expect(created.task.status).toBe('pending')

    await run(tool(first, 'TaskUpdate'), {
      taskId: 'runtime-id-1',
      status: 'in_progress',
      activeForm: '正在核对',
    })
    const listed = JSON.parse(textOf(await run(tool(first, 'TaskList'), {}))) as {
      tasks: Array<{ id: string; subject: string; status: string; description?: string; activeForm?: string }>
    }
    expect(listed.tasks).toEqual([{
      id: 'runtime-id-1',
      subject: '核对契约' as string,
      status: 'in_progress',
      description: '只读',
      activeForm: '正在核对',
    }])

    const restarted = createPromaTaskTools({ sessionId: 's1', contextDir: dir })
    const got = JSON.parse(textOf(await run(tool(restarted, 'TaskGet'), { taskId: 'runtime-id-1' }))) as {
      task: { status: string; activeForm?: string }
    }
    expect(got.task.status).toBe('in_progress')
    expect(got.task.activeForm).toBe('正在核对')
  })

  test('Given 未知任务 ID When 更新或读取 Then 更新可补建、读取报错，且不写 plan Markdown', async () => {
    const dir = contextDir()
    const tools = createPromaTaskTools({ sessionId: 's1', contextDir: dir })
    await expect(run(tool(tools, 'TaskGet'), { taskId: 'missing' })).rejects.toThrow('任务不存在: missing')

    const updated = JSON.parse(textOf(await run(tool(tools, 'TaskUpdate'), {
      taskId: 'missing',
      status: 'error',
      subject: '失败项',
    }))) as { task: { id: string; status: string; subject: string } }
    expect(updated.task).toMatchObject({ id: 'missing', status: 'error', subject: '失败项' })

    const ledger = readFileSync(resolveSessionTasksPath(dir), 'utf-8')
    expect(ledger).not.toContain('plan/')
    expect(loadSessionTasks(resolveSessionTasksPath(dir)).get('missing')?.status).toBe('error')
  })

  test('Given 删除 When 再列出或读取 Then 过滤 deleted 且文件只追加不改写计划', async () => {
    const dir = contextDir()
    const tools = createPromaTaskTools({ sessionId: 's1', contextDir: dir })
    await run(tool(tools, 'TaskCreate'), { subject: '要删' }, 'gone')
    await run(tool(tools, 'TaskUpdate'), { taskId: 'gone', status: 'deleted' })

    const listed = JSON.parse(textOf(await run(tool(tools, 'TaskList'), {}))) as { tasks: unknown[] }
    expect(listed.tasks).toEqual([])
    await expect(run(tool(tools, 'TaskGet'), { taskId: 'gone' })).rejects.toThrow('任务不存在: gone')

    const lines = readFileSync(resolveSessionTasksPath(dir), 'utf-8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('"op":"delete"')
    expect(lines[1]).toContain('"status":"deleted"')
  })

  test('Given 空依赖数组 When 更新 Then 清空已有依赖且写失败不改内存', async () => {
    const dir = contextDir()
    const tools = createPromaTaskTools({ sessionId: 's1', contextDir: dir })
    await run(tool(tools, 'TaskCreate'), { subject: '有依赖', blocks: ['a', 'b'] }, 'dep')
    const cleared = JSON.parse(textOf(await run(tool(tools, 'TaskUpdate'), {
      taskId: 'dep',
      blocks: [],
    }))) as { task: { blocks?: string[] } }
    expect(cleared.task.blocks).toEqual([])

    const filePath = resolveSessionTasksPath(dir)
    chmodSync(filePath, 0o444)
    await expect(run(tool(tools, 'TaskUpdate'), { taskId: 'dep', status: 'completed' })).rejects.toThrow()
    const listed = JSON.parse(textOf(await run(tool(tools, 'TaskList'), {}))) as {
      tasks: Array<{ status: string; blocks?: string[] }>
    }
    expect(listed.tasks[0]?.status).not.toBe('completed')
    chmodSync(filePath, 0o666)
  })

  test('Given 显式重复 id When 创建 Then 仍使用本次 toolCallId', async () => {
    const dir = contextDir()
    const tools = createPromaTaskTools({ sessionId: 's1', contextDir: dir })
    await run(tool(tools, 'TaskCreate'), { subject: '原任务' }, 'keep')
    await run(tool(tools, 'TaskCreate'), { subject: '另一件', id: 'keep' }, 'fresh')
    const listed = JSON.parse(textOf(await run(tool(tools, 'TaskList'), {}))) as {
      tasks: Array<{ id: string; subject: string }>
    }
    expect(listed.tasks.map((item) => item.id).sort()).toEqual(['fresh', 'keep'])
  })

  test('Given contextDir 是文件 When 创建工具 Then 明确失败而不是留下内存任务', () => {
    const dir = contextDir()
    const file = join(dir, 'not-a-dir')
    writeFileSync(file, 'x')
    expect(() => createPromaTaskTools({ sessionId: 's1', contextDir: file })).toThrow('任务账本目录不可用')
  })
})
