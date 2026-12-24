import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from 'react'
import { cn } from '../../lib/utils'

/**
 * Bare keys for what the side panel shows. They answer only while the panel
 * shows and nobody is typing: wrap its view in <PanelKeys>, and take keys
 * anywhere in it with usePanelKeys().
 */
type KeyHandler = (event: KeyboardEvent) => boolean
type Entry = { current: KeyHandler }

const PanelKeysContext = createContext<((entry: Entry) => () => void) | null>(null)

/** Return true from the handler to take the key. Typing in a field never reaches it. */
export function usePanelKeys(handler: KeyHandler) {
  const register = useContext(PanelKeysContext)
  const ref = useRef(handler)
  useLayoutEffect(() => {
    ref.current = handler
  })
  useEffect(() => register?.(ref), [register])
}

/**
 * Whether a key press is the panel's to take: no modifier, nobody typing,
 * no other dialog or menu holding the keyboard, and not Enter or Space on a
 * focused control, which belong to that control.
 */
function panelMayTake(event: KeyboardEvent, root: HTMLElement | null): boolean {
  if (event.defaultPrevented || event.isComposing) return false
  if (event.metaKey || event.ctrlKey || event.altKey) return false
  if (isTypingTarget(event.target)) return false
  const target = event.target as HTMLElement | null
  const modal = target?.closest?.('[role="dialog"],[role="menu"],[role="alertdialog"]')
  if (modal && root && !modal.contains(root)) return false
  if (
    (event.key === 'Enter' || event.key === ' ') &&
    target?.closest?.(
      'button,a[href],[role="button"],[role="switch"],[role="radio"],[role="option"]',
    )
  )
    return false
  return true
}

export function PanelKeys({ active, children }: { active: boolean; children: ReactNode }) {
  const rootRef = useRef<HTMLDivElement>(null)
  const entries = useRef<Entry[]>([])
  const register = useCallback((entry: Entry) => {
    entries.current.push(entry)
    return () => {
      entries.current = entries.current.filter((item) => item !== entry)
    }
  }, [])
  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!panelMayTake(event, rootRef.current)) return
      // The newest first; the one that takes it ends it.
      if ([...entries.current].reverse().some((entry) => entry.current(event))) {
        event.preventDefault()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active])
  return (
    <PanelKeysContext.Provider value={register}>
      <div ref={rootRef} className="contents">
        {children}
      </div>
    </PanelKeysContext.Provider>
  )
}

/** The row the panel's view starts with: its name, then its own controls. */
export function PanelSubheader({
  title,
  meta,
  children,
  className,
}: {
  title?: ReactNode
  /** Muted, after the title: a count, the project. */
  meta?: ReactNode
  /** Right-aligned controls. */
  children?: ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex h-9 shrink-0 items-center gap-2 px-4', className)}>
      {title ? (
        <h2 className="flex min-w-0 items-center gap-1.5 truncate text-12-medium text-[var(--basis-text-strong)]">
          {title}
          {meta ? (
            <span className="flex min-w-0 items-center gap-1.5 truncate text-12-regular text-[var(--basis-text-muted)]">
              {meta}
            </span>
          ) : null}
        </h2>
      ) : null}
      <span className="flex-1" />
      {children}
    </div>
  )
}

export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || !el.tagName) return false
  return (
    el.tagName === 'INPUT' ||
    el.tagName === 'TEXTAREA' ||
    el.tagName === 'SELECT' ||
    el.isContentEditable
  )
}
