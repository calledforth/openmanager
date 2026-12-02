import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ANTIGRAVITY_USAGE_ARGS,
  AntigravityPromptedError,
  AntigravitySignInError,
  answersPrintCommands,
  antigravityVersionOf,
  readAntigravityUsageLimits,
  runPrint,
  type PrintRunner,
} from './antigravity-usage-read.js'

const USAGE = {
  groups: [
    {
      name: 'Gemini Pro',
      buckets: [{ id: 'pro-5h', name: '5-hour', window: '5h', remaining_fraction: 0.25 }],
    },
  ],
}

const envelope = (fields: Record<string, unknown>) =>
  JSON.stringify({ conversation_id: '', status: 'SUCCESS', response: '', num_turns: 0, ...fields })

/** A runner that answers from a table, as `runPrint` would. */
function fakeRunner(answer: { stdout: string; exitCode?: number } | Error) {
  const calls: Array<{ file: string; args: readonly string[]; options: Record<string, unknown> }> =
    []
  const run: PrintRunner = async (file, args, options) => {
    calls.push({ file, args, options })
    if (answer instanceof Error) throw answer
    return { stdout: answer.stdout, exitCode: answer.exitCode ?? 0 }
  }
  return { run, calls }
}

const base = {
  command: (args: readonly string[]): [string, string[], boolean] => [
    '/opt/agy/agy',
    [...args],
    false,
  ],
  cliVersion: '1.5.21',
  env: { HOME: '/profiles/root' },
  cwd: '/profiles/root/usage-cwd',
  nowMs: Date.parse('2026-12-02T10:00:00Z'),
}

describe('readAntigravityUsageLimits', () => {
  it('asks /usage in plan mode with a short print timeout, in the folder it is given', async () => {
    const { run, calls } = fakeRunner({
      stdout: envelope({ command: { name: 'usage', data: USAGE } }),
    })
    const result = await readAntigravityUsageLimits({ ...base, run, plan: 'Google AI Pro' })
    expect(result).toEqual({
      outcome: 'ok',
      reading: {
        windows: [
          {
            id: 'bucket:pro-5h',
            label: '5-hour',
            group: 'session',
            usedPercent: 75,
            resetsAt: null,
            status: null,
          },
        ],
        extraUsage: null,
        plan: 'Google AI Pro',
      },
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args).toEqual([
      '-p',
      '/usage',
      '--output-format',
      'json',
      '--mode',
      'plan',
      '--print-timeout',
      '30s',
      '--settings',
      '{"disableSlashCommands":false}',
    ])
    expect(calls[0]!.args).not.toContain('--disable-slash-commands')
    expect(calls[0]!.options).toMatchObject({
      env: { HOME: '/profiles/root' },
      cwd: '/profiles/root/usage-cwd',
      timeoutMs: 45_000,
    })
  })

  it('is unavailable for an API key, which the CLI answers with exit code 2', async () => {
    const { run } = fakeRunner({
      exitCode: 2,
      stdout: envelope({
        status: 'ERROR',
        error: '/usage is not available when you connect with a GEMINI_API_KEY.',
      }),
    })
    expect(await readAntigravityUsageLimits({ ...base, run })).toEqual({ outcome: 'unavailable' })
  })

  it('fails a read that did not work, so the last numbers stay up', async () => {
    const unauthenticated = fakeRunner({
      exitCode: 1,
      stdout:
        '{"conversation_id":"","status":"ERROR","response":"","error":"authentication failed or timed out","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"finished_reason":"error"}\n',
    })
    await expect(readAntigravityUsageLimits({ ...base, run: unauthenticated.run })).rejects.toThrow(
      'authentication failed or timed out',
    )
    const garbage = fakeRunner({ stdout: 'Usage of antigravity:\n  --add-dir' })
    await expect(readAntigravityUsageLimits({ ...base, run: garbage.run })).rejects.toThrow(
      'printed no usage',
    )
    // A schema this build does not know is a failed read, never "no limits".
    const reshaped = fakeRunner({
      stdout: envelope({ command: { name: 'usage', data: { quotas: [] } } }),
    })
    await expect(readAntigravityUsageLimits({ ...base, run: reshaped.run })).rejects.toThrow()
  })

  it('says a run that answered as a prompt, by turns or a conversation id', async () => {
    for (const fields of [
      { num_turns: 1 },
      { num_turns: '2' },
      { conversation_id: 'c-1' },
      { conversation_id: 42 },
    ]) {
      const { run } = fakeRunner({ stdout: envelope({ response: 'Sure!', ...fields }) })
      const seen = vi.fn()
      await expect(readAntigravityUsageLimits({ ...base, run }, seen)).rejects.toBeInstanceOf(
        AntigravityPromptedError,
      )
      expect(seen.mock.calls[0]![0]).toMatchObject({ turnRan: true })
    }
  })

  it('never runs a CLI that would treat /usage as a prompt', async () => {
    const { run, calls } = fakeRunner({ stdout: '' })
    for (const cliVersion of [undefined, '', 'dev', '1.5.7', '1.5.8-rc.1', '1.1.28']) {
      expect(await readAntigravityUsageLimits({ ...base, cliVersion, run })).toEqual({
        outcome: 'unsupported',
      })
    }
    expect(calls).toHaveLength(0)
  })
})

describe('versions', () => {
  it('reads only what agy --version prints, a bare version', () => {
    expect(antigravityVersionOf('1.5.21\n')).toBe('1.5.21')
    expect(antigravityVersionOf('v1.5.21')).toBe('1.5.21')
    expect(antigravityVersionOf('1.6.0-beta.2\n')).toBe('1.6.0-beta.2')
    expect(antigravityVersionOf('antigravity 1.5.21')).toBeUndefined()
    expect(antigravityVersionOf('warning: 9.9.9 is out\n1.0.0')).toBeUndefined()
  })

  it('compares numerically, a prerelease of the first release below it', () => {
    expect(answersPrintCommands('1.5.8')).toBe(true)
    expect(answersPrintCommands('1.5.21')).toBe(true)
    expect(answersPrintCommands('1.10.0')).toBe(true)
    expect(answersPrintCommands('1.5.9-beta')).toBe(true)
    expect(answersPrintCommands('1.5.8-beta')).toBe(false)
    expect(answersPrintCommands('1.5.7')).toBe(false)
    expect(answersPrintCommands('1.1')).toBe(false)
  })
})

describe.skipIf(process.platform === 'win32')('runPrint', () => {
  it('settles when the CLI exits though a child it left keeps its output open', async () => {
    const started = Date.now()
    const run = await runPrint('sh', ['-c', 'sleep 5 & echo hi'], {
      env: process.env,
      timeoutMs: 10_000,
    })
    expect(run.stdout).toBe('hi\n')
    expect(Date.now() - started).toBeLessThan(3_000)
  }, 10_000)

  it('settles by its deadline even when a child holds the pipes after a stop', async () => {
    const started = Date.now()
    await expect(
      runPrint('sh', ['-c', 'sleep 30 & sleep 30'], { env: process.env, timeoutMs: 300 }),
    ).rejects.toThrow('did not answer')
    expect(Date.now() - started).toBeLessThan(3_500)
  }, 10_000)

  it('stops on the sign-in prompt with a child running, killing the group', async () => {
    const started = Date.now()
    await expect(
      runPrint(
        'sh',
        ['-c', 'sleep 30 & echo "Authentication required. Please visit" >&2; sleep 30'],
        { env: process.env, timeoutMs: 5_000 },
      ),
    ).rejects.toBeInstanceOf(AntigravitySignInError)
    expect(Date.now() - started).toBeLessThan(3_000)
  }, 10_000)

  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agy-print-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  /** A stand-in CLI: a shell script that behaves as told. */
  const script = (body: string) => {
    const file = join(dir, 'agy')
    writeFileSync(file, `#!/bin/sh\n${body}\n`)
    chmodSync(file, 0o755)
    return file
  }
  const options = { env: { PATH: process.env.PATH }, timeoutMs: 10_000 }

  it('resolves with what a failing run printed', async () => {
    const file = script(`echo '${envelope({ status: 'ERROR', error: 'nope' })}'; exit 2`)
    const run = await runPrint(file, [...ANTIGRAVITY_USAGE_ARGS], options)
    expect(run.exitCode).toBe(2)
    expect(run.stdout).toContain('"nope"')
  })

  it('stops at once when the CLI asks for a sign-in, instead of waiting 60 s', async () => {
    const file = script(
      "echo 'Authentication required. Please visit the URL to log in:' >&2\n" +
        "echo '  https://accounts.google.com/o/oauth2/auth?x=1' >&2\nsleep 60",
    )
    const started = Date.now()
    await expect(runPrint(file, [], options)).rejects.toBeInstanceOf(AntigravitySignInError)
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('kills the whole process group at its deadline', async () => {
    const marker = join(dir, 'child-alive')
    // The CLI's own children (its language server) die with it.
    const file = script(`(sleep 3; touch '${marker}') &\nsleep 60`)
    await expect(runPrint(file, [], { ...options, timeoutMs: 300 })).rejects.toThrow(
      'did not answer',
    )
    await new Promise((resolve) => setTimeout(resolve, 3_500))
    const { existsSync } = await import('node:fs')
    expect(existsSync(marker)).toBe(false)
  }, 10_000)

  it('stops when the signal aborts', async () => {
    const file = script('sleep 60')
    const controller = new AbortController()
    const running = runPrint(file, [], { ...options, signal: controller.signal })
    setTimeout(() => controller.abort(), 100)
    await expect(running).rejects.toThrow('stopped')
  })
})
