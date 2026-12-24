import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import type { AgentRuntimeOptions } from '@agentpack/runtime/node'
import type { TitleGenerator } from './session-titles/generator.ts'
import { LOCAL_OWNER_CLAIM_KEY_PATTERN } from './local-owner.ts'
import {
  TUNNEL_TOKEN_FILE_NAME,
  validateTunnelHostname,
  validateTunnelToken,
  type TunnelConfig,
  type TunnelSupervisorOptions,
} from './tunnel.ts'
import type { WorkspaceRuntimeResolver } from './thread-service.ts'
import type { EventRepositoryOptions } from './db/event-repository.ts'
import type { GitHubApi } from './pull-requests/api.ts'
import type { GitHubReader } from './pull-requests/github.ts'

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error', 'silent'] as const
export type LogLevel = (typeof LOG_LEVELS)[number]

export interface ServerConfig {
  port: number
  dataDir: string
  logLevel: LogLevel
  /** Exact browser origins allowed to call the server. Requests with any other `Origin` fail. */
  allowedOrigins?: readonly string[]
  /**
   * `Host` header values accepted in addition to the loopback forms of the bound
   * port. A tunnel or reverse proxy hostname must be listed here.
   */
  allowedHosts?: readonly string[]
  /** Folders registered as workspaces on every start. Clients may register others later. */
  workspaces?: readonly string[]
  /**
   * Probe every provider when the server starts, in the folder most recently
   * worked in, instead of waiting for a client to ask about one. It is what
   * lets a composer offer a provider nobody has opened yet. Probing spawns
   * each provider's CLI, so the command line turns it on and a server started
   * from code, a test for one, has to ask.
   */
  probeProviders?: boolean
  /**
   * Name sessions with the title model the environment settings choose.
   * Each title spawns that model's CLI, so, like probing, the command line
   * turns it on and a server started from code has to ask, or pass its own
   * generator in `titleGenerator`.
   */
  generateTitles?: boolean
  /**
   * Offer "No project": a workspace the environment registers itself under
   * `<dataDir>/scratch`, where each session runs in a folder of its own.
   * The command line turns it on; a server started from code, a test for
   * one, has to ask, so its workspace list holds only what it registered.
   */
  scratchWorkspace?: boolean
  /** Test-only title model, used whether or not `generateTitles` is set. */
  titleGenerator?: TitleGenerator
  /** Test-only runtime seams (fake ACP transport, fake Claude SDK, timers). */
  runtimeOptions?: AgentRuntimeOptions
  /** Test-only workspace → provider routing. Production resolves through the workspace registry. */
  resolveWorkspace?: WorkspaceRuntimeResolver
  /** Test-only: the providers whose sessions `move_session` may move (production: Claude Code). */
  movableProviders?: readonly string[]
  /**
   * Process-scoped proof shared with the first-party localhost web process.
   * It is intentionally environment-only so it cannot leak through arguments.
   */
  localOwnerClaimKey?: string
  /**
   * When true, startup always remints the owner credential instead of reusing
   * the published file. Explicit only: there is no environment variable for this.
   */
  remintOwner?: boolean
  /**
   * Append JSON log records to this file instead of stdout/stderr. Used when the
   * process has no console, for example under the Windows logon task.
   */
  logFile?: string
  /**
   * Stop when the parent process goes away. The Windows logon task runs the
   * server under a headless console host; ending the task ends only that host,
   * so the server watches it and follows. Explicit only: no environment variable.
   */
  exitWithParent?: boolean
  /**
   * The named Cloudflare tunnel this server runs and supervises, if any. Its
   * hostname is added to the `Host` allowlist. See docs/cloudflare-tunnel.md.
   */
  tunnel?: TunnelConfig
  /**
   * Test-only hooks around every event-log commit, with the records it
   * commits (see `EventRepositoryOptions`). Inert unless a test supplies them;
   * the convergence harness uses them to kill the server inside a write.
   */
  commitHooks?: Pick<EventRepositoryOptions, 'beforeCommit' | 'afterCommit'>
  /** Test-only GitHub reader for linked pull requests; production uses the user's `gh` login. */
  github?: GitHubReader
  /** Test-only GitHub for the pull request pages and actions; production uses the same login. */
  githubApi?: GitHubApi
  /** Test-only connector seams (fake cloudflared, fake self-check, short timers). */
  tunnelOptions?: Pick<TunnelSupervisorOptions, 'spawn' | 'fetch' | 'now' | 'timing' | 'env'>
}

export function validateOrigins(origins: readonly string[]): string[] {
  return [
    ...new Set(
      origins.map((origin) => {
        try {
          const url = new URL(origin)
          if ((url.protocol === 'http:' || url.protocol === 'https:') && url.origin === origin) {
            return origin
          }
        } catch {
          /* Report the same configuration error for all invalid origins. */
        }
        throw new Error(
          'Allowed origins must be exact http(s) origins without paths or credentials.',
        )
      }),
    ),
  ]
}

/**
 * An allowed host is a lowercase `host` or `host:port` as a browser or proxy
 * sends it in the `Host` header: no scheme, path, userinfo or wildcard.
 */
export function validateHosts(hosts: readonly string[]): string[] {
  return [
    ...new Set(
      hosts.map((host) => {
        const trimmed = host.trim().toLowerCase()
        try {
          const url = new URL(`http://${trimmed}`)
          if (
            /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:\d{1,5})?$/.test(trimmed) &&
            url.host === trimmed &&
            url.username === '' &&
            url.password === '' &&
            url.pathname === '/' &&
            url.search === '' &&
            url.hash === ''
          ) {
            return trimmed
          }
        } catch {
          /* Report the same configuration error for all invalid hosts. */
        }
        throw new Error('Allowed hosts must be exact host or host:port values.')
      }),
    ),
  ]
}

export function validateWorkspaceRoots(roots: readonly string[]): string[] {
  return [
    ...new Set(
      roots.map((root) => {
        if (root.trim().length === 0 || root.includes('\0')) {
          throw new Error('Workspace roots must be non-empty filesystem paths.')
        }
        return resolve(root)
      }),
    ),
  ]
}

const splitList = (value: string | undefined, separator: string) =>
  value
    ?.split(separator)
    .map((item) => item.trim())
    .filter(Boolean)

export function loadConfig(
  args: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): ServerConfig {
  const { values } = parseArgs({
    args,
    options: {
      port: { type: 'string' },
      'data-dir': { type: 'string' },
      'log-level': { type: 'string' },
      'allowed-origin': { type: 'string', multiple: true },
      'allowed-host': { type: 'string', multiple: true },
      workspace: { type: 'string', multiple: true },
      'remint-owner': { type: 'boolean' },
      'log-file': { type: 'string' },
      'exit-with-parent': { type: 'boolean' },
      'tunnel-hostname': { type: 'string' },
      'tunnel-token-file': { type: 'string' },
      cloudflared: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  })
  const port = values.port ?? env.OPENMANAGER_PORT ?? '43120'
  if (!/^\d+$/.test(port) || !Number.isSafeInteger(Number(port)) || Number(port) > 65535) {
    throw new Error('Port must be an integer from 0 to 65535 (0 chooses an available port).')
  }
  const dataDir = values['data-dir'] ?? env.OPENMANAGER_DATA_DIR ?? join(homedir(), '.openmanager')
  if (dataDir.trim().length === 0 || dataDir.includes('\0')) {
    throw new Error('Data directory must be a non-empty filesystem path.')
  }
  const logLevel = values['log-level'] ?? env.OPENMANAGER_LOG_LEVEL ?? 'info'
  if (!LOG_LEVELS.includes(logLevel as LogLevel)) {
    throw new Error(`Log level must be one of: ${LOG_LEVELS.join(', ')}.`)
  }
  const allowedOrigins = validateOrigins(
    values['allowed-origin'] ?? splitList(env.OPENMANAGER_ALLOWED_ORIGINS, ',') ?? [],
  )
  const allowedHosts = validateHosts(
    values['allowed-host'] ?? splitList(env.OPENMANAGER_ALLOWED_HOSTS, ',') ?? [],
  )
  // Roots are paths, so the environment list uses the platform PATH delimiter.
  const workspaces = validateWorkspaceRoots(
    values.workspace ?? splitList(env.OPENMANAGER_WORKSPACES, delimiter) ?? [],
  )
  // The registration allowlist is gone (D9 is containment only). A stale
  // variable must not start a server whose reach silently widened.
  if (env.OPENMANAGER_ALLOWED_WORKSPACE_ROOTS !== undefined) {
    throw new Error(
      'OPENMANAGER_ALLOWED_WORKSPACE_ROOTS is no longer supported: any signed-in client may register any folder.',
    )
  }
  const logFile = values['log-file'] ?? env.OPENMANAGER_LOG_FILE
  if (logFile !== undefined && (logFile.trim().length === 0 || logFile.includes('\0'))) {
    throw new Error('Log file must be a non-empty filesystem path.')
  }
  const localOwnerClaimKey = env.OPENMANAGER_LOCAL_OWNER_CLAIM_KEY?.trim()
  if (localOwnerClaimKey && !LOCAL_OWNER_CLAIM_KEY_PATTERN.test(localOwnerClaimKey)) {
    throw new Error('Local owner claim key must be 32 bytes of unpadded base64url.')
  }
  const tunnel = loadTunnelConfig(values, env, resolve(dataDir))
  return {
    port: Number(port),
    dataDir: resolve(dataDir),
    logLevel: logLevel as LogLevel,
    allowedOrigins,
    allowedHosts,
    workspaces,
    probeProviders: true,
    generateTitles: true,
    scratchWorkspace: true,
    remintOwner: values['remint-owner'] === true,
    ...(logFile !== undefined ? { logFile: resolve(logFile) } : {}),
    ...(values['exit-with-parent'] ? { exitWithParent: true } : {}),
    ...(localOwnerClaimKey ? { localOwnerClaimKey } : {}),
    ...(tunnel ? { tunnel } : {}),
  }
}

const checkedPath = (value: string, what: string) => {
  if (value.trim().length === 0 || value.includes('\0')) {
    throw new Error(`${what} must be a non-empty filesystem path.`)
  }
  return resolve(value)
}

/**
 * The tunnel inputs. The token never comes from the command line, where any
 * process can read it: it is `OPENMANAGER_TUNNEL_TOKEN`, or a file, by
 * default `<data-dir>/tunnel-token`. Tunnel flags without a hostname are a
 * mistake and refused; tunnel variables without one are ignored, so a
 * profile that sets `OPENMANAGER_CLOUDFLARED` everywhere does no harm.
 */
function loadTunnelConfig(
  values: { 'tunnel-hostname'?: string; 'tunnel-token-file'?: string; cloudflared?: string },
  env: NodeJS.ProcessEnv,
  dataDir: string,
): TunnelConfig | undefined {
  const hostname = values['tunnel-hostname'] ?? env.OPENMANAGER_TUNNEL_HOSTNAME
  if (hostname === undefined || hostname.trim().length === 0) {
    if (values['tunnel-token-file'] !== undefined || values.cloudflared !== undefined) {
      throw new Error('--tunnel-token-file and --cloudflared need --tunnel-hostname.')
    }
    return undefined
  }
  const tokenFile = values['tunnel-token-file'] ?? env.OPENMANAGER_TUNNEL_TOKEN_FILE
  const cloudflared = values.cloudflared ?? env.OPENMANAGER_CLOUDFLARED
  const token = env.OPENMANAGER_TUNNEL_TOKEN
  return {
    hostname: validateTunnelHostname(hostname),
    tokenFile: tokenFile
      ? checkedPath(tokenFile, 'Tunnel token file')
      : join(dataDir, TUNNEL_TOKEN_FILE_NAME),
    ...(token !== undefined && token.trim().length > 0
      ? { token: validateTunnelToken(token) }
      : {}),
    ...(cloudflared ? { cloudflared: checkedPath(cloudflared, 'The cloudflared path') } : {}),
  }
}
