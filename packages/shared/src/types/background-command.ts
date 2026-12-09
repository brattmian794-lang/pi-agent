/** 由主进程持有的 Pi Shell 后台命令；与 Agent 回合生命周期独立。 */
export type AgentBackgroundCommandStatus =
  | 'starting' | 'running' | 'stopping' | 'stop_failed'
  | 'stopped' | 'exited' | 'failed' | 'interrupted'

/**
 * 后台命令承载的验证档位，与 Agent 行为指引中的三档一致：
 * `changed` = 只跑受影响测试（test:changed）；`targeted` = 受影响包/模块测试集（test:targeted）；
 * `full` = 全量回归（test:full，需用户单独确认）。
 * 带上档位后，诊断记录才能区分「受影响测试」与「全量回归」的耗时和退出码。
 */
export type AgentBackgroundVerificationTier = 'changed' | 'targeted' | 'full'

export interface AgentBackgroundCommand {
  id: string
  sessionId: string
  command: string
  cwd: string
  startedAt: number
  status: AgentBackgroundCommandStatus
  /** 该命令承载的验证档位；非验证类命令不设置。 */
  verificationTier?: AgentBackgroundVerificationTier
  pid?: number
  endedAt?: number
  exitCode?: number | null
  error?: string
}

export interface AgentBackgroundCommandStartInput {
  command: string
  cwd: string
  /** 验证档位；缺省表示普通命令，不参与验证分层统计。 */
  verificationTier?: AgentBackgroundVerificationTier
}

export interface AgentBackgroundCommandStopResult {
  accepted: boolean
  reason?: 'not_running' | 'already_stopping' | 'stop_failed'
  command?: AgentBackgroundCommand
}

export interface AgentBackgroundCommandDetails {
  command: AgentBackgroundCommand
  output: string
  truncated: boolean
}

export interface AgentBackgroundCommandsChangedEvent {
  sessionId: string
  commands: AgentBackgroundCommand[]
}

export function isAgentBackgroundCommandActive(command: Pick<AgentBackgroundCommand, 'status'>): boolean {
  return command.status === 'starting' || command.status === 'running'
    || command.status === 'stopping' || command.status === 'stop_failed'
}
