import type {
  PullRequestNavigation,
  PullRequestTarget,
} from '@openmanager/app-core/lib/pull-requests/navigation'

const LIST = '/pull-requests'

/** `/pull-requests` and the pull requests opened from it, not a chat's own. */
export const isPullRequestListPath = (pathname: string) =>
  pathname === LIST || pathname.startsWith(`${LIST}/`)

const PATH = /^(?:\/sessions\/([^/]+))?\/pull-requests\/([^/]+)\/([^/]+)\/(\d{1,9})\/?$/

/** What an address names: the list, or one pull request, from the list or a chat. */
export function pullRequestAt(pathname: string): PullRequestNavigation['at'] {
  if (pathname === LIST || pathname === `${LIST}/`) {
    return { page: 'list', target: null, sessionId: null }
  }
  const match = PATH.exec(pathname)
  if (!match) return null
  try {
    const [sessionId, owner, repo] = [match[1] ?? '', match[2]!, match[3]!].map(decodeURIComponent)
    const number = Number(match[4])
    if (number < 1) return null
    return {
      page: 'pull-request',
      target: { repository: `${owner}/${repo}`, number },
      sessionId: sessionId || null,
    }
  } catch {
    return null
  }
}

/**
 * The pull request of a route's own parameters. A page being left still
 * renders while the address is already the next one's, so it reads these.
 */
export function pullRequestOf(params: {
  owner?: string
  repo?: string
  number?: string
}): PullRequestTarget | null {
  const { owner, repo, number } = params
  if (!owner || !repo || !number || !/^[1-9]\d{0,8}$/.test(number)) return null
  return { repository: `${owner}/${repo}`, number: Number(number) }
}
