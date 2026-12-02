import type { Meta, StoryObj } from '@storybook/react-vite'
import type { ProviderLimitWindow } from '@openmanager/protocol'
import {
  ProviderLimitsCard,
  UsageRing,
  type ProviderLimitsEntry,
} from '../../components/usage/UsageLimits'
import { ThemeProvider } from '../../providers/theme-provider'

const NOW = Date.parse('2026-11-03T10:00:00.000Z')

const window = (patch: Partial<ProviderLimitWindow>): ProviderLimitWindow => ({
  id: 'five_hour',
  label: '5-hour limit',
  group: 'session',
  usedPercent: 37,
  resetsAt: '2026-11-03T12:14:00.000Z',
  status: null,
  ...patch,
})

const WINDOWS = [
  window({}),
  window({ id: 'seven_day', label: 'Weekly limit', group: 'weekly', usedPercent: 81 }),
  window({ id: 'model', label: 'Weekly, top model', group: 'weekly', usedPercent: 96 }),
  window({ id: 'fresh', label: 'Monthly', group: 'weekly', usedPercent: 0, resetsAt: null }),
]

const ENTRY: ProviderLimitsEntry = {
  providerId: 'claude',
  displayName: 'Claude Code',
  limits: {
    supported: true,
    refreshing: false,
    lastRefresh: { outcome: 'ok', at: '2026-11-03T09:56:00.000Z' },
    reading: {
      windows: WINDOWS,
      extraUsage: { enabled: true, usedPercent: 12 },
      plan: 'Max',
      at: '2026-11-03T09:56:00.000Z',
    },
  } as ProviderLimitsEntry['limits'],
}

const meta = {
  title: 'App/Usage',
  parameters: { layout: 'centered' },
} satisfies Meta

export default meta
type Story = StoryObj

/**
 * Plan limits as fuel gauges: each window starts full and empties from the
 * right as it is used, amber once a quarter is left and red at a tenth. The
 * sidebar's hover card on the left, the Usage page's card on the right, and
 * the sidebar ring at each level.
 */
export const Limits: Story = {
  render: () => (
    <ThemeProvider>
      <div className="flex items-start gap-8 bg-background p-8 text-foreground">
        <div className="w-[272px] rounded-float bg-float p-3 shadow-float">
          <ProviderLimitsCard entry={ENTRY} now={NOW} onRefresh={() => undefined} />
        </div>
        <div className="w-[36rem] rounded-2xl bg-hover/70 px-5 py-4">
          <ProviderLimitsCard
            entry={ENTRY}
            now={NOW}
            size="comfortable"
            onRefresh={() => undefined}
          />
        </div>
        <div className="flex gap-3">
          {WINDOWS.map((item) => (
            <UsageRing key={item.id} window={item} />
          ))}
        </div>
      </div>
    </ThemeProvider>
  ),
}
