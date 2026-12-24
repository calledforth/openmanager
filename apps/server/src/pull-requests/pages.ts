import type { DatabaseSync } from 'node:sqlite'
import {
  PULL_REQUEST_ACT_CAPABILITY,
  PULL_REQUEST_LIST_CAPABILITY,
  PULL_REQUEST_VIEW_CAPABILITY,
  PullRequestCommandSchemas,
  PullRequestResponseSchemas,
  type CommandEnvelope,
  type ErrorCode,
  type PullRequestAction,
  type PullRequestListItem,
  type PullRequestListResult,
  type PullRequestRepository,
  type PullRequestSession,
  type PullRequestView,
  type PullRequestViewResult,
} from '@openmanager/protocol/node'
import { GitHubError, type GitHubApi } from './api.ts'
import { CONCLUSION, count, nodes, obj, str, type Json } from './github.ts'
import {
  BASE_QUERY,
  LIST_PAGES_MAX,
  LIST_QUERY,
  MUTATIONS,
  TARGET_QUERY,
  VIEW_QUERY,
  filesOf,
  listItemOf,
  viewOf,
} from './pages-github.ts'
import type { ProjectRepositories } from './repositories.ts'
import type { PullRequestRef } from './url.ts'

/** Repositories read at a time: each is a request that GitHub takes a second or two over. */
const LIST_AT_ONCE = 6
/** The most repositories one list covers, the ones with projects first. */
const LIST_REPOSITORIES_MAX = 60
/** Several clients showing the list ask at their own times; one answer serves them for this long. */
export const LIST_FRESH_MS = 10_000

export type PullRequestPagesDeps = {
  database: DatabaseSync
  api: GitHubApi
  /** The GitHub repositories the environment's projects are checked out from. */
  repositories: ProjectRepositories
  /** Read these again for the sessions linking them: something just changed on GitHub. */
  refreshLinked: (refs: readonly PullRequestRef[]) => Promise<void>
  /** Commit whatever the batcher holds, so rows read here are current. */
  flush: () => void
  log: (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void
  now?: () => number
}

const keyOf = (repository: string, number: number) => `${repository.toLowerCase()}#${number}`
const problemOf = (error: unknown) =>
  error instanceof GitHubError ? (error.problem ?? 'unreachable') : 'unreachable'

/** Why the action was not taken, for the person who asked for it. */
class Refused extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

/**
 * The pull request pages: every pull request of the environment's projects,
 * one of them in full, and what can be done to it. Nothing here is stored:
 * each answer is read from GitHub as the page asks, so what a merge button
 * stands on is never an old copy.
 */
export function createPullRequestPages(deps: PullRequestPagesDeps) {
  const now = deps.now ?? Date.now
  const q = {
    linked: deps.database.prepare(
      'SELECT DISTINCT repository FROM session_pull_requests ORDER BY repository',
    ),
    sessions: deps.database.prepare(
      `SELECT l.repository, l.number, l.url, s.session_id, s.title, s.provider_id
       FROM session_pull_requests l JOIN sessions s ON s.session_id = l.session_id
       ORDER BY l.linked_at DESC`,
    ),
  }

  /** The repositories a client may read here, projects' own first. */
  const covered = async (): Promise<{ repository: string; workspaceIds: string[] }[]> => {
    const own = await deps.repositories()
    const known = new Set(own.map(({ repository }) => repository.toLowerCase()))
    const linked = (q.linked.all() as { repository: string }[])
      .filter(({ repository }) => !known.has(repository.toLowerCase()))
      .map(({ repository }) => ({ repository, workspaceIds: [] }))
    return [...own, ...linked]
  }

  // A renamed repository answers to its new name while the remotes and links
  // here still say the old one: old name, in lower case, to GitHub's name.
  const renamed = new Map<string, string>()
  const learnName = (asked: string, answered: string) => {
    if (asked.toLowerCase() !== answered.toLowerCase()) renamed.set(asked.toLowerCase(), answered)
  }
  const nameNow = (repository: string) => renamed.get(repository.toLowerCase()) ?? repository

  type SessionRow = {
    repository: string
    number: number
    url: string
    session_id: string
    title: string | null
    provider_id: string
  }
  const readSessions = () => {
    deps.flush()
    const all = new Map<string, PullRequestSession[]>()
    for (const row of q.sessions.all() as SessionRow[]) {
      const key = keyOf(nameNow(row.repository), row.number)
      const sessions = all.get(key) ?? []
      if (sessions.length < 50) {
        sessions.push({
          sessionId: row.session_id,
          title: row.title?.slice(0, 1024) ?? null,
          providerId: row.provider_id,
        })
      }
      all.set(key, sessions)
    }
    return (repository: string, number: number) => all.get(keyOf(repository, number)) ?? []
  }

  // ------------------------------------------------------------- the list

  type RepositoryRead = {
    repository: PullRequestRepository
    items: Omit<PullRequestListItem, 'sessions'>[]
    viewer: string | null
  }

  const readRepository = async (entry: {
    repository: string
    workspaceIds: string[]
  }): Promise<RepositoryRead> => {
    const [owner, name] = entry.repository.split('/')
    try {
      const { data } = await deps.api.graphql(LIST_QUERY, { owner, name, after: null, ended: true })
      const viewer = str(obj(data.viewer).login)
      const read = obj(data.repository)
      // GitHub's own spelling, and the new name of one that was renamed.
      const repository = str(read.nameWithOwner)
      if (!repository) {
        return {
          repository: { ...entry, problem: 'not_found', truncated: false },
          items: [],
          viewer,
        }
      }
      learnName(entry.repository, repository)
      const open = nodes(read.open)
      let page = obj(obj(read.open).pageInfo)
      for (let pages = 1; pages < LIST_PAGES_MAX && page.hasNextPage === true; pages++) {
        const more = await deps.api.graphql(LIST_QUERY, {
          owner,
          name,
          after: str(page.endCursor),
          ended: false,
        })
        const next = obj(obj(more.data.repository).open)
        open.push(...nodes(next))
        page = obj(next.pageInfo)
      }
      return {
        repository: {
          repository,
          workspaceIds: entry.workspaceIds,
          problem: null,
          truncated: page.hasNextPage === true,
        },
        items: [...open, ...nodes(read.ended)].map((pr) => listItemOf(repository, pr)),
        viewer,
      }
    } catch (error) {
      return {
        repository: { ...entry, problem: problemOf(error), truncated: false },
        items: [],
        viewer: null,
      }
    }
  }

  const readList = async (): Promise<PullRequestListResult> => {
    const entries = (await covered()).slice(0, LIST_REPOSITORIES_MAX)
    const reads: RepositoryRead[] = []
    let next = 0
    await Promise.all(
      Array.from({ length: Math.min(LIST_AT_ONCE, entries.length) }, async () => {
        while (next < entries.length) {
          const index = next++
          reads[index] = await readRepository(entries[index]!)
        }
      }),
    )
    // Two names of one repository (it was renamed) read as one.
    const repositories = new Map<string, PullRequestRepository>()
    const items = new Map<string, Omit<PullRequestListItem, 'sessions'>>()
    for (const read of reads) {
      const key = read.repository.repository.toLowerCase()
      const held = repositories.get(key)
      repositories.set(
        key,
        held
          ? { ...held, workspaceIds: [...held.workspaceIds, ...read.repository.workspaceIds] }
          : read.repository,
      )
      for (const item of read.items) items.set(keyOf(item.repository, item.number), item)
    }
    const sessionsOf = readSessions()
    return {
      repositories: [...repositories.values()],
      pullRequests: [...items.values()].map((item) => ({
        ...item,
        sessions: sessionsOf(item.repository, item.number),
      })),
      viewer: reads.find((read) => read.viewer)?.viewer ?? null,
      readAt: new Date(now()).toISOString(),
    }
  }

  let list: { at: number; answer: Promise<PullRequestListResult> } | undefined
  const listNow = (): Promise<PullRequestListResult> => {
    if (list && now() - list.at < LIST_FRESH_MS) return list.answer
    const answer = readList()
    const entry = { at: now(), answer }
    list = entry
    // A failure is not what the next one to ask should hear.
    answer.catch(() => {
      if (list === entry) list = undefined
    })
    return answer
  }

  // ------------------------------------------------------------- the page

  const mayRead = async (repository: string) => {
    const wanted = repository.toLowerCase()
    const isNewName = () => [...renamed.values()].some((name) => name.toLowerCase() === wanted)
    if (isNewName()) return true
    if ((await covered()).some((entry) => entry.repository.toLowerCase() === wanted)) return true
    // Maybe the new name of one of them, which reading them all tells.
    await listNow()
    return isNewName()
  }

  const readView = async (repository: string, number: number): Promise<PullRequestViewResult> => {
    const [owner, name] = repository.split('/') as [string, string]
    try {
      const [{ data }, files] = await Promise.all([
        deps.api.graphql(VIEW_QUERY, { owner, name, number }),
        deps.api.rest('GET', `/repos/${owner}/${name}/pulls/${number}/files?per_page=100`).then(
          filesOf,
          // The rest of the page stands without them.
          () => [],
        ),
      ])
      const pr = obj(obj(data.repository).pullRequest)
      const base = str(pr.baseRefName)
      const head = str(pr.headRefName)
      const headOwner = str(obj(pr.headRepositoryOwner).login)
      const beside: Json =
        pr.state === 'OPEN' && base && head && headOwner
          ? await deps.api
              .graphql(BASE_QUERY, {
                owner,
                name,
                base,
                baseRef: `refs/heads/${base}`,
                head: `${headOwner}:${head}`,
              })
              .then(
                (answer) => answer.data,
                () => ({}),
              )
          : {}
      const view = viewOf({ data, files, base: beside })
      if (!view) return { pullRequest: null, problem: 'not_found' }
      learnName(repository, view.repository)
      const pullRequest: PullRequestView = {
        ...view,
        sessions: readSessions()(view.repository, view.number),
        readAt: new Date(now()).toISOString(),
      }
      return { pullRequest, problem: null }
    } catch (error) {
      return { pullRequest: null, problem: problemOf(error) }
    }
  }

  // ------------------------------------------------------------- actions

  const mutate = async (query: string, variables: Json) => {
    const { errors } = await deps.api.graphql(query, variables)
    // GitHub answers a refused mutation with a null and its reason.
    if (errors.length > 0) {
      throw new Refused('conflict', str(errors[0]!.message) ?? 'GitHub refused it.')
    }
  }

  /** Run checks again through GitHub Actions: the one thing `gh` may restart. */
  const rerun = async (
    repository: string,
    pr: Json,
    which: Extract<PullRequestAction, { type: 'rerun' }>['checks'],
  ) => {
    const rollup = obj(obj(nodes(pr.headCommit)[0]?.commit).statusCheckRollup)
    const checks = nodes(rollup.contexts).flatMap((check) => {
      const job = count(check.databaseId)
      const run = count(obj(obj(check.checkSuite).workflowRun).databaseId)
      if (job === null || run === null || check.status !== 'COMPLETED') return []
      const state = CONCLUSION[str(check.conclusion) ?? ''] ?? 'neutral'
      return [
        { id: str(check.id), job, run, failed: state === 'failure', skipped: state === 'skipped' },
      ]
    })
    const base = `/repos/${repository}/actions`
    if (typeof which === 'object') {
      const check = checks.find((item) => item.id === which.id)
      if (!check) {
        throw new Refused('conflict', 'That check is running, or was not run by GitHub Actions.')
      }
      await deps.api.rest('POST', `${base}/jobs/${check.job}/rerun`)
      return
    }
    const runs = [
      ...new Set(
        checks.filter((check) => (which === 'failed' ? check.failed : true)).map(({ run }) => run),
      ),
    ]
    if (runs.length === 0) {
      throw new Refused('conflict', 'GitHub Actions has no ended checks here to run again.')
    }
    const suffix = which === 'failed' ? 'rerun-failed-jobs' : 'rerun'
    const results = await Promise.allSettled(
      runs.map((run) => deps.api.rest('POST', `${base}/runs/${run}/${suffix}`)),
    )
    // One workflow still going refuses alone; the rest have been started.
    const refused = results.filter((result) => result.status === 'rejected')
    if (refused.length === results.length) throw refused[0]!.reason
  }

  const perform = async (repository: string, number: number, action: PullRequestAction) => {
    const [owner, name] = repository.split('/')
    const { data } = await deps.api.graphql(TARGET_QUERY, { owner, name, number })
    const pr = obj(obj(data.repository).pullRequest)
    const id = str(pr.id)
    if (!id) throw new Refused('not_found', 'GitHub does not have that pull request any more.')
    if ('headSha' in action && action.headSha !== str(pr.headRefOid)) {
      throw new Refused(
        'conflict',
        'New commits were pushed since you looked. Check them, then try again.',
      )
    }
    switch (action.type) {
      case 'merge':
        return mutate(MUTATIONS.merge, {
          id,
          method: action.method.toUpperCase(),
          sha: action.headSha,
        })
      case 'auto_merge_on':
        return mutate(MUTATIONS.autoMergeOn, {
          id,
          method: action.method.toUpperCase(),
          sha: action.headSha,
        })
      case 'auto_merge_off':
        return mutate(MUTATIONS.autoMergeOff, { id })
      case 'queue':
        return mutate(MUTATIONS.queue, { id, sha: action.headSha })
      case 'dequeue':
        return mutate(MUTATIONS.dequeue, { id })
      case 'rerun':
        return rerun(repository, pr, action.checks)
      case 'update_branch':
        return mutate(MUTATIONS.updateBranch, { id, sha: action.headSha })
      case 'ready':
        return mutate(MUTATIONS.ready, { id })
      case 'approve':
        return mutate(MUTATIONS.approve, { id, sha: action.headSha })
      case 'reopen':
        return mutate(MUTATIONS.reopen, { id })
      case 'delete_branch': {
        const ref = str(obj(pr.headRef).id)
        if (!ref) throw new Refused('conflict', 'The branch is already gone.')
        return mutate(MUTATIONS.deleteBranch, { id: ref })
      }
    }
  }

  // ------------------------------------------------------------- dispatch

  const failed = (requestId: string, code: ErrorCode, message: string) => ({
    type: 'error' as const,
    requestId,
    error: { code, message: message.slice(0, 4096) || 'It did not work.' },
  })
  const notHere = (requestId: string) =>
    failed(requestId, 'not_found', 'That repository is not one of this environment’s projects.')

  const act = async (
    requestId: string,
    {
      repository,
      number,
      action,
    }: { repository: string; number: number; action: PullRequestAction },
  ) => {
    const what = { pullRequest: `${repository}#${number}`, action: action.type }
    try {
      await perform(repository, number, action)
    } catch (error) {
      deps.log('info', 'a pull request action was not taken', { ...what, reason: String(error) })
      if (error instanceof Refused) return failed(requestId, error.code, error.message)
      if (error instanceof GitHubError) {
        return failed(
          requestId,
          error.problem === null ? 'conflict' : 'unavailable',
          // Sent, and no answer heard: it may have been done all the same.
          error.problem === 'unreachable'
            ? 'GitHub did not answer. Check the pull request before trying again.'
            : error.message,
        )
      }
      throw error
    }
    deps.log('info', 'a pull request action was taken', what)
    list = undefined
    const { pullRequest } = await readView(repository, number)
    // Chats may link it by a name the repository had before.
    const names = [
      repository,
      ...[...renamed].flatMap(([old, name]) =>
        name.toLowerCase() === repository.toLowerCase() ? [old] : [],
      ),
    ]
    void deps
      .refreshLinked(
        names.map((name) => ({
          repository: name,
          number,
          url: `https://github.com/${name}/pull/${number}`,
        })),
      )
      .catch(() => undefined)
    return PullRequestResponseSchemas[PULL_REQUEST_ACT_CAPABILITY].parse({
      type: 'response',
      requestId,
      payload: { pullRequest },
    })
  }

  return {
    dispatch(command: CommandEnvelope): Promise<unknown> | undefined {
      const { requestId } = command
      const payload = (command as { payload?: unknown }).payload
      switch (command.name) {
        case PULL_REQUEST_LIST_CAPABILITY:
          return listNow().then((answer) =>
            PullRequestResponseSchemas[PULL_REQUEST_LIST_CAPABILITY].parse({
              type: 'response',
              requestId,
              payload: answer,
            }),
          )
        case PULL_REQUEST_VIEW_CAPABILITY:
          return (async () => {
            const parsed =
              PullRequestCommandSchemas[PULL_REQUEST_VIEW_CAPABILITY].shape.payload.safeParse(
                payload,
              )
            if (!parsed.success) {
              return failed(requestId, 'validation', 'Invalid pull request request.')
            }
            const { repository, number } = parsed.data
            if (!(await mayRead(repository))) return notHere(requestId)
            return PullRequestResponseSchemas[PULL_REQUEST_VIEW_CAPABILITY].parse({
              type: 'response',
              requestId,
              payload: await readView(repository, number),
            })
          })()
        case PULL_REQUEST_ACT_CAPABILITY:
          return (async () => {
            const parsed =
              PullRequestCommandSchemas[PULL_REQUEST_ACT_CAPABILITY].shape.payload.safeParse(
                payload,
              )
            if (!parsed.success) {
              return failed(requestId, 'validation', 'Invalid pull request action.')
            }
            if (!(await mayRead(parsed.data.repository))) return notHere(requestId)
            return act(requestId, parsed.data)
          })()
        default:
          return undefined
      }
    },
  }
}

export type PullRequestPages = ReturnType<typeof createPullRequestPages>
