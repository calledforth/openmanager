import { describe, expect, it, vi } from 'vitest'
import type { ExecFile } from '../../providers/opencode-models.js'
import { answersPrintCommands, readAntigravityUsageLimits } from './antigravity-usage-read.js'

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

/** An `ExecFile` that answers per slash command, like `execCli` would:
 * resolving on exit 0, rejecting with `stdout` attached otherwise. */
function fakeCli(answers: Record<string, { stdout: string; exitCode?: number } | Error>) {
  const calls: Array<{
    command: string
    args: readonly string[]
    options: Record<string, unknown>
  }> = []
  const execFile: ExecFile = async (command, args, options) => {
    calls.push({ command, args, options: options as Record<string, unknown> })
    const answer = answers[args[1] ?? '']
    if (!answer) throw new Error(`unexpected ${args.join(' ')}`)
    if (answer instanceof Error) throw answer
    if (answer.exitCode) {
      throw Object.assign(new Error(`Command failed: exit ${answer.exitCode}`), {
        code: answer.exitCode,
        stdout: answer.stdout,
      })
    }
    return { stdout: answer.stdout }
  }
  return { execFile, calls }
}

const base = { command: '/opt/agy/agy', cliVersion: '1.5.21', env: { HOME: '/profiles/a' } }

describe('readAntigravityUsageLimits', () => {
  it('asks print mode for /usage with the caller environment, never a prompt', async () => {
    const { execFile, calls } = fakeCli({
      '/usage': { stdout: envelope({ command: { name: 'usage', data: USAGE } }) },
    })
    const result = await readAntigravityUsageLimits({
      ...base,
      execFile,
      plan: 'Google AI Pro',
      cwd: '/work',
    })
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
    expect(calls[0]!.command).toBe('/opt/agy/agy')
    expect(calls[0]!.args).toEqual(['-p', '/usage', '--output-format', 'json'])
    expect(calls[0]!.options).toMatchObject({
      env: { HOME: '/profiles/a' },
      cwd: '/work',
      timeout: 45_000,
      windowsHide: true,
    })
  })

  it('reads /credits too when asked, and only after /usage worked', async () => {
    const { execFile, calls } = fakeCli({
      '/usage': { stdout: envelope({ command: { name: 'usage', data: USAGE } }) },
      '/credits': {
        stdout: envelope({ command: { name: 'credits', data: { remaining_credits: 7 } } }),
      },
    })
    const result = await readAntigravityUsageLimits({ ...base, execFile, includeCredits: true })
    expect(result.outcome === 'ok' && result.reading.credits).toEqual({
      hasCredits: true,
      unlimited: false,
      balance: '7',
    })
    expect(calls.map((call) => call.args[1])).toEqual(['/usage', '/credits'])

    // A failing credits read leaves the usage reading standing.
    const flaky = fakeCli({
      '/usage': { stdout: envelope({ command: { name: 'usage', data: USAGE } }) },
      '/credits': new Error('spawn EPERM'),
    })
    const partial = await readAntigravityUsageLimits({
      ...base,
      execFile: flaky.execFile,
      includeCredits: true,
    })
    expect(partial.outcome === 'ok' && partial.reading.credits).toBeUndefined()
  })

  it('is unavailable for an API key, which the CLI answers with exit code 2', async () => {
    const { execFile, calls } = fakeCli({
      '/usage': {
        exitCode: 2,
        stdout: envelope({
          status: 'ERROR',
          error: '/usage is not available when you connect with a GEMINI_API_KEY.',
        }),
      },
    })
    expect(await readAntigravityUsageLimits({ ...base, execFile, includeCredits: true })).toEqual({
      outcome: 'unavailable',
    })
    expect(calls).toHaveLength(1)
  })

  it('fails a read that did not work, so the last numbers stay up', async () => {
    const unauthenticated = fakeCli({
      '/usage': {
        exitCode: 1,
        stdout:
          '{"conversation_id":"","status":"ERROR","response":"","error":"authentication failed or timed out","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"finished_reason":"error"}\n',
      },
    })
    await expect(
      readAntigravityUsageLimits({ ...base, execFile: unauthenticated.execFile }),
    ).rejects.toThrow('authentication failed or timed out')

    const timedOut = fakeCli({ '/usage': new Error('/opt/agy/agy did not finish within 45000ms') })
    await expect(
      readAntigravityUsageLimits({ ...base, execFile: timedOut.execFile }),
    ).rejects.toThrow('did not finish')

    const garbage = fakeCli({ '/usage': { stdout: 'Usage of antigravity:\n  --add-dir' } })
    await expect(
      readAntigravityUsageLimits({ ...base, execFile: garbage.execFile }),
    ).rejects.toThrow('printed no usage')

    const prompted = fakeCli({
      '/usage': { stdout: envelope({ conversation_id: 'c1', num_turns: 1, response: 'Sure!' }) },
    })
    await expect(
      readAntigravityUsageLimits({ ...base, execFile: prompted.execFile }),
    ).rejects.toThrow('as a prompt')
  })

  it('does not trust an envelope from a run it stopped', async () => {
    const controller = new AbortController()
    const { execFile } = fakeCli({
      '/usage': {
        exitCode: 1,
        stdout: envelope({ command: { name: 'usage', data: USAGE } }),
      },
    })
    controller.abort()
    await expect(
      readAntigravityUsageLimits({ ...base, execFile, signal: controller.signal }),
    ).rejects.toThrow()
  })

  it('never runs a CLI that would treat /usage as a prompt', async () => {
    const execFile = vi.fn<ExecFile>()
    for (const cliVersion of [undefined, '', 'dev', '1.1.10', '1.0.99', '0.9.0']) {
      expect(await readAntigravityUsageLimits({ ...base, cliVersion, execFile })).toEqual({
        outcome: 'unsupported',
      })
    }
    expect(execFile).not.toHaveBeenCalled()
  })
})

describe('answersPrintCommands', () => {
  it('compares versions numerically', () => {
    expect(answersPrintCommands('1.1.11')).toBe(true)
    expect(answersPrintCommands('1.5.21')).toBe(true)
    expect(answersPrintCommands('v2.0.0-beta')).toBe(true)
    expect(answersPrintCommands('1.10.0')).toBe(true)
    expect(answersPrintCommands('1.1.9')).toBe(false)
    expect(answersPrintCommands('1.1')).toBe(false)
  })
})
