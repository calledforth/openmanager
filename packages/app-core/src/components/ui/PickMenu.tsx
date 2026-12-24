import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { CheckIcon } from '@phosphor-icons/react'
import { cn } from '../../lib/utils'

export interface PickItem {
  id: string
  label: string
  icon?: ReactNode
  /** Small and at the end of the row: a count, a status. */
  meta?: ReactNode
  checked?: boolean
  /** Starts a section with this heading. */
  section?: string
  /** Words the search also looks through. */
  words?: string
}

/** Rows to pick from by pointer or keyboard: arrows move, Enter picks, typing narrows. */
export function PickList({
  items,
  onPick,
  search,
  label,
  multi = false,
  footer,
}: {
  items: readonly PickItem[]
  onPick: (id: string) => void
  /** The search field's placeholder; without it there is no field. */
  search?: string
  label: string
  /** Rows are switched on and off, and the menu stays open. */
  multi?: boolean
  footer?: ReactNode
}) {
  const id = useId()
  const [text, setText] = useState('')
  const [at, setAt] = useState(() =>
    Math.max(0, multi ? 0 : items.findIndex((item) => item.checked)),
  )
  const box = useRef<HTMLDivElement>(null)
  const wanted = text.trim().toLowerCase()
  const shown = items.filter((item) =>
    `${item.label} ${item.words ?? ''}`.toLowerCase().includes(wanted),
  )
  const on = Math.min(at, shown.length - 1)
  useEffect(() => {
    box.current?.querySelector('[data-on]')?.scrollIntoView?.({ block: 'nearest' })
  }, [on])
  const onKeyDown = (event: KeyboardEvent) => {
    // Enter on the footer's button is that button's.
    if ((event.target as HTMLElement).closest('button')) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      if (shown.length) setAt((on + step + shown.length) % shown.length)
    } else if ((event.key === 'Enter' || (event.key === ' ' && !search)) && shown[on]) {
      event.preventDefault()
      onPick(shown[on].id)
    }
  }
  const active = shown[on] ? `${id}-${on}` : undefined
  return (
    <div ref={box} onKeyDown={onKeyDown} className="flex max-h-[inherit] min-h-0 flex-col">
      {search ? (
        <input
          value={text}
          onChange={(event) => {
            setText(event.target.value)
            setAt(0)
          }}
          role="combobox"
          aria-expanded
          aria-controls={id}
          aria-activedescendant={active}
          aria-label={search}
          placeholder={search}
          autoComplete="off"
          spellCheck={false}
          className="h-8 shrink-0 border-b border-[color-mix(in_srgb,var(--basis-text)_8%,transparent)] bg-transparent px-2.5 text-[12px]! text-[var(--basis-text)] outline-none placeholder:text-[var(--basis-text-faint)]"
        />
      ) : null}
      <div
        id={id}
        role="listbox"
        aria-label={label}
        aria-multiselectable={multi || undefined}
        aria-activedescendant={search ? undefined : active}
        tabIndex={search ? -1 : 0}
        className="custom-scrollbar min-h-0 flex-1 overflow-y-auto p-1 outline-none"
      >
        {shown.map((item, index) => (
          <div key={item.id} role="presentation">
            {item.section ? (
              <div
                role="presentation"
                className="px-2 pt-1.5 pb-1 text-ui-xs text-[var(--basis-text-faint)]"
              >
                {item.section}
              </div>
            ) : null}
            <div
              id={`${id}-${index}`}
              role="option"
              aria-selected={item.checked ?? false}
              data-on={index === on || undefined}
              onPointerMove={() => setAt(index)}
              onClick={() => onPick(item.id)}
              className="flex min-h-7 cursor-pointer items-center gap-2 rounded-md px-2 text-ui-sm text-[var(--basis-text)] data-on:bg-[var(--hover)]"
            >
              {multi ? (
                <span
                  aria-hidden
                  className={cn(
                    'grid size-3.5 shrink-0 place-items-center rounded-[4px]',
                    item.checked
                      ? 'bg-[var(--basis-text)] text-[var(--basis-canvas-bg)]'
                      : 'shadow-[inset_0_0_0_1px_var(--basis-border-strong)]',
                  )}
                >
                  {item.checked ? <CheckIcon size={9} weight="bold" /> : null}
                </span>
              ) : null}
              {item.icon}
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {item.meta !== undefined ? (
                <span className="shrink-0 text-ui-xs tabular-nums text-[var(--basis-text-faint)]">
                  {item.meta}
                </span>
              ) : null}
              {!multi && item.checked ? (
                <CheckIcon
                  size={12}
                  aria-hidden
                  className="shrink-0 text-[var(--basis-text-muted)]"
                />
              ) : null}
            </div>
          </div>
        ))}
        {shown.length ? null : (
          <p className="px-2 py-1.5 text-ui-sm text-[var(--basis-text-muted)]">Nothing matches</p>
        )}
      </div>
      {footer}
    </div>
  )
}

/** One action under the rows, set off by a hairline. */
export function PickFooter({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <div className="shrink-0 border-t border-[color-mix(in_srgb,var(--basis-text)_8%,transparent)] p-1">
      <button
        type="button"
        onClick={onClick}
        className="flex h-7 w-full cursor-pointer items-center rounded-md px-2 text-[var(--basis-text-muted)] outline-none hover:bg-hover hover:text-[var(--basis-text)] focus-visible:bg-hover"
      >
        <span className="text-ui-sm">{children}</span>
      </button>
    </div>
  )
}

/** A trigger and the float it opens; `children` are given a way to close it. */
export function PickMenu({
  trigger,
  width = 240,
  align = 'start',
  onOpenChange,
  children,
}: {
  trigger: ReactNode
  width?: number
  align?: 'start' | 'end'
  onOpenChange?: (open: boolean) => void
  children: (close: () => void) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const change = (next: boolean) => {
    setOpen(next)
    onOpenChange?.(next)
  }
  return (
    <Popover.Root open={open} onOpenChange={change}>
      <Popover.Trigger asChild>{trigger}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align={align}
          sideOffset={5}
          collisionPadding={8}
          style={{ width }}
          className="z-50 flex max-h-[min(420px,var(--radix-popover-content-available-height))] flex-col overflow-hidden rounded-float bg-float shadow-float outline-none"
          onOpenAutoFocus={(event) => {
            const field = (event.currentTarget as HTMLElement).querySelector<HTMLElement>(
              'input,[role=listbox]',
            )
            if (!field) return
            event.preventDefault()
            field.focus()
          }}
        >
          {children(() => change(false))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
