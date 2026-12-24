import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowsClockwiseIcon,
  CaretDownIcon,
  ChatCircleIcon,
  FunnelSimpleIcon,
  MagnifyingGlassIcon,
  SlidersHorizontalIcon,
  XIcon,
} from '@phosphor-icons/react'
import type { ProviderId } from '@agentpack/contract'
import type { EnvironmentState } from '@openmanager/environment-client'
import type { PullRequestListItem, PullRequestState } from '@openmanager/protocol'
import { cn } from '../../lib/utils'
import { useNow } from '../../lib/relative-time'
import { listState, useListState } from '../../lib/pull-requests/list-state'
import { usePullRequestNavigation } from '../../lib/pull-requests/navigation'
import {
  FIELDS,
  NO_AGENT,
  VIEWS,
  fieldOf,
  flipFilter,
  readLastWord,
  runQuery,
  sameQuery,
  suggest,
  toggleValue,
  valuesOf,
  type Entry,
  type FieldId,
  type Filter,
  type Group,
  type Query,
  type Sort,
} from '../../lib/pull-requests/query'
import { usePullRequestList } from '../../lib/pull-requests/use-pages'
import { useEnvironmentState } from '../../providers/environment-client'
import { providerName } from '../parts/subagent-card'
import { ProviderIcon } from '../providers/ProviderIcon'
import { PickFooter, PickList, PickMenu, type PickItem } from '../ui/PickMenu'
import { ago, labelStyle, stateMeta } from './pull-request-status'
import { FAINT, FOCUS, MUTED, TONE, toneInk } from './tone'

/**
 * Every pull request of the environment's projects: views, filters that
 * combine, and a row each that opens its page.
 */

const TOOL = cn(
  'flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 transition-colors duration-100 hover:bg-hover hover:text-[var(--basis-text)] data-[state=open]:bg-hover data-[state=open]:text-[var(--basis-text)]',
  MUTED,
  FOCUS,
)
const { setQuery } = listState

const selectEnvironmentName = (state: EnvironmentState) =>
  state.environment?.name ?? 'the environment'

export function PullRequestList() {
  const { entries, value, supported, loading, error, refresh } = usePullRequestList()
  const { query, view, views } = useListState()
  const name = useEnvironmentState(selectEnvironmentName)
  const now = useNow()
  const { groups, flat } = useMemo(() => runQuery(entries, query), [entries, query])
  const changed = !sameQuery(view.query, query)
  const problems = value?.repositories.filter((entry) => entry.problem !== null) ?? []
  const signedOut = problems.some((entry) => entry.problem === 'not_signed_in')
  const unreadable = problems.filter((entry) => entry.problem !== 'not_signed_in')
  const truncated = value?.repositories.filter((entry) => entry.truncated) ?? []
  const short = (repository: string) => repository.split('/')[1] ?? repository

  if (!supported) {
    return (
      <Page>
        <Notice
          title="This environment’s server can’t list pull requests yet"
          body="Update it and they appear here. The ones your chats made are beside each chat meanwhile."
        />
      </Page>
    )
  }
  return (
    <Page
      end={
        <>
          <span className={cn('text-ui-xs', FAINT)}>
            {loading ? 'Reading…' : value ? `Updated ${ago(value.readAt, now)}` : null}
          </span>
          <button
            type="button"
            aria-label="Read again from GitHub"
            title="Read again from GitHub"
            disabled={loading}
            onClick={refresh}
            className={cn(TOOL, 'w-7 justify-center px-0')}
          >
            <ArrowsClockwiseIcon
              size={14}
              aria-hidden
              className={loading ? 'motion-safe:animate-spin' : undefined}
            />
          </button>
        </>
      }
    >
      <div
        role="tablist"
        aria-label="Views"
        className="scrollbar-hide flex items-center gap-0.5 overflow-x-auto pb-2"
      >
        {views.map((item) => (
          <button
            key={item.id}
            role="tab"
            type="button"
            aria-selected={item.id === view.id}
            onClick={() => listState.openView(item)}
            className={cn(
              'flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2',
              FOCUS,
              item.id === view.id
                ? 'bg-active text-[var(--basis-text)]'
                : cn(MUTED, 'hover:bg-hover hover:text-[var(--basis-text)]'),
            )}
          >
            <span className="text-ui-sm">{item.label}</span>
            <span className={cn('text-ui-xs tabular-nums', FAINT)}>
              {runQuery(entries, item.query).flat.length}
            </span>
          </button>
        ))}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        <Repos all={entries} query={query} />
        <Search all={entries} query={query} />
        <AddFilter all={entries} query={query} />
        <span className="hidden flex-1 @max-[30rem]/list:block" />
        <Display query={query} />
      </div>
      <Chips
        all={entries}
        query={query}
        changed={changed}
        saved={!VIEWS.some((item) => item.id === view.id)}
        onReset={() => setQuery(view.query)}
        onRemove={() => listState.removeView(view.id)}
      />
      {signedOut ? (
        <Notice
          title="GitHub isn’t signed in"
          body={`Run gh auth login on ${name}. The list fills in by itself.`}
        />
      ) : null}
      {unreadable.length > 0 ? (
        <Notice
          title={
            unreadable.every((entry) => entry.problem === 'unreachable')
              ? 'GitHub can’t be reached'
              : 'Some repos can’t be read'
          }
          body={`Missing here: ${unreadable.map((entry) => short(entry.repository)).join(', ')}.`}
        />
      ) : null}
      {error ? (
        <Notice
          title={value ? 'Couldn’t read the list again' : 'Couldn’t read the list'}
          body={value ? `This is the list from ${ago(value.readAt, now)}. ${error}` : error}
        />
      ) : null}
      {value === null && !error ? (
        <div
          aria-busy="true"
          aria-label="Reading from GitHub"
          className="flex flex-col gap-5 px-2 pt-7"
        >
          {['w-3/5', 'w-2/5', 'w-1/2'].map((width) => (
            <span key={width} className="flex flex-col gap-2">
              <span className={cn('h-3 rounded bg-hover motion-safe:animate-pulse', width)} />
              <span className="h-2.5 w-1/4 rounded bg-hover motion-safe:animate-pulse" />
            </span>
          ))}
        </div>
      ) : null}
      {groups.map(([group, items]) => (
        <section key={group} aria-label={group || 'Pull requests'} className="flex flex-col pt-5">
          {group ? (
            <h2 className={cn('flex gap-2 px-2 pb-1 text-ui-sm leading-5 font-normal', MUTED)}>
              {group}
              <span className={cn('tabular-nums', FAINT)}>{items.length}</span>
            </h2>
          ) : null}
          {items.map((entry) => (
            <Row key={entry.key} entry={entry} now={now} />
          ))}
        </section>
      ))}
      {value !== null && flat.length === 0 && !signedOut ? (
        <div className="flex flex-col items-start gap-2 px-2 pt-6">
          <p className={cn('text-ui-md', MUTED)}>
            {value.repositories.length === 0
              ? 'None of your projects is checked out from GitHub.'
              : 'No pull requests match.'}
          </p>
          {changed ? (
            <button
              type="button"
              onClick={() => setQuery(view.query)}
              className={cn(TOOL, '-ml-2')}
            >
              <span className="text-ui-sm">Clear filters</span>
            </button>
          ) : null}
        </div>
      ) : null}
      {truncated.length > 0 ? (
        <p className={cn('px-2 pt-5 text-ui-xs', FAINT)}>
          Only the 100 last updated of {truncated.map((e) => short(e.repository)).join(', ')} are
          listed.
        </p>
      ) : null}
    </Page>
  )
}

function Page({ end, children }: { end?: ReactNode; children: ReactNode }) {
  return (
    <div className="custom-scrollbar @container/list min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-[920px] flex-col px-6 pt-8 pb-16 @max-[36rem]/list:px-2">
        <header className="flex items-center gap-2 px-2 pb-3">
          <h1 className="flex-1 text-[20px] leading-7 font-medium text-[var(--basis-text-strong)]">
            Pull requests
          </h1>
          {end}
        </header>
        {children}
      </div>
    </div>
  )
}

function Notice({ title, body }: { title: string; body: string }) {
  return (
    <div role="status" className="px-2 pt-5">
      <p className="text-ui-md text-[var(--basis-text)]">{title}</p>
      <p className={cn('text-ui-sm [overflow-wrap:anywhere]', MUTED)}>{body}</p>
    </div>
  )
}

// ─── A row ──────────────────────────────────────────────────────────────────

/** At most this many blocks; past it they stand for shares. */
const BLOCKS = 12

/** A block a check, so three red out of ten look like that. */
function CheckBlocks({ counts }: { counts: PullRequestListItem['checkCounts'] }) {
  const { passing, failing, pending } = counts
  const total = passing + failing + pending
  if (total === 0) return null
  const scale = Math.min(1, BLOCKS / total)
  const share = (count: number) => (count === 0 ? 0 : Math.max(1, Math.round(count * scale)))
  const blocks = [
    ...Array.from({ length: share(passing) }, () => TONE.good),
    ...Array.from({ length: share(failing) }, () => TONE.bad),
    ...Array.from({ length: share(pending) }, () => TONE.idle),
  ]
  const words = [
    failing && `${failing} failed`,
    pending && `${pending} running`,
    passing && `${passing} passed`,
  ]
    .filter(Boolean)
    .join(', ')
  return (
    <span role="img" aria-label={`Checks: ${words}`} title={words} className="flex gap-0.5">
      {blocks.map((color, index) => (
        <span
          key={index}
          className={cn(
            'h-3 w-1.5 rounded-[2px]',
            color === TONE.idle && 'motion-safe:animate-pulse',
          )}
          style={{ background: color }}
        />
      ))}
    </span>
  )
}

function Row({ entry, now }: { entry: Entry; now: number }) {
  const navigation = usePullRequestNavigation()
  const { pr, standing, repo } = entry
  const meta = stateMeta(pr.state)
  const live = pr.state === 'open' || pr.state === 'draft'
  const session = pr.sessions[0]
  const threads = pr.unresolvedThreads
  const status = { color: toneInk(standing.tone) }
  return (
    <article className="group/pr relative flex min-w-0 items-center gap-3 rounded-lg px-2 py-2 transition-colors duration-100 hover:bg-[var(--basis-surface-hover)]">
      <meta.Icon
        size={15}
        weight="bold"
        className="mt-0.5 shrink-0 self-start"
        style={{ color: meta.color }}
        aria-label={meta.label}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <button
          type="button"
          onClick={() => navigation?.open(pr)}
          className="min-w-0 cursor-pointer text-left outline-none after:absolute after:inset-0 after:rounded-lg after:content-[''] focus-visible:after:outline-2 focus-visible:after:outline-ring"
        >
          <span className="block truncate text-[13px] leading-[18px] font-medium text-[var(--basis-text-strong)]">
            {pr.title ?? `Pull request #${pr.number}`}
          </span>
        </button>
        <span className={cn('flex min-w-0 items-center gap-2.5 text-ui-sm leading-4', MUTED)}>
          <span className="shrink-0 text-[var(--basis-text)] tabular-nums">#{pr.number}</span>
          <span className="min-w-0 truncate">{repo}</span>
          <span
            className={cn('min-w-0 truncate font-mono text-[11px] @max-[36rem]/list:hidden', FAINT)}
          >
            {pr.headRef}
          </span>
          <span className="hidden min-w-0 truncate @max-[36rem]/list:block" style={status}>
            {standing.text}
          </span>
        </span>
      </div>
      <div className="flex w-44 shrink-0 flex-col gap-0.5 @max-[36rem]/list:hidden">
        <span className="truncate text-ui-sm leading-[18px]" style={status}>
          {standing.text}
        </span>
        <span className={cn('flex h-4 items-center gap-2.5 text-ui-xs', FAINT)}>
          {live ? <CheckBlocks counts={pr.checkCounts} /> : null}
          {pr.additions === null ? null : (
            <span className="shrink-0 tabular-nums">
              +{pr.additions} −{pr.deletions ?? 0}
            </span>
          )}
          {threads > 0 ? (
            <span
              className="flex shrink-0 items-center gap-1 tabular-nums"
              title={`${threads} open comment${threads === 1 ? '' : 's'}`}
            >
              <ChatCircleIcon size={12} aria-hidden />
              {threads}
              <span className="sr-only"> open comments</span>
            </span>
          ) : null}
        </span>
      </div>
      <div className="flex w-16 shrink-0 flex-col items-end gap-0.5">
        <span className={cn('text-ui-xs leading-[18px] tabular-nums', FAINT)}>
          {ago(pr.updatedAt, now).replace(' ago', '')}
        </span>
        <span
          className="flex h-4 items-center"
          title={
            session
              ? `${providerName(session.providerId)}: ${session.title ?? 'New session'}`
              : undefined
          }
        >
          {session ? (
            <ProviderIcon providerId={session.providerId as ProviderId} className="size-3.5" />
          ) : null}
        </span>
      </div>
    </article>
  )
}

// ─── Filters ────────────────────────────────────────────────────────────────

type FilterProps = { all: readonly Entry[]; query: Query }

function valueIcon(field: FieldId, value: string, all: readonly Entry[]): ReactNode {
  if (field === 'agent' && value !== NO_AGENT) {
    const id = all
      .flatMap((entry) => entry.pr.sessions)
      .find((session) => providerName(session.providerId) === value)?.providerId
    return id ? (
      <ProviderIcon providerId={id as ProviderId} className="size-3 shrink-0" />
    ) : undefined
  }
  if (field === 'state') {
    const meta = stateMeta(value.toLowerCase() as PullRequestState)
    return <meta.Icon size={13} weight="bold" style={{ color: meta.color }} className="shrink-0" />
  }
  if (field === 'label') {
    const label = all.flatMap((entry) => entry.pr.labels).find((item) => item.name === value)
    return label ? (
      <span style={labelStyle(label.color)} className="shrink-0">
        <span className="block size-1.5 rounded-full bg-[var(--pr-label)]" />
      </span>
    ) : undefined
  }
  return undefined
}

const pickedOf = (query: Query, field: FieldId) =>
  query.filters.flatMap((filter) => (filter.field === field ? filter.values : []))

const valueItems = (
  all: readonly Entry[],
  query: Query,
  field: FieldId,
  picked = pickedOf(query, field),
): PickItem[] => {
  return valuesOf(all, query, field).map(([value, count]) => ({
    id: value,
    label: value,
    meta: count,
    icon: valueIcon(field, value, all),
    checked: picked.includes(value),
  }))
}

function Repos({ all, query }: FilterProps) {
  const picked = query.filters.find((filter) => filter.field === 'repo')
  const label = picked
    ? `${picked.not ? 'Not ' : ''}${picked.values.length > 1 ? `${picked.values.length} repos` : picked.values[0]}`
    : 'All repos'
  return (
    <PickMenu
      width={260}
      trigger={
        <button type="button" className={cn(TOOL, 'text-[var(--basis-text)]')}>
          <span className="max-w-40 truncate text-ui-sm">{label}</span>
          <CaretDownIcon size={10} aria-hidden className={FAINT} />
        </button>
      }
    >
      {() => (
        <PickList
          multi
          label="Repos"
          search="Choose repos"
          items={valueItems(all, query, 'repo')}
          onPick={(value) => setQuery(toggleValue(query, 'repo', value))}
          footer={
            picked ? (
              <PickFooter
                onClick={() =>
                  setQuery({
                    ...query,
                    filters: query.filters.filter((filter) => filter.field !== 'repo'),
                  })
                }
              >
                Show all repos
              </PickFooter>
            ) : undefined
          }
        />
      )}
    </PickMenu>
  )
}

/** Words narrow the list as they are typed; what names a filter is offered as one. */
function Search({ all, query }: FilterProps) {
  const [focus, setFocus] = useState(false)
  const [at, setAt] = useState(-1)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const typing = (event.target as HTMLElement | null)?.closest?.(
        'input,textarea,[contenteditable=true],[role=dialog]',
      )
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey || typing) return
      event.preventDefault()
      input.current?.focus()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
  const last = readLastWord(query.text)
  const found = suggest(all, query)
  const open = focus && found.length > 0
  const pick = (index: number) => {
    const { field, value } = found[index]!
    setQuery(toggleValue({ ...query, text: last.before }, field.id, value, last.not))
    setAt(-1)
  }
  return (
    <div className="relative flex h-7 min-w-40 flex-1 items-center rounded-md bg-hover text-ui-sm focus-within:shadow-[inset_0_0_0_1px_var(--basis-border-strong)] @max-[30rem]/list:order-last @max-[30rem]/list:basis-full">
      <MagnifyingGlassIcon size={13} aria-hidden className={cn('ml-2 shrink-0', FAINT)} />
      <input
        ref={input}
        value={query.text}
        role="combobox"
        aria-expanded={open}
        aria-controls="pull-request-suggestions"
        aria-label="Search pull requests"
        placeholder="Search, or type repo: checks: label:"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          setQuery({ ...query, text: event.target.value })
          setAt(-1)
        }}
        onFocus={() => setFocus(true)}
        onBlur={() => setFocus(false)}
        onKeyDown={(event) => {
          if (open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault()
            const step = event.key === 'ArrowDown' ? 1 : -1
            setAt(at < 0 && step < 0 ? found.length - 1 : (at + step + found.length) % found.length)
          } else if (
            open &&
            (event.key === 'Tab' || event.key === 'Enter') &&
            (at >= 0 || last.field)
          ) {
            event.preventDefault()
            pick(Math.max(0, at))
          } else if (event.key === 'Escape') {
            if (query.text) setQuery({ ...query, text: '' })
            else input.current?.blur()
          } else if (event.key === 'Backspace' && !query.text && query.filters.length > 0) {
            setQuery({ ...query, filters: query.filters.slice(0, -1) })
          }
        }}
        className="h-full min-w-0 flex-1 bg-transparent px-2 text-[12px]! text-[var(--basis-text)] outline-none placeholder:text-[var(--basis-text-faint)]"
      />
      {query.text ? (
        <button
          type="button"
          aria-label="Clear search"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setQuery({ ...query, text: '' })}
          className={cn('mr-1 grid size-5 cursor-pointer place-items-center rounded', MUTED, FOCUS)}
        >
          <XIcon size={10} aria-hidden />
        </button>
      ) : null}
      {open ? (
        <div
          id="pull-request-suggestions"
          role="listbox"
          aria-label="Filters"
          className="absolute top-full left-0 z-50 mt-1 w-full max-w-80 min-w-60 rounded-float bg-float p-1 shadow-float"
        >
          {found.map(({ field, value, count }, index) => (
            <div
              key={`${field.id}:${value}`}
              role="option"
              aria-selected={index === at}
              onMouseDown={(event) => {
                event.preventDefault()
                pick(index)
              }}
              onPointerMove={() => setAt(index)}
              className={cn(
                'flex h-7 cursor-pointer items-center gap-2 rounded-md px-2 text-ui-sm',
                index === at && 'bg-hover',
              )}
            >
              <span className={cn('shrink-0', FAINT)}>
                {field.label}
                {last.not ? ' not' : ''}
              </span>
              <span className="min-w-0 flex-1 truncate text-[var(--basis-text)]">{value}</span>
              <span className={cn('text-ui-xs tabular-nums', FAINT)}>{count}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** What to filter by, then which; its search looks through both at once. */
function AddFilter({ all, query }: FilterProps) {
  const [field, setField] = useState<FieldId | null>(null)
  const items: PickItem[] = field
    ? valueItems(all, query, field)
    : FIELDS.map((item) => ({
        id: item.id,
        label: item.label,
        words: valuesOf(all, query, item.id)
          .map(([value]) => value)
          .join(' '),
        meta: pickedOf(query, item.id).length || undefined,
      }))
  return (
    <PickMenu
      width={250}
      onOpenChange={(open) => open && setField(null)}
      trigger={
        <button type="button" className={TOOL}>
          <FunnelSimpleIcon size={14} aria-hidden />
          <span className="text-ui-sm">Filter</span>
        </button>
      }
    >
      {() => (
        <FocusOnChange key={field ?? 'fields'}>
          <PickList
            multi={field !== null}
            label={field ? fieldOf(field).label : 'Filters'}
            search={field ? fieldOf(field).label : 'Filter by'}
            items={items}
            onPick={(id) =>
              field ? setQuery(toggleValue(query, field, id)) : setField(id as FieldId)
            }
            footer={
              field ? (
                <PickFooter onClick={() => setField(null)}>Another filter</PickFooter>
              ) : undefined
            }
          />
        </FocusOnChange>
      )}
    </PickMenu>
  )
}

/** The menu's next list has a field of its own; the keyboard goes with it. */
function FocusOnChange({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => ref.current?.querySelector('input')?.focus(), [])
  return (
    <div ref={ref} className="flex max-h-[inherit] min-h-0 flex-col">
      {children}
    </div>
  )
}

const GROUPS: [Group, string][] = [
  ['next', 'What’s next'],
  ['repo', 'Repo'],
  ['author', 'Author'],
  ['none', 'Nothing'],
]
const SORTS: [Sort, string][] = [
  ['updated', 'Last updated'],
  ['created', 'Newest'],
  ['size', 'Largest'],
]

function Display({ query }: { query: Query }) {
  return (
    <PickMenu
      width={200}
      align="end"
      trigger={
        <button
          type="button"
          aria-label="Group and sort"
          title="Group and sort"
          className={cn(TOOL, 'w-7 justify-center px-0')}
        >
          <SlidersHorizontalIcon size={14} aria-hidden />
        </button>
      }
    >
      {() => (
        <PickList
          label="Group and sort"
          items={[
            ...GROUPS.map(([id, label], index) => ({
              id: `group:${id}`,
              label,
              checked: query.group === id,
              ...(index === 0 ? { section: 'Group by' } : {}),
            })),
            ...SORTS.map(([id, label], index) => ({
              id: `sort:${id}`,
              label,
              checked: query.sort === id,
              ...(index === 0 ? { section: 'Sort by' } : {}),
            })),
          ]}
          onPick={(picked) => {
            const [kind, id] = picked.split(':')
            setQuery(
              kind === 'group' ? { ...query, group: id as Group } : { ...query, sort: id as Sort },
            )
          }}
        />
      )}
    </PickMenu>
  )
}

/** The filters in force once they differ from the view's; each part changes where it stands. */
function Chips({
  all,
  query,
  changed,
  saved,
  onReset,
  onRemove,
}: FilterProps & {
  changed: boolean
  /** The open view is one the person made. */
  saved: boolean
  onReset: () => void
  onRemove: () => void
}) {
  const [naming, setNaming] = useState<string | null>(null)
  if (!changed && !saved) return null
  const remove = (filter: Filter) =>
    setQuery({ ...query, filters: query.filters.filter((item) => item !== filter) })
  const part = cn('h-6 cursor-pointer px-1.5 hover:bg-hover hover:text-[var(--basis-text)]', FOCUS)
  return (
    <div className="flex flex-wrap items-center gap-1 px-1 pt-2">
      {query.filters.map((filter) => {
        const field = fieldOf(filter.field)
        // A field may have an "is" and an "is not"; turning one round keeps its chip.
        const second = query.filters.find((item) => item.field === filter.field) !== filter
        return (
          <span
            key={second ? `${filter.field} 2` : filter.field}
            className={cn(
              'flex h-6 max-w-full min-w-0 items-center overflow-hidden rounded-md bg-hover',
              MUTED,
            )}
          >
            <span className="shrink-0 pl-2 text-ui-xs">{field.label}</span>
            <button
              type="button"
              title="Switch between is and is not"
              onClick={() => setQuery(flipFilter(query, filter))}
              className={cn(part, 'shrink-0')}
            >
              <span className="text-ui-xs">{filter.not ? 'is not' : 'is'}</span>
            </button>
            <PickMenu
              width={250}
              trigger={
                <button type="button" className={cn(part, 'min-w-0 text-[var(--basis-text)]')}>
                  <span className="block max-w-56 truncate text-ui-xs">
                    {filter.values.length > 2
                      ? `${filter.values.length} of them`
                      : filter.values.join(' or ')}
                  </span>
                </button>
              }
            >
              {() => (
                <PickList
                  multi
                  label={field.label}
                  search={field.label}
                  items={valueItems(all, query, filter.field, filter.values)}
                  onPick={(value) => setQuery(toggleValue(query, filter.field, value, filter.not))}
                />
              )}
            </PickMenu>
            <button
              type="button"
              aria-label={`Remove ${field.label} filter`}
              onClick={() => remove(filter)}
              className={cn(part, 'shrink-0')}
            >
              <XIcon size={9} aria-hidden />
            </button>
          </span>
        )
      })}
      {naming !== null ? (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            if (!naming.trim()) return
            listState.saveView(naming.trim())
            setNaming(null)
          }}
          className="flex items-center gap-1"
        >
          <input
            autoFocus
            value={naming}
            maxLength={60}
            onChange={(event) => setNaming(event.target.value)}
            onKeyDown={(event) => event.key === 'Escape' && setNaming(null)}
            aria-label="Name this view"
            placeholder="Name this view"
            className="h-6 w-32 rounded-md bg-hover px-2 text-[11px]! text-[var(--basis-text)] outline-none placeholder:text-[var(--basis-text-faint)] focus:shadow-[inset_0_0_0_1px_var(--basis-border-strong)]"
          />
          <button
            type="submit"
            disabled={!naming.trim()}
            className={cn(TOOL, 'h-6 disabled:opacity-40')}
          >
            <span className="text-ui-xs">Save</span>
          </button>
        </form>
      ) : (
        <>
          {changed ? (
            <>
              <button type="button" onClick={onReset} className={cn(TOOL, 'h-6')}>
                <span className="text-ui-xs">Reset</span>
              </button>
              <button type="button" onClick={() => setNaming('')} className={cn(TOOL, 'h-6')}>
                <span className="text-ui-xs">Save as view</span>
              </button>
            </>
          ) : null}
          {saved && !changed ? (
            <button type="button" onClick={onRemove} className={cn(TOOL, 'h-6')}>
              <span className="text-ui-xs">Delete view</span>
            </button>
          ) : null}
        </>
      )}
    </div>
  )
}
