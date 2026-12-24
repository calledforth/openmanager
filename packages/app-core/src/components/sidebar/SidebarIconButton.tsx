import type { ComponentProps } from 'react'
import { cn } from '../../lib/utils'
import { Tooltip } from '../ui/Tooltip'

/**
 * One of the sidebar's own controls: a 24px icon straight on the rail, big
 * enough to read without a word beside it and quiet until pointed at. Its
 * name is its tooltip and accessible label.
 */
export function SidebarIconButton({
  label,
  tip = label,
  active = false,
  className,
  ...props
}: Omit<ComponentProps<'button'>, 'aria-label' | 'type'> & {
  label: string
  /** The hover tip, where it is not the label; null for one that shows its own card. */
  tip?: string | null
  /** The page it opens is the one showing. */
  active?: boolean
}) {
  return (
    <Tooltip content={tip}>
      <button
        type="button"
        aria-label={label}
        aria-current={active ? 'page' : undefined}
        className={cn(
          'grid size-10 shrink-0 cursor-pointer place-items-center rounded-lg transition-colors duration-100 outline-none',
          'focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring',
          'disabled:pointer-events-none disabled:opacity-40',
          active
            ? 'bg-active text-[var(--basis-text)]'
            : 'text-[color-mix(in_srgb,var(--basis-text)_50%,var(--basis-text-muted))] hover:bg-hover hover:text-[var(--basis-text)]',
          className,
        )}
        {...props}
      />
    </Tooltip>
  )
}
