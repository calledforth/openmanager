import type { AgentEvent, ProviderId } from '@agentpack/contract'
import type { DesiredSessionConfig } from './session/lifecycle.js'
import type { AgentToolsHost } from './tools/agent-tools.js'

export type HostLogEntry = {
  scope: 'agent-runtime' | 'acp' | 'claude' | 'codex'
  level: 'info' | 'warn' | 'error'
  message: string
  data?: unknown
}

/** One message of a thread's conversation as the host stored it. */
export type SessionHistoryMessage = {
  /** The host's id for the message: the `userMessageId` a prompt was sent with. */
  messageId: string
  role: 'user' | 'assistant'
  text: string
}

export type HostDeps = {
  emitEvent: (event: AgentEvent) => void
  log: (entry: HostLogEntry) => void
  onSessionTitle?: (args: { threadId: string; workspaceId?: string; title: string }) => void
  /** What the composer shows for this workspace and provider, read from the
   * host's durable preferences at the moment it is asked.
   *
   * This is deliberately a *pull* and not a value the runtime caches. Desired
   * config is per workspace + provider and persisted (design doc §3); a second
   * copy held per thread is a second source of truth, and the two disagree the
   * instant the user changes the model — after which a respawn re-applies the
   * selection the user moved away from. Asking the owner of the durable state
   * is the only way an answer is current by construction.
   *
   * Optional: a host with no persisted preferences (and every test that does
   * not care) simply supplies nothing, and callers pass an explicit
   * `desiredConfig` where they have one.
   *
   * `threadId` lets a host that keeps a selection per session answer for that
   * session, so two sessions in one workspace can run different models. A host
   * that only remembers per workspace ignores it.
   *
   * A `modeId` here is applied only when a process starts, to put a restarted
   * session back in its mode; it is never re-sent to a live one. On an ACP
   * agent a restored mode the agent refuses is logged and skipped rather than
   * failing the start, since the user's next `setMode` needs a process to
   * land on. */
  desiredSessionConfig?: (args: {
    providerId: ProviderId
    workspacePath: string
    threadId: string
  }) => DesiredSessionConfig | undefined
  /** Text the host wants every agent of this workspace to be told, read when
   * a session's process starts (a pull, like `desiredSessionConfig`, so a
   * process started later reads what is current then). It reaches the agent
   * as `SessionRuntimeSpec.instructions` says. Absent, or answering
   * undefined, agents are told nothing extra. */
  sessionInstructions?: (args: {
    providerId: ProviderId
    workspacePath: string
    threadId: string
  }) => string | undefined
  /** The conversation the host holds for a thread, oldest first: what a
   * provider that lost its own copy (a Codex thread deleted outside
   * openmanager) is handed so the session keeps its context. A pull, read
   * only when that happens; it may be bounded to the newest messages. Absent,
   * or answering undefined, nothing is handed over. */
  sessionHistory?: (args: {
    providerId: ProviderId
    threadId: string
  }) => readonly SessionHistoryMessage[] | undefined
  /** The subagent this thread reported under the provider's own id for it
   * (`SubtaskUpdate.providerTaskId`), as the host filed it. A pull, read when
   * the provider continues a subagent this process never saw start (Claude
   * Code's `SendMessage` after a restart), so its report goes on under the
   * `taskId` it had. Absent, or answering undefined, it is a new one. */
  knownSubtask?: (args: {
    threadId: string
    providerTaskId: string
  }) => { taskId: string; depth: number } | undefined
  /** Tools the host serves to every session as one MCP server (its own
   * actions, such as linking a pull request to the session). Absent, agents
   * get none. The probe runtimes never get them: a probe is no session. */
  agentTools?: AgentToolsHost
  /** A directory the runtime may keep provider-private state in, such as
   * the isolated profile Antigravity's CLI signs in to. Absent, the
   * environment server's default data directory (`OPENMANAGER_DATA_DIR`,
   * else `~/.openmanager`). */
  stateDir?: string
  /** The host's own version, which an agent is told on `initialize`
   * (`clientInfo.version`) where the provider introduces the client by name.
   * Absent: the runtime package's. */
  clientVersion?: string
}
