import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  CaretDownIcon,
  CheckIcon,
  GitPullRequestIcon,
  MinusIcon,
  TreeStructureIcon,
  XIcon,
} from '@phosphor-icons/react'
import type { ProviderId } from '@agentpack/contract'
import type { PullRequestSummary, Subagent } from '@openmanager/protocol'
import type { EnvironmentState } from '@openmanager/environment-client'
import { cn } from '../../lib/utils'
import {
  useEnvironmentClientOptional,
  useEnvironmentState,
} from '../../providers/environment-client'
import { useViewActions } from '../../providers/view-actions'
import { SessionBusyLoader } from '../sidebar/SessionBusyLoader'
import { ProviderIcon } from '../providers/ProviderIcon'
import { pullRequestKey, stateMeta } from '../pull-requests/pull-request-status'
import {
  requestOpenPullRequest,
  selectRootSessionId,
  useSessionPullRequests,
} from '../../lib/pull-requests/use-pull-requests'
import {
  SubagentStatusGlyph,
  SubagentStopText,
  subagentStatusTextColor,
  useTick,
} from '../parts/SubagentCard'
import { formatElapsed, subagentElapsedMs, type SubagentTone } from '../parts/subagent-card'
import {
  buildLineage,
  lineageCounts,
  lineageHeadline,
  lineageNodeDetail,
  lineagePhaseRows,
  lineageRows,
  lineageActive,
  useLineagePhase,
  type Lineage,
  type LineageNode,
} from './subagent-lineage'

// The phase and headline live with the lineage, shared with the phone.
export {
  ALL_DONE_LINGER_MS,
  lineageHeadline,
  useLineagePhase,
  type LineagePhase,
} from './subagent-lineage'

/**
 * The open chat's subagents, wherever the chat pane has room for them: on a
 * wide pane (64rem and up) a small card floating at its top right that also
 * lists the chat's pull requests and keeps every subagent once it has
 * started, over the gutter so the conversation never moves for it; on a
 * narrower one a strip above the composer, beside the background-tasks strip
 * and built like it, shown while any works. Both draw the same tree: a
 * subagent per row, each hung off the one that started it.
 *
 * A subagent started turns ago, whose card has scrolled away, is the reason
 * this exists: without it nothing on screen said it still ran.
 */

const selectSessions = (state: EnvironmentState) => state.sessions
const selectThreads = (state: EnvironmentState) => state.threads
const selectActive = (state: EnvironmentState) => state.activeSessionId

/** The open session's subagent tree. */
function useSessionLineage() {
  const sessionId = useEnvironmentState(selectActive)
  const sessions = useEnvironmentState(selectSessions)
  const threads = useEnvironmentState(selectThreads)
  const lineage = useMemo(
    () => buildLineage(sessionId, sessions, (threadId) => threads[threadId]?.subagents),
    [sessionId, sessions, threads],
  )
  return { sessionId, lineage }
}

// ─── The list both surfaces draw ────────────────────────────────────────────

/** What a row needs to draw the branches around it. */
interface RowBranches {
  /** Per level above it (1 is the chat's own), whether that trunk runs on past this row. */
  through: Array<{ level: number; lit: boolean }>
  /** Whether a sibling follows, so its own trunk runs on below the elbow. */
  more: boolean
  /** The elbow into it carries live work: it, or something under it, runs. */
  lit: boolean
  /** A later sibling carries live work, so the trunk below stays lit. */
  moreLit: boolean
  /** Rows hang under it. */
  parent: boolean
  /** Something hanging under it is live. */
  parentLit: boolean
}

/**
 * The branches of each row, read off the order and depth of the rows alone.
 * The rows must keep every ancestor of a row they hold, as the whole tree and
 * the strip's live-only list do.
 */
export function lineageBranches(nodes: readonly LineageNode[]): RowBranches[] {
  return nodes.map((node, index) => {
    const later = (depth: number) => {
      let more = false
      let lit = false
      for (let next = index + 1; next < nodes.length; next += 1) {
        const other = nodes[next]!
        if (other.depth < depth) break
        if (other.depth === depth) {
          more = true
          if (other.live) lit = true
        }
      }
      return { more, lit }
    }
    const through: RowBranches['through'] = []
    for (let level = 1; level < node.depth; level += 1) {
      const trunk = later(level)
      if (trunk.more) through.push({ level, lit: trunk.lit })
    }
    const own = later(node.depth)
    const child = nodes[index + 1]
    const parent = child !== undefined && child.depth > node.depth
    const under = parent ? later(node.depth + 1) : { more: false, lit: false }
    return {
      through,
      more: own.more,
      lit: node.live,
      moreLit: own.lit,
      parent,
      parentLit: parent && (child.live || under.lit),
    }
  })
}

/** How far each generation steps in, and where the first one starts. */
const STEP = 14
const EDGE = 6
/** A trunk's ink: faint at rest, iris where it leads to live work. */
const BRANCH = 'color-mix(in srgb, var(--basis-text) 16%, transparent)'
const BRANCH_LIT = 'color-mix(in srgb, var(--basis-status-working) 62%, transparent)'

/**
 * Subagents as a family tree: each hangs off a trunk dropped from the one
 * that started it, the branch lit while it leads to live work. A row is a
 * state mark, the provider, the title and a clock (Stop over it on hover),
 * and under a live one what it is doing or waits on. With `root`, the chat
 * itself heads the tree and its own subagents hang from it.
 */
export function SubagentList({
  rows,
  now,
  compact = false,
  root,
}: {
  rows: ReturnType<typeof lineageRows>
  now: number
  /** The strip's size: 11px titles, as its siblings above the composer. */
  compact?: boolean
  /** The chat the tree grows from, named at its head. */
  root?: string
}) {
  const nodes = rows.map((row) => row.node)
  const branches = lineageBranches(nodes)
  const rooted = root !== undefined
  const anyLive = nodes.some((node) => node.live)
  const half = compact ? 12 : 13
  return (
    <div role="tree" aria-label="Subagents of this chat" className="flex flex-col">
      {rooted ? (
        <div
          role="presentation"
          className="relative flex min-w-0 items-center py-[3px] pr-2"
          style={{ paddingLeft: `${EDGE}px` }}
        >
          <span className="flex h-[18px] w-3 shrink-0 items-center justify-center">
            <span
              className="size-[7px] rounded-full"
              style={{
                background: anyLive ? 'var(--basis-status-working)' : 'var(--basis-text-faint)',
                boxShadow: anyLive
                  ? '0 0 0 3px color-mix(in srgb, var(--basis-status-working) 22%, transparent)'
                  : undefined,
              }}
            />
          </span>
          <span
            className="min-w-0 flex-1 truncate pl-1.5 text-ui-xs leading-[18px] text-[var(--basis-text-muted)]"
            title={root}
          >
            {root}
          </span>
          {nodes.length > 0 ? (
            <span
              aria-hidden
              className="absolute bottom-0 w-px"
              style={{
                left: `${EDGE + 6}px`,
                top: `${half + 7}px`,
                background: anyLive ? BRANCH_LIT : BRANCH,
              }}
            />
          ) : null}
        </div>
      ) : null}
      {nodes.map((node, index) => (
        <SubagentListRow
          key={node.key}
          node={node}
          now={now}
          compact={compact}
          rooted={rooted}
          branches={branches[index]!}
        />
      ))}
    </div>
  )
}

/**
 * A subagent's state as the sidebar draws a session's: the same loader while
 * it works (iris) or waits on you (amber), a tick once done, a cross if it
 * failed, a dash if it was stopped.
 */
function SubagentStateMark({
  tone,
  waitingOn,
}: {
  tone: SubagentTone
  waitingOn?: Subagent['waitingOn']
}) {
  switch (tone) {
    case 'running':
      return <SessionBusyLoader tone="working" label="Subagent working" />
    case 'waiting':
      // As the sidebar draws a session: a question bobs (pink), a permission
      // or a plan knocks (amber).
      return waitingOn === 'question' ? (
        <SessionBusyLoader tone="question" label="Subagent has a question for you" />
      ) : (
        <SessionBusyLoader tone="needs" label="Subagent needs your attention" />
      )
    case 'done':
      return (
        <span role="img" aria-label="Done" className="flex">
          <CheckIcon
            weight="bold"
            aria-hidden
            className="size-[11px]"
            style={{ color: 'var(--basis-status-done)' }}
          />
        </span>
      )
    case 'failed':
      return (
        <span role="img" aria-label="Failed" className="flex">
          <XIcon
            weight="bold"
            aria-hidden
            className="size-[10px]"
            style={{ color: 'var(--basis-status-error)' }}
          />
        </span>
      )
    case 'stopped':
      return (
        <span role="img" aria-label="Stopped" className="flex">
          <MinusIcon
            weight="bold"
            aria-hidden
            className="size-[10px] text-[var(--basis-text-faint)]"
          />
        </span>
      )
  }
}

function SubagentListRow({
  node,
  now,
  compact,
  rooted,
  branches,
}: {
  node: LineageNode
  now: number
  compact: boolean
  rooted: boolean
  branches: RowBranches
}) {
  const { openChildSession } = useViewActions()
  const client = useEnvironmentClientOptional()
  const record = node.subagent
  const self = node.tone === 'running' || node.tone === 'waiting'
  const open =
    node.sessionId && openChildSession
      ? () => void openChildSession(node.sessionId!, node.parentSessionId).catch(() => undefined)
      : undefined
  const stop =
    self && record?.stoppable && client?.supports('stopSubagent')
      ? () =>
          client.commands.stopSubagent({
            sessionId: record.parentSessionId,
            subagentId: record.subagentId,
          })
      : undefined
  const elapsed = record ? subagentElapsedMs(record, now) : undefined
  const status: Pick<Subagent, 'status' | 'waitingOn'> = {
    status: node.status,
    ...(node.waitingOn ? { waitingOn: node.waitingOn } : {}),
  }
  // Only a live one says more than its name: what it is doing or waits on.
  // A failed one's reason is on hover, so the finished keep to one line.
  const detail = lineageNodeDetail(node)
  const line = self ? detail : undefined
  // Level 0 is the chat's own mark; without it the first generation sits at the edge.
  const shift = rooted ? 0 : 1
  const pad = EDGE + (node.depth - shift) * STEP
  /** Where the trunk dropped from a node of `level` runs. */
  const trunkLeft = (level: number) => EDGE + (level - shift) * STEP + 6
  const half = compact ? 12 : 13
  const hung = node.depth - 1 >= shift
  const titleClass = cn(
    'min-w-0 flex-1 truncate text-left',
    compact ? 'text-11-regular leading-4' : 'text-ui-sm leading-[18px]',
    self ? 'text-[var(--basis-text)]' : 'text-[var(--basis-text-muted)]',
  )
  const hover = node.tone === 'failed' && detail ? `${node.title}: ${detail}` : node.title
  return (
    <div
      role="treeitem"
      aria-selected={false}
      aria-level={node.depth}
      data-lineage-node={node.key}
      data-lineage-status={node.status}
      className={cn(
        'group/row relative flex min-w-0 items-start rounded-md py-[3px] pr-2 transition-colors duration-100',
        open && 'hover:bg-[var(--basis-surface-hover)]',
      )}
      style={{ paddingLeft: `${pad}px` }}
    >
      {branches.through
        .filter(({ level }) => level - 1 >= shift)
        .map(({ level, lit }) => (
          <span
            key={level}
            aria-hidden
            className="absolute inset-y-0 w-px"
            style={{ left: `${trunkLeft(level - 1)}px`, background: lit ? BRANCH_LIT : BRANCH }}
          />
        ))}
      {hung ? (
        <>
          {/* The elbow off the parent's trunk into this row's mark. */}
          <span
            aria-hidden
            className="absolute top-0 rounded-bl-[6px] border-b border-l"
            style={{
              left: `${trunkLeft(node.depth - 1)}px`,
              width: `${STEP - 7}px`,
              height: `${half}px`,
              borderColor: branches.lit ? BRANCH_LIT : BRANCH,
            }}
          />
          {branches.more ? (
            <span
              aria-hidden
              className="absolute bottom-0 w-px"
              style={{
                left: `${trunkLeft(node.depth - 1)}px`,
                top: `${half - 6}px`,
                background: branches.moreLit ? BRANCH_LIT : BRANCH,
              }}
            />
          ) : null}
          {/* An unlit elbow off a trunk that leads on to live work: the trunk past it stays lit. */}
          {branches.more && branches.moreLit && !branches.lit ? (
            <span
              aria-hidden
              className="absolute top-0 w-px"
              style={{
                left: `${trunkLeft(node.depth - 1)}px`,
                height: `${half - 6}px`,
                background: BRANCH_LIT,
              }}
            />
          ) : null}
        </>
      ) : null}
      {branches.parent ? (
        <span
          aria-hidden
          className="absolute bottom-0 w-px"
          style={{
            left: `${trunkLeft(node.depth)}px`,
            top: `${half + 8}px`,
            background: branches.parentLit ? BRANCH_LIT : BRANCH,
          }}
        />
      ) : null}
      <span
        className={cn(
          'flex w-3 shrink-0 items-center justify-center',
          compact ? 'h-4' : 'h-[18px]',
        )}
      >
        <SubagentStateMark tone={node.tone} waitingOn={node.waitingOn} />
      </span>
      <span
        className={cn('ml-1.5 flex shrink-0 items-center', compact ? 'h-4' : 'h-[18px]')}
        title={node.providerId === 'agent' ? undefined : node.providerId}
      >
        <ProviderIcon
          providerId={node.providerId as ProviderId}
          className={cn('size-3', self ? 'opacity-90' : 'opacity-60')}
        />
      </span>
      <span className="flex min-w-0 flex-1 flex-col pl-1.5">
        <span
          className={cn(
            // A fixed first line, so the mark, the title and the branch into them share a centre.
            'flex min-w-0 items-center gap-2',
            compact ? 'h-4 text-11-regular' : 'h-[18px] text-ui-sm',
          )}
        >
          {open ? (
            <button
              type="button"
              onClick={open}
              title={hover}
              className={cn(
                titleClass,
                'cursor-pointer outline-none after:absolute after:inset-0 after:rounded-md after:content-[""] focus-visible:underline',
              )}
            >
              {node.title}
            </button>
          ) : (
            <span className={titleClass} title={hover}>
              {node.title}
            </span>
          )}
          <span className="relative flex min-w-[3.5ch] shrink-0 items-center justify-end">
            {elapsed !== undefined ? (
              <span
                className={cn(
                  'text-ui-xs tabular-nums text-[var(--basis-text-faint)] transition-opacity duration-100',
                  stop && 'group-focus-within/row:opacity-0 group-hover/row:opacity-0',
                )}
              >
                {formatElapsed(elapsed)}
              </span>
            ) : null}
            {stop ? (
              <SubagentStopText
                onStop={stop}
                name={node.title}
                className="absolute right-0 opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 focus-visible:opacity-100"
              />
            ) : null}
          </span>
        </span>
        {line ? (
          <span
            className="min-w-0 truncate text-ui-xs leading-[15px]"
            style={{
              color:
                node.tone === 'waiting'
                  ? subagentStatusTextColor(status)
                  : 'var(--basis-text-muted)',
            }}
            title={line}
          >
            {line}
          </span>
        ) : null}
      </span>
    </div>
  )
}

// ─── Wide panes: the rail ───────────────────────────────────────────────────

/** The rail, at the right of a wide chat pane. Hosts place it beside `ChatView`. */
export function SessionSubagentRail() {
  const client = useEnvironmentClientOptional()
  return client ? <EnvironmentSubagentRail /> : null
}

/** Open it in the side panel, or on GitHub where no panel listens. */
function openPullRequest(pr: PullRequestSummary) {
  if (requestOpenPullRequest(pullRequestKey(pr))) return
  window.open(pr.url, '_blank', 'noopener,noreferrer')
}

function EnvironmentSubagentRail() {
  const { sessionId, lineage } = useSessionLineage()
  const rootSessionId = useEnvironmentState(selectRootSessionId)
  const pullRequests = useSessionPullRequests(null, rootSessionId)
  const title = useEnvironmentState((state) =>
    sessionId ? state.sessions[sessionId]?.title : undefined,
  )
  if (!sessionId) return null
  return (
    <SubagentRail
      key={sessionId}
      lineage={lineage}
      rootTitle={title?.trim() || undefined}
      pullRequests={pullRequests}
      onOpenPullRequest={openPullRequest}
    />
  )
}

/** What the user last chose for the card: per-browser conveniences, so they may not be there. */
const RAIL_OPEN_KEY = 'openmanager:chat-rail-open'
/** Kept apart for a pane too narrow for the opened card to clear the conversation: opening it
 * there is a choice for there, and opening it on a wide pane is not. */
const RAIL_OPEN_NARROW_KEY = 'openmanager:chat-rail-open-narrow'
const RAIL_ALL_PRS_KEY = 'openmanager:chat-rail-all-prs'
const RAIL_LINEAGE_KEY = 'openmanager:chat-rail-lineage'

function readChoice(key: string): boolean | undefined {
  try {
    const stored = localStorage.getItem(key)
    return stored === null ? undefined : stored === '1'
  } catch {
    return undefined
  }
}

function writeChoice(key: string, value: boolean) {
  try {
    localStorage.setItem(key, value ? '1' : '0')
  } catch {
    /* the choice just does not outlive the page */
  }
}

/**
 * A choice kept across chats and reloads; `undefined` until the user makes
 * one. Given `initial` (a story, a test) it starts there and is not kept.
 */
function useChoice(key: string, initial?: boolean) {
  const [value, setValue] = useState(() => initial ?? readChoice(key))
  const choose = (next: boolean) => {
    setValue(next)
    if (initial === undefined) writeChoice(key, next)
  }
  return [value, choose] as const
}

/** How many pull requests the card shows before "more". */
const PEEK = 2
/** The pane width from which the opened card (14rem here, 17rem from 84rem of pane) fits in
 * the gutter beside the conversation. */
const ROOMY_FROM_REM = 77

/** Whether the pane is wide enough for the opened card to sit clear of the conversation. */
function useRoomy(paneRef: React.RefObject<HTMLDivElement | null>): boolean {
  const [roomy, setRoomy] = useState(true)
  useLayoutEffect(() => {
    const pane = paneRef.current
    if (!pane || typeof ResizeObserver === 'undefined') return
    const measure = () => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
      setRoomy(pane.clientWidth >= ROOMY_FROM_REM * rem)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(pane)
    return () => observer.disconnect()
  }, [paneRef])
  return roomy
}

/**
 * Pull requests in the order they matter: open ones with failing checks,
 * then open, draft, merged and closed; the newest link first within each.
 */
export function orderPullRequests(
  pullRequests: readonly PullRequestSummary[],
): PullRequestSummary[] {
  const rank = (pr: PullRequestSummary): number => {
    switch (pr.state) {
      case 'open':
        return pr.checks === 'failing' ? 0 : 1
      case 'draft':
        return 2
      case 'merged':
        return 3
      case 'closed':
        return 4
      default:
        return 2
    }
  }
  return [...pullRequests].sort(
    (left, right) => rank(left) - rank(right) || right.linkedAt.localeCompare(left.linkedAt),
  )
}

/** The quiet button under a short list: show the rest, or put it away again. */
function MoreButton({
  expanded,
  onToggle,
  more,
  less = 'Show less',
  controls,
}: {
  expanded: boolean
  onToggle: () => void
  more: string
  less?: string
  controls: string
}) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={onToggle}
      className="mt-0.5 flex h-6 w-full cursor-pointer items-center gap-1 rounded-md pr-2 pl-1.5 text-left text-[var(--basis-text-faint)] outline-none transition-colors duration-100 hover:bg-[var(--basis-surface-hover)] hover:text-[var(--basis-text-muted)] focus-visible:outline-2 focus-visible:outline-ring"
    >
      <CaretDownIcon
        aria-hidden
        className={cn(
          'size-3 shrink-0 transition-transform duration-200',
          expanded && 'rotate-180',
        )}
      />
      <span className="text-ui-xs">{expanded ? less : more}</span>
    </button>
  )
}

/** How many subagents the folded card draws as pips before it counts the rest. */
const MAX_PIPS = 6
const PIP_ORDER: Record<SubagentTone, number> = {
  waiting: 0,
  running: 1,
  failed: 2,
  done: 3,
  stopped: 4,
}

function pipColor(node: LineageNode): string {
  switch (node.tone) {
    case 'running':
      return 'var(--basis-status-working)'
    case 'waiting':
      return node.waitingOn === 'question'
        ? 'var(--basis-status-question)'
        : 'var(--basis-status-needs)'
    case 'done':
      return 'var(--basis-status-done)'
    case 'failed':
      return 'var(--basis-status-error)'
    case 'stopped':
      return 'var(--basis-text-faint)'
  }
}

/** Every subagent as one dot, the ones that need you or run first. */
function LineagePips({ lineage }: { lineage: Lineage }) {
  const ordered = [...lineage.all].sort(
    (left, right) => PIP_ORDER[left.tone] - PIP_ORDER[right.tone],
  )
  const shown = ordered.slice(0, MAX_PIPS)
  const rest = ordered.length - shown.length
  return (
    <span aria-hidden className="flex shrink-0 items-center gap-[3px]">
      {shown.map((node) => (
        <span
          key={node.key}
          className={cn(
            'size-[5px] rounded-full',
            (node.tone === 'running' || node.tone === 'waiting') &&
              'animate-pulse motion-reduce:animate-none',
          )}
          style={{ background: pipColor(node) }}
        />
      ))}
      {rest > 0 ? (
        <span className="pl-0.5 text-[10px] leading-none tabular-nums text-[var(--basis-text-faint)]">
          +{rest}
        </span>
      ) : null}
    </span>
  )
}

/** What the folded card says to a screen reader, and on hover. */
function railSummary(lineage: Lineage, pullRequests: readonly PullRequestSummary[]): string {
  const parts: string[] = []
  if (pullRequests.length > 0) {
    parts.push(`${pullRequests.length} pull ${pullRequests.length === 1 ? 'request' : 'requests'}`)
  }
  if (lineage.all.length > 0) {
    const counts = lineageCounts(lineage)
    parts.push(
      `${lineage.all.length} ${lineage.all.length === 1 ? 'subagent' : 'subagents'}${counts ? ` (${counts})` : ''}`,
    )
  }
  return parts.join(', ')
}

/**
 * The chat's right column: a small card floating at the top right of a wide
 * pane, over the gutter beside the conversation. It takes no room of its own,
 * so nothing in the pane moves when it appears, opens or goes.
 *
 * Opened, it is a short list: the two pull requests that matter most (a
 * failing open one first), with "more" for the rest, then every subagent
 * still working or waiting on you, however many, with a button for the
 * finished ones that opens the whole lineage: the chat at the head and every subagent it
 * started hanging off it, nested under whoever started them, the branches
 * lit where they lead to live work. It never grows past a fixed height; a
 * long tree scrolls inside it.
 *
 * Folded, it is one 28px row: how many pull requests, and a dot per
 * subagent in the colour of its state. It starts opened where the pane is
 * wide enough for the card to sit clear of the conversation, and folded on a
 * narrower one, where opened it floats over the conversation's edge; what
 * the user then chooses stands. Shown only from 64rem of pane (a container
 * query); below that the strip above the composer says how the subagents
 * stand.
 */
export function SubagentRail({
  lineage,
  pullRequests = NO_PULL_REQUESTS,
  onOpenPullRequest,
  rootTitle,
  defaultOpen,
  defaultExpanded,
}: {
  lineage: Lineage
  pullRequests?: readonly PullRequestSummary[]
  onOpenPullRequest?: (pr: PullRequestSummary) => void
  /** The chat's name, at the head of the lineage. */
  rootTitle?: string
  /** Start opened or folded, whatever was last chosen. Left out, the last choice stands. */
  defaultOpen?: boolean
  /** Start with every pull request and the whole lineage shown, whatever was last chosen. */
  defaultExpanded?: boolean
}) {
  const paneRef = useRef<HTMLDivElement>(null)
  const roomy = useRoomy(paneRef)
  const [openWide = true, setOpenWide] = useChoice(RAIL_OPEN_KEY, defaultOpen)
  const [openNarrow = false, setOpenNarrow] = useChoice(RAIL_OPEN_NARROW_KEY, defaultOpen)
  const open = roomy ? openWide : openNarrow
  const toggle = () => (roomy ? setOpenWide(!open) : setOpenNarrow(!open))
  const bodyId = useId()
  const prsId = useId()
  const lineageId = useId()
  const [allPrs = false, setAllPrs] = useChoice(RAIL_ALL_PRS_KEY, defaultExpanded)
  const [wholeLineage = false, setWholeLineage] = useChoice(RAIL_LINEAGE_KEY, defaultExpanded)
  const ordered = orderPullRequests(pullRequests)
  const shownPrs = allPrs ? ordered : ordered.slice(0, PEEK)
  const nested = lineage.all.some((node) => node.depth > 1)
  // Every subagent still at work, flat, is the whole lineage already.
  const foldable = lineage.settled > 0 || nested
  const tree = wholeLineage && foldable
  const spotlight = lineageActive(lineage).map((node) => ({
    node: { ...node, depth: 1, children: [] },
    last: true,
    rails: [],
  }))
  const hiddenAgents = lineage.all.length - spotlight.length
  const now = useTick(open && lineage.live.length > 0)
  const reduceMotion = useReducedMotion()
  const rows = lineageRows(lineage, true)
  const waiting = lineage.live.some((node) => node.tone === 'waiting')
  const failing = pullRequests.some((pr) => pr.checks === 'failing')
  const hasContent = lineage.all.length > 0 || pullRequests.length > 0
  const ease = [0.22, 1, 0.36, 1] as const
  return (
    <div ref={paneRef} className="pointer-events-none absolute inset-0 z-10 @container/pane">
      {hasContent ? (
        <motion.aside
          key="rail"
          aria-label="Pull requests and subagents"
          data-subagent-rail={lineage.live.length > 0 ? 'live' : 'settled'}
          data-state={open ? 'open' : 'folded'}
          initial={reduceMotion ? false : { opacity: 0, y: -4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: reduceMotion ? 0 : 0.2, ease }}
          className="pointer-events-auto absolute top-11 right-3 hidden max-h-[min(24rem,calc(100%-var(--chat-composer-height,8rem)-4rem))] flex-col overflow-hidden rounded-[14px] bg-float shadow-float-rest [--rail-width:14rem] @min-[64rem]/pane:flex @min-[84rem]/pane:[--rail-width:17rem]"
        >
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? bodyId : undefined}
            aria-label={`${railSummary(lineage, pullRequests)}. ${open ? 'Fold' : 'Open'}`}
            title={open ? undefined : railSummary(lineage, pullRequests)}
            onClick={toggle}
            className="flex h-7 w-full shrink-0 cursor-pointer items-center gap-2 rounded-[14px] pr-2 pl-2.5 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          >
            {pullRequests.length > 0 ? (
              <span className="flex shrink-0 items-center gap-1">
                <GitPullRequestIcon
                  weight="bold"
                  aria-hidden
                  className="size-3"
                  style={{
                    color: failing ? 'var(--basis-status-error)' : 'var(--basis-text-muted)',
                  }}
                />
                <span className="text-11-regular leading-none tabular-nums text-[var(--basis-text)]">
                  {pullRequests.length}
                </span>
              </span>
            ) : null}
            {pullRequests.length > 0 && lineage.all.length > 0 ? (
              <span aria-hidden className="h-3 w-px shrink-0 bg-[var(--basis-border-muted)]" />
            ) : null}
            {lineage.all.length > 0 ? (
              <span className="flex min-w-0 items-center gap-1.5">
                <TreeStructureIcon
                  weight="bold"
                  aria-hidden
                  className="size-3 shrink-0"
                  style={{
                    color: waiting
                      ? 'var(--basis-status-needs)'
                      : lineage.live.length > 0
                        ? 'var(--basis-status-working)'
                        : 'var(--basis-text-muted)',
                  }}
                />
                <LineagePips lineage={lineage} />
              </span>
            ) : null}
            <CaretDownIcon
              aria-hidden
              className={cn(
                'ml-auto size-3 shrink-0 text-[var(--basis-text-faint)] transition-transform duration-200',
                open && 'rotate-180',
              )}
            />
          </button>
          <AnimatePresence initial={false}>
            {open ? (
              <motion.div
                key="body"
                id={bodyId}
                initial={reduceMotion ? false : { height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: reduceMotion ? 0 : 0.22, ease }}
                className="custom-scrollbar min-h-0 overflow-x-hidden overflow-y-auto"
              >
                <div className="flex w-(--rail-width) flex-col px-1 pb-1.5">
                  {pullRequests.length > 0 ? (
                    <section aria-label="Pull requests" className="flex flex-col pt-1">
                      <div className="px-1.5 pb-0.5 text-ui-xs text-[var(--basis-text-muted)]">
                        Pull requests
                      </div>
                      <div id={prsId} data-rail-list="prs" className="flex flex-col">
                        {shownPrs.map((pr) => (
                          <PullRequestRow
                            key={pullRequestKey(pr)}
                            pr={pr}
                            onOpen={onOpenPullRequest}
                          />
                        ))}
                      </div>
                      {ordered.length > PEEK ? (
                        <MoreButton
                          expanded={allPrs}
                          onToggle={() => setAllPrs(!allPrs)}
                          more={`${ordered.length - PEEK} more`}
                          controls={prsId}
                        />
                      ) : null}
                    </section>
                  ) : null}
                  {rows.length > 0 ? (
                    <section
                      aria-label="Subagents"
                      className={cn(
                        'flex flex-col pt-1',
                        pullRequests.length > 0 &&
                          'mt-1.5 border-t border-[var(--basis-border-muted)] pt-2',
                      )}
                    >
                      <div className="flex items-baseline justify-between gap-3 px-1.5 pb-0.5 whitespace-nowrap">
                        <span className="text-ui-xs text-[var(--basis-text-muted)]">
                          {tree ? 'Lineage' : 'Subagents'}
                        </span>
                        <span
                          className="truncate text-ui-xs tabular-nums"
                          style={{
                            color: waiting
                              ? subagentStatusTextColor({ status: 'waiting' })
                              : 'var(--basis-text-faint)',
                          }}
                        >
                          {lineageCounts(lineage)}
                        </span>
                      </div>
                      <div id={lineageId} data-rail-list="lineage" className="flex flex-col">
                        {tree ? (
                          <SubagentList rows={rows} now={now} root={rootTitle ?? 'This chat'} />
                        ) : (
                          <SubagentList rows={spotlight} now={now} />
                        )}
                      </div>
                      {foldable ? (
                        <MoreButton
                          expanded={tree}
                          onToggle={() => setWholeLineage(!tree)}
                          more={hiddenAgents > 0 ? `${hiddenAgents} finished · lineage` : 'Lineage'}
                          controls={lineageId}
                        />
                      ) : null}
                    </section>
                  ) : null}
                </div>
              </motion.div>
            ) : null}
          </AnimatePresence>
        </motion.aside>
      ) : null}
    </div>
  )
}

const NO_PULL_REQUESTS: readonly PullRequestSummary[] = []

/** One linked pull request: its state's glyph, number and title; a cross if checks fail. */
function PullRequestRow({
  pr,
  onOpen,
}: {
  pr: PullRequestSummary
  onOpen?: (pr: PullRequestSummary) => void
}) {
  const meta = stateMeta(pr.state)
  const failing = pr.checks === 'failing'
  const title = pr.title?.trim() || pr.repository
  const label = `Pull request #${pr.number}, ${meta.label.toLowerCase()}${failing ? ', checks failing' : ''}: ${title}`
  const body = (
    <>
      <meta.Icon
        size={13}
        weight="bold"
        aria-hidden
        className="shrink-0"
        style={{ color: meta.color }}
      />
      <span className="shrink-0 text-ui-xs font-medium tabular-nums text-[var(--basis-text-muted)]">
        #{pr.number}
      </span>
      <span className="min-w-0 flex-1 truncate text-ui-sm leading-[18px] text-[var(--basis-text)]">
        {title}
      </span>
      {failing ? (
        <XIcon
          weight="bold"
          aria-hidden
          className="size-[10px] shrink-0"
          style={{ color: 'var(--basis-status-error)' }}
        />
      ) : null}
    </>
  )
  const className =
    'flex w-full min-w-0 items-center gap-1.5 rounded-md py-[3px] pr-2 pl-1.5 text-left'
  return onOpen ? (
    <button
      type="button"
      onClick={() => onOpen(pr)}
      aria-label={label}
      title={`${pr.repository}#${pr.number} · ${title}`}
      className={cn(
        className,
        'cursor-pointer outline-none transition-colors duration-100 hover:bg-[var(--basis-surface-hover)] focus-visible:outline-2 focus-visible:outline-ring',
      )}
    >
      {body}
    </button>
  ) : (
    <div aria-label={label} className={className}>
      {body}
    </div>
  )
}

// ─── Narrower panes: the strip above the composer ───────────────────────────

/** The strip above the composer, for panes too narrow for the rail. */
export function SessionSubagentDock() {
  const client = useEnvironmentClientOptional()
  return client ? <EnvironmentSubagentDock /> : null
}

function EnvironmentSubagentDock() {
  const { sessionId, lineage } = useSessionLineage()
  if (!sessionId) return null
  return (
    // Where the pane is wide enough, the rail says this instead.
    <div className="@min-[64rem]/pane:hidden">
      <SubagentDock key={sessionId} lineage={lineage} />
    </div>
  )
}

/**
 * The strip: built like the background-tasks strip beside it (22rem, one
 * 28px row of 11px type, one glyph), opening upward into the list.
 */
export function SubagentDock({
  lineage,
  defaultOpen = false,
}: {
  lineage: Lineage
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const [hovered, setHovered] = useState(false)
  const [showSettled, setShowSettled] = useState(false)
  const phase = useLineagePhase(lineage, open || hovered)
  const now = useTick(lineage.live.length > 0)
  const reduceMotion = useReducedMotion()
  const phaseRows = lineagePhaseRows(lineage, phase, showSettled)
  // A burst that just ended lists only the ones that ran, without the ones
  // that started them: drawn flat, so no branch hangs off a missing parent.
  const rows =
    phase.kind === 'done'
      ? phaseRows.map((row) => ({ ...row, node: { ...row.node, depth: 1 } }))
      : phaseRows
  const waiting = lineage.live.some((node) => node.tone === 'waiting')
  const settledShown = phase.kind === 'live' ? lineage.settled : 0
  const headline = lineageHeadline(lineage, phase)
  const failed = phase.kind === 'done' && headline.includes('failed')

  return (
    <AnimatePresence>
      {phase.kind === 'idle' ? null : (
        <motion.div
          key="strip"
          role="region"
          aria-label="Subagents"
          data-subagent-dock={open ? 'open' : 'folded'}
          initial={reduceMotion ? false : { opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, transition: { duration: reduceMotion ? 0 : 0.4 } }}
          transition={{ duration: reduceMotion ? 0 : 0.16, ease: [0.22, 1, 0.36, 1] }}
          onPointerEnter={() => setHovered(true)}
          onPointerLeave={() => setHovered(false)}
          className="mb-1.5 flex"
        >
          <div className="flex w-[22rem] max-w-full flex-col rounded-[14px] bg-float shadow-float-rest">
            <AnimatePresence initial={false}>
              {open ? (
                <motion.div
                  key="list"
                  id="subagent-strip-list"
                  initial={reduceMotion ? false : { height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: reduceMotion ? 0 : 0.2, ease: [0.22, 1, 0.36, 1] }}
                  className="custom-scrollbar max-h-[min(40vh,15rem)] overflow-y-auto px-1 pt-1"
                >
                  <SubagentList rows={rows} now={now} compact />
                  {settledShown > 0 ? (
                    <button
                      type="button"
                      onClick={() => setShowSettled((value) => !value)}
                      className="cursor-pointer px-2 py-1 text-left text-11-regular text-[var(--basis-text-faint)] transition-colors hover:text-[var(--basis-text-muted)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      {showSettled ? 'Hide done' : `${settledShown} done`}
                    </button>
                  ) : null}
                </motion.div>
              ) : null}
            </AnimatePresence>
            <button
              type="button"
              aria-expanded={open}
              aria-controls="subagent-strip-list"
              onClick={() => setOpen((value) => !value)}
              className="flex h-7 min-w-0 cursor-pointer items-center gap-1.5 rounded-[14px] pl-2.5 pr-2 text-left outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span className="flex size-3 shrink-0 items-center justify-center">
                {phase.kind === 'done' ? (
                  <SubagentStatusGlyph
                    subagent={{ status: failed ? 'failed' : 'completed' }}
                    className="size-3"
                  />
                ) : (
                  <SessionBusyLoader tone={waiting ? 'needs' : 'working'} />
                )}
              </span>
              <span className="min-w-0 flex-1 truncate text-11-regular leading-none text-[var(--basis-text)]">
                {phase.kind === 'done' ? headline : `Subagents · ${headline}`}
              </span>
              <CaretDownIcon
                aria-hidden
                className={cn(
                  'size-3 shrink-0 text-[var(--basis-text-faint)] transition-transform duration-200',
                  !open && 'rotate-180',
                )}
              />
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
