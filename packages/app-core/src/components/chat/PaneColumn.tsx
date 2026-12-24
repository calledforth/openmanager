import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { cn } from '../../lib/utils'

/** `.chat-column`'s width. */
const CHAT = 768
const COLUMN = 264
const GAP = 24
/** Beside the column the page keeps at least this. */
const CHAT_MIN = 560

/**
 * Where the column goes: in the empty gutter beside the centred page if it
 * fits there, else beside a page that makes room for it, else nowhere.
 */
export type ColumnPlace = 'gutter' | 'beside' | 'none'
export const columnPlace = (width: number): ColumnPlace =>
  (width - CHAT) / 2 >= COLUMN + GAP
    ? 'gutter'
    : width >= CHAT_MIN + COLUMN + GAP
      ? 'beside'
      : 'none'

/**
 * A page and the plain column at its right, straight on the canvas. The page
 * is told whether the column has a place, to show the same things itself
 * where it has none.
 */
export function PaneColumn({
  column,
  label,
  children,
}: {
  /** Null when there is nothing to put in it; the page then has the whole pane. */
  column: ReactNode | null
  label: string
  children: (place: ColumnPlace) => ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  // Wide until measured, which happens before the first paint.
  const [place, setPlace] = useState<ColumnPlace>('gutter')
  useLayoutEffect(() => {
    const pane = ref.current
    if (!pane || typeof ResizeObserver === 'undefined') return
    const measure = () => {
      if (pane.clientWidth > 0) setPlace(columnPlace(pane.clientWidth))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(pane)
    return () => observer.disconnect()
  }, [])
  return (
    <div ref={ref} className="relative flex min-h-0 min-w-0 flex-1">
      <div className="@container/full relative flex min-h-0 min-w-0 flex-1 flex-col">
        {children(place)}
      </div>
      {column && place !== 'none' ? (
        <aside
          aria-label={label}
          className={cn(
            'custom-scrollbar z-10 max-h-full overflow-y-auto pt-3 pr-3 pb-6',
            place === 'gutter' ? 'absolute top-0 right-0' : 'shrink-0',
          )}
          style={{ width: COLUMN + 12 }}
        >
          {column}
        </aside>
      ) : null}
    </div>
  )
}
