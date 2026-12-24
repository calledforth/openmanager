import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowRightIcon,
  ArrowsClockwiseIcon,
  CaretDownIcon,
  CaretRightIcon,
} from '@phosphor-icons/react'
import type { ProviderId } from '@agentpack/contract'
import type { EnvironmentState } from '@openmanager/environment-client'
import type {
  PullRequestAction,
  PullRequestCheck,
  PullRequestDetail,
  PullRequestFile,
  PullRequestListItem,
  PullRequestProblem,
  PullRequestSummary,
  PullRequestThread,
  PullRequestView,
} from '@openmanager/protocol'
import { cn } from '../../lib/utils'
import { useNow } from '../../lib/relative-time'
import { AskAgentContext, leaveAsk, useAskAgent } from '../../lib/pull-requests/ask-agent'
import {
  sameTarget,
  usePullRequestNavigation,
  type PullRequestTarget,
} from '../../lib/pull-requests/navigation'
import { verdictOf, type Verdict, type VerdictAct } from '../../lib/pull-requests/standing'
import {
  actionError,
  useListedPullRequest,
  usePullRequestList,
  usePullRequestView,
} from '../../lib/pull-requests/use-pages'
import {
  usePullRequestDetail,
  useSessionPullRequests,
} from '../../lib/pull-requests/use-pull-requests'
import { useEnvironmentState } from '../../providers/environment-client'
import { useSidebarData } from '../../providers/sidebar-provider'
import { PaneColumn } from '../chat/PaneColumn'
import { Button } from '../fluid/ui/button'
import { Markdown } from '../markdown/Markdown'
import { formatElapsed, providerName } from '../parts/subagent-card'
import { ProviderIcon } from '../providers/ProviderIcon'
import { SessionBusyLoader } from '../sidebar/SessionBusyLoader'
import { PickList, PickMenu } from '../ui/PickMenu'
import { AskBar } from './AskBar'
import { CHECK_RUN, REVIEWER_STATE, ago, labelStyle, stateMeta } from './pull-request-status'
import { FAINT, FOCUS, MUTED, ToneGlyph } from './tone'

/**
 * One pull request on a page of its own, laid out as the chat is: whether it
 * can merge and what that rests on in the column at the right, and on the
 * page what it is, what was said about it and what it changes.
 */

// ─── What the page holds ────────────────────────────────────────────────────

export interface PullRequestPageState {
  target: PullRequestTarget
  /** Everything about it, once read. */
  view: PullRequestView | null
  /** The environment is too old for more than the basics, and for acting on it. */
  basic: boolean
  /** What was known of it before, to show while it is read. */
  known: PullRequestSummary | PullRequestListItem | null
  problem: PullRequestProblem | null
  error: string | null
  loading: boolean
  /** `view` is from before GitHub, or the environment, stopped answering. */
  stale: boolean
  refresh: () => void
  /** Null where nothing can be done to it from here. */
  run: ((action: PullRequestAction) => void) | null
  /** The action under way. */
  busy: PullRequestAction | null
  /** Why the last one was not done. */
  failure: string | null
}

/** An older environment's detail, as far as it goes: nothing it lacks is claimed. */
function viewFromDetail(detail: PullRequestDetail): PullRequestView {
  const { linkedAt: _linkedAt, syncedAt, problem: _problem, ...rest } = detail
  return {
    ...rest,
    headSha: 'unknown',
    mergedAt: null,
    mergedBy: null,
    closedAt: null,
    merge: {
      mergeable: 'unknown',
      state: 'unknown',
      autoMerge: null,
      queuePosition: null,
      behindBy: null,
      methods: [],
      queue: false,
    },
    stackedOn: null,
    checkRunsTotal: detail.checkRunsTotal ?? detail.checkRuns.length,
    checkRuns: detail.checkRuns.map((run, index) => ({
      ...run,
      id: `${index}`,
      required: false,
      startedAt: null,
      completedAt: null,
      reason: null,
      rerunnable: false,
    })),
    threads: [],
    files: [],
    filesTotal: detail.changedFiles ?? 0,
    viewer: {
      login: '-',
      canMerge: false,
      canMergeAsAdmin: false,
      canAutoMerge: false,
      canUpdateBranch: false,
      canUpdate: false,
      canReopen: false,
      canDeleteBranch: false,
    },
    sessions: [],
    readAt: syncedAt ?? detail.linkedAt,
  }
}

export function usePullRequestPage(
  target: PullRequestTarget,
  sessionId: string | null,
): PullRequestPageState {
  const page = usePullRequestView(target)
  const listed = useListedPullRequest(target)
  const linked = useSessionPullRequests(null, sessionId)
  const summary = linked.find((pr) => sameTarget(pr, target)) ?? null
  const old = usePullRequestDetail(
    null,
    sessionId,
    page.supported ? null : (summary?.repository ?? null),
    page.supported ? null : target.number,
  )
  const [busy, setBusy] = useState<PullRequestAction | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const { act, supported } = page
  const run = useCallback(
    (action: PullRequestAction) => {
      setBusy(action)
      setFailure(null)
      act(action)
        .catch((error: unknown) => setFailure(actionError(error)))
        .finally(() => setBusy(null))
    },
    [act],
  )
  if (!supported) {
    return {
      target,
      view: old.detail ? viewFromDetail(old.detail) : null,
      basic: true,
      known: summary,
      problem: summary?.problem ?? null,
      error: old.error,
      loading: old.loading,
      stale: summary?.problem === 'unreachable',
      refresh: () => undefined,
      run: null,
      busy: null,
      failure: null,
    }
  }
  return {
    target,
    view: page.view,
    basic: false,
    known: listed ?? summary,
    problem: page.problem,
    error: page.error,
    loading: page.loading,
    stale: page.stale,
    refresh: page.refresh,
    run,
    busy,
    failure,
  }
}

// ─── The page ───────────────────────────────────────────────────────────────

export function PullRequestPage({
  state,
  column,
}: {
  state: PullRequestPageState
  /** Whether the status has its column; without it the page starts with it. */
  column: boolean
}) {
  const { view } = state
  return (
    <div data-page className="custom-scrollbar min-h-0 flex-1 overflow-y-auto">
      <article className="chat-column flex flex-col gap-8 px-6 pt-8 pb-24">
        <Head state={state} />
        {column ? null : <PullRequestStatus state={state} inline />}
        {view ? (
          <>
            <Description view={view} />
            {view.threads.length > 0 ? (
              <Section title="Comments" meta={commentsFact(view)}>
                <Threads threads={view.threads} number={view.number} />
              </Section>
            ) : null}
            {view.files.length > 0 ? (
              <Section title="Files" meta={view.filesTotal}>
                <Files view={view} />
              </Section>
            ) : null}
          </>
        ) : state.problem || state.error ? null : (
          <div aria-busy="true" aria-label="Reading from GitHub" className="flex flex-col gap-3">
            <Bone className="w-2/3" />
            <Bone className="w-1/2" />
            <Bone className="mt-4 w-full" />
            <Bone className="w-5/6" />
            <Bone className="w-3/5" />
          </div>
        )}
      </article>
    </div>
  )
}

function Bone({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={cn('block h-3 rounded bg-[var(--hover)] motion-safe:animate-pulse', className)}
    />
  )
}

function Section({
  title,
  meta,
  action,
  children,
}: {
  title: string
  meta?: ReactNode
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 items-baseline gap-2">
        <h2 className="text-ui-sm leading-5 font-medium text-[var(--basis-text)]">{title}</h2>
        {meta !== undefined ? (
          <span className={cn('min-w-0 truncate text-ui-sm', FAINT)}>{meta}</span>
        ) : null}
        {action ? <span className="ml-auto shrink-0">{action}</span> : null}
      </div>
      {children}
    </section>
  )
}

/** A quiet word that does something. */
function Word({
  onClick,
  children,
  disabled,
  label,
}: {
  onClick: () => void
  children: ReactNode
  disabled?: boolean
  label?: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      className={cn(
        'cursor-pointer self-start rounded hover:text-[var(--basis-text)] disabled:cursor-default disabled:opacity-50',
        MUTED,
        FOCUS,
      )}
    >
      <span className="text-ui-xs">{children}</span>
    </button>
  )
}

function Head({ state }: { state: PullRequestPageState }) {
  const now = useNow()
  const pr = state.view ?? state.known
  const { repository, number } = state.target
  const meta = stateMeta(pr?.state ?? null)
  const author = pr && 'author' in pr ? pr.author : null
  const createdAt = pr && 'createdAt' in pr ? pr.createdAt : null
  return (
    <header className="flex min-w-0 flex-col gap-2">
      <h1 className="text-[20px] leading-7 font-medium text-[var(--basis-text-strong)] [overflow-wrap:anywhere]">
        {pr?.title ?? `Pull request #${number}`}
      </h1>
      <div
        className={cn(
          'flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-ui-sm leading-5',
          MUTED,
        )}
      >
        {pr?.state ? (
          <span
            className="flex items-center gap-1.5"
            style={{ color: `color-mix(in srgb, ${meta.color} 78%, var(--basis-text))` }}
          >
            <meta.Icon size={13} weight="bold" aria-hidden />
            {meta.label}
          </span>
        ) : null}
        <span className="tabular-nums">
          {pr ? '' : `${repository} `}#{number}
        </span>
        {pr?.additions !== null && pr?.additions !== undefined ? (
          <span className="tabular-nums">
            <span style={{ color: 'var(--basis-status-done)' }}>+{pr.additions}</span>{' '}
            <span style={{ color: 'var(--basis-status-error)' }}>−{pr.deletions ?? 0}</span>
          </span>
        ) : null}
        {author ? (
          <span>
            {author.login}
            {createdAt ? `, ${ago(createdAt, now)}` : null}
          </span>
        ) : null}
        {pr && 'headRef' in pr && pr.headRef ? (
          <Branches head={pr.headRef} base={pr.baseRef} />
        ) : null}
      </div>
    </header>
  )
}

function Branches({ head, base }: { head: string; base: string | null }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1200)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <span className="flex max-w-full min-w-0 items-center gap-1.5 font-mono text-[11px]">
      <button
        type="button"
        title="Copy branch name"
        onClick={() =>
          void navigator.clipboard?.writeText(head).then(
            () => setCopied(true),
            () => undefined,
          )
        }
        className={cn(
          'min-w-0 cursor-pointer truncate rounded hover:text-[var(--basis-text)]',
          FOCUS,
        )}
      >
        {copied ? 'Copied' : head}
      </button>
      {base ? (
        <>
          <ArrowRightIcon size={10} className={cn('shrink-0', FAINT)} aria-label="into" />
          <span className="min-w-0 truncate">{base}</span>
        </>
      ) : null}
    </span>
  )
}

const withoutHtmlComments = (text: string) => text.replace(/<!--[\s\S]*?-->/g, '').trim()
const PROSE =
  'text-[13px] leading-[1.6] [&_h1]:text-[15px] [&_h2]:text-[14px] [&_h3]:text-[13px] [&_h4]:text-[13px]'

function Description({ view }: { view: PullRequestView }) {
  const ask = useAskAgent()
  const body = withoutHtmlComments(view.body)
  if (body) return <Markdown className={PROSE}>{body}</Markdown>
  return (
    <p className={cn('text-ui-sm', MUTED)}>
      No description.{' '}
      {ask && (view.state === 'open' || view.state === 'draft') ? (
        <button
          type="button"
          onClick={() =>
            ask(
              `#${view.number} has no description. Write one from the diff: what changed, why, and how to check it.`,
            )
          }
          className={cn(
            'cursor-pointer rounded text-[var(--basis-text)] underline decoration-[var(--basis-border-strong)] underline-offset-2',
            FOCUS,
          )}
        >
          Have the agent write one
        </button>
      ) : null}
    </p>
  )
}

// ─── Comments ───────────────────────────────────────────────────────────────

const onLine = (thread: PullRequestThread) => thread.path !== null
const isOpen = (thread: PullRequestThread) => onLine(thread) && !thread.resolved

function commentsFact(view: PullRequestView): string {
  const open = view.threads.filter(isOpen).length
  if (open) return `${open} open`
  return view.threads.some(onLine) ? 'all resolved' : `${view.threads.length}`
}

function Threads({ threads, number }: { threads: readonly PullRequestThread[]; number: number }) {
  const [showResolved, setShowResolved] = useState(false)
  const resolved = threads.filter((thread) => onLine(thread) && thread.resolved)
  const shown = [
    ...threads.filter(isOpen),
    ...threads.filter((thread) => !onLine(thread)),
    ...(showResolved ? resolved : []),
  ]
  return (
    <div className="flex flex-col gap-5">
      {shown.map((thread) => (
        <Thread key={thread.id} thread={thread} number={number} />
      ))}
      {resolved.length > 0 ? (
        <Word onClick={() => setShowResolved(!showResolved)}>
          {showResolved ? 'Hide resolved' : `${resolved.length} resolved`}
        </Word>
      ) : null}
    </div>
  )
}

function Thread({ thread, number }: { thread: PullRequestThread; number: number }) {
  const ask = useAskAgent()
  const now = useNow()
  const at = thread.path ? `${thread.path}${thread.line ? `:${thread.line}` : ''}` : null
  const said = thread.comments
    .map((comment) => `${comment.author?.login ?? 'Someone'}: ${withoutHtmlComments(comment.body)}`)
    .join('\n')
  return (
    <article className="flex min-w-0 flex-col gap-2">
      {thread.comments.map((comment, index) => (
        <div key={index} className={cn('flex min-w-0 flex-col gap-1', index > 0 && 'pl-4')}>
          <div className={cn('flex min-w-0 items-baseline gap-2 text-ui-xs', FAINT)}>
            <span className="shrink-0 text-ui-sm text-[var(--basis-text)]">
              {comment.author?.login ?? 'Someone'}
            </span>
            <span className="min-w-0 flex-1 truncate font-mono text-[11px]" title={at ?? undefined}>
              {index === 0 && at ? at.split('/').at(-1) : null}
            </span>
            <span className="shrink-0">
              {index === 0 && thread.resolved
                ? 'Resolved'
                : index === 0 && thread.outdated
                  ? 'Outdated'
                  : ago(comment.createdAt, now)}
            </span>
          </div>
          <Clamp>
            <Markdown className={cn(PROSE, thread.resolved && MUTED)}>
              {withoutHtmlComments(comment.body) || '…'}
            </Markdown>
          </Clamp>
        </div>
      ))}
      {ask && !thread.resolved ? (
        <Word
          onClick={() =>
            ask(
              at
                ? `On #${number}, at ${at}:\n${said}\nAddress it and push.`
                : `On #${number}:\n${said}\nAddress it and push.`,
            )
          }
        >
          Send to agent
        </Word>
      ) : null}
    </article>
  )
}

const CLAMP = 176

/** Long comments (a review bot's, mostly) show their start until asked for more. */
function Clamp({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const [long, setLong] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const inner = ref.current
    if (!inner || typeof ResizeObserver === 'undefined') return
    // Enough past the fold to be worth folding.
    const measure = () => setLong(inner.offsetHeight > CLAMP + 60)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(inner)
    return () => observer.disconnect()
  }, [])
  const folded = long && !open
  return (
    <>
      <div
        className={cn(
          folded &&
            'overflow-hidden [mask-image:linear-gradient(#000_calc(100%-48px),transparent)]',
        )}
        style={folded ? { maxHeight: CLAMP } : undefined}
      >
        <div ref={ref}>{children}</div>
      </div>
      {long ? <Word onClick={() => setOpen(!open)}>{open ? 'Show less' : 'Show more'}</Word> : null}
    </>
  )
}

// ─── Files ──────────────────────────────────────────────────────────────────

/** A first file longer than this stays folded: it would push the rest off the page. */
const FIRST_OPEN_LINES = 80

function Files({ view }: { view: PullRequestView }) {
  const { files, filesTotal, url } = view
  const [open, setOpen] = useState<ReadonlySet<string>>(() => {
    const first = files.find((file) => file.patch)
    return new Set(first && first.patch!.split('\n').length <= FIRST_OPEN_LINES ? [first.path] : [])
  })
  const toggle = (path: string) =>
    setOpen((current) => {
      const next = new Set(current)
      if (!next.delete(path)) next.add(path)
      return next
    })
  return (
    <ul className="flex flex-col">
      {files.map((file) => (
        <FileRow
          key={file.path}
          file={file}
          open={open.has(file.path)}
          onToggle={() => toggle(file.path)}
        />
      ))}
      {filesTotal > files.length ? (
        <li className="pt-1">
          <a
            href={`${url}/files`}
            target="_blank"
            rel="noreferrer"
            className={cn('rounded text-ui-xs hover:text-[var(--basis-text)]', MUTED, FOCUS)}
          >
            {filesTotal - files.length} more on GitHub
          </a>
        </li>
      ) : null}
    </ul>
  )
}

const FILE_WORD: Record<PullRequestFile['status'], string> = {
  added: 'New ',
  removed: 'Deleted ',
  renamed: 'Moved ',
  modified: '',
}

function FileRow({
  file,
  open,
  onToggle,
}: {
  file: PullRequestFile
  open: boolean
  onToggle: () => void
}) {
  const cut = file.path.lastIndexOf('/') + 1
  const shown = open && file.patch !== null
  return (
    <li className="flex min-w-0 flex-col">
      <button
        type="button"
        aria-expanded={file.patch === null ? undefined : shown}
        disabled={file.patch === null}
        onClick={onToggle}
        title={
          file.patch === null && file.status !== 'renamed'
            ? `${file.path}\nBinary, or too large to show here`
            : file.previousPath
              ? `${file.path}\nMoved from ${file.previousPath}`
              : file.path
        }
        className={cn(
          '-mx-1.5 flex h-7 min-w-0 items-center gap-2 rounded-md px-1.5 text-left enabled:cursor-pointer enabled:hover:bg-hover',
          FOCUS,
        )}
      >
        <CaretRightIcon
          size={10}
          aria-hidden
          className={cn(
            'shrink-0 transition-transform duration-150',
            FAINT,
            shown && 'rotate-90',
            file.patch === null && 'opacity-0',
          )}
        />
        <span className="flex min-w-0 flex-1 items-baseline gap-1.5 text-ui-sm">
          <span className="min-w-0 shrink-0 truncate text-[var(--basis-text)]">
            {file.path.slice(cut)}
          </span>
          <span className={cn('min-w-0 truncate text-ui-xs', FAINT)}>
            {file.path.slice(0, Math.max(0, cut - 1))}
          </span>
        </span>
        <span className={cn('shrink-0 text-ui-xs tabular-nums', MUTED)}>
          {FILE_WORD[file.status]}+{file.additions} −{file.deletions}
        </span>
      </button>
      {shown ? <Diff text={file.patch!} /> : null}
    </li>
  )
}

const LINE_FILL: Record<string, string> = {
  '+': 'var(--basis-status-done-wash)',
  '-': 'var(--basis-status-error-wash)',
}

function Diff({ text }: { text: string }) {
  return (
    <pre className="custom-scrollbar my-1 overflow-x-auto rounded-lg bg-[var(--basis-surface)] py-2 font-mono text-[11px] leading-[18px]">
      <code className="block w-max min-w-full">
        {text.split('\n').map((line, index) => (
          <span
            key={index}
            className={cn('block px-3', line[0] === '@' ? FAINT : 'text-[var(--basis-text)]')}
            style={{ background: LINE_FILL[line[0] ?? ''] }}
          >
            {line || ' '}
          </span>
        ))}
      </code>
    </pre>
  )
}

// ─── The status ─────────────────────────────────────────────────────────────

const selectEnvironmentName = (state: EnvironmentState) =>
  state.environment?.name ?? 'the environment'

/** What stands in the way of reading it, or of trusting what is held. */
function useTrouble(state: PullRequestPageState): Omit<Verdict, 'situation' | 'acts'> | null {
  const name = useEnvironmentState(selectEnvironmentName)
  const now = useNow()
  const { problem, error, view, stale } = state
  if (problem === 'not_signed_in') {
    return {
      tone: 'warn',
      title: 'GitHub isn’t signed in',
      body: `Run \`gh auth login\` on ${name}. This page fills in by itself.`,
    }
  }
  if (problem === 'not_found') {
    return {
      tone: 'warn',
      title: 'Not found on GitHub',
      body: `It was deleted, or the GitHub account on ${name} can’t see it.`,
    }
  }
  if (view && !stale) return null
  if (!problem && !error) return null
  return {
    tone: 'warn',
    title: problem === 'unreachable' ? 'GitHub can’t be reached' : 'Couldn’t read it from GitHub',
    body: view ? `Everything here is from ${ago(view.readAt, now)}.` : (error ?? undefined),
  }
}

/** Whether it can merge, then what that rests on. */
export function PullRequestStatus({
  state,
  inline = false,
}: {
  state: PullRequestPageState
  /** On the page itself rather than in its column. */
  inline?: boolean
}) {
  const now = useNow()
  const trouble = useTrouble(state)
  const { view, basic } = state
  const verdict: Omit<Verdict, 'situation'> | null = trouble
    ? { ...trouble, acts: [] }
    : view && !basic
      ? verdictOf(view, now)
      : null
  if (!view && !verdict) return null
  return (
    <div data-page className={cn('flex flex-col gap-6', !inline && 'px-2')}>
      {verdict ? (
        <Answer
          verdict={verdict}
          state={state}
          stacked={!inline}
          onRetry={trouble && !basic ? state.refresh : undefined}
        />
      ) : null}
      {basic && view ? (
        <p className={cn('text-ui-sm leading-[18px]', MUTED)}>
          Update this environment’s server to see comments and files, and to merge from here.
        </p>
      ) : null}
      {view ? (
        <div
          className={cn(
            'flex flex-col gap-6',
            inline &&
              '@min-[34rem]/full:grid @min-[34rem]/full:grid-cols-2 @min-[34rem]/full:gap-x-10',
          )}
        >
          <Checks view={view} state={state} trusted={!trouble} />
          <div className="flex min-w-0 flex-col gap-6">
            <Section title="Review">
              <Reviewers view={view} />
            </Section>
            <Branch view={view} />
            {view.sessions.length > 0 ? (
              <Section title={view.sessions.length > 1 ? 'Agents' : 'Agent'}>
                <Sessions view={view} />
              </Section>
            ) : null}
            {view.labels.length > 0 ? (
              <Section title="Labels">
                <ul className="flex flex-wrap gap-x-3 gap-y-1 text-ui-sm text-[var(--basis-text)]">
                  {view.labels.map((label) => (
                    <li
                      key={label.name}
                      style={labelStyle(label.color)}
                      className="flex items-center gap-1.5"
                    >
                      <span aria-hidden className="size-1.5 rounded-full bg-[var(--pr-label)]" />
                      {label.name}
                    </li>
                  ))}
                </ul>
              </Section>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}

/** The answer first: can this merge, if not why, and what to do about it. */
function Answer({
  verdict,
  state,
  stacked,
  onRetry,
}: {
  verdict: Omit<Verdict, 'situation'>
  state: PullRequestPageState
  /** In the narrow column: buttons one under the other. */
  stacked: boolean
  onRetry?: () => void
}) {
  const ask = useAskAgent()
  const { run, busy, failure } = state
  const [confirming, setConfirming] = useState<{
    label: string
    question: string
    action: PullRequestAction
  } | null>(null)
  // What was asked about is no longer what stands there.
  const title = verdict.title
  useEffect(() => setConfirming(null), [title])
  const press = ({ label, action, confirm }: Omit<VerdictAct, 'others'>) => {
    if (confirm) setConfirming({ label, question: confirm, action })
    else run?.(action)
  }
  const acts = run ? verdict.acts : []
  const buttons = cn(
    'flex flex-wrap items-center gap-2',
    stacked ? 'flex-col items-stretch' : 'pl-[22px]',
  )
  return (
    <section aria-label="Status" className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 items-start gap-2">
        <span className="flex h-5 w-3.5 shrink-0 items-center justify-center">
          <ToneGlyph tone={verdict.tone} />
        </span>
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className="text-ui-md leading-5 font-medium text-[var(--basis-text-strong)] [overflow-wrap:anywhere]">
            {verdict.title}
          </h2>
          {verdict.body ? (
            <p className={cn('text-ui-sm leading-[18px] [overflow-wrap:anywhere]', MUTED)}>
              <Code text={verdict.body} />
            </p>
          ) : null}
        </div>
      </div>
      {confirming ? (
        <div role="group" aria-label="Confirm" className="flex flex-col gap-2">
          <p
            className={cn(
              'text-ui-sm leading-[18px] text-[var(--basis-text)] [overflow-wrap:anywhere]',
              !stacked && 'pl-[22px]',
            )}
          >
            {confirming.question}
          </p>
          <div className={buttons}>
            <Button
              size="compact"
              autoFocus
              onClick={() => {
                setConfirming(null)
                run?.(confirming.action)
              }}
            >
              {confirming.label}
            </Button>
            <Button size="compact" variant="tertiary" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (ask && verdict.ask) || acts.length > 0 || onRetry ? (
        <div className={buttons}>
          {ask && verdict.ask ? (
            <Button size="compact" onClick={() => ask(verdict.ask!.text)}>
              {verdict.ask.label}
            </Button>
          ) : null}
          {acts.map((act, index) => (
            <ActButton
              key={act.label}
              act={act}
              primary={index === 0 && !(ask && verdict.ask) && isStep(act.action)}
              busy={busy}
              stacked={stacked}
              onPress={press}
            />
          ))}
          {onRetry ? (
            <Button size="compact" variant="tertiary" disabled={state.loading} onClick={onRetry}>
              {state.loading ? 'Trying…' : 'Try again'}
            </Button>
          ) : null}
        </div>
      ) : null}
      {failure ? (
        <p
          role="alert"
          className={cn(
            'text-ui-sm leading-[18px] [overflow-wrap:anywhere]',
            !stacked && 'pl-[22px]',
          )}
          style={{ color: 'color-mix(in srgb, var(--basis-status-error) 78%, var(--basis-text))' }}
        >
          {failure}
        </p>
      ) : null}
    </section>
  )
}

/** Moves it on, rather than taking something back. */
const isStep = (action: PullRequestAction) =>
  ['merge', 'queue', 'update_branch', 'ready', 'approve'].includes(action.type)

function ActButton({
  act,
  primary,
  busy,
  stacked,
  onPress,
}: {
  act: VerdictAct
  primary: boolean
  busy: PullRequestAction | null
  stacked: boolean
  onPress: (act: Omit<VerdictAct, 'others'>) => void
}) {
  const mine = busy !== null && busy.type === act.action.type
  const variant = primary ? 'primary' : 'tertiary'
  const { others } = act
  return (
    <span className={cn('flex items-center gap-1', stacked && 'w-full')}>
      <Button
        size="compact"
        variant={variant}
        disabled={busy !== null}
        onClick={() => onPress(act)}
        className={stacked ? 'min-w-0 flex-1' : undefined}
      >
        {mine ? 'Working…' : act.label}
      </Button>
      {others ? (
        <PickMenu
          width={190}
          align="end"
          trigger={
            <Button
              size="icon-compact"
              variant={variant}
              aria-label="Other ways to merge"
              disabled={busy !== null}
            >
              <CaretDownIcon aria-hidden />
            </Button>
          }
        >
          {(close) => (
            <PickList
              label="Other ways to merge"
              items={others.map((other, index) => ({
                id: `${index}`,
                label: WAY[other.action.type === 'merge' ? other.action.method : 'merge'],
              }))}
              onPick={(id) => {
                close()
                const other = others[Number(id)]
                if (other) onPress(other)
              }}
            />
          )}
        </PickMenu>
      ) : null}
    </span>
  )
}
const WAY = {
  merge: 'With a merge commit',
  squash: 'Squashed into one commit',
  rebase: 'Rebased onto the base',
} as const

/** `code` in a sentence, and nothing else of Markdown. */
function Code({ text }: { text: string }) {
  return (
    <>
      {text.split('`').map((part, index) =>
        index % 2 ? (
          <code
            key={index}
            className="rounded bg-hover px-1 font-mono text-[11px] text-[var(--basis-text)]"
          >
            {part}
          </code>
        ) : (
          part
        ),
      )}
    </>
  )
}

const CHECK_ORDER: Record<PullRequestCheck['state'], number> = {
  failure: 0,
  pending: 1,
  success: 2,
  neutral: 3,
  skipped: 4,
}

function checksFact(view: PullRequestView): string {
  const count = (state: PullRequestCheck['state']) =>
    view.checkRuns.filter((check) => check.state === state).length
  const parts = [
    [count('failure'), 'failed'],
    [count('pending'), 'running'],
    [count('success'), 'passed'],
  ] as const
  return parts
    .filter(([amount]) => amount > 0)
    .map(([amount, word]) => `${amount} ${word}`)
    .join(', ')
}

function took(check: PullRequestCheck): string | null {
  if (!check.startedAt || !check.completedAt) return null
  const ms = Date.parse(check.completedAt) - Date.parse(check.startedAt)
  return ms > 0 ? formatElapsed(ms) : null
}

function Checks({
  view,
  state,
  trusted,
}: {
  view: PullRequestView
  state: PullRequestPageState
  /** What is shown is current, so it can be acted on. */
  trusted: boolean
}) {
  const { run, busy } = state
  const live = view.state === 'open' || view.state === 'draft'
  const canRerun = run !== null && trusted && live && view.viewer.canMerge
  const running = view.checkRuns.some((check) => check.state === 'pending')
  const checks = [...view.checkRuns].sort(
    (left, right) =>
      CHECK_ORDER[left.state] - CHECK_ORDER[right.state] || left.name.localeCompare(right.name),
  )
  return (
    <Section
      title="Checks"
      meta={checksFact(view)}
      action={
        canRerun && !running && checks.some((check) => check.rerunnable) ? (
          <Word
            disabled={busy !== null}
            onClick={() => run!({ type: 'rerun', checks: 'all' })}
            label="Run all checks again"
          >
            Run all
          </Word>
        ) : undefined
      }
    >
      {checks.length === 0 ? (
        <p className={cn('text-ui-sm', MUTED)}>This repository runs no checks.</p>
      ) : (
        <ul className="flex flex-col">
          {checks.map((check) => {
            const meta = CHECK_RUN[check.state]
            return (
              <li key={check.id} className="group/c flex min-w-0 flex-col py-[3px]">
                <span className="flex min-w-0 items-center gap-2 text-ui-sm leading-5">
                  <span className="flex w-3.5 shrink-0 justify-center">
                    {check.state === 'pending' ? (
                      <SessionBusyLoader tone="working" label="Running" />
                    ) : (
                      <meta.Icon
                        size={11}
                        weight="bold"
                        style={{ color: meta.color }}
                        aria-label={meta.label}
                      />
                    )}
                  </span>
                  <CheckName check={check} />
                  <span className="relative flex shrink-0 items-center">
                    <span
                      className={cn(
                        'text-ui-xs tabular-nums',
                        FAINT,
                        canRerun &&
                          check.rerunnable &&
                          'group-hover/c:opacity-0 group-focus-within/c:opacity-0',
                      )}
                    >
                      {check.state === 'skipped' ? 'Skipped' : took(check)}
                    </span>
                    {canRerun && check.rerunnable ? (
                      <button
                        type="button"
                        aria-label={`Run ${check.name} again`}
                        title="Run again"
                        disabled={busy !== null}
                        onClick={() => run!({ type: 'rerun', checks: { id: check.id } })}
                        className={cn(
                          'absolute right-0 grid size-5 cursor-pointer place-items-center rounded opacity-0 group-hover/c:opacity-100 group-focus-within/c:opacity-100 hover:bg-hover hover:text-[var(--basis-text)] disabled:cursor-default',
                          MUTED,
                          FOCUS,
                        )}
                      >
                        <ArrowsClockwiseIcon size={12} aria-hidden />
                      </button>
                    ) : null}
                  </span>
                </span>
                {check.reason ? (
                  <code
                    className={cn('truncate pl-[22px] font-mono text-[11px] leading-4', MUTED)}
                    title={check.reason}
                  >
                    {check.reason}
                  </code>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
      {view.checkRunsTotal > view.checkRuns.length ? (
        <p className={cn('text-ui-xs', FAINT)}>
          {view.checkRunsTotal - view.checkRuns.length} more on GitHub
        </p>
      ) : null}
    </Section>
  )
}

function CheckName({ check }: { check: PullRequestCheck }) {
  const look = cn(
    'min-w-0 flex-1 truncate',
    check.state === 'failure' ? 'text-[var(--basis-text-strong)]' : 'text-[var(--basis-text)]',
  )
  const title = `${check.name}${check.required ? ' (required)' : ''}`
  return check.url ? (
    <a
      href={check.url}
      target="_blank"
      rel="noreferrer"
      title={title}
      className={cn(look, 'rounded hover:underline', FOCUS)}
    >
      {check.name}
    </a>
  ) : (
    <span title={title} className={look}>
      {check.name}
    </span>
  )
}

function Reviewers({ view }: { view: PullRequestView }) {
  if (view.reviewers.length === 0) {
    return <p className={cn('text-ui-sm', MUTED)}>Nobody has been asked to review.</p>
  }
  return (
    <ul className="flex flex-col gap-1">
      {view.reviewers.map((reviewer) => {
        const meta = REVIEWER_STATE[reviewer.state]
        return (
          <li key={reviewer.login} className="flex min-w-0 items-center gap-2 text-ui-sm leading-5">
            <span className="flex w-3.5 shrink-0 justify-center">
              <meta.Icon size={11} weight="bold" style={{ color: meta.color }} aria-hidden />
            </span>
            <span className="min-w-0 truncate text-[var(--basis-text)]">{reviewer.login}</span>
            <span className={cn('shrink-0', MUTED)}>{meta.label}</span>
          </li>
        )
      })}
    </ul>
  )
}

/** How it stands to the branch it goes into, when there is something to say. */
function Branch({ view }: { view: PullRequestView }) {
  const navigation = usePullRequestNavigation()
  const live = view.state === 'open' || view.state === 'draft'
  const { stackedOn, merge } = view
  if (!live || (!stackedOn && !merge.behindBy)) return null
  return (
    <Section title="Branch">
      <div className={cn('flex flex-col gap-1 text-ui-sm leading-5', MUTED)}>
        {stackedOn ? (
          <button
            type="button"
            onClick={() =>
              navigation?.open(
                { repository: view.repository, number: stackedOn.number },
                navigation.at?.sessionId,
              )
            }
            title={stackedOn.title}
            className={cn(
              'min-w-0 cursor-pointer truncate rounded text-left hover:text-[var(--basis-text)]',
              FOCUS,
            )}
          >
            <span className="text-ui-sm">
              On top of #{stackedOn.number} {stackedOn.title}
            </span>
          </button>
        ) : null}
        {merge.behindBy ? (
          <p>
            {merge.behindBy} commit{merge.behindBy === 1 ? '' : 's'} behind {view.baseRef}
          </p>
        ) : null}
      </div>
    </Section>
  )
}

/** The chats that work on it, one click away. */
function Sessions({ view }: { view: PullRequestView }) {
  const navigation = usePullRequestNavigation()
  return (
    <ul className="flex flex-col">
      {view.sessions.map((session) => (
        <li key={session.sessionId}>
          <button
            type="button"
            onClick={() => navigation?.openSession(session.sessionId)}
            className={cn(
              '-mx-1.5 flex h-7 w-[calc(100%+12px)] min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 text-left hover:bg-hover',
              FOCUS,
            )}
          >
            <span title={providerName(session.providerId)} className="flex shrink-0">
              <ProviderIcon providerId={session.providerId as ProviderId} className="size-3.5" />
            </span>
            <span className="min-w-0 truncate text-ui-sm text-[var(--basis-text)]">
              {session.title ?? 'New session'}
            </span>
          </button>
        </li>
      ))}
    </ul>
  )
}

// ─── From the list ──────────────────────────────────────────────────────────

/**
 * A pull request opened from the list. It has no composer of its own: asking
 * about it goes to the chat that made it, or to a new agent in its project.
 */
export function ListedPullRequestPage({ target }: { target: PullRequestTarget }) {
  const state = usePullRequestPage(target, null)
  const navigation = usePullRequestNavigation()
  const { createSession } = useSidebarData()
  // Opened by its address, nothing has read the list: it says which project a
  // new agent belongs in, and what is next to this one.
  const { value: list } = usePullRequestList()
  const pr = state.view ?? state.known
  const session = pr && 'sessions' in pr ? pr.sessions[0] : undefined
  const repository = target.repository.toLowerCase()
  const workspaceId = list?.repositories.find(
    (entry) => entry.repository.toLowerCase() === repository,
  )?.workspaceIds[0]
  const url = pr?.url ?? `https://github.com/${target.repository}/pull/${target.number}`

  const ask = (text = '') => {
    if (session && navigation) {
      leaveAsk({ sessionId: session.sessionId, text })
      navigation.open(target, session.sessionId)
    } else if (workspaceId) {
      // A new agent knows nothing of it yet.
      void Promise.resolve(createSession(workspaceId)).then(
        () => leaveAsk({ sessionId: null, text: text ? `${text}\n\n${url}` : `${url}\n` }),
        () => undefined,
      )
    }
  }
  const canAsk = Boolean((session && navigation) || workspaceId)
  return (
    <AskAgentContext.Provider value={canAsk ? ask : null}>
      <PaneColumn label="Status" column={<PullRequestStatus state={state} />}>
        {(place) => (
          <>
            <PullRequestPage state={state} column={place !== 'none'} />
            {canAsk ? (
              <AskBar
                label={
                  session
                    ? `Ask about #${target.number}`
                    : `Ask a new agent about #${target.number}`
                }
                providerId={session?.providerId}
                onOpen={() => ask()}
              />
            ) : null}
          </>
        )}
      </PaneColumn>
    </AskAgentContext.Provider>
  )
}
