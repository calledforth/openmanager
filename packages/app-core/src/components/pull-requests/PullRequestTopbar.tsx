import { useMemo } from 'react'
import { ArrowSquareOutIcon, CaretLeftIcon, CaretRightIcon } from '@phosphor-icons/react'
import { cn } from '../../lib/utils'
import { useListState } from '../../lib/pull-requests/list-state'
import { usePullRequestNavigation } from '../../lib/pull-requests/navigation'
import { keyOf, runQuery } from '../../lib/pull-requests/query'
import { usePullRequestList } from '../../lib/pull-requests/use-pages'
import { FAINT, FOCUS, MUTED } from './tone'

/** The title bar's right end on a pull request: its neighbours in the list, and GitHub. */
export function PullRequestTopbar() {
  const at = usePullRequestNavigation()?.at
  const target = at?.target
  if (!target) return null
  return (
    <>
      {at.sessionId ? null : <Step />}
      <a
        href={`https://github.com/${target.repository}/pull/${target.number}`}
        target="_blank"
        rel="noreferrer"
        aria-label="Open on GitHub"
        title="Open on GitHub"
        className={cn(
          'flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-hover hover:text-[var(--basis-text)]',
          MUTED,
          FOCUS,
        )}
      >
        <ArrowSquareOutIcon size={14} aria-hidden />
      </a>
    </>
  )
}

/** The one before and after this one, in the list's own order. */
function Step() {
  const navigation = usePullRequestNavigation()
  const { entries } = usePullRequestList({ watch: false })
  const { query } = useListState()
  const flat = useMemo(() => runQuery(entries, query).flat, [entries, query])
  const target = navigation?.at?.target
  const here = target ? flat.findIndex((entry) => entry.key === keyOf(target)) : -1
  if (here < 0 || flat.length < 2) return null
  const button = (to: number, label: string, Icon: typeof CaretLeftIcon) => {
    const entry = flat[to]
    return (
      <button
        type="button"
        aria-label={label}
        title={label}
        disabled={!entry}
        onClick={() => entry && navigation?.open(entry.pr)}
        className={cn(
          'grid size-7 cursor-pointer place-items-center rounded-md hover:bg-hover hover:text-[var(--basis-text)] disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent',
          MUTED,
          FOCUS,
        )}
      >
        <Icon size={13} aria-hidden />
      </button>
    )
  }
  return (
    <span className="flex items-center gap-0.5 pr-1">
      <span className={cn('pr-1 text-ui-xs tabular-nums max-sm:hidden', FAINT)}>
        {here + 1} of {flat.length}
      </span>
      {button(here - 1, 'Previous pull request', CaretLeftIcon)}
      {button(here + 1, 'Next pull request', CaretRightIcon)}
    </span>
  )
}
