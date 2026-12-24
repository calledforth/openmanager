import { useMemo, useState, type ReactNode } from 'react'
import type { ProviderId } from '@agentpack/contract'
import type { PullRequestSummary, Subagent } from '@openmanager/protocol'
import type { EnvironmentState } from '@openmanager/environment-client'
import { cn } from '../../lib/utils'
import { usePullRequestNavigation } from '../../lib/pull-requests/navigation'
import { standingOf } from '../../lib/pull-requests/standing'
import { usePullRequestList } from '../../lib/pull-requests/use-pages'
import { keyOf } from '../../lib/pull-requests/query'
import {
  selectRootSessionId,
  useSessionPullRequests,
} from '../../lib/pull-requests/use-pull-requests'
import {
  useEnvironmentClientOptional,
  useEnvironmentState,
} from '../../providers/environment-client'
import { useViewActions } from '../../providers/view-actions'
import {
  SubagentStatusGlyph,
  SubagentStopText,
  subagentStatusTextColor,
  useTick,
} from '../parts/SubagentCard'
import {
  formatElapsed,
  providerName,
  subagentElapsedMs,
  subagentTone,
} from '../parts/subagent-card'
import { ProviderIcon } from '../providers/ProviderIcon'
import { stateMeta } from '../pull-requests/pull-request-status'
import { FOCUS, toneInk } from '../pull-requests/tone'
import {
  buildLineage,
  lineageNodeDetail,
  type Lineage,
  type LineageNode,
  type LineageSession,
} from './subagent-lineage'

/**
 * What a chat has going beside it, straight on the page: its pull requests,
 * then its subagents, a plain row each. Nothing to open or fold away, and
 * nothing at all while the chat has neither.
 */

const selectSessions = (state: EnvironmentState) => state.sessions
const selectThreads = (state: EnvironmentState) => state.threads
const selectActive = (state: EnvironmentState) => state.activeSessionId

const FROM_SUMMARY = { running: 'running', waiting: 'waiting', error: 'failed' } as const

/**
 * A record held for a chat that is not the open one stopped updating when
 * that chat's thread was let go; the subagent's own summary has not.
 */
export function currentRecord(record: Subagent, child: LineageSession | undefined): Subagent {
  if (!child) return record
  const tone = subagentTone(record.status)
  const live = tone === 'running' || tone === 'waiting'
  if (child.status === 'idle') return live ? { ...record, status: 'completed' } : record
  const status = FROM_SUMMARY[child.status]
  return status === record.status ? record : { ...record, status }
}

/** The subagents of the chat on screen, the same ones on each of their own pages. */
export function useChatLineage(): { rootId: string | null; lineage: Lineage } {
  const rootId = useEnvironmentState(selectRootSessionId)
  const active = useEnvironmentState(selectActive)
  const sessions = useEnvironmentState(selectSessions)
  const threads = useEnvironmentState(selectThreads)
  const lineage = useMemo(
    () =>
      buildLineage(rootId, sessions, (threadId) => {
        const records = threads[threadId]?.subagents
        const open = active ? sessions[active]?.threadIds?.includes(threadId) : false
        return open
          ? records
          : records?.map((record) =>
              currentRecord(
                record,
                record.childSessionId ? sessions[record.childSessionId] : undefined,
              ),
            )
      }),
    [rootId, active, sessions, threads],
  )
  return { rootId, lineage }
}

const RANK = { waiting: 0, running: 1, failed: 2, stopped: 3, done: 4 } as const
const rankOf = (node: LineageNode): number =>
  Math.min(RANK[node.tone], ...node.children.map(rankOf))
/** Who needs you first, then who works, who failed, who is done; a subagent's own stay under it. */
export const orderedNodes = (nodes: readonly LineageNode[]): LineageNode[] =>
  [...nodes]
    .sort((left, right) => rankOf(left) - rankOf(right))
    .flatMap((node) => [node, ...orderedNodes(node.children)])

/** Open ones first, and the last linked first among them. */
export const orderedPullRequests = (prs: readonly PullRequestSummary[]): PullRequestSummary[] => {
  const settled = (pr: PullRequestSummary) => pr.state === 'merged' || pr.state === 'closed'
  return [...prs].sort(
    (left, right) =>
      Number(settled(left)) - Number(settled(right)) || right.linkedAt.localeCompare(left.linkedAt),
  )
}

/** How many finished subagents show before the rest wait behind a word. */
const FINISHED = 3

export interface ChatColumnContent {
  pullRequests: readonly PullRequestSummary[]
  lineage: Lineage
  /** The chat they belong to. */
  sessionId: string | null
  empty: boolean
}

export function useChatColumn(): ChatColumnContent {
  const { rootId, lineage } = useChatLineage()
  const linked = useSessionPullRequests(null, rootId)
  const pullRequests = useMemo(() => orderedPullRequests(linked), [linked])
  return {
    pullRequests,
    lineage,
    sessionId: rootId,
    empty: pullRequests.length === 0 && lineage.all.length === 0,
  }
}

export function ChatColumn({ content }: { content: ChatColumnContent }) {
  const { pullRequests, lineage, sessionId } = content
  const active = useEnvironmentState(selectActive)
  const now = useTick(lineage.live.length > 0)
  const [all, setAll] = useState(false)
  const nodes = orderedNodes(lineage.roots)
  const loud = nodes.filter((node) => node.live || node.tone === 'failed')
  const finished = nodes.filter((node) => !loud.includes(node))
  const shown = new Set([...loud, ...(all ? finished : finished.slice(0, FINISHED))])
  const hidden = nodes.length - shown.size
  return (
    <div className="flex min-w-0 flex-col gap-5">
      {pullRequests.length > 0 ? (
        <section aria-label="Pull requests" className="flex flex-col gap-1">
          <Heading>Pull requests</Heading>
          {pullRequests.map((pr) => (
            <PullRequestLine key={keyOf(pr)} pr={pr} sessionId={sessionId} />
          ))}
        </section>
      ) : null}
      {nodes.length > 0 ? (
        <section aria-label="Subagents" className="flex flex-col">
          <Heading>Subagents</Heading>
          {nodes
            .filter((node) => shown.has(node))
            .map((node) => (
              <SubagentLine
                key={node.key}
                node={node}
                now={now}
                here={node.sessionId !== undefined && node.sessionId === active}
              />
            ))}
          {hidden > 0 || (all && finished.length > FINISHED) ? (
            <button
              type="button"
              onClick={() => setAll(!all)}
              className={cn(
                'mt-0.5 h-6 cursor-pointer self-start rounded-md px-2 text-left text-[var(--basis-text-faint)] hover:text-[var(--basis-text-muted)]',
                FOCUS,
              )}
            >
              <span className="text-ui-xs">{all ? 'Show fewer' : `${hidden} more finished`}</span>
            </button>
          ) : null}
        </section>
      ) : null}
    </div>
  )
}

function Heading({ children }: { children: ReactNode }) {
  return (
    <h2 className="px-2 pb-1 text-ui-xs leading-4 font-normal text-[var(--basis-text-faint)]">
      {children}
    </h2>
  )
}

/** What a summary says of where it stands, or the list's row where that says more. */
function usePullRequestStanding(pr: PullRequestSummary) {
  const { entries } = usePullRequestList({ watch: false })
  const listed = entries.find((entry) => entry.key === keyOf(pr))
  // Whichever GitHub changed last; a summary also says why it cannot be read.
  const newer =
    listed &&
    !pr.problem &&
    (listed.pr.updatedAt ?? '') >= (pr.updatedAt ?? '') &&
    listed.pr.state === pr.state &&
    listed.pr.checks === pr.checks
  return newer ? listed.standing : standingOf(pr)
}

function PullRequestLine({ pr, sessionId }: { pr: PullRequestSummary; sessionId: string | null }) {
  const navigation = usePullRequestNavigation()
  const standing = usePullRequestStanding(pr)
  const meta = stateMeta(pr.state)
  const settled = pr.state === 'merged' || pr.state === 'closed'
  return (
    <button
      type="button"
      onClick={() => {
        if (navigation) navigation.open(pr, sessionId)
        else window.open(pr.url, '_blank', 'noopener,noreferrer')
      }}
      className={cn(
        'flex min-w-0 cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--basis-surface-hover)]',
        FOCUS,
      )}
    >
      <meta.Icon
        size={14}
        weight="bold"
        className="mt-[2px] shrink-0"
        style={{ color: meta.color }}
        aria-label={meta.label}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span
          className={cn(
            'line-clamp-2 text-ui-md leading-[18px] [overflow-wrap:anywhere]',
            settled ? 'text-[var(--basis-text-muted)]' : 'text-[var(--basis-text)]',
          )}
        >
          {pr.title ?? `Pull request #${pr.number}`}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-ui-xs leading-4 text-[var(--basis-text-faint)]">
          <span className="tabular-nums">#{pr.number}</span>
          <span className="truncate" style={{ color: toneInk(standing.tone) }}>
            {standing.text}
          </span>
        </span>
      </span>
    </button>
  )
}

/** Status, name, clock and who runs it; under it what it is doing, while that matters. */
function SubagentLine({ node, now, here }: { node: LineageNode; now: number; here: boolean }) {
  const { openChildSession } = useViewActions()
  const client = useEnvironmentClientOptional()
  const record = node.subagent
  const working = node.tone === 'running' || node.tone === 'waiting'
  const loud = working || node.tone === 'failed'
  const status = {
    status: node.status,
    ...(node.waitingOn ? { waitingOn: node.waitingOn } : {}),
  }
  const detail = loud ? lineageNodeDetail(node) : undefined
  const elapsed = record ? subagentElapsedMs(record, now) : undefined
  const sessionId = node.sessionId
  const open =
    sessionId && openChildSession
      ? () => void openChildSession(sessionId, node.parentSessionId).catch(() => undefined)
      : undefined
  const stop =
    working && record?.stoppable && client?.supports('stopSubagent')
      ? () =>
          client.commands.stopSubagent({
            sessionId: record.parentSessionId,
            subagentId: record.subagentId,
          })
      : undefined
  const name = cn(
    'min-w-0 truncate text-left leading-[18px]',
    loud ? 'text-[var(--basis-text)]' : 'text-[var(--basis-text-muted)]',
  )
  return (
    <div
      data-lineage-node={node.key}
      aria-current={here ? 'page' : undefined}
      className={cn(
        'group/a relative flex min-w-0 flex-col rounded-lg px-2 py-1 transition-colors duration-100',
        here ? 'bg-active' : open && 'hover:bg-[var(--basis-surface-hover)]',
      )}
      style={{ marginLeft: Math.min(node.depth - 1, 4) * 12 }}
    >
      <span className="flex min-w-0 items-center gap-2">
        <SubagentStatusGlyph subagent={status} />
        <span className="flex min-w-0 flex-1 text-ui-sm">
          {open ? (
            <button
              type="button"
              onClick={open}
              title={node.title}
              className={cn(
                name,
                "cursor-pointer outline-none after:absolute after:inset-0 after:rounded-lg after:content-[''] focus-visible:after:outline-2 focus-visible:after:outline-ring",
              )}
            >
              {node.title}
            </button>
          ) : (
            <span title={node.title} className={name}>
              {node.title}
            </span>
          )}
        </span>
        <span className="relative flex min-w-[3.5ch] shrink-0 items-center justify-end">
          <span
            className={cn(
              'text-ui-xs tabular-nums text-[var(--basis-text-faint)]',
              stop && 'group-hover/a:opacity-0 group-focus-within/a:opacity-0',
            )}
          >
            {elapsed === undefined ? null : formatElapsed(elapsed)}
          </span>
          {stop ? (
            <SubagentStopText
              onStop={stop}
              name={node.title}
              className="absolute right-0 opacity-0 group-hover/a:opacity-100 group-focus-within/a:opacity-100"
            />
          ) : null}
        </span>
        <span title={providerName(node.providerId)} className="flex shrink-0">
          <ProviderIcon
            providerId={node.providerId as ProviderId}
            className="size-3 text-[var(--basis-text-muted)] opacity-80"
          />
        </span>
      </span>
      {detail ? (
        <span
          className="min-w-0 truncate pr-5 pl-[22px] text-ui-xs leading-4"
          title={detail}
          style={{
            color:
              node.tone === 'waiting' || node.tone === 'failed'
                ? subagentStatusTextColor(status)
                : 'var(--basis-text-muted)',
          }}
        >
          {detail}
        </span>
      ) : null}
    </div>
  )
}

/** Where the pane has no room for the column: one plain line above the composer that opens it. */
export function ChatColumnLine({ content }: { content: ChatColumnContent }) {
  const [open, setOpen] = useState(false)
  const { pullRequests, lineage } = content
  if (content.empty) return null
  const first = pullRequests[0]
  const waiting = lineage.live.filter((node) => node.tone === 'waiting').length
  const working = lineage.live.length - waiting
  const count = lineage.all.length
  return (
    <div className="mb-1.5 flex flex-col">
      {open ? (
        <div className="custom-scrollbar mb-1 max-h-[40vh] overflow-y-auto rounded-xl bg-[var(--basis-canvas-bg)] p-1 pt-2 shadow-[inset_0_0_0_1px_var(--basis-border-muted)]">
          <ChatColumn content={content} />
        </div>
      ) : null}
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={cn(
          'flex h-6 max-w-full min-w-0 cursor-pointer items-center gap-3 self-start rounded-md bg-[var(--basis-canvas-bg)] px-2 text-[var(--basis-text-muted)] hover:text-[var(--basis-text)]',
          FOCUS,
        )}
      >
        {first ? <PullRequestWords pr={first} more={pullRequests.length - 1} /> : null}
        {count > 0 ? (
          <span className="shrink-0 text-ui-xs">
            {[
              working > 0 ? `${working} working` : null,
              waiting > 0 ? (waiting === 1 ? '1 needs you' : `${waiting} need you`) : null,
            ]
              .filter(Boolean)
              .join(', ') || `${count} subagent${count === 1 ? '' : 's'} finished`}
          </span>
        ) : null}
      </button>
    </div>
  )
}

function PullRequestWords({ pr, more }: { pr: PullRequestSummary; more: number }) {
  const standing = usePullRequestStanding(pr)
  return (
    <span className="min-w-0 truncate text-ui-xs">
      #{pr.number} <span style={{ color: toneInk(standing.tone) }}>{standing.text}</span>
      {more > 0 ? ` and ${more} more` : null}
    </span>
  )
}
