import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  AGENT_RUNTIME_METHODS,
  ASK_USER_QUESTION_DEFAULT_TIMEOUT_MS,
  ASK_USER_QUESTION_MAX_TIMEOUT_MS,
  ASK_USER_QUESTION_MIN_TIMEOUT_MS,
  ASK_USER_QUESTION_TIMEOUT_ENV,
  resolveAskUserQuestionTimeoutMs,
} from '@proma/shared'
import {
  getAskUserQuestionTimeoutMs,
  getParentRequestTimeoutMs,
  setAskUserQuestionTimeoutMs,
} from './agent-runtime-request-timeout'

/** utility 侧比主进程权威定时器多留的兜底余量（与实现保持一致） */
const UTILITY_GRACE_MS = 15_000
const DEFAULT_PARENT_REQUEST_TIMEOUT_MS = 120_000

const ASK_USER_PAYLOAD = { toolName: 'AskUserQuestion', input: { questions: [] } }

let originalEnvValue: string | undefined

beforeEach(() => {
  originalEnvValue = process.env[ASK_USER_QUESTION_TIMEOUT_ENV]
  delete process.env[ASK_USER_QUESTION_TIMEOUT_ENV]
  setAskUserQuestionTimeoutMs(undefined)
})

afterEach(() => {
  if (originalEnvValue === undefined) {
    delete process.env[ASK_USER_QUESTION_TIMEOUT_ENV]
  } else {
    process.env[ASK_USER_QUESTION_TIMEOUT_ENV] = originalEnvValue
  }
  setAskUserQuestionTimeoutMs(undefined)
})

describe('AskUserQuestion 等待时长可配置（#42）', () => {
  test('Given 未做任何配置 When 询问 AskUserQuestion 的等待时长 Then 使用 shared 默认 15 分钟而不是硬编码值', () => {
    expect(getAskUserQuestionTimeoutMs()).toBe(ASK_USER_QUESTION_DEFAULT_TIMEOUT_MS)
    expect(getAskUserQuestionTimeoutMs()).toBe(15 * 60_000)
  })

  test('Given 未做任何配置 When 取 utility 请求主进程的超时 Then 为默认等待加上兜底余量，且不复用 120 秒', () => {
    expect(getParentRequestTimeoutMs(AGENT_RUNTIME_METHODS.CAPABILITY_CAN_USE_TOOL, ASK_USER_PAYLOAD))
      .toBe(ASK_USER_QUESTION_DEFAULT_TIMEOUT_MS + UTILITY_GRACE_MS)
  })

  test('Given 非 AskUserQuestion 的工具调用 When 取超时 Then 仍为 120 秒，不因 AskUserQuestion 放宽', () => {
    expect(getParentRequestTimeoutMs(AGENT_RUNTIME_METHODS.CAPABILITY_CAN_USE_TOOL, { toolName: 'Bash' }))
      .toBe(DEFAULT_PARENT_REQUEST_TIMEOUT_MS)
    expect(getParentRequestTimeoutMs(AGENT_RUNTIME_METHODS.QUERY_START, {}))
      .toBe(DEFAULT_PARENT_REQUEST_TIMEOUT_MS)
  })

  test('Given 环境变量配置了 45 分钟 When 取等待时长 Then 采用环境变量的值', () => {
    process.env[ASK_USER_QUESTION_TIMEOUT_ENV] = String(45 * 60_000)

    expect(getAskUserQuestionTimeoutMs()).toBe(45 * 60_000)
    expect(getParentRequestTimeoutMs(AGENT_RUNTIME_METHODS.CAPABILITY_CAN_USE_TOOL, ASK_USER_PAYLOAD))
      .toBe(45 * 60_000 + UTILITY_GRACE_MS)
  })

  test('Given 环境变量是非法值 When 取等待时长 Then 回退默认值而不是产生 0 或 NaN', () => {
    process.env[ASK_USER_QUESTION_TIMEOUT_ENV] = 'not-a-number'

    expect(getAskUserQuestionTimeoutMs()).toBe(ASK_USER_QUESTION_DEFAULT_TIMEOUT_MS)
  })

  test('Given 显式调用了 setAskUserQuestionTimeoutMs When 取等待时长 Then 显式值优先于环境变量', () => {
    process.env[ASK_USER_QUESTION_TIMEOUT_ENV] = String(20 * 60_000)
    setAskUserQuestionTimeoutMs(90_000)

    expect(getAskUserQuestionTimeoutMs()).toBe(90_000)
  })

  test('Given 调用方直接传入等待时长 When 取超时 Then 使用入参而不是全局配置', () => {
    setAskUserQuestionTimeoutMs(90_000)

    expect(
      getParentRequestTimeoutMs(AGENT_RUNTIME_METHODS.CAPABILITY_CAN_USE_TOOL, ASK_USER_PAYLOAD, {
        askUserQuestionTimeoutMs: 5 * 60_000,
      }),
    ).toBe(5 * 60_000 + UTILITY_GRACE_MS)
  })
})

describe('等待时长解析的边界（shared 单一来源）', () => {
  test('Given 未传配置 When 解析 Then 返回默认 15 分钟', () => {
    expect(resolveAskUserQuestionTimeoutMs()).toBe(ASK_USER_QUESTION_DEFAULT_TIMEOUT_MS)
    expect(resolveAskUserQuestionTimeoutMs(null)).toBe(ASK_USER_QUESTION_DEFAULT_TIMEOUT_MS)
    expect(resolveAskUserQuestionTimeoutMs('')).toBe(ASK_USER_QUESTION_DEFAULT_TIMEOUT_MS)
  })

  test('Given 配置小于下限 When 解析 Then 夹到下限，避免等待被压成立即失败', () => {
    expect(resolveAskUserQuestionTimeoutMs(1)).toBe(ASK_USER_QUESTION_MIN_TIMEOUT_MS)
    expect(resolveAskUserQuestionTimeoutMs(0)).toBe(ASK_USER_QUESTION_DEFAULT_TIMEOUT_MS)
    expect(resolveAskUserQuestionTimeoutMs(-5)).toBe(ASK_USER_QUESTION_DEFAULT_TIMEOUT_MS)
  })

  test('Given 配置超过上限 When 解析 Then 夹到上限，避免无限等待', () => {
    expect(resolveAskUserQuestionTimeoutMs(ASK_USER_QUESTION_MAX_TIMEOUT_MS * 10)).toBe(ASK_USER_QUESTION_MAX_TIMEOUT_MS)
  })

  test('Given 配置是字符串数字 When 解析 Then 正常换算成毫秒', () => {
    expect(resolveAskUserQuestionTimeoutMs('120000')).toBe(120_000)
  })
})
