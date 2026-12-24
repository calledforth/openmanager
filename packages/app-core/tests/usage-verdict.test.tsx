import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ProviderLimitWindow } from '@openmanager/protocol'
import { UsageVerdict } from '../src/components/usage/UsageLimits'

const NOW = Date.parse('2026-11-03T10:00:00.000Z')
const HOUR = 3_600_000
const window = (patch: Partial<ProviderLimitWindow> = {}): ProviderLimitWindow => ({
  id: 'five_hour',
  label: '5-hour',
  group: 'session',
  usedPercent: 20,
  resetsAt: new Date(NOW + 2.5 * HOUR).toISOString(),
  status: null,
  ...patch,
})
const verdict = (...windows: ProviderLimitWindow[]) =>
  renderToStaticMarkup(
    <UsageVerdict
      now={NOW}
      entries={[
        {
          providerId: 'claude',
          displayName: 'Claude',
          limits: {
            supported: true,
            refreshing: false,
            lastRefresh: null,
            reading: { windows, extraUsage: null, at: new Date(NOW).toISOString() },
          },
        },
      ]}
    />,
  )

describe('the sentence over the usage bars', () => {
  it('says every limit lasts only when it can tell for every one', () => {
    expect(verdict(window())).toContain('every limit lasts')
    // Nearly gone minutes after its reset: too early to forecast, no reason for calm.
    const fresh = { usedPercent: 95, resetsAt: new Date(NOW + 4.9 * HOUR).toISOString() }
    expect(verdict(window(fresh))).toBe('')
    expect(verdict(window(), window({ id: 'seven_day', group: 'weekly', usedPercent: null }))).toBe(
      '',
    )
  })
})
