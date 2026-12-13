import { execFile as nodeExecFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  WORKSPACE_CLONE_CAPABILITY,
  WorkspaceCloneCommandSchemas,
  WorkspaceCloneResponseSchemas,
  parseGitHubRepository,
  type CommandEnvelope,
  type ErrorCode,
  type GitHubRepository,
} from '@openmanager/protocol/node'
import type { CommandContext } from './command-context.ts'
import { BrowseError, resolveBrowsePath } from './filesystem.ts'
import type { WorkspaceRegistration } from './workspaces.ts'

/** Runs git with the arguments given; rejects with the child's error, `stderr` attached. */
export type RunGit = (args: string[], options: { timeoutMs: number }) => Promise<string>

/**
 * How long one clone may take before it is stopped. A big repository over a
 * slow link takes minutes; past this it is more likely stuck on the network.
 */
export const CLONE_TIMEOUT_MS = 10 * 60_000

/** A refusal the client shows as is. */
class CloneError extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'CloneError'
    this.code = code
  }
}

export const runGitCli: RunGit = (args, { timeoutMs }) =>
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
          GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes',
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
export function describeCloneFailure(error: unknown, repository: GitHubRepository): CloneError {
  const name = `${repository.owner}/${repository.repo}`
  if (hasCode(error, 'ENOENT')) {
    return new CloneError('unavailable', 'Git is not installed on this environment.')
  }
  if (error instanceof Error && 'killed' in error && error.killed) {
    return new CloneError('unavailable', `Cloning ${name} took too long and was stopped.`)
  }
  const stderr =
    error instanceof Error && 'stderr' in error && typeof error.stderr === 'string'
      ? error.stderr
      : ''
  if (/could not resolve host|unable to access|network is unreachable|timed out/i.test(stderr)) {
    return new CloneError('unavailable', 'This environment could not reach GitHub.')
  }
  if (/permission denied \(publickey\)|host key verification failed/i.test(stderr)) {
    return new CloneError(
      'auth',
      `GitHub refused this environment's SSH key for ${name}. Paste the HTTPS URL instead, or add the key to GitHub.`,
    )
  }
  if (
    /repository not found|not found|does not appear to be a git repository|could not read username|authentication failed|terminal prompts disabled/i.test(
      stderr,
    )
  ) {
    return new CloneError(
      'not_found',
      `GitHub has no repository ${name}, or this environment is not signed in to see it. For a private repository, sign in on the environment with "gh auth login".`,
    )
  }
  const last = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1)
  return new CloneError(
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

export interface WorkspaceCloneServiceOptions {
  /** Registers the finished clone, exactly as Add project registers a folder. */
  register: (input: { path: string }, context?: CommandContext) => WorkspaceRegistration
  /** Where Add project starts, absolute: the clone's folder when none is named. */
  startFolder: () => Promise<string>
  home?: () => string
  platform?: NodeJS.Platform
  runGit?: RunGit
  timeoutMs?: number
}

/**
 * Add project from GitHub. The repository is cloned into a new folder named
 * after it, inside the folder the client names (or where Add project starts),
 * then registered. A folder of that name already there is reused when it is
 * a clone of the same repository and refused otherwise, so nothing is ever
 * written over.
 */
export function createWorkspaceCloneService(options: WorkspaceCloneServiceOptions) {
  const home = options.home ?? homedir
  const platform = options.platform ?? process.platform
  const runGit = options.runGit ?? runGitCli
  const timeoutMs = options.timeoutMs ?? CLONE_TIMEOUT_MS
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

  const clone = async (
    input: { url: string; parentPath?: string },
    context?: CommandContext,
  ): Promise<WorkspaceRegistration> => {
    const repository = parseGitHubRepository(input.url)
    if (!repository) {
      throw new CloneError(
        'validation',
        'That is not a GitHub repository URL. Paste one like https://github.com/owner/repo.',
      )
    }
    let parent: string
    try {
      parent =
        input.parentPath === undefined
          ? await options.startFolder()
          : resolveBrowsePath(input.parentPath, home(), platform)
    } catch (error) {
      if (error instanceof BrowseError) throw new CloneError(error.code, error.message)
      throw error
    }
    try {
      if (!(await stat(parent)).isDirectory()) {
        throw new CloneError('validation', `${parent} is a file, not a folder.`)
      }
    } catch (error) {
      if (error instanceof CloneError) throw error
      if (hasCode(error, 'ENOENT', 'ENOTDIR')) {
        throw new CloneError('not_found', `No folder exists at ${parent}.`)
      }
      throw error
    }

    const destination = join(parent, repository.repo)
    if (inFlight.has(destination)) {
      throw new CloneError('conflict', `${repository.repo} is already being cloned there.`)
    }
    inFlight.add(destination)
    try {
      if (await exists(destination)) {
        if (await isCloneOf(destination, repository)) {
          return options.register({ path: destination }, context)
        }
        throw new CloneError(
          'conflict',
          `${destination} already exists. Pick another folder to clone into, or add that one as a folder.`,
        )
      }
      try {
        await runGit(['clone', '--', repository.cloneUrl, destination], { timeoutMs })
      } catch (error) {
        throw describeCloneFailure(error, repository)
      }
      return options.register({ path: destination }, context)
    } finally {
      inFlight.delete(destination)
    }
  }

  return {
    clone,

    dispatch(command: CommandEnvelope, context?: CommandContext): Promise<unknown> | undefined {
      if (command.name !== WORKSPACE_CLONE_CAPABILITY) return undefined
      return (async () => {
        const parsed = WorkspaceCloneCommandSchemas[WORKSPACE_CLONE_CAPABILITY].safeParse(command)
        if (!parsed.success) {
          return errorResult(command.requestId, 'validation', 'Invalid clone request.')
        }
        try {
          const result = await clone(parsed.data.payload, context)
          if (!result.ok) return errorResult(command.requestId, result.code, result.message)
          return WorkspaceCloneResponseSchemas[WORKSPACE_CLONE_CAPABILITY].parse({
            type: 'response',
            requestId: command.requestId,
            payload: { workspace: result.workspace },
          })
        } catch (error) {
          if (error instanceof CloneError) {
            return errorResult(command.requestId, error.code, error.message)
          }
          throw error
        }
      })()
    },
  }
}
