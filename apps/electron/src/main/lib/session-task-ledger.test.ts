import { afterEach, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendSessionTaskEvent,
  loadSessionTasks,
  readSessionTaskEvents,
  replaySessionTasks,
  resolveSessionTasksPath,
  type SessionTaskEvent,
  type SessionTaskItem,
} from './session-task-ledger'

const tempDirs: string[] = []

function tempLedger(): string {
  const dir = mkdtempSync(join(tmpdir(), 'proma-tasks-'))
  tempDirs.push(dir)
  return resolveSessionTasksPath(dir)
}

function event(
  op: SessionTaskEvent['op'],
  task: SessionTaskItem,
  ts = 1,
): SessionTaskEvent {
  return { v: 1, ts, sessionId: 'session-1', op, task }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('会话任务 JSONL 账本', () => {
  test('Given 创建后更新 When 重放 Then 缺字段沿用、状态以后写为准', () => {
    const created = event('create', {
      id: 'task-1',
      subject: '核对契约',
      status: 'pending',
      description: '只读',
      activeForm: '准备中',
    })
    const updated = event('update', {
      id: 'task-1',
      subject: '核对契约',
      status: 'in_progress',
      activeForm: '正在核对',
    }, 2)

    const tasks = replaySessionTasks([created, updated])
    expect(tasks.get('task-1')).toEqual({
      id: 'task-1',
      subject: '核对契约',
      status: 'in_progress',
      description: '只读',
      activeForm: '正在核对',
    })
  })

  test('Given 删除只追加 deleted When 列出可见任务 Then 过滤 deleted 且行仍在文件里', () => {
    const filePath = tempLedger()
    appendSessionTaskEvent(filePath, event('create', {
      id: 'keep',
      subject: '保留',
      status: 'pending',
    }))
    appendSessionTaskEvent(filePath, event('create', {
      id: 'gone',
      subject: '删除',
      status: 'pending',
    }, 2))
    appendSessionTaskEvent(filePath, event('delete', {
      id: 'gone',
      subject: '删除',
      status: 'deleted',
    }, 3))

    const tasks = loadSessionTasks(filePath)
    const visible = [...tasks.values()].filter((task) => task.status !== 'deleted')
    expect(visible.map((task) => task.id)).toEqual(['keep'])
    expect(tasks.get('gone')?.status).toBe('deleted')
    expect(readSessionTaskEvents(filePath)).toHaveLength(3)
  })

  test('Given 损坏行和半截尾行 When 重启重放 Then 跳过坏行并恢复其余任务', () => {
    const filePath = tempLedger()
    appendSessionTaskEvent(filePath, event('create', {
      id: 'ok',
      subject: '正常',
      status: 'completed',
      activeForm: '已完成',
    }))
    appendFileSync(filePath, '{not-json\n', 'utf-8')
    appendFileSync(filePath, '{"v":1,"op":"create"}\n', 'utf-8')
    appendFileSync(filePath, '{"v":1,"ts":9,"sessionId":"session-1","op":"create","task":{"id":"bad-status","subject":"x","status":"nope"}}\n', 'utf-8')
    appendSessionTaskEvent(filePath, event('create', {
      id: 'later',
      subject: '后续',
      status: 'blocked',
    }, 4))
    appendFileSync(filePath, '{"v":1,"ts":5,"sessionId":"session-1","op":"upd', 'utf-8')

    const tasks = loadSessionTasks(filePath)
    expect([...tasks.keys()]).toEqual(['ok', 'later'])
    expect(tasks.get('ok')?.status).toBe('completed')
    expect(tasks.get('later')?.status).toBe('blocked')
  })

  test('Given 未知 ID 的更新 When 重放 Then 仍落成一条任务并保留给定字段', () => {
    const tasks = replaySessionTasks([
      event('update', {
        id: 'missing',
        subject: '任务 #missing',
        status: 'error',
      }),
    ])
    expect(tasks.get('missing')).toEqual({
      id: 'missing',
      subject: '任务 #missing',
      status: 'error',
    })
  })
  test('Given 同 id 再次创建 When 重放 Then 不继承上一世字段', () => {
    const tasks = replaySessionTasks([
      event('create', { id: 'task-1', subject: '旧', status: 'pending', description: '旧说明', blocks: ['a'] }),
      event('create', { id: 'task-1', subject: '新', status: 'pending' }, 2),
    ])
    expect(tasks.get('task-1')).toEqual({ id: 'task-1', subject: '新', status: 'pending' })
  })

  test('Given 缺末尾换行或半截尾行 When 继续追加 Then 旧任务和新任务都能恢复', () => {
    const filePath = tempLedger()
    appendSessionTaskEvent(filePath, event('create', { id: 'old', subject: '旧任务', status: 'completed' }))
    const current = readFileSync(filePath, 'utf-8')
    writeFileSync(filePath, current.trimEnd(), 'utf-8')
    appendSessionTaskEvent(filePath, event('create', { id: 'next', subject: '新任务', status: 'pending' }, 2))
    expect([...loadSessionTasks(filePath).keys()]).toEqual(['old', 'next'])

    writeFileSync(filePath, `${current}{"v":1,"broken`, 'utf-8')
    appendSessionTaskEvent(filePath, event('update', { id: 'old', subject: '旧任务', status: 'blocked' }, 3))
    const restored = loadSessionTasks(filePath)
    expect(restored.get('old')?.status).toBe('blocked')
    expect(restored.has('next')).toBe(false)
  })

  test('Given UTF-8 BOM When 读取 Then 首条事件不被吞掉', () => {
    const filePath = tempLedger()
    writeFileSync(filePath, `\uFEFF${JSON.stringify(event('create', { id: 'bom', subject: '带标记', status: 'pending' }))}\n`, 'utf-8')
    expect(loadSessionTasks(filePath).get('bom')?.subject).toBe('带标记')
  })

  test('Given 空账本 When 读取 Then 返回空映射且不创建文件', () => {
    const filePath = tempLedger()
    expect(loadSessionTasks(filePath).size).toBe(0)
    writeFileSync(filePath, '\n\n', 'utf-8')
    expect(readSessionTaskEvents(filePath)).toEqual([])
  })
})
