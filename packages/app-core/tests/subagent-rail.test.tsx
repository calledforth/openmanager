// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { PullRequestSummary, Subagent } from '@openmanager/protocol'
import {
  SubagentRail,
  lineageBranches,
  orderPullRequests,
} from '../src/components/chat/SubagentDock'
import { ThemeProvider } from '../src/providers/theme-provider'
import {
  buildLineage,
  lineageCounts,
  lineageActive,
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
  act(() => root!.render(<ThemeProvider>{node}</ThemeProvider>))
  return host
}

describe('the chat pane right column', () => {
  const records = [
    record({ subagentId: 'explore', title: 'Explore', status: 'completed' }),
    record({
      subagentId: 'review',
      title: 'Review',
      providerId: 'codex',
      startedAt: '2026-11-18T10:01:00.000Z',
    }),
    record({
      subagentId: 'shot',
      title: 'Screenshot',
      status: 'failed',
      statusReason: 'No browser',
      startedAt: '2026-11-18T10:02:00.000Z',
    }),
  ]

  it('keeps every subagent, finished ones too, in the order they started', () => {
    const view = mount(<SubagentRail lineage={lineageOf(records)} defaultOpen defaultExpanded />)
    const titles = [...view.querySelectorAll('[data-lineage-node]')].map((row) =>
      row.getAttribute('data-lineage-node'),
    )
    expect(titles).toEqual(['explore', 'review', 'shot'])
    expect(view.querySelector('section[aria-label="Subagents"] div')?.textContent).toBe(
      'Lineage1 running',
    )
    // No folding of finished ones.
    expect(view.textContent).not.toMatch(/Hide done|\d done$/)
    expect(view.querySelector('[aria-label="Done"]')).not.toBeNull()
    expect(view.querySelector('[aria-label="Failed"]')).not.toBeNull()
    expect(view.querySelector('[aria-label="Subagent working"]')).not.toBeNull()
    // A finished one keeps to one line; its reason is on hover.
    expect(view.textContent).not.toContain('No browser')
  })

  it('lists the pull requests above, merged ones included, and opens one on click', () => {
    const onOpen = vi.fn()
    const view = mount(
      <SubagentRail
        lineage={lineageOf([])}
        pullRequests={[pr(12, { checks: 'failing' }), pr(9, { state: 'merged' })]}
        onOpenPullRequest={onOpen}
        defaultOpen
      />,
    )
    const rows = [...view.querySelectorAll('section[aria-label="Pull requests"] button')]
    expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual([
      'Pull request #12, open, checks failing: Change 12',
      'Pull request #9, merged: Change 9',
    ])
    act(() => (rows[1] as HTMLButtonElement).click())
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ number: 9 }))
    expect(view.querySelector('section[aria-label="Subagents"]')).toBeNull()
  })

  it('folds to one row that counts what it holds, and keeps the choice', () => {
    localStorage.clear()
    // A pane wide enough for the opened card to clear the conversation.
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(2000)
    const view = mount(<SubagentRail lineage={lineageOf(records)} pullRequests={[pr(12)]} />)
    width.mockRestore()
    const toggle = view.querySelector('aside > button') as HTMLButtonElement
    // Opened to begin with, where the card fits beside the conversation.
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    act(() => toggle.click())
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.getAttribute('aria-label')).toBe('1 pull request, 3 subagents (1 running). Open')
    expect(toggle.hasAttribute('aria-controls')).toBe(false)
    expect(localStorage.getItem('openmanager:chat-rail-open')).toBe('0')
    // A choice for the wide pane says nothing about a narrow one.
    expect(localStorage.getItem('openmanager:chat-rail-open-narrow')).toBeNull()
  })

  it('starts as a short list: two pull requests and every subagent still at work', () => {
    localStorage.clear()
    const view = mount(
      <SubagentRail
        lineage={lineageOf(records)}
        pullRequests={[pr(9, { state: 'merged' }), pr(10), pr(12, { checks: 'failing' })]}
        defaultOpen
      />,
    )
    const prs = () =>
      [...view.querySelectorAll('[data-rail-list="prs"] > *')].map((row) =>
        row.getAttribute('aria-label')?.replace(/:.*/, ''),
      )
    expect(prs()).toEqual(['Pull request #12, open, checks failing', 'Pull request #10, open'])
    const agents = () =>
      [...view.querySelectorAll('[data-lineage-node]')].map((row) =>
        row.getAttribute('data-lineage-node'),
      )
    // The running one; the done and the failed one wait behind "more".
    expect(agents()).toEqual(['review'])
    const [morePrs, moreAgents] = [
      ...view.querySelectorAll('section button[aria-expanded]'),
    ] as HTMLButtonElement[]
    expect(morePrs!.textContent).toBe('1 more')
    expect(moreAgents!.textContent).toBe('2 finished · lineage')
    act(() => morePrs!.click())
    expect(prs()).toHaveLength(3)
    act(() => moreAgents!.click())
    // The whole lineage, in the order they started, under the chat.
    expect(agents()).toEqual(['explore', 'review', 'shot'])
    expect(view.querySelector('[role="tree"]')?.firstElementChild?.textContent).toBe('This chat')
    expect(moreAgents!.textContent).toBe('Show less')
  })

  it('takes no room from the conversation', () => {
    const view = mount(<SubagentRail lineage={lineageOf(records)} defaultOpen />)
    expect(view.style.getPropertyValue('--chat-rail-room')).toBe('')
    expect(view.querySelector('aside')?.className).toContain('absolute')
  })

  it('heads the lineage with the chat', () => {
    const view = mount(
      <SubagentRail
        lineage={lineageOf(records)}
        rootTitle="Ship billing"
        defaultOpen
        defaultExpanded
      />,
    )
    expect(view.querySelector('[role="tree"]')?.firstElementChild?.textContent).toBe('Ship billing')
  })

  it('shows nothing for a chat with no pull requests and no subagents', () => {
    const view = mount(<SubagentRail lineage={lineageOf([])} />)
    expect(view.querySelector('aside')).toBeNull()
  })
})

describe('what shows first', () => {
  it('shows every subagent still at work, however many, and none that finished', () => {
    const lineage = lineageOf([
      record({ subagentId: 'done', status: 'completed' }),
      record({ subagentId: 'a', startedAt: '2026-11-18T10:01:00.000Z' }),
      record({ subagentId: 'b', startedAt: '2026-11-18T10:02:00.000Z' }),
      record({ subagentId: 'ask', status: 'waiting', startedAt: '2026-11-18T10:03:00.000Z' }),
      record({ subagentId: 'c', startedAt: '2026-11-18T10:04:00.000Z' }),
      record({ subagentId: 'd', startedAt: '2026-11-18T10:05:00.000Z' }),
      record({ subagentId: 'bad', status: 'failed' }),
    ])
    expect(lineageActive(lineage).map((node) => node.key)).toEqual(['a', 'b', 'ask', 'c', 'd'])
    const view = mount(<SubagentRail lineage={lineage} defaultOpen defaultExpanded={false} />)
    expect(view.querySelectorAll('[data-lineage-node]')).toHaveLength(5)
  })

  it('puts a failing open pull request first, then open, draft, merged and closed', () => {
    const ordered = orderPullRequests([
      pr(1, { state: 'closed' }),
      pr(2, { state: 'merged' }),
      pr(3, { state: 'draft' }),
      pr(4, { linkedAt: '2026-11-18T10:00:00.000Z' }),
      pr(5, { linkedAt: '2026-11-19T10:00:00.000Z' }),
      pr(6, { checks: 'failing' }),
    ])
    expect(ordered.map((item) => item.number)).toEqual([6, 5, 4, 3, 2, 1])
  })
})

describe('lineageBranches', () => {
  it('reads each row’s branches off the order and depth of the rows', () => {
    const lineage = buildLineage(
      'root',
      {
        root: session('root'),
        a: session('a', { parentSessionId: 'root', subagent: { subagentId: 'a' } as never }),
        b: session('b', {
          parentSessionId: 'a',
          status: 'running',
          subagent: { subagentId: 'b' } as never,
        }),
        c: session('c', { parentSessionId: 'root', subagent: { subagentId: 'c' } as never }),
      },
      () => undefined,
    )
    const branches = lineageBranches(lineage.all)
    expect(lineage.all.map((node) => node.key)).toEqual(['a', 'b', 'c'])
    // a: a sibling follows, a live child hangs under it.
    expect(branches[0]).toMatchObject({ more: true, lit: true, parent: true, parentLit: true })
    // b: the last under a, live, with the chat’s trunk running past it to c.
    expect(branches[1]).toMatchObject({ more: false, lit: true, parent: false })
    expect(branches[1]!.through).toEqual([{ level: 1, lit: false }])
    // c: the last of the chat’s own, settled.
    expect(branches[2]).toMatchObject({ more: false, lit: false, moreLit: false, parent: false })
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
