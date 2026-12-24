import type { ProviderId } from '@agentpack/contract'
import { cn } from '../../lib/utils'
import { ProviderIcon } from '../providers/ProviderIcon'
import { SessionBusyLoader } from '../sidebar/SessionBusyLoader'

/** The composer on a pull request while nobody writes in it: one small line. */
export function AskBar({
  label,
  draft = '',
  providerId,
  tone,
  onOpen,
}: {
  label: string
  /** What is written and not sent yet, shown in place of the label. */
  draft?: string
  providerId?: string
  /** The agent is at work, or waits for the person. */
  tone?: 'working' | 'needs'
  onOpen: () => void
}) {
  const text = draft.trim()
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center px-4">
      <button
        type="button"
        onClick={onOpen}
        className="pointer-events-auto flex h-8 w-full max-w-[300px] cursor-text items-center gap-2 rounded-[10px] bg-float px-3 text-left text-[var(--basis-text-faint)] shadow-float-rest transition-colors outline-none hover:text-[var(--basis-text-muted)] focus-visible:outline-2 focus-visible:outline-ring"
      >
        {tone ? <SessionBusyLoader tone={tone} /> : null}
        <span
          className={cn('min-w-0 flex-1 truncate text-ui-sm', text && 'text-[var(--basis-text)]')}
        >
          {text || (tone === 'needs' ? 'The agent needs you' : label)}
        </span>
        {providerId ? (
          <ProviderIcon
            providerId={providerId as ProviderId}
            className="size-3 shrink-0 opacity-80"
          />
        ) : null}
      </button>
    </div>
  )
}
