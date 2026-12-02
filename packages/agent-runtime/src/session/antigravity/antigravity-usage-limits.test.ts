import { describe, expect, it } from 'vitest'
import {
  ANTIGRAVITY_QUOTA_WINDOW,
  antigravityQuotaFailure,
  antigravityQuotaObservation,
  antigravityTier,
  antigravityUsageReading,
  antigravityUsageResult,
  durationMs,
  parseAntigravityPrintOutput,
  windowGroup,
} from './antigravity-usage-limits.js'

const NOW = Date.parse('2026-12-02T10:00:00Z')

/** What `agy -p "/usage" --output-format json` printed on a profile that is
 * not signed in, CLI 1.5.21, 2026-12-02 (after its 60 s wait for a code). */
const UNAUTHENTICATED_OUTPUT =
  '{"conversation_id":"","status":"ERROR","response":"","error":"authentication failed or timed out","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"finished_reason":"error"}\n'

/** A signed-in `/usage` answer in the shape the 1.5.21 binary's types give
 * it (`command: { name, data }`, data `{ groups: [{ name, buckets }] }`).
 * The values are made up: no signed-in run was possible. */
const USAGE_DATA = {
  description: 'Quota refreshes on a rolling window.',
  groups: [
    {
      name: 'Gemini Pro',
      buckets: [
        {
          id: 'gemini-pro-5h',
          name: '5-hour',
          window: '5h0m0s',
          remaining_fraction: 0.625,
          reset_time: '2026-12-02T15:00:00Z',
        },
        {
          id: 'gemini-pro-weekly',
          name: 'Weekly',
          window: 'weekly',
          remaining_fraction: 0,
          reset_time: '2026-12-07T00:00:00Z',
        },
      ],
    },
    {
      name: 'Gemini Flash',
      buckets: [
        { id: 'gemini-flash-5h', name: '5-hour', window: '5h', remaining_fraction: 1 },
        { id: 'claude', name: 'Claude', disabled: true, remaining_fraction: 1 },
      ],
    },
  ],
}

const envelope = (command: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    response: '',
    duration_seconds: 0.4,
    num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
    command,
    ...extra,
  })

describe('antigravityTier', () => {
  const tier = {
    name: 'Google AI Pro',
    id: 'g1-pro-tier',
    upgradeUri: 'https://one.google.com/upgrade',
  }

  it('reads _meta.antigravity.tier from a response, its _meta, or the tier itself', () => {
    expect(antigravityTier({ sessionId: 's', _meta: { antigravity: { tier } } })).toEqual(tier)
    expect(antigravityTier({ antigravity: { tier } })).toEqual(tier)
    expect(antigravityTier(tier)).toEqual(tier)
  })

  it('ignores the initialize capability flag and empty tiers', () => {
    expect(antigravityTier({ _meta: { antigravity: { tier: true } } })).toBeUndefined()
    expect(antigravityTier({ _meta: { antigravity: { tier: { name: ' ', id: '' } } } })).toBe(
      undefined,
    )
    expect(antigravityTier({ sessionId: 's' })).toBeUndefined()
    expect(antigravityTier(null)).toBeUndefined()
    expect(antigravityTier('Google AI Pro')).toBeUndefined()
  })

  it('keeps only an https upgrade link and bounded text', () => {
    expect(
      antigravityTier({
        _meta: {
          antigravity: {
            tier: { name: `Pro\u0000${'x'.repeat(200)}`, upgradeUri: 'javascript:alert(1)' },
          },
        },
      }),
    ).toEqual({ name: `Pro ${'x'.repeat(60)}` })
  })
})

describe('parseAntigravityPrintOutput', () => {
  it('reads the envelope the CLI printed when it could not sign in', () => {
    expect(parseAntigravityPrintOutput(UNAUTHENTICATED_OUTPUT)).toEqual({
      status: 'ERROR',
      error: 'authentication failed or timed out',
      turnRan: false,
    })
  })

  it('takes the command data, inline or quoted, and skips log lines around it', () => {
    const inline = parseAntigravityPrintOutput(
      `starting...\n${envelope({ name: 'usage', data: USAGE_DATA })}\n`,
    )
    expect(inline?.command).toEqual({ name: 'usage', data: USAGE_DATA })
    const quoted = parseAntigravityPrintOutput(
      envelope({ name: 'usage', data: JSON.stringify(USAGE_DATA) }),
    )
    expect(quoted?.command?.data).toEqual(USAGE_DATA)
  })

  it('marks output from a turn, and refuses what is not an envelope', () => {
    expect(
      parseAntigravityPrintOutput(
        envelope(undefined, { conversation_id: 'c-1', num_turns: 1, response: 'Your usage…' }),
      )?.turnRan,
    ).toBe(true)
    expect(parseAntigravityPrintOutput('')).toBeUndefined()
    expect(parseAntigravityPrintOutput('Usage of antigravity:\n  --add-dir')).toBeUndefined()
    expect(parseAntigravityPrintOutput('[1,2,3]')).toBeUndefined()
    expect(parseAntigravityPrintOutput('{"status":')).toBeUndefined()
  })
})

describe('antigravityUsageReading', () => {
  it('maps every enabled bucket, named by its group when there are several', () => {
    expect(antigravityUsageReading(USAGE_DATA, NOW)).toEqual({
      windows: [
        {
          id: 'bucket:gemini-pro-5h',
          label: 'Gemini Pro · 5-hour',
          group: 'session',
          usedPercent: 37.5,
          resetsAt: '2026-12-02T15:00:00.000Z',
          status: null,
        },
        {
          id: 'bucket:gemini-pro-weekly',
          label: 'Gemini Pro · Weekly',
          group: 'weekly',
          usedPercent: 100,
          resetsAt: '2026-12-07T00:00:00.000Z',
          status: 'limited',
        },
        {
          id: 'bucket:gemini-flash-5h',
          label: 'Gemini Flash · 5-hour',
          group: 'session',
          usedPercent: 0,
          resetsAt: null,
          status: null,
        },
      ],
      extraUsage: null,
    })
  })

  it('names a lone group by its buckets alone, and keeps ids unique', () => {
    const reading = antigravityUsageReading(
      {
        groups: [
          {
            name: 'Plan',
            buckets: [
              { name: 'Agent requests', remaining_amount: 0 },
              { name: 'Agent requests', remaining_amount: '7' },
              { id: 'x'.repeat(300), name: 'Long', remaining_fraction: 0.5 },
            ],
          },
        ],
      },
      NOW,
    )
    expect(
      reading?.windows.map(({ id, label, usedPercent, status }) => ({
        id,
        label,
        usedPercent,
        status,
      })),
    ).toEqual([
      {
        id: 'bucket:plan-agent-requests',
        label: 'Agent requests',
        usedPercent: 100,
        status: 'limited',
      },
      // Some left by amount (an int64, here a string), no fraction: no percent.
      {
        id: 'bucket:plan-agent-requests:2',
        label: 'Agent requests',
        usedPercent: null,
        status: null,
      },
      { id: `bucket:${'x'.repeat(96)}`, label: 'Long', usedPercent: 50, status: null },
    ])
  })

  it('takes a bucket with nothing left said as used up: the CLI omits zeros', () => {
    const reading = antigravityUsageReading(
      { groups: [{ name: 'G', buckets: [{ id: 'empty', name: 'Weekly', window: 'weekly' }] }] },
      NOW,
    )
    expect(reading?.windows[0]).toMatchObject({ usedPercent: 100, status: 'limited' })
  })

  it('drops a bucket field that does not fit instead of guessing', () => {
    const reading = antigravityUsageReading(
      {
        groups: [
          {
            buckets: [
              null,
              'bucket',
              {},
              { name: 'Odd', remaining_fraction: 'half', reset_time: 'soon', window: 42 },
              { name: 'Over', remaining_fraction: 1.7 },
              { name: 'Under', remaining_fraction: -0.2 },
            ],
          },
        ],
      },
      NOW,
    )
    expect(
      reading?.windows.map(({ id, usedPercent, resetsAt, status }) => ({
        id,
        usedPercent,
        resetsAt,
        status,
      })),
    ).toEqual([
      { id: 'bucket:odd', usedPercent: 100, resetsAt: null, status: 'limited' },
      { id: 'bucket:over', usedPercent: 0, resetsAt: null, status: null },
      { id: 'bucket:under', usedPercent: 100, resetsAt: null, status: 'limited' },
    ])
  })

  it('keeps only a reset time that is one', () => {
    const reset = (reset_time: string) =>
      antigravityUsageReading(
        { groups: [{ name: 'G', buckets: [{ name: 'B', remaining_fraction: 1, reset_time }] }] },
        NOW,
      )?.windows[0]?.resetsAt
    expect(reset('0001-01-01T00:00:00Z')).toBeNull()
    expect(reset('2025-01-01T00:00:00Z')).toBeNull()
    expect(reset('2099-01-01T00:00:00Z')).toBeNull()
    expect(reset('2026-12-03T00:00:00Z')).toBe('2026-12-03T00:00:00.000Z')
  })

  it('is null for well-formed groups with nothing to show, undefined for another shape', () => {
    expect(antigravityUsageReading({ groups: [] }, NOW)).toBeNull()
    expect(
      antigravityUsageReading(
        { groups: [{ name: 'A', buckets: [{ name: 'B', disabled: true }] }] },
        NOW,
      ),
    ).toBeNull()
    for (const shape of [
      undefined,
      null,
      {},
      { groups: {} },
      { groups: [null] },
      { groups: [{ name: 'A' }] },
    ])
      expect(antigravityUsageReading(shape, NOW)).toBeUndefined()
  })

  it('caps the window count', () => {
    const many = {
      groups: [{ name: 'G', buckets: Array.from({ length: 50 }, (_, n) => ({ name: `b${n}` })) }],
    }
    expect(antigravityUsageReading(many, NOW)?.windows).toHaveLength(32)
  })
})

describe('windowGroup and durationMs', () => {
  it('reads common window spellings', () => {
    expect(windowGroup('5h')).toBe('session')
    expect(windowGroup('5h0m0s')).toBe('session')
    expect(windowGroup('Hourly')).toBe('session')
    expect(windowGroup('168h0m0s')).toBe('weekly')
    expect(windowGroup('7d')).toBe('weekly')
    expect(windowGroup('Weekly')).toBe('weekly')
    expect(windowGroup('24h')).toBe('other')
    expect(windowGroup('daily')).toBe('other')
    expect(windowGroup('30d')).toBe('other')
    expect(windowGroup(undefined)).toBe('other')
  })

  it('accepts only whole durations', () => {
    expect(durationMs('4m42s')).toBe(282_000)
    expect(durationMs('1.5h')).toBe(5_400_000)
    expect(durationMs('4m42sx')).toBeUndefined()
    expect(durationMs('')).toBeUndefined()
    expect(durationMs('soon')).toBeUndefined()
  })
})

describe('antigravityUsageResult', () => {
  const usage = parseAntigravityPrintOutput(envelope({ name: 'usage', data: USAGE_DATA }))

  it('is the reading, with the plan the wire named', () => {
    const result = antigravityUsageResult({ usage, plan: 'Google AI Pro', nowMs: NOW })
    expect(result?.outcome).toBe('ok')
    if (result?.outcome !== 'ok') return
    expect(result.reading.windows).toHaveLength(3)
    expect(result.reading.plan).toBe('Google AI Pro')
  })

  it('is a failed read, never "no plan limits", for data of another shape', () => {
    expect(
      antigravityUsageResult({
        usage: parseAntigravityPrintOutput(envelope({ name: 'usage', data: { quota: [] } })),
      }),
    ).toBeUndefined()
  })

  it('is unavailable for an account without plan limits', () => {
    expect(
      antigravityUsageResult({
        usage: parseAntigravityPrintOutput(envelope({ name: 'usage', data: { groups: [] } })),
      }),
    ).toEqual({ outcome: 'unavailable' })
    expect(
      antigravityUsageResult({
        usage: parseAntigravityPrintOutput(
          JSON.stringify({
            status: 'ERROR',
            error: '/usage is not available with a GEMINI_API_KEY; see the key usage in AI Studio.',
            num_turns: 0,
          }),
        ),
      }),
    ).toEqual({ outcome: 'unavailable' })
  })

  it('is no reading when the read did not work', () => {
    expect(
      antigravityUsageResult({ usage: parseAntigravityPrintOutput(UNAUTHENTICATED_OUTPUT) }),
    ).toBe(undefined)
    expect(antigravityUsageResult({ usage: undefined })).toBeUndefined()
    // The CLI answered another command, or ran a turn: never numbers.
    expect(
      antigravityUsageResult({
        usage: parseAntigravityPrintOutput(envelope({ name: 'model', data: USAGE_DATA })),
      }),
    ).toBeUndefined()
    expect(
      antigravityUsageResult({
        usage: parseAntigravityPrintOutput(
          envelope({ name: 'usage', data: USAGE_DATA }, { num_turns: 1 }),
        ),
      }),
    ).toBeUndefined()
  })
})

// Error-step texts trimmed from T3 Code's fixtures (Antigravity 1.4.5 and 1.5).
const QUOTA_ERROR =
  'Agent execution terminated due to error.\u0012agent executor error: Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s] map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:soon] reason:QUOTA_EXHAUSTED]]'
const STAMPED_QUOTA_ERROR =
  'Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:2026-11-09T01:05:00Z] reason:QUOTA_EXHAUSTED]]'
const RATE_LIMIT_ERROR =
  'Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:RATE_LIMIT_EXCEEDED] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s]]'
const STATUS_QUOTA_ERROR =
  '\u0012nRESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4m42s.'
const INVALID_ARGUMENT_ERROR =
  'Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []'

describe('antigravityQuotaFailure', () => {
  const now = Date.parse('2026-12-02T10:00:00Z')

  it('reads a quota error, preferring its reset delay over a retry delay', () => {
    expect(antigravityQuotaFailure(QUOTA_ERROR, now)).toEqual({
      kind: 'quota',
      code: 'QUOTA_EXHAUSTED',
      resetsAt: '2026-12-02T11:00:00.000Z',
    })
    const stampedAt = Date.parse('2026-11-09T00:00:00Z')
    expect(antigravityQuotaFailure(STAMPED_QUOTA_ERROR, stampedAt)?.resetsAt).toBe(
      '2026-11-09T01:05:00.000Z',
    )
    // A stamp already gone by is no reset; the delay is used instead.
    expect(antigravityQuotaFailure(STAMPED_QUOTA_ERROR, now)?.resetsAt).toBe(
      '2026-12-02T11:00:00.000Z',
    )
    // An absolute reset needs no clock; a relative one does.
    expect(antigravityQuotaFailure(STAMPED_QUOTA_ERROR)?.resetsAt).toBe('2026-11-09T01:05:00.000Z')
    expect(antigravityQuotaFailure(QUOTA_ERROR)?.resetsAt).toBeUndefined()
  })

  it("reads 1.5's status line and its relative reset", () => {
    expect(antigravityQuotaFailure(STATUS_QUOTA_ERROR, now)).toEqual({
      kind: 'quota',
      code: 'RESOURCE_EXHAUSTED',
      resetsAt: '2026-12-02T10:04:42.000Z',
    })
  })

  it('tells a short rate limit from the plan quota', () => {
    expect(antigravityQuotaFailure(RATE_LIMIT_ERROR, now)).toEqual({
      kind: 'rate_limit',
      code: 'RESOURCE_EXHAUSTED',
      resetsAt: '2026-12-02T10:00:42.000Z',
    })
  })

  it('ignores other errors, absurd resets and oversized input', () => {
    expect(antigravityQuotaFailure(INVALID_ARGUMENT_ERROR, now)).toBeUndefined()
    expect(antigravityQuotaFailure('', now)).toBeUndefined()
    expect(
      antigravityQuotaFailure('QUOTA_EXHAUSTED quotaResetDelay:99999999h ', now)?.resetsAt,
    ).toBeUndefined()
    // Only the head is read: a match past it does not count.
    expect(antigravityQuotaFailure(`${'.'.repeat(20_000)}QUOTA_EXHAUSTED`, now)).toBeUndefined()
    // Pathological input stays fast (the patterns are linear).
    const started = performance.now()
    antigravityQuotaFailure(`Resets in ${'1'.repeat(10_000)}h${'1m'.repeat(5_000)}`, now)
    antigravityQuotaFailure(`(code 429)${'A_'.repeat(8_000)}`, now)
    expect(performance.now() - started).toBeLessThan(500)
  })
})

describe('antigravityQuotaObservation', () => {
  const now = Date.parse('2026-12-02T10:00:00Z')

  it('files a used-up quota as limited, with its reset', () => {
    expect(
      antigravityQuotaObservation({ stopReason: 'end_turn', errorText: QUOTA_ERROR, nowMs: now }),
    ).toEqual({
      ...ANTIGRAVITY_QUOTA_WINDOW,
      status: 'limited',
      usedPercentAtLeast: 100,
      resetsAt: '2026-12-02T11:00:00.000Z',
    })
  })

  it('takes a refusal stop reason alone, and a window the caller names', () => {
    const window = {
      windowId: 'bucket:gemini-pro-5h',
      label: 'Gemini Pro · 5-hour',
      group: 'session' as const,
    }
    expect(antigravityQuotaObservation({ stopReason: 'refusal', window })).toEqual({
      ...window,
      status: 'limited',
      usedPercentAtLeast: 100,
    })
  })

  it('says nothing for a rate limit, another error, or a clean turn', () => {
    expect(
      antigravityQuotaObservation({
        stopReason: 'end_turn',
        errorText: RATE_LIMIT_ERROR,
        nowMs: now,
      }),
    ).toBe(undefined)
    expect(
      antigravityQuotaObservation({ stopReason: 'end_turn', errorText: INVALID_ARGUMENT_ERROR }),
    ).toBe(undefined)
    expect(antigravityQuotaObservation({ stopReason: 'end_turn' })).toBeUndefined()
  })
})

describe('quota errors found in review', () => {
  const now = Date.parse('2026-12-02T12:00:00Z')

  it('reads "exhausted your capacity ... will reset after" as the quota, with its reset', () => {
    expect(
      antigravityQuotaFailure(
        'RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model. Your quota will reset after 2h3m.',
        now,
      ),
    ).toEqual({ kind: 'quota', code: 'RESOURCE_EXHAUSTED', resetsAt: '2026-12-02T14:03:00.000Z' })
  })

  it('takes any 429 that ended a turn as the quota, unless Google says rate limit', () => {
    expect(
      antigravityQuotaFailure(
        'Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED',
        now,
      )?.kind,
    ).toBe('quota')
  })

  it('reads a reset time with no zone as UTC', () => {
    expect(
      antigravityQuotaFailure(
        'RESOURCE_EXHAUSTED quotaResetTimeStamp:2026-12-02T15:00:00 reason:QUOTA_EXHAUSTED]',
        now,
      )?.resetsAt,
    ).toBe('2026-12-02T15:00:00.000Z')
    expect(
      antigravityUsageReading(
        { groups: [{ name: 'G', buckets: [{ name: 'B', reset_time: '2026-12-02T15:00:00' }] }] },
        now,
      )?.windows[0]?.resetsAt,
    ).toBe('2026-12-02T15:00:00.000Z')
  })

  it('ignores what the stack trace after the error says', () => {
    expect(
      antigravityQuotaFailure(
        'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 4m42s.\n(1) attached stack trace\ngoroutine 1 quotaResetDelay:1h]',
        now,
      )?.resetsAt,
    ).toBe('2026-12-02T12:04:42.000Z')
    expect(
      antigravityQuotaFailure('INVALID_ARGUMENT\n(1) attached stack trace\n QUOTA_EXHAUSTED', now),
    ).toBeUndefined()
  })
})
