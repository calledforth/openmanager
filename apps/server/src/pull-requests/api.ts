import type { PullRequestProblem } from '@openmanager/protocol/node'
import { GITHUB_GRAPHQL_URL, obj, str, type Fetch, type GitHubToken, type Json } from './github.ts'

const GITHUB_REST_URL = 'https://api.github.com'
/** A GitHub request that has not answered by then has not worked. */
const GITHUB_TIMEOUT_MS = 20_000

/** GitHub, or the way to it, said no: `problem` as the protocol names it, or GitHub's own words. */
export class GitHubError extends Error {
  readonly problem: PullRequestProblem | null

  constructor(message: string, problem: PullRequestProblem | null = null) {
    super(message)
    this.name = 'GitHubError'
    this.problem = problem
  }
}

/** What a GraphQL answer held: data and errors both, since one alias may fail alone. */
export type GraphQLResult = { data: Json; errors: Json[] }

/**
 * GitHub as the user's own `gh` login: GraphQL, and the few REST endpoints
 * GraphQL has no match for (a diff, running a workflow's jobs again).
 */
export type GitHubApi = {
  graphql(query: string, variables: Json): Promise<GraphQLResult>
  rest(method: 'GET' | 'POST', path: string): Promise<unknown>
}

export function createGitHubApi(deps: { token: GitHubToken; fetch?: Fetch }): GitHubApi {
  const fetchImpl: Fetch = deps.fetch ?? ((input, init) => fetch(input, init))

  const send = async (url: string, method: string, body?: unknown): Promise<Response> => {
    const attempt = async (token: string) => {
      try {
        return await fetchImpl(url, {
          method,
          headers: {
            authorization: `bearer ${token}`,
            accept: 'application/vnd.github+json',
            'user-agent': 'openmanager',
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
        })
      } catch {
        throw new GitHubError('GitHub could not be reached.', 'unreachable')
      }
    }
    const signedOut = () =>
      new GitHubError('GitHub is not signed in on this environment.', 'not_signed_in')
    let token = await deps.token.get()
    if (!token) throw signedOut()
    let response = await attempt(token)
    if (response.status === 401) {
      // A token gh has since replaced (re-login, rotation): read it again, once.
      deps.token.invalidate()
      token = await deps.token.get()
      if (!token) throw signedOut()
      response = await attempt(token)
      if (response.status === 401) {
        deps.token.invalidate()
        throw signedOut()
      }
    }
    return response
  }

  return {
    async graphql(query, variables) {
      const response = await send(GITHUB_GRAPHQL_URL, 'POST', { query, variables })
      if (!response.ok) throw new GitHubError('GitHub answered with an error.', 'unreachable')
      const body = obj(await response.json().catch(() => null))
      const errors = Array.isArray(body.errors) ? body.errors.map(obj) : []
      // Nothing at all came back (a rate limit, a query GitHub gave up on).
      if (body.data === undefined || body.data === null) {
        throw new GitHubError(str(errors[0]?.message) ?? 'GitHub gave no answer.', 'unreachable')
      }
      return { data: obj(body.data), errors }
    },
    async rest(method, path) {
      const response = await send(`${GITHUB_REST_URL}${path}`, method)
      const body: unknown = await response.json().catch(() => null)
      if (response.ok) return body
      const said = str(obj(body).message)
      if (response.status === 404) throw new GitHubError(said ?? 'Not found.', 'not_found')
      if (response.status >= 500) {
        throw new GitHubError('GitHub answered with an error.', 'unreachable')
      }
      throw new GitHubError(said ?? `GitHub refused it (${response.status}).`)
    },
  }
}
