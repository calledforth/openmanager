import { useMemo, type ReactNode } from 'react'
import { CaretDownIcon } from '@phosphor-icons/react'
import type { ProviderId } from '@agentpack/contract'
import type { EnvironmentState } from '@openmanager/environment-client'
import type { PullRequestListItem, PullRequestSummary } from '@openmanager/protocol'
import { cn } from '../../lib/utils'
import { listState, useListState } from '../../lib/pull-requests/list-state'
import {
  usePullRequestNavigation,
  type PullRequestNavigation,
  type PullRequestTarget,
} from '../../lib/pull-requests/navigation'
import { OPEN_QUERY, VIEWS, keyOf, runQuery } from '../../lib/pull-requests/query'
import { standingOf } from '../../lib/pull-requests/standing'
import { usePullRequestList } from '../../lib/pull-requests/use-pages'
import { useEnvironmentState } from '../../providers/environment-client'
import { useSessionState } from '../../providers/session-provider'
import { useSidebarData } from '../../providers/sidebar-provider'
import { useViewActions } from '../../providers/view-actions'
import { SubagentStatusGlyph } from '../parts/SubagentCard'
import { ProviderIcon } from '../providers/ProviderIcon'
import { stateMeta } from '../pull-requests/pull-request-status'
import { toneInk } from '../pull-requests/tone'
import { ProjectIcon } from '../sidebar/ProjectIcon'
import { PickFooter, PickList, PickMenu, type PickItem } from '../ui/PickMenu'
import { orderedNodes, useChatColumn } from './ChatColumn'
import type { ChildSessionTrail } from './SubagentSession'

/**
 * A subagent's parent in the trail, before the subagent's own title: the way
 * back to the session that started it.
 */
export function SessionTrailParent({
  trail,
  className,
}: {
  trail: ChildSessionTrail
  className?: string
}) {
  return (
    <>
      <button
        type="button"
        onClick={trail.openParent}
        title={`Back to ${trail.parentTitle}`}
        data-trail-parent
        className={cn(
          'min-w-0 shrink-[2] cursor-pointer truncate rounded-sm text-left transition-colors hover:text-[var(--basis-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring',
          className,
        )}
      >
        {trail.parentTitle}
      </button>
      <span aria-hidden className="shrink-0 text-[var(--basis-text-faint)]">
        /
      </span>
    </>
  )
}

/** The subagent's kind (Explore, Plan), set small beside its title. */
export function SessionTrailTag({ children }: { children: string }) {
  return (
    <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--basis-surface-hover)] px-1.5 text-[11px] leading-none text-[var(--basis-text-muted)]">
      {children}
    </span>
  )
}

const CRUMB =
  'flex h-6 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 outline-none transition-colors duration-100 hover:bg-hover hover:text-[var(--basis-text)] focus-visible:outline-2 focus-visible:outline-ring'

/** A step of the trail: a way back, or with no `onClick` only where you are. */
function Crumb({
  children,
  onClick,
  title,
  className,
}: {
  children: ReactNode
  onClick?: () => void
  title?: string
  className?: string
}) {
  const text = <span className="truncate text-ui-md">{children}</span>
  return onClick ? (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={cn(CRUMB, 'text-[var(--basis-text-muted)]', className)}
    >
      {text}
    </button>
  ) : (
    <span
      title={title}
      className={cn('flex h-6 min-w-0 items-center px-1.5 text-[var(--basis-text)]', className)}
    >
      {text}
    </span>
  )
}

const Slash = () => (
  <span aria-hidden className="shrink-0 text-ui-md text-[var(--basis-text-faint)]">
    /
  </span>
)

/** The last step: what is open, and a way straight to its neighbours. */
function Here({
  label,
  title,
  items,
  onPick,
  search,
  width = 340,
  footer,
  className,
}: {
  label: string
  title: string
  items: readonly PickItem[]
  onPick: (id: string) => void
  search?: string
  width?: number
  footer?: { label: string; onClick: () => void }
  className?: string
}) {
  if (items.length < 2 && !footer) return <Crumb className={className}>{label}</Crumb>
  return (
    <PickMenu
      width={width}
      trigger={
        <button
          type="button"
          title={title}
          aria-current="page"
          className={cn(CRUMB, 'text-[var(--basis-text)] data-[state=open]:bg-hover', className)}
        >
          <span className="truncate text-ui-md">{label}</span>
          <CaretDownIcon
            size={10}
            aria-hidden
            className="shrink-0 text-[var(--basis-text-faint)]"
          />
        </button>
      }
    >
      {(close) => (
        <PickList
          label={title}
          items={items}
          search={search}
          onPick={(id) => {
            close()
            onPick(id)
          }}
          footer={
            footer ? (
              <PickFooter
                onClick={() => {
                  close()
                  footer.onClick()
                }}
              >
                {footer.label}
              </PickFooter>
            ) : undefined
          }
        />
      )}
    </PickMenu>
  )
}

function pullRequestItem(
  pr: PullRequestSummary | PullRequestListItem,
  current: PullRequestTarget,
  meta?: string,
): PickItem {
  const state = stateMeta(pr.state)
  const standing = standingOf(pr)
  return {
    id: keyOf(pr),
    label: pr.title ?? `Pull request #${pr.number}`,
    words: `#${pr.number} ${pr.repository}`,
    checked: keyOf(pr) === keyOf(current),
    icon: (
      <state.Icon size={13} weight="bold" className="shrink-0" style={{ color: state.color }} />
    ),
    meta: <span style={{ color: toneInk(standing.tone) }}>{meta ?? standing.text}</span>,
  }
}

const selectSessions = (state: EnvironmentState) => state.sessions
const selectActive = (state: EnvironmentState) => state.activeSessionId

/**
 * Where you are, for the title bar: the project, its chat, and the subagent
 * or pull request open from it; or the pull request list and the one open
 * from that. Every step but the last leads back, and the last opens what
 * else is on its level. Reads the sidebar contract and the environment, so
 * it only renders inside the environment providers.
 */
export function SessionTrail() {
  const navigation = usePullRequestNavigation()
  const at = navigation?.at
  return (
    <nav aria-label="Breadcrumb" data-session-trail className="flex min-w-0 flex-1 items-center">
      {navigation && at && !at.sessionId ? (
        <ListSteps navigation={navigation} target={at.target} />
      ) : (
        <ChatSteps navigation={navigation} target={at?.target ?? null} />
      )}
    </nav>
  )
}

function ListSteps({
  navigation,
  target,
}: {
  navigation: PullRequestNavigation
  target: PullRequestTarget | null
}) {
  const { entries } = usePullRequestList({ watch: false })
  const { query } = useListState()
  const flat = useMemo(() => runQuery(entries, query).flat, [entries, query])
  if (!target) return <Crumb>Pull requests</Crumb>
  const key = keyOf(target)
  const own = entries.find((entry) => entry.key === key)
  const repo = own?.repo ?? target.repository.split('/')[1] ?? target.repository
  // Opened by its address, or acted on until the filters no longer keep it.
  const shown = own && !flat.includes(own) ? [own, ...flat] : flat
  return (
    <>
      <Crumb
        onClick={navigation.openList}
        title="Back to all pull requests"
        className="shrink-0 max-sm:shrink"
      >
        Pull requests
      </Crumb>
      <Slash />
      <Crumb
        title={`Open pull requests in ${repo}`}
        onClick={() => {
          listState.openView(VIEWS[0]!)
          listState.setQuery({
            ...OPEN_QUERY,
            filters: [{ field: 'repo', not: false, values: [repo] }, ...OPEN_QUERY.filters],
          })
          navigation.openList()
        }}
      >
        {repo}
      </Crumb>
      <Slash />
      <Here
        label={`#${target.number}`}
        className="shrink-0"
        title="Go to a pull request"
        search="Go to a pull request"
        width={400}
        items={shown.map((entry) =>
          pullRequestItem(entry.pr, target, `${entry.repo} #${entry.pr.number}`),
        )}
        onPick={(id) => {
          const entry = shown.find((item) => item.key === id)
          if (entry) navigation.open(entry.pr)
        }}
      />
    </>
  )
}

function ChatSteps({
  navigation,
  target,
}: {
  navigation: PullRequestNavigation | null
  target: PullRequestTarget | null
}) {
  const { workspaces, activeWorkspacePath } = useSidebarData()
  const sessions = useEnvironmentState(selectSessions)
  const active = useEnvironmentState(selectActive)
  const { openChildSession } = useViewActions()
  const { closeChildSession } = useSessionState()
  const { sessionId: root, pullRequests, lineage } = useChatColumn()
  const project = workspaces.find((workspace) => workspace.path === activeWorkspacePath)
  const chat = (root && sessions[root]?.title) || 'New session'
  const onSubagent = !target && root !== null && active !== null && active !== root
  const nodes = onSubagent ? orderedNodes(lineage.roots) : []
  const node = nodes.find((item) => item.sessionId === active)
  // The subagents between the chat and this one.
  const above: typeof nodes = []
  for (let up = node; up;) {
    up = nodes.find((item) => item.sessionId === up!.parentSessionId)
    if (!up || above.includes(up)) break
    above.unshift(up)
  }
  const openNode = (sessionId: string) => {
    const to = nodes.find((item) => item.sessionId === sessionId)
    if (to) void openChildSession?.(sessionId, to.parentSessionId).catch(() => undefined)
  }
  return (
    <>
      {project ? (
        // On a phone the steps after it need the room.
        <span
          className={cn(
            'flex min-w-0 shrink-[3] items-center',
            (target || onSubagent) && 'max-sm:hidden',
          )}
        >
          <span className="flex h-6 min-w-0 items-center gap-1.5 px-1.5 text-[var(--basis-text-muted)]">
            <ProjectIcon
              workspacePath={project.path}
              scratch={project.scratch}
              className="size-3.5 shrink-0 opacity-80"
            />
            <span className="truncate text-ui-md">{project.name}</span>
          </span>
          <Slash />
        </span>
      ) : null}
      {target && root ? (
        <Crumb onClick={() => navigation?.openSession(root)} title={`Back to ${chat}`}>
          {chat}
        </Crumb>
      ) : onSubagent ? (
        <Crumb onClick={() => closeChildSession(root)} title={`Back to ${chat}`}>
          {chat}
        </Crumb>
      ) : (
        <Crumb title={chat}>{chat}</Crumb>
      )}
      {target && navigation ? (
        <>
          <Slash />
          <Here
            label={`#${target.number}`}
            className="shrink-0"
            title="This chat’s pull requests"
            items={pullRequests.map((pr) => pullRequestItem(pr, target))}
            onPick={(id) => {
              const pr = pullRequests.find((item) => keyOf(item) === id)
              if (pr) navigation.open(pr, root)
            }}
            footer={{ label: 'All pull requests', onClick: navigation.openList }}
          />
        </>
      ) : null}
      {onSubagent ? (
        <>
          {above.map((item) => (
            <span key={item.key} className="flex min-w-0 items-center">
              <Slash />
              <Crumb
                onClick={() => item.sessionId && openNode(item.sessionId)}
                title={`Back to ${item.title}`}
              >
                {item.title}
              </Crumb>
            </span>
          ))}
          <Slash />
          <Here
            label={node?.title ?? sessions[active]?.title ?? 'Subagent'}
            title="This chat’s subagents"
            items={nodes.flatMap((item) =>
              item.sessionId
                ? [
                    {
                      id: item.sessionId,
                      label: item.title,
                      checked: item.sessionId === active,
                      icon: (
                        <SubagentStatusGlyph
                          subagent={{
                            status: item.status,
                            ...(item.waitingOn ? { waitingOn: item.waitingOn } : {}),
                          }}
                        />
                      ),
                      meta: (
                        <ProviderIcon
                          providerId={item.providerId as ProviderId}
                          className="size-3"
                        />
                      ),
                    },
                  ]
                : [],
            )}
            onPick={openNode}
          />
        </>
      ) : null}
    </>
  )
}
