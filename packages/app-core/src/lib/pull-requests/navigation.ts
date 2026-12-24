import { createContext, useContext } from 'react'

export interface PullRequestTarget {
  repository: string
  number: number
}

/**
 * Where pull requests open. Hosts with pages for them (web) provide it, above
 * both the title bar and the page; without it a pull request opens on GitHub.
 */
export interface PullRequestNavigation {
  /** What the address names: the list, or one pull request, from the list or a chat. */
  at: {
    page: 'list' | 'pull-request'
    target: PullRequestTarget | null
    sessionId: string | null
  } | null
  /** Open one, as the chat's when `sessionId` is given, else as the list's. */
  open: (target: PullRequestTarget, sessionId?: string | null) => void
  openList: () => void
  openSession: (sessionId: string) => void
}

export const PullRequestNavigationContext = createContext<PullRequestNavigation | null>(null)
export const usePullRequestNavigation = () => useContext(PullRequestNavigationContext)

export const sameTarget = (a: PullRequestTarget | null, b: PullRequestTarget | null) =>
  a !== null &&
  b !== null &&
  a.number === b.number &&
  a.repository.toLowerCase() === b.repository.toLowerCase()
