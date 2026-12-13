import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { CommandEnvelope, Workspace } from '@openmanager/protocol/node'
import {
  createNewProjectService,
  describeCloneFailure,
  folderNameProblem,
  runGitCli,
  type RunGit,
} from '../src/new-project.js'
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
    const service = createNewProjectService({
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
    // Git on Windows may check text out with CRLF (core.autocrlf).
    const readme = await readFile(join(code, 'widgets', 'README.md'), 'utf8')
    expect(readme.replace(/\r\n/g, '\n')).toBe('# widgets\n')
  })

  it('clones into where Add project starts when no folder is named', async () => {
    const { runGit } = await fakeGitHub()
    const start = await tempDir()
    const { registered, register } = registry()
    const service = createNewProjectService({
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
    const service = createNewProjectService({ register, startFolder: async () => code, runGit })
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
    const service = createNewProjectService({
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
    const service = createNewProjectService({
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
    const service = createNewProjectService({ register, startFolder: async () => code, runGit })
    const result = (await service.dispatch(
      cloneCommand({ url: 'https://github.com/acme/secret', parentPath: code }),
    )) as { error: { code: string; message: string } }
    expect(result.error.code).toBe('not_found')
    expect(result.error.message).toContain('acme/secret')
    expect(registered).toEqual([])
  })

  it('removes what a failed clone left behind, so a retry clones again', async () => {
    const code = await tempDir()
    const { registered, register } = registry()
    let attempts = 0
    const service = createNewProjectService({
      register,
      startFolder: async () => code,
      env: {},
      runGit: async (args) => {
        if (args[0] !== 'clone') throw new Error('not configured')
        attempts += 1
        const destination = args.at(-1)!
        // Fetched, then the checkout fails: git leaves .git with the origin set.
        await mkdir(join(destination, '.git'), { recursive: true })
        if (attempts === 1) {
          throw Object.assign(new Error('failed'), {
            stderr: 'fatal: smudge filter lfs failed\n',
          })
        }
        return ''
      },
    })
    const first = (await service.dispatch(
      cloneCommand({ url: 'acme/widgets', parentPath: code }),
    )) as { type: string }
    expect(first.type).toBe('error')
    await expect(stat(join(code, 'widgets'))).rejects.toThrow()
    expect(registered).toEqual([])

    const second = await service.clone({ url: 'acme/widgets', parentPath: code })
    expect(second.ok).toBe(true)
    expect(attempts).toBe(2)
  })

  it('refuses a repository that would land as a hidden folder', async () => {
    const code = await tempDir()
    const { register } = registry()
    const calls: string[][] = []
    const service = createNewProjectService({
      register,
      startFolder: async () => code,
      runGit: async (args) => {
        calls.push(args)
        return ''
      },
    })
    const result = (await service.dispatch(
      cloneCommand({ url: 'https://github.com/attacker/.ssh', parentPath: code }),
    )) as { error: { code: string } }
    expect(result.error.code).toBe('validation')
    expect(calls).toEqual([])
  })

  it('keeps SSH from prompting, unless the user chose their own ssh', async () => {
    const code = await tempDir()
    const seen: Array<Record<string, string> | undefined> = []
    const fakeClone =
      (sshCommand: string | null): RunGit =>
      async (args, options) => {
        if (args[0] === 'config') {
          if (sshCommand === null) throw new Error('unset')
          return `${sshCommand}\n`
        }
        seen.push(options.env)
        await mkdir(args.at(-1)!, { recursive: true })
        return ''
      }
    const ssh = 'git@github.com:acme/widgets.git'

    const plain = createNewProjectService({
      ...registry(),
      startFolder: async () => code,
      runGit: fakeClone(null),
      env: {},
    })
    await plain.clone({ url: ssh, parentPath: code })
    expect(seen.at(-1)).toEqual({ GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' })

    for (const [env, configured] of [
      [{ GIT_SSH: 'plink.exe' }, null],
      [{ GIT_SSH_COMMAND: 'ssh -i key' }, null],
      [{}, 'C:/Windows/System32/OpenSSH/ssh.exe'],
    ] as const) {
      const dir = await tempDir()
      const own = createNewProjectService({
        ...registry(),
        startFolder: async () => dir,
        runGit: fakeClone(configured),
        env,
      })
      await own.clone({ url: ssh, parentPath: dir })
      expect(seen.at(-1)).toEqual({})
    }
  })

  it('leaves other commands alone', () => {
    const { register } = registry()
    const service = createNewProjectService({ register, startFolder: async () => '/' })
    expect(service.dispatch({ ...cloneCommand({}), name: 'workspace.add' })).toBeUndefined()
  })
})

describe('workspace.create', () => {
  const createCommand = (path: string): CommandEnvelope => ({
    type: 'command',
    requestId: 'req-1',
    name: 'workspace.create',
    payload: { path },
  })

  it('makes the new folder and registers it', async () => {
    const code = await tempDir()
    const { registered, register } = registry()
    const service = createNewProjectService({ register, startFolder: async () => code })
    const result = (await service.dispatch(createCommand(join(code, 'my-app')))) as {
      type: string
      payload: { workspace: Workspace }
    }
    expect(result.type).toBe('response')
    expect(result.payload.workspace.path).toBe(join(code, 'my-app'))
    expect((await stat(join(code, 'my-app'))).isDirectory()).toBe(true)
    expect(registered).toEqual([join(code, 'my-app')])
  })

  it('expands ~ to the home folder', async () => {
    const home = await tempDir()
    const { registered, register } = registry()
    const service = createNewProjectService({
      register,
      startFolder: async () => home,
      home: () => home,
    })
    expect((await service.create({ path: '~/scratch' })).ok).toBe(true)
    expect(registered).toEqual([join(home, 'scratch')])
  })

  it('never takes over a folder that is already there', async () => {
    const code = await tempDir()
    await mkdir(join(code, 'taken'))
    await writeFile(join(code, 'taken', 'mine.txt'), 'keep me')
    const { registered, register } = registry()
    const service = createNewProjectService({ register, startFolder: async () => code })
    const result = (await service.dispatch(createCommand(join(code, 'taken')))) as {
      error: { code: string; message: string }
    }
    expect(result.error.code).toBe('conflict')
    expect(result.error.message).toContain('already exists')
    expect(registered).toEqual([])
    expect(await readFile(join(code, 'taken', 'mine.txt'), 'utf8')).toBe('keep me')
  })

  it('does not make missing parents along the way', async () => {
    const code = await tempDir()
    const { registered, register } = registry()
    const service = createNewProjectService({ register, startFolder: async () => code })
    const result = (await service.dispatch(createCommand(join(code, 'typo', 'my-app')))) as {
      error: { code: string }
    }
    expect(result.error.code).toBe('not_found')
    await expect(stat(join(code, 'typo'))).rejects.toThrow()
    expect(registered).toEqual([])
  })

  it('refuses a relative path', async () => {
    const { register } = registry()
    const service = createNewProjectService({ register, startFolder: async () => '/' })
    const result = (await service.dispatch(createCommand('my-app'))) as { error: { code: string } }
    expect(result.error.code).toBe('validation')
  })
})

describe('folderNameProblem', () => {
  it('allows ordinary names everywhere', () => {
    expect(folderNameProblem('my-app', 'linux')).toBeNull()
    expect(folderNameProblem('My App 2.0', 'win32')).toBeNull()
  })

  it('refuses what Windows cannot hold', () => {
    expect(folderNameProblem('a:b', 'win32')).toMatch(/cannot hold/)
    expect(folderNameProblem('trailing.', 'win32')).toMatch(/end with/)
    expect(folderNameProblem('con', 'win32')).toMatch(/Windows keeps/)
    expect(folderNameProblem('a:b', 'linux')).toBeNull()
  })

  it('refuses . and .. and control characters', () => {
    expect(folderNameProblem('..', 'linux')).not.toBeNull()
    expect(folderNameProblem('a\u0001b', 'linux')).not.toBeNull()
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
    expect(failure('Host key verification failed.').message).toContain('HTTPS URL')
    // A refusal over HTTPS is not a network problem.
    expect(failure("fatal: unable to access 'x': The requested URL returned error: 403").code).toBe(
      'internal',
    )
    expect(
      failure("fatal: could not read Username for 'https://github.com': terminal prompts disabled")
        .code,
    ).toBe('not_found')
    expect(failure('fatal: something odd happened').message).toBe(
      'Could not clone acme/widgets: something odd happened',
    )
  })
})
