import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter as hostDelimiter, isAbsolute, join, resolve } from 'node:path'
import type { HostDeps } from '../host.js'
import { acpCommandBin, type AcpProviderConfig } from './index.js'

/** Where provider-private state lives when the host names nowhere: the same
 * default the environment server keeps its data in, so a desktop and a server
 * on one machine share it (one sign-in serves both). */
export function resolveStateDir(
  stateDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const chosen =
    stateDir?.trim() || env.OPENMANAGER_DATA_DIR?.trim() || join(homedir(), '.openmanager')
  return resolve(chosen)
}

/** Whether `name` would be found on PATH, the way a spawn looks for it. A
 * name with a directory in it is checked where it is. On Windows, as cmd.exe
 * does, a name without one of the PATHEXT extensions is only ever found with
 * one (`agy.exe`, `agy.cmd`): npm installs an extensionless sh shim beside
 * `agy.cmd`, which Windows cannot run. */
export function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const windows = platform === 'win32'
  // Windows keys are case-insensitive; Node's own `process.env` hides that,
  // a plain object does not.
  const read = (key: string): string | undefined => {
    if (!windows) return env[key]
    const match = Object.keys(env).find((candidate) => candidate.toUpperCase() === key)
    return match === undefined ? undefined : env[match]
  }
  const pathext = (read('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  const hasExtension = pathext.some((extension) =>
    name.toLowerCase().endsWith(extension.toLowerCase()),
  )
  const extensions = !windows ? [''] : hasExtension ? ['', ...pathext] : pathext
  const candidates = (base: string) => extensions.map((extension) => base + extension.toLowerCase())
  const isFile = (path: string): boolean => {
    try {
      return statSync(path).isFile()
    } catch {
      return false
    }
  }
  const hasSeparator = windows ? /[\\/]/.test(name) : name.includes('/')
  if (isAbsolute(name) || hasSeparator) return candidates(name).find(isFile)
  const delimiter = windows ? ';' : platform === process.platform ? hostDelimiter : ':'
  for (const directory of (read('PATH') ?? '').split(delimiter)) {
    if (!directory) continue
    const found = candidates(join(directory, name)).find(isFile)
    if (found) return found
  }
  return undefined
}

/** `process.env` with the provider's static overrides over it, minus the
 * undefined entries a `Record<string, string>` cannot hold. */
export function baseEnvironment(
  overrides: Record<string, string> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) if (value !== undefined) result[key] = value
  return { ...result, ...overrides }
}

/** Everything one process of an ACP provider is spawned with. */
export type ResolvedAcpLaunch = {
  command: string
  args: readonly string[]
  env: Record<string, string>
  loginInstruction: string
  stateDir: string
}

/** The command, arguments and environment for one process of `config`,
 * through its `launch` hook when it has one. Shared by sessions and probes so
 * the two cannot start the CLI differently. */
export async function resolveAcpLaunch(
  config: AcpProviderConfig,
  purpose: 'session' | 'probe',
  host: Pick<HostDeps, 'log' | 'stateDir'>,
): Promise<ResolvedAcpLaunch> {
  const command = acpCommandBin(config.command)
  const env = baseEnvironment(config.command.env)
  const stateDir = resolveStateDir(host.stateDir)
  const launched = config.command.launch
    ? await config.command.launch({
        env,
        command,
        stateDir,
        platform: process.platform,
        purpose,
        log: host.log,
      })
    : {}
  return {
    command,
    args: launched.args ?? config.command.args,
    env: launched.env ?? env,
    loginInstruction: launched.loginInstruction ?? config.auth.loginInstruction,
    stateDir,
  }
}
