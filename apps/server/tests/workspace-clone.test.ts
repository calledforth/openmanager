import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { CommandEnvelope, Workspace } from '@openmanager/protocol/node'
import {
  createWorkspaceCloneService,
  describeCloneFailure,
  runGitCli,
  type RunGit,
} from '../src/workspace-clone.js'
import type { WorkspaceRegistration } from '../src/workspaces.js'

const directories: string[] = []

async function tempDir(prefix = 'openmanager-clone-test-') {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  directories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })

/**
 * A bare repository standing in for github.com/acme/widgets, and a runGit
 * that sends every github.com URL to it: real git, no network.
 */
async function fakeGitHub() {
  const root = await tempDir('openmanager-fake-github-')
  const work = join(root, 'work')
  await mkdir(work)
  git(work, 'init', '-q', '-b', 'main')
  await writeFile(join(work, 'README.md'), '# widgets\n')
  git(work, 'add', '.')
  git(work, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init')
  await mkdir(join(root, 'remote', 'acme'), { recursive: true })
  git(root, 'clone', '-q', '--bare', work, join(root, 'remote', 'acme', 'widgets.git'))
  const base = `${pathToFileURL(join(root, 'remote')).href}/`
  const runGit: RunGit = (args, options) =>
    runGitCli(['-c', `url.${base}.insteadOf=https://github.com/`, ...args], options)
  return { runGit }
}

function registry() {
  const registered: string[] = []
  const register = (input: { path: string }): WorkspaceRegistration => {
    registered.push(input.path)
    const workspace: Workspace = {
      workspaceId: `ws-${registered.length}`,
      name: input.path.split(/[\\/]/).at(-1)!,
      path: input.path,
      lastUsedAt: null,
      lastActivityAt: null,
      capabilities: { git: true },
      exists: true,
    }
    return { ok: true, workspace }
  }
  return { registered, register }
}

const cloneCommand = (payload: CommandEnvelope['payload']): CommandEnvelope => ({
  type: 'command',
  requestId: 'req-1',
  name: 'workspace.clone',
  payload,
})

describe('workspace.clone', () => {
  it('clones the repository into a new folder named after it and registers it', async () => {
    const { runGit } = await fakeGitHub()
    const code = await tempDir()
    const { registered, register } = registry()
    const service = createWorkspaceCloneService({
      register,
      startFolder: () => Promise.resolve(code),
      runGit,
    })

    const result = (await service.dispatch(
      cloneCommand({ url: 'https://github.com/acme/widgets/tree/main/src', parentPath: code }),
    )) as { type: string; payload: { workspace: Workspace } }

    expect(result.type).toBe('response')
    expect(result.payload.workspace.path).toBe(join(code, 'widgets'))
    expect(registered).toEqual([join(code, 'widgets')])
    expect(await readFile(join(code, 'widgets', 'README.md'), 'utf8')).toBe('# widgets\n')
  })

  it('clones into where Add project starts when no folder is named', async () => {
    const { runGit } = await fakeGitHub()
    const start = await tempDir()
    const { registered, register } = registry()
    const service = createWorkspaceCloneService({
      register,
      startFolder: () => Promise.resolve(start),
      runGit,
    })
    const result = await service.clone({ url: 'acme/widgets' })
    expect(result.ok).toBe(true)
    expect(registered).toEqual([join(start, 'widgets')])
  })

  it('adds a folder already holding a clone of the same repository instead of refusing', async () => {
    const { runGit } = await fakeGitHub()
    const code = await tempDir()
    const { registered, register } = registry()
    const service = createWorkspaceCloneService({ register, startFolder: async () => code, runGit })
    await service.clone({ url: 'https://github.com/acme/widgets', parentPath: code })
    // Pasted again, in another spelling: the clone there is reused, not redone.
    const again = await service.clone({
      url: 'git@github.com:ACME/widgets.git',
      parentPath: code,
    })
    expect(again.ok).toBe(true)
    expect(registered).toEqual([join(code, 'widgets'), join(code, 'widgets')])
  })

  it('never writes over a folder that is something else', async () => {
    const code = await tempDir()
    await mkdir(join(code, 'widgets'))
    await writeFile(join(code, 'widgets', 'mine.txt'), 'keep me')
    const { registered, register } = registry()
    const calls: string[][] = []
    const service = createWorkspaceCloneService({
      register,
      startFolder: async () => code,
      runGit: async (args) => {
        calls.push(args)
        throw new Error('not a git repository')
      },
    })
    const result = (await service.dispatch(
      cloneCommand({ url: 'https://github.com/acme/widgets', parentPath: code }),
    )) as { type: string; error: { code: string; message: string } }
    expect(result.type).toBe('error')
    expect(result.error.code).toBe('conflict')
    expect(result.error.message).toContain('already exists')
    expect(calls.some((args) => args.includes('clone'))).toBe(false)
    expect(registered).toEqual([])
    expect(await readFile(join(code, 'widgets', 'mine.txt'), 'utf8')).toBe('keep me')
  })

  it('refuses what is not a GitHub repository, and a folder that is not there', async () => {
    const code = await tempDir()
    const { register } = registry()
    const service = createWorkspaceCloneService({
      register,
      startFolder: async () => code,
      runGit: () => Promise.reject(new Error('should not run')),
    })
    const notGitHub = (await service.dispatch(
      cloneCommand({ url: 'https://gitlab.com/acme/widgets' }),
    )) as { error: { code: string } }
    expect(notGitHub.error.code).toBe('validation')
    const missing = (await service.dispatch(
      cloneCommand({ url: 'acme/widgets', parentPath: join(code, 'nope') }),
    )) as { error: { code: string } }
    expect(missing.error.code).toBe('not_found')
  })

  it('reports a repository GitHub will not show as not found, with what to do', async () => {
    const { runGit } = await fakeGitHub()
    const code = await tempDir()
    const { registered, register } = registry()
    const service = createWorkspaceCloneService({ register, startFolder: async () => code, runGit })
    const result = (await service.dispatch(
      cloneCommand({ url: 'https://github.com/acme/secret', parentPath: code }),
    )) as { error: { code: string; message: string } }
    expect(result.error.code).toBe('not_found')
    expect(result.error.message).toContain('acme/secret')
    expect(registered).toEqual([])
  })

  it('leaves other commands alone', () => {
    const { register } = registry()
    const service = createWorkspaceCloneService({ register, startFolder: async () => '/' })
    expect(service.dispatch({ ...cloneCommand({}), name: 'workspace.add' })).toBeUndefined()
  })
})

describe('describeCloneFailure', () => {
  const repository = { owner: 'acme', repo: 'widgets', cloneUrl: '' }
  const failure = (stderr: string, extra: object = {}) =>
    describeCloneFailure(Object.assign(new Error('failed'), { stderr }, extra), repository)

  it('names each failure in words a user can act on', () => {
    expect(
      describeCloneFailure(Object.assign(new Error('spawn git'), { code: 'ENOENT' }), repository)
        .message,
    ).toBe('Git is not installed on this environment.')
    expect(failure('', { killed: true }).message).toContain('took too long')
    expect(failure("fatal: unable to access 'x': Could not resolve host: github.com").code).toBe(
      'unavailable',
    )
    expect(failure('git@github.com: Permission denied (publickey).').code).toBe('auth')
    expect(
      failure("fatal: could not read Username for 'https://github.com': terminal prompts disabled")
        .code,
    ).toBe('not_found')
    expect(failure('fatal: something odd happened').message).toBe(
      'Could not clone acme/widgets: something odd happened',
    )
  })
})
