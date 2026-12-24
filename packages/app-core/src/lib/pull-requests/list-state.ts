import { useSyncExternalStore } from 'react'
import { browserStorage } from '../browser-device'
import { OPEN_QUERY, VIEWS, fieldOf, type Query, type View } from './query'

/**
 * What the pull request list shows, kept apart from the page: going to a
 * pull request and back, or on to the next, keeps the filters. Saved views
 * outlive the browser tab; the open one does not.
 */

interface ListState {
  viewId: string
  query: Query
  saved: readonly View[]
}

const STORAGE_KEY = 'openmanager.pull-request-views'

const isView = (value: unknown): value is View => {
  const view = value as Partial<View> | null
  const query = view?.query as Partial<Query> | undefined
  return (
    typeof view?.id === 'string' &&
    typeof view.label === 'string' &&
    typeof query?.text === 'string' &&
    ['updated', 'created', 'size'].includes(query.sort as string) &&
    ['next', 'repo', 'author', 'none'].includes(query.group as string) &&
    Array.isArray(query.filters) &&
    query.filters.every(
      (filter) =>
        filter &&
        fieldOf(filter.field) !== undefined &&
        Array.isArray(filter.values) &&
        filter.values.every((item) => typeof item === 'string'),
    )
  )
}

const readSaved = (): readonly View[] => {
  try {
    const parsed: unknown = JSON.parse(browserStorage()?.getItem(STORAGE_KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter(isView) : []
  } catch {
    return []
  }
}

let state: ListState | null = null
const listeners = new Set<() => void>()
const read = (): ListState => (state ??= { viewId: 'open', query: OPEN_QUERY, saved: readSaved() })
const write = (next: Partial<ListState>) => {
  state = { ...read(), ...next }
  for (const listener of listeners) listener()
}
const save = (saved: readonly View[], next: Partial<ListState>) => {
  write({ ...next, saved })
  try {
    browserStorage()?.setItem(STORAGE_KEY, JSON.stringify(saved))
  } catch {
    // Full or blocked storage: the view lasts as long as the tab.
  }
}

export const listState = {
  get: read,
  setQuery: (query: Query) => write({ query }),
  openView: (view: View) => write({ viewId: view.id, query: view.query }),
  saveView: (label: string) => {
    const { saved, query } = read()
    const view = { id: `saved-${Date.now().toString(36)}`, label, query }
    save([...saved, view], { viewId: view.id })
  },
  removeView: (id: string) =>
    save(
      read().saved.filter((view) => view.id !== id),
      { viewId: 'open', query: OPEN_QUERY },
    ),
  /** For tests: as a new tab would find it. */
  reset: () => {
    state = null
    for (const listener of listeners) listener()
  },
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useListState() {
  const current = useSyncExternalStore(subscribe, read, read)
  const views = [...VIEWS, ...current.saved]
  return { ...current, views, view: views.find((view) => view.id === current.viewId) ?? VIEWS[0]! }
}
