import { execFile as nodeExecFile } from 'node:child_process'
import { mkdir, realpath, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  WORKSPACE_CLONE_CAPABILITY,
  WORKSPACE_CREATE_CAPABILITY,
  NewProjectCommandSchemas,
  NewProjectResponseSchemas,
  parseGitHubRepository,
  type CommandEnvelope,
  type ErrorCode,
  type GitHubRepository,
} from '@openmanager/protocol/node'
import type { CommandContext } from './command-context.ts'
import { BrowseError, resolveBrowsePath } from './filesystem.ts'
import type { WorkspaceRegistration } from './workspaces.ts'

/** Runs git with the arguments given; rejects with the child's error, `stderr` attached. */
export type RunGit = (
  args: string[],
  options: { timeoutMs: number; env?: Record<string, string> },
) => Promise<string>

/**
 * How long one clone may take before it is stopped. A big repository over a
 * slow link takes minutes; past this it is more likely stuck on the network.
 */
export const CLONE_TIMEOUT_MS = 10 * 60_000

/** A refusal the client shows as is. */
class NewProjectError extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'NewProjectError'
    this.code = code
  }
}

export const runGitCli: RunGit = (args, { timeoutMs, env }) =>
  new Promise((resolve, reject) => {
    nodeExecFile(
      'git',
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          // Nobody is at the environment's terminal to type a password: a
          // repository that needs one must fail now, not hang the clone.
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
          ...env,
        },
      },
      (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stderr: String(stderr) }))
        else resolve(String(stdout))
      },
    )
  })

function hasCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.includes(String(error.code))
}

/** Say why git could not clone, in words a user can act on. */
export function describeCloneFailure(
  error: unknown,
  repository: GitHubRepository,
): NewProjectError {
  const name = `${repository.owner}/${repository.repo}`
  if (hasCode(error, 'ENOENT')) {
    return new NewProjectError('unavailable', 'Git is not installed on this environment.')
  }
  if (error instanceof Error && 'killed' in error && error.killed) {
    return new NewProjectError('unavailable', `Cloning ${name} took too long and was stopped.`)
  }
  const stderr =
    error instanceof Error && 'stderr' in error && typeof error.stderr === 'string'
      ? error.stderr
      : ''
  if (
    /could not resolve host|network is unreachable|connection timed out|operation timed out|failed to connect|connection refused/i.test(
      stderr,
    )
  ) {
    return new NewProjectError('unavailable', 'This environment could not reach GitHub.')
  }
  if (/host key verification failed/i.test(stderr)) {
    return new NewProjectError(
      'auth',
      `This environment has not connected to GitHub over SSH before, so it cannot check GitHub's host key. Paste the HTTPS URL instead, or run "ssh -T git@github.com" there once.`,
    )
  }
  if (/permission denied \(publickey\)/i.test(stderr)) {
    return new NewProjectError(
      'auth',
      `GitHub refused this environment's SSH key for ${name}. Paste the HTTPS URL instead, or add the key to GitHub.`,
    )
  }
  if (
    /repository not found|repository '[^']*' not found|does not appear to be a git repository|could not read username|authentication failed|terminal prompts disabled/i.test(
      stderr,
    )
  ) {
    return new NewProjectError(
      'not_found',
      `GitHub has no repository ${name}, or this environment is not signed in to see it. For a private repository, sign in on the environment with "gh auth login".`,
    )
  }
  const last = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1)
  return new NewProjectError(
    'internal',
    last
      ? `Could not clone ${name}: ${last.replace(/^fatal:\s*/i, '')}`
      : `Could not clone ${name}.`,
  )
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (hasCode(error, 'ENOENT', 'ENOTDIR')) return false
    throw error
  }
}

export interface NewProjectServiceOptions {
  /** Registers the finished clone, exactly as Add project registers a folder. */
  register: (input: { path: string }, context?: CommandContext) => WorkspaceRegistration
  /** Where Add project starts, absolute: the clone's folder when none is named. */
  startFolder: () => Promise<string>
  home?: () => string
  platform?: NodeJS.Platform
  runGit?: RunGit
  timeoutMs?: number
  /** The environment's variables, for whether the user set up SSH their own way. */
  env?: NodeJS.ProcessEnv
}

/** Characters Windows refuses in a file name, and control characters anywhere. */
const WINDOWS_RESERVED = /[<>:"|?*]/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f]/

/** Why a new folder may not have this name, or null when it may. */
export function folderNameProblem(name: string, platform: NodeJS.Platform): string | null {
  if (!name || name === '.' || name === '..') return 'Name the new folder.'
  if (CONTROL.test(name)) return 'A folder name cannot hold control characters.'
  if (platform === 'win32') {
    if (WINDOWS_RESERVED.test(name)) return 'A folder name cannot hold any of < > : " | ? *.'
    if (/[. ]$/.test(name)) return 'A folder name cannot end with a dot or a space on Windows.'
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(name)) {
      return `${name} is a name Windows keeps for itself.`
    }
  }
  return null
}

/**
 * Add project with a folder that is not there yet. `workspace.create` makes
 * an empty folder; `workspace.clone` clones a GitHub repository into a new
 * folder named after it, inside the folder the client names (or where Add
 * project starts). Either is then registered. Nothing is ever written over:
 * a folder already at that path is refused, except a clone of the same
 * repository, which is simply added.
 */
export function createNewProjectService(options: NewProjectServiceOptions) {
  const home = options.home ?? homedir
  const platform = options.platform ?? process.platform
  const runGit = options.runGit ?? runGitCli
  const timeoutMs = options.timeoutMs ?? CLONE_TIMEOUT_MS
  const env = options.env ?? process.env
  // Destinations being cloned into right now: a second request for one
  // waits for nothing and is refused, rather than racing git for the folder.
  const inFlight = new Set<string>()

  const errorResult = (requestId: string, code: ErrorCode, message: string) => ({
    type: 'error' as const,
    requestId,
    error: { code, message },
  })

  /** Whether the folder is a git clone whose origin is this same repository. */
  const isCloneOf = async (path: string, repository: GitHubRepository): Promise<boolean> => {
    // Its own repository, not one it happens to sit inside.
    if (!(await exists(join(path, '.git')))) return false
    try {
      const origin = await runGit(['-C', path, 'config', '--get', 'remote.origin.url'], {
        timeoutMs: 10_000,
      })
      const theirs = parseGitHubRepository(origin.trim())
      return (
        theirs !== null &&
        theirs.owner.toLowerCase() === repository.owner.toLowerCase() &&
        theirs.repo.toLowerCase() === repository.repo.toLowerCase()
      )
    } catch {
      return false
    }
  }

  /** The absolute folder a client named; it must exist and be a folder. */
  const existingFolder = async (path: string): Promise<void> => {
    try {
      if (!(await stat(path)).isDirectory()) {
        throw new NewProjectError('validation', `${path} is a file, not a folder.`)
      }
    } catch (error) {
      if (error instanceof NewProjectError) throw error
      if (hasCode(error, 'ENOENT', 'ENOTDIR')) {
        throw new NewProjectError('not_found', `No folder exists at ${path}.`)
      }
      throw error
    }
  }

  const resolvePath = (path: string): string => {
    try {
      return resolveBrowsePath(path, home(), platform)
    } catch (error) {
      if (error instanceof BrowseError) throw new NewProjectError(error.code, error.message)
      throw error
    }
  }

  const create = async (
    input: { path: string },
    context?: CommandContext,
  ): Promise<WorkspaceRegistration> => {
    const path = resolvePath(input.path)
    const name = basename(path)
    const parent = dirname(path)
    if (parent === path) throw new NewProjectError('validation', 'Name the new folder.')
    const problem = folderNameProblem(name, platform)
    if (problem) throw new NewProjectError('validation', problem)
    await existingFolder(parent)
    try {
      // Not recursive: a typo in the parent is refused above, not made real.
      await mkdir(path)
    } catch (error) {
      if (hasCode(error, 'EEXIST')) {
        throw new NewProjectError(
          'conflict',
          `${path} already exists. Add it as a folder instead, or pick another name.`,
        )
      }
      if (hasCode(error, 'EACCES', 'EPERM', 'EROFS')) {
        throw new NewProjectError(
          'validation',
          `This environment may not create a folder in ${parent}.`,
        )
      }
      if (hasCode(error, 'EINVAL', 'ENAMETOOLONG')) {
        throw new NewProjectError('validation', `${name} cannot be a folder name here.`)
      }
      throw error
    }
    return options.register({ path }, context)
  }

  /**
   * What an SSH clone needs so it fails rather than waits on a prompt
   * (a passphrase, a host key) nobody will answer. Only when the user has
   * not chosen their own ssh: `GIT_SSH_COMMAND` would override theirs
   * (Windows' OpenSSH for its agent, plink, a password manager's).
   */
  const sshEnv = async (): Promise<Record<string, string>> => {
    if (env.GIT_SSH_COMMAND || env.GIT_SSH) return {}
    try {
      const configured = await runGit(['config', '--get', 'core.sshCommand'], {
        timeoutMs: 10_000,
      })
      if (configured.trim()) return {}
    } catch {
      // Unset: git exits 1.
    }
    return { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }
  }

  /** One spelling per destination, so two requests for it cannot race. */
  const destinationKey = async (parent: string, name: string): Promise<string> => {
    const real = await realpath(parent).catch(() => parent)
    const key = join(real, name)
    return platform === 'win32' || platform === 'darwin' ? key.toLowerCase() : key
  }

  const clone = async (
    input: { url: string; parentPath?: string },
    context?: CommandContext,
  ): Promise<WorkspaceRegistration> => {
    const repository = parseGitHubRepository(input.url)
    if (!repository) {
      throw new NewProjectError(
        'validation',
        'That is not a GitHub repository URL. Paste one like https://github.com/owner/repo.',
      )
    }
    if (repository.repo.startsWith('.')) {
      throw new NewProjectError(
        'validation',
        `${repository.repo} would be a hidden folder. Clone it by hand if you mean to.`,
      )
    }
    const nameProblem = folderNameProblem(repository.repo, platform)
    if (nameProblem) throw new NewProjectError('validation', nameProblem)
    const parent =
      input.parentPath === undefined ? await options.startFolder() : resolvePath(input.parentPath)
    await existingFolder(parent)

    const destination = join(parent, repository.repo)
    const key = await destinationKey(parent, repository.repo)
    if (inFlight.has(key)) {
      throw new NewProjectError('conflict', `${repository.repo} is already being cloned there.`)
    }
    inFlight.add(key)
    try {
      const gitEnv = repository.cloneUrl.startsWith('git@') ? await sshEnv() : {}
      // Claim the folder before git runs: made here, in one step that fails
      // if anything is there, so it is ours, and removing it after a failed
      // clone can never take anyone else's files with it.
      try {
        await mkdir(destination)
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) {
          if (hasCode(error, 'EACCES', 'EPERM', 'EROFS')) {
            throw new NewProjectError(
              'validation',
              `This environment may not create a folder in ${parent}.`,
            )
          }
          throw error
        }
        if (await isCloneOf(destination, repository)) {
          return options.register({ path: destination }, context)
        }
        throw new NewProjectError(
          'conflict',
          `${destination} already exists. Pick another folder to clone into, or add that one as a folder.`,
        )
      }
      try {
        // Git clones into an empty folder that already exists.
        await runGit(['clone', '--', repository.cloneUrl, destination], { timeoutMs, env: gitEnv })
      } catch (error) {
        // Git can leave files behind when the checkout fails after the fetch
        // (an LFS filter, the time limit). The folder is the one made above,
        // so removing it takes nothing of anyone else's, and a retry clones
        // again instead of adding half a clone.
        await rm(destination, { recursive: true, force: true }).catch(() => undefined)
        throw describeCloneFailure(error, repository)
      }
      return options.register({ path: destination }, context)
    } finally {
      inFlight.delete(key)
    }
  }

  /** Answer one of the two commands: the new workspace, or why there is none. */
  const answer = async (
    name: typeof WORKSPACE_CREATE_CAPABILITY | typeof WORKSPACE_CLONE_CAPABILITY,
    requestId: string,
    run: () => Promise<WorkspaceRegistration>,
  ): Promise<unknown> => {
    try {
      const result = await run()
      if (!result.ok) return errorResult(requestId, result.code, result.message)
      return NewProjectResponseSchemas[name].parse({
        type: 'response',
        requestId,
        payload: { workspace: result.workspace },
      })
    } catch (error) {
      if (error instanceof NewProjectError) return errorResult(requestId, error.code, error.message)
      throw error
    }
  }

  return {
    create,
    clone,

    dispatch(command: CommandEnvelope, context?: CommandContext): Promise<unknown> | undefined {
      switch (command.name) {
        case WORKSPACE_CREATE_CAPABILITY: {
          const parsed = NewProjectCommandSchemas[WORKSPACE_CREATE_CAPABILITY].safeParse(command)
          if (!parsed.success) {
            return Promise.resolve(
              errorResult(command.requestId, 'validation', 'Invalid new folder request.'),
            )
          }
          return answer(WORKSPACE_CREATE_CAPABILITY, command.requestId, () =>
            create(parsed.data.payload, context),
          )
        }
        case WORKSPACE_CLONE_CAPABILITY: {
          const parsed = NewProjectCommandSchemas[WORKSPACE_CLONE_CAPABILITY].safeParse(command)
          if (!parsed.success) {
            return Promise.resolve(
              errorResult(command.requestId, 'validation', 'Invalid clone request.'),
            )
          }
          return answer(WORKSPACE_CLONE_CAPABILITY, command.requestId, () =>
            clone(parsed.data.payload, context),
          )
        }
        default:
          return undefined
      }
    },
  }
}
