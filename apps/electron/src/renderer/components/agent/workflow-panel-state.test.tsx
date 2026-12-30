/**
 * 会话工作流面板：任务重放、计划文件名、重复工具折叠。
 */

import { describe, expect, test } from 'bun:test'
import { Provider } from 'jotai'
import { createStore } from 'jotai/vanilla'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SDKAssistantMessage, SDKMessage, SDKUserMessage } from '@proma/shared'
import { SessionWorkflowPanel } from './SessionWorkflowPanel'
import {
  foldRepeatedToolActivities,
  replaySessionWorkflowTasks,
  sessionPlanDocuments,
  sessionTaskEmptyText,
  toolActivitiesFromMessages,
} from './workflow-panel-state'

describe('Given 会话任务账本', () => {
  test('When 后写覆盖且跳过损坏行 Then 进度只保留未删除任务', () => {
    const raw = [
      JSON.stringify({ v: 1, ts: 1, sessionId: 's', op: 'create', task: { id: 'a', subject: '读文件', status: 'pending' } }),
      '{broken',
      JSON.stringify({ v: 1, ts: 2, sessionId: 's', op: 'update', task: { id: 'a', subject: '', status: 'in_progress', activeForm: '正在读' } }),
      JSON.stringify({ v: 1, ts: 3, sessionId: 's', op: 'create', task: { id: 'b', subject: '写摘要', status: 'pending' } }),
      JSON.stringify({ v: 1, ts: 4, sessionId: 's', op: 'delete', task: { id: 'b', subject: '写摘要', status: 'deleted' } }),
      '',
    ].join('\n')

    expect(replaySessionWorkflowTasks(raw)).toEqual([
      { id: 'a', subject: '读文件', status: 'in_progress', activeForm: '正在读' },
    ])
  })
  test('When 同 id 再次 create Then 不继承上一世说明和依赖', () => {
    const raw = [
      JSON.stringify({ v: 1, ts: 1, sessionId: 's', op: 'create', task: { id: 'a', subject: '旧', status: 'pending', description: '旧说明', blocks: ['x'] } }),
      JSON.stringify({ v: 1, ts: 2, sessionId: 's', op: 'create', task: { id: 'a', subject: '新', status: 'pending' } }),
    ].join('\n')
    expect(replaySessionWorkflowTasks(`\uFEFF${raw}`)).toEqual([
      { id: 'a', subject: '新', status: 'pending' },
    ])
  })

  test('When 事件缺字段或 op 非法 Then 不进入进度', () => {
    const raw = [
      JSON.stringify({ v: 1, task: { id: 'a', subject: '缺信封', status: 'pending' } }),
      JSON.stringify({ v: 1, ts: 'bad', sessionId: 's', op: 'create', task: { id: 'b', subject: '时间错', status: 'pending' } }),
      JSON.stringify({ v: 1, ts: 1, sessionId: 's', op: 'nope', task: { id: 'c', subject: '操作错', status: 'pending' } }),
    ].join('\n')
    expect(replaySessionWorkflowTasks(raw)).toEqual([])
  })

  test('When 没有任务 Then 空状态文案固定', () => {
    expect(sessionTaskEmptyText()).toBe('这次没有步骤清单')
    expect(replaySessionWorkflowTasks('')).toEqual([])
  })
})

describe('Given 计划目录', () => {
  test('When 列出 Markdown Then 取标题并拒绝路径穿越', () => {
    const docs = sessionPlanDocuments([
      { name: 'rollout.md', isMarkdown: true },
      { name: '../secret.md', isMarkdown: true },
      { name: 'notes.txt', isMarkdown: false },
    ], (fileName) => fileName === 'rollout.md' ? '# 发布计划\n\n先灰度再全量。' : '')

    expect(docs).toEqual([{
      fileName: 'rollout.md',
      title: '发布计划',
      excerpt: '先灰度再全量。',
    }])
  })
})

describe('Given 工具消息', () => {
  test('When 相邻同参调用重复 Then 折叠次数并保留嵌套', () => {
    const assistant = (id: string, command: string, parent?: string): SDKAssistantMessage => ({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
      parent_tool_use_id: parent ?? null,
      uuid: id,
      session_id: 's',
    })
    const result = (id: string): SDKUserMessage => ({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
      parent_tool_use_id: null,
      uuid: `result-${id}`,
      session_id: 's',
    })
    const messages: SDKMessage[] = [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '子任务' } }] }, parent_tool_use_id: null, uuid: 'task-1', session_id: 's' },
      assistant('1', 'git status'),
      result('1'),
      assistant('2', 'git status'),
      result('2'),
      assistant('3', 'git diff', 'task-1'),
      result('3'),
    ]

    const folded = foldRepeatedToolActivities(toolActivitiesFromMessages(messages))
    expect(folded.map((item) => [item.toolName, item.repeatCount, item.nested, item.status])).toEqual([
      ['Task', 1, false, 'running'],
      ['Bash', 1, true, 'completed'],
      ['Bash', 2, false, 'completed'],
    ])
  })
})

describe('Given 三页面板', () => {
  test('When 静态渲染 Then 三页标题都在且进度页是默认页', () => {
    const markup = renderToStaticMarkup(
      <Provider store={createStore()}>
        <SessionWorkflowPanel
          sessionId="s"
          sessionPath="/tmp/session"
          loadPlan={async () => [{ fileName: 'plan.md', title: '计划稿', excerpt: '' }]}
          loadTasks={async () => []}
        />
      </Provider>,
    )

    expect(markup).toContain('计划')
    expect(markup).toContain('进度')
    expect(markup).toContain('轨迹')
    expect(markup).toContain('aria-selected="true"')
    expect(markup).toContain('这次没有步骤清单')
  })
})
