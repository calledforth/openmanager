import { CheckIcon, GitMergeIcon, MinusIcon, WarningIcon, XIcon } from '@phosphor-icons/react'
import type { Tone } from '../../lib/pull-requests/standing'
import { SessionBusyLoader } from '../sidebar/SessionBusyLoader'

export const TONE: Record<Tone, string> = {
  bad: 'var(--basis-status-error)',
  warn: 'var(--basis-status-needs)',
  wait: 'var(--basis-text-muted)',
  good: 'var(--basis-status-done)',
  done: 'var(--basis-status-working)',
  idle: 'var(--basis-text-faint)',
}

/** For small coloured type: pulled toward the text colour, so it keeps its contrast. */
export const toneInk = (tone: Tone) =>
  tone === 'wait' || tone === 'idle'
    ? 'var(--basis-text-muted)'
    : `color-mix(in srgb, ${TONE[tone]} 74%, var(--basis-text))`

const ICON = { bad: XIcon, warn: WarningIcon, good: CheckIcon, done: GitMergeIcon, idle: MinusIcon }

export function ToneGlyph({ tone, size = 13 }: { tone: Tone; size?: number }) {
  if (tone === 'wait') {
    return (
      <span className="flex size-3.5 items-center justify-center">
        <SessionBusyLoader tone="working" label="Waiting" />
      </span>
    )
  }
  const Icon = ICON[tone]
  return <Icon size={size} weight="bold" aria-hidden style={{ color: TONE[tone] }} />
}

export const FOCUS =
  'outline-none focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring'
export const MUTED = 'text-[var(--basis-text-muted)]'
export const FAINT = 'text-[var(--basis-text-faint)]'
export const RULE = 'border-[color-mix(in_srgb,var(--basis-text)_8%,transparent)]'
