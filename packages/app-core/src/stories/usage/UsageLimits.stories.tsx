import type { Meta, StoryObj } from '@storybook/react-vite'
import type { ProviderLimitWindow } from '@openmanager/protocol'
import {
  UsageCard,
  UsagePie,
  UsageSections,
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
  window({
    id: 'seven_day',
    label: 'Weekly · all models',
    group: 'weekly',
    usedPercent: 81,
    resetsAt: '2026-11-06T03:00:00.000Z',
  }),
  window({ id: 'model', label: 'Weekly · Opus', group: 'weekly', usedPercent: 96 }),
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

const CODEX: ProviderLimitsEntry = {
  ...ENTRY,
  providerId: 'codex',
  displayName: 'Codex',
  limits: {
    ...ENTRY.limits,
    reading: {
      windows: [
        window({ usedPercent: 12, resetsAt: '2026-11-03T14:11:00.000Z' }),
        window({ id: 'seven_day', label: 'Weekly', group: 'weekly', usedPercent: null }),
      ],
      extraUsage: null,
      credits: { hasCredits: true, unlimited: false, balance: '120' },
      at: '2026-11-03T09:40:00.000Z',
    },
  },
}

/**
 * What is left of every limit, a bar each, with a notch where the time left
 * until its reset falls: a bar short of its notch runs out early at this
 * pace. The sidebar's hover card, the Usage page, and the sidebar's icon.
 */
export const Limits: Story = {
  render: () => (
    <ThemeProvider>
      <div className="flex items-start gap-8 bg-background p-8 text-foreground">
        <div className="rounded-float bg-float shadow-float">
          <UsageCard entries={[ENTRY, CODEX]} now={NOW} />
        </div>
        <div className="w-[45rem]">
          <UsageSections entries={[ENTRY, CODEX]} now={NOW} onRefresh={() => undefined} />
        </div>
        <div className="flex gap-3">
          {WINDOWS.map((item) => (
            <UsagePie key={item.id} window={item} now={NOW} />
          ))}
        </div>
      </div>
    </ThemeProvider>
  ),
}
