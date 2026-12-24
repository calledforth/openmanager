// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createMockEnvironmentClient } from '@openmanager/environment-client'
import type { PullRequestSummary, Subagent } from '@openmanager/protocol'
import {
  ChatColumn,
  ChatColumnLine,
  orderedPullRequests,
  type ChatColumnContent,
} from '../src/components/chat/ChatColumn'
import { columnPlace } from '../src/components/chat/PaneColumn'
import { EnvironmentClientProvider } from '../src/providers/environment-client'
import { PullRequestNavigationContext } from '../src/lib/pull-requests/navigation'
import { ThemeProvider } from '../src/providers/theme-provider'
import {
  buildLineage,
  lineageCounts,
  type LineageSession,
} from '../src/components/chat/subagent-lineage'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
})) as unknown as typeof window.matchMedia

const record = (patch: Partial<Subagent> & Pick<Subagent, 'subagentId'>): Subagent => ({
  parentSessionId: 'root',
  turnId: 't1',
  depth: 1,
  origin: 'native',
  providerId: 'claude',
  title: patch.subagentId,
  status: 'running',
  background: true,
  promptable: false,
  stoppable: false,
  stats: {},
  startedAt: '2026-11-18T10:00:00.000Z',
  updatedAt: '2026-11-18T10:00:00.000Z',
  ...patch,
})

const session = (sessionId: string, patch: Partial<LineageSession> = {}): LineageSession => ({
  sessionId,
  title: sessionId,
  status: 'idle',
  providerId: 'claude',
  threadIds: [`${sessionId}-thread`],
  ...patch,
})

const pr = (number: number, patch: Partial<PullRequestSummary> = {}): PullRequestSummary => ({
  url: `https://github.com/acme/app/pull/${number}`,
  repository: 'acme/app',
  number,
  linkedAt: '2026-11-18T10:00:00.000Z',
  title: `Change ${number}`,
  state: 'open',
  labels: [],
  checks: null,
  reviewDecision: null,
  additions: null,
  deletions: null,
  updatedAt: null,
  syncedAt: null,
  problem: null,
  ...patch,
})

function lineageOf(records: Subagent[]) {
  return buildLineage('root', { root: session('root') }, (threadId) =>
    threadId === 'root-thread' ? records : undefined,
  )
}

let root: Root | null = null
let host: HTMLElement | null = null
afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = null
})

function mount(node: React.ReactNode) {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const client = createMockEnvironmentClient({})
  act(() =>
    root!.render(
      <ThemeProvider>
        <EnvironmentClientProvider client={client}>{node}</EnvironmentClientProvider>
      </ThemeProvider>,
    ),
  )
  return host
}

const content = (
  records: Subagent[],
  pullRequests: PullRequestSummary[] = [],
): ChatColumnContent => ({
  pullRequests: orderedPullRequests(pullRequests),
  lineage: lineageOf(records),
  sessionId: 'root',
  empty: records.length === 0 && pullRequests.length === 0,
})
const subagentsIn = (view: HTMLElement) =>
  [...view.querySelectorAll('[data-lineage-node]')].map((row) =>
    row.getAttribute('data-lineage-node'),
  )

describe('beside a chat', () => {
  const at = (minute: number) => `2026-11-18T10:0${minute}:00.000Z`

  it('lists who needs you, who works, who failed, then three who finished', () => {
    const view = mount(
      <ChatColumn
        content={content([
          ...[1, 2, 3, 4, 5].map((n) =>
            record({ subagentId: `done${n}`, status: 'completed', startedAt: at(n) }),
          ),
          record({ subagentId: 'bad', status: 'failed', statusReason: 'No browser' }),
          record({ subagentId: 'busy', activity: 'Reading auth.ts' }),
          record({ subagentId: 'ask', status: 'waiting', waitingOn: 'permission' }),
        ])}
      />,
    )
    expect(subagentsIn(view)).toEqual(['ask', 'busy', 'bad', 'done1', 'done2', 'done3'])
    // Why it failed and what it is doing, without opening anything.
    expect(view.textContent).toContain('No browser')
    expect(view.textContent).toContain('Reading auth.ts')
    const more = [...view.querySelectorAll('button')].find(
      (button) => button.textContent === '2 more finished',
    )!
    act(() => more.click())
    expect(subagentsIn(view)).toHaveLength(8)
    expect(more.textContent).toBe('Show fewer')
  })

  it('says who runs each one', () => {
    const view = mount(
      <ChatColumn content={content([record({ subagentId: 'review', providerId: 'codex' })])} />,
    )
    expect(view.querySelector('[data-lineage-node="review"] [title="Codex"]')).not.toBeNull()
  })

  it('opens a pull request as this chat’s', () => {
    const open = vi.fn()
    const view = mount(
      <PullRequestNavigationContext.Provider
        value={{ at: null, open, openList: vi.fn(), openSession: vi.fn() }}
      >
        <ChatColumn
          content={content([], [pr(9, { state: 'merged' }), pr(12, { checks: 'failing' })])}
        />
      </PullRequestNavigationContext.Provider>,
    )
    const rows = [...view.querySelectorAll('section[aria-label="Pull requests"] button')]
    expect(rows.map((row) => row.textContent)).toEqual([
      'Change 12#12Checks failed',
      'Change 9#9Merged',
    ])
    act(() => (rows[1] as HTMLButtonElement).click())
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ number: 9 }), 'root')
    expect(view.querySelector('section[aria-label="Subagents"]')).toBeNull()
  })

  it('becomes one line that opens it where the pane is narrow', () => {
    const view = mount(
      <ChatColumnLine content={content([record({ subagentId: 'busy' })], [pr(12)])} />,
    )
    const line = view.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(line.textContent).toBe('#12 Open1 working')
    expect(subagentsIn(view)).toEqual([])
    act(() => line.click())
    expect(subagentsIn(view)).toEqual(['busy'])
  })

  it('shows nothing for a chat with neither', () => {
    expect(mount(<ChatColumnLine content={content([])} />).textContent).toBe('')
  })

  it('uses the empty gutter first, then makes room, then gives way', () => {
    expect(columnPlace(1400)).toBe('gutter')
    expect(columnPlace(1000)).toBe('beside')
    expect(columnPlace(800)).toBe('none')
  })
})

describe('lineageCounts', () => {
  it('says how many run and wait while any is live, and how they ended after', () => {
    expect(
      lineageCounts(
        lineageOf([
          record({ subagentId: 'a' }),
          record({ subagentId: 'b', status: 'waiting' }),
          record({ subagentId: 'c', status: 'completed' }),
          record({ subagentId: 'd', status: 'completed' }),
          record({ subagentId: 'e', status: 'cancelled' }),
        ]),
      ),
    ).toBe('1 running · 1 waiting')
    expect(
      lineageCounts(
        lineageOf([
          record({ subagentId: 'c', status: 'completed' }),
          record({ subagentId: 'd', status: 'completed' }),
          record({ subagentId: 'e', status: 'failed' }),
        ]),
      ),
    ).toBe('2 done · 1 failed')
    expect(lineageCounts(lineageOf([]))).toBe('')
  })
})
