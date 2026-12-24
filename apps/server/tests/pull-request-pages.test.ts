import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  CommandEnvelope,
  PullRequestAction,
  PullRequestView,
} from '@openmanager/protocol/node'
import { openEnvironmentDatabase } from '../src/db/database.js'
import { createGitHubApi, GitHubError, type GitHubApi } from '../src/pull-requests/api.js'
import { createPullRequestPages, LIST_FRESH_MS } from '../src/pull-requests/pages.js'
import { filesOf, PATCH_MAX } from '../src/pull-requests/pages-github.js'
import {
  createProjectRepositories,
  repositoriesOfRemotes,
} from '../src/pull-requests/repositories.js'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const check = (over: Record<string, unknown> = {}) => ({
  __typename: 'CheckRun',
  id: 'CR_1',
  databaseId: 11,
  name: 'Tests',
  status: 'COMPLETED',
  conclusion: 'SUCCESS',
  detailsUrl: 'https://github.com/acme/app/actions/runs/5/job/11',
  startedAt: '2026-12-01T10:00:00Z',
  completedAt: '2026-12-01T10:03:00Z',
  title: null,
  isRequired: true,
  checkSuite: { workflowRun: { databaseId: 5, workflow: { name: 'CI' } } },
  annotations: { nodes: [] },
  ...over,
})

const pullRequest = (over: Record<string, unknown> = {}, checks: unknown[] = [check()]) => ({
  id: 'PR_1',
  number: 7,
  url: 'https://github.com/acme/app/pull/7',
  title: 'Keep the cart',
  state: 'OPEN',
  isDraft: false,
  merged: false,
  body: 'Why.',
  author: { __typename: 'User', login: 'sam', avatarUrl: null },
  headRefName: 'fix/cart',
  headRefOid: 'abc123',
  headRef: { id: 'REF_1' },
  headRepositoryOwner: { login: 'acme' },
  baseRefName: 'main',
  additions: 10,
  deletions: 2,
  changedFiles: 1,
  createdAt: '2026-12-01T09:00:00Z',
  updatedAt: '2026-12-01T10:00:00Z',
  mergedAt: null,
  closedAt: null,
  reviewDecision: null,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  autoMergeRequest: null,
  mergeQueueEntry: null,
  isMergeQueueEnabled: false,
  commits: { totalCount: 3 },
  mergedBy: null,
  viewerCanMergeAsAdmin: false,
  viewerCanEnableAutoMerge: false,
  viewerCanUpdateBranch: false,
  viewerCanUpdate: true,
  viewerCanReopen: false,
  viewerCanDeleteHeadRef: true,
  labels: { nodes: [{ name: 'bug', color: 'd73a4a' }] },
  latestReviews: { nodes: [] },
  reviewRequests: { nodes: [] },
  comments: { nodes: [] },
  reviews: { nodes: [] },
  reviewThreads: { nodes: [] },
  headCommit: {
    nodes: [
      {
        commit: {
          statusCheckRollup: {
            state: 'SUCCESS',
            contexts: {
              totalCount: checks.length,
              nodes: checks,
              checkRunCountsByState: [
                { state: 'SUCCESS', count: 3 },
                { state: 'FAILURE', count: 1 },
                { state: 'IN_PROGRESS', count: 2 },
                { state: 'SKIPPED', count: 9 },
              ],
              statusContextCountsByState: [{ state: 'SUCCESS', count: 1 }],
            },
          },
        },
      },
    ],
  },
  ...over,
})

const REPOSITORY = {
  nameWithOwner: 'acme/app',
  viewerPermission: 'WRITE',
  mergeCommitAllowed: true,
  squashMergeAllowed: true,
  rebaseMergeAllowed: false,
  autoMergeAllowed: true,
  viewerDefaultMergeMethod: 'MERGE',
}

/** GitHub as far as these commands ask it, and everything asked. */
function fakeGitHub(pr: () => Record<string, unknown> = () => pullRequest()) {
  const mutations: { query: string; variables: Record<string, unknown> }[] = []
  const posts: string[] = []
  const refuse = { mutation: null as string | null, rest: null as Error | null }
  const api: GitHubApi = {
    graphql: async (query, variables) => {
      if (query.startsWith('mutation')) {
        mutations.push({ query, variables })
        return {
          data: {},
          errors: refuse.mutation ? [{ message: refuse.mutation, type: 'UNPROCESSABLE' }] : [],
        }
      }
      if (query.includes('ended: pullRequests')) {
        if (variables.name === 'gone') return { data: { repository: null }, errors: [] }
        const more = variables.name === 'busy'
        if (variables.name === 'down') throw new GitHubError('down', 'unreachable')
        return {
          data: {
            viewer: { login: 'sam' },
            repository: {
              ...REPOSITORY,
              nameWithOwner:
                variables.name === 'old' ? 'acme/app' : `acme/${String(variables.name)}`,
              open: {
                pageInfo: more ? { hasNextPage: true, endCursor: 'c1' } : { hasNextPage: false },
                nodes: [variables.after ? { ...pr(), number: 8 } : pr()],
              },
              ended: { nodes: [] },
            },
          },
          errors: [],
        }
      }
      if (query.includes('compare(headRef')) {
        return {
          data: {
            repository: {
              ref: { compare: { behindBy: 4 } },
              pullRequests: { nodes: [{ number: 6, title: 'Below' }] },
            },
          },
          errors: [],
        }
      }
      return {
        data: { viewer: { login: 'sam' }, repository: { ...REPOSITORY, pullRequest: pr() } },
        errors: [],
      }
    },
    rest: async (method, path) => {
      if (method === 'POST') {
        posts.push(path)
        if (refuse.rest) throw refuse.rest
        return {}
      }
      return [
        { filename: 'src/cart.ts', status: 'modified', additions: 10, deletions: 2, patch: '@@' },
      ]
    },
  }
  return { api, mutations, posts, refuse }
}

async function setup(
  github = fakeGitHub(),
  repositories = [{ repository: 'acme/app', workspaceIds: ['w1'] }],
) {
  const directory = await mkdtemp(join(tmpdir(), 'pr-pages-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const database = openEnvironmentDatabase(directory)
  cleanups.push(() => database.close())
  const refreshLinked = vi.fn(async () => undefined)
  let at = Date.parse('2026-12-01T12:00:00Z')
  const pages = createPullRequestPages({
    database,
    api: github.api,
    repositories: async () => repositories,
    refreshLinked,
    flush: () => undefined,
    log: () => undefined,
    now: () => at,
  })
  const ask = async (name: string, payload: unknown) =>
    (await pages.dispatch({
      type: 'command',
      requestId: 'r',
      name,
      payload,
    } as CommandEnvelope)) as {
      type: string
      payload?: any
      error?: { code: string; message: string }
    }
  const act = (action: PullRequestAction) =>
    ask('pull_request.act', { repository: 'acme/app', number: 7, action })
  return { database, ask, act, refreshLinked, later: (ms: number) => (at += ms), ...github }
}

describe('the repositories of the environment’s projects', () => {
  it('reads GitHub remotes however they are written, and nothing else', () => {
    expect(
      repositoriesOfRemotes(
        [
          'remote.origin.url git@github.com:acme/app.git',
          'remote.upstream.url https://x-access-token:secret@github.com/Up/App.git',
          'remote.origin.url https://github.com/ACME/app',
          'remote.origin.url https://gitlab.com/acme/other.git',
          'remote.origin.url ../neighbour/repo',
          '',
        ].join('\n'),
      ),
    ).toEqual(['ACME/app', 'Up/App'])
  })

  it('names each once with every project on it', async () => {
    const readRemotes = vi.fn(async (root: string) =>
      root === '/none' ? '' : 'remote.origin.url https://github.com/acme/app\n',
    )
    const repositories = createProjectRepositories({
      projects: () => [
        { workspaceId: 'a', root: '/a' },
        { workspaceId: 'b', root: '/b' },
        { workspaceId: 'c', root: '/none' },
      ],
      readRemotes,
    })
    expect(await repositories()).toEqual([{ repository: 'acme/app', workspaceIds: ['a', 'b'] }])
    await repositories()
    expect(readRemotes).toHaveBeenCalledTimes(3)
  })
})

describe('pull_request.list', () => {
  it('lists each repository’s pull requests with what a row shows', async () => {
    const { ask } = await setup()
    const { payload } = await ask('pull_request.list', null)
    expect(payload.viewer).toBe('sam')
    expect(payload.repositories).toEqual([
      { repository: 'acme/app', workspaceIds: ['w1'], problem: null, truncated: false },
    ])
    expect(payload.pullRequests).toHaveLength(1)
    expect(payload.pullRequests[0]).toMatchObject({
      number: 7,
      state: 'open',
      checkCounts: { failing: 1, pending: 2, passing: 4 },
      merge: { mergeable: 'clean', state: 'clean', autoMerge: null, queuePosition: null },
      sessions: [],
    })
  })

  it('says which repository could not be read and still lists the rest', async () => {
    const { ask } = await setup(fakeGitHub(), [
      { repository: 'acme/app', workspaceIds: ['w1'] },
      { repository: 'acme/gone', workspaceIds: ['w2'] },
      { repository: 'acme/down', workspaceIds: ['w3'] },
    ])
    const { payload } = await ask('pull_request.list', null)
    expect(payload.repositories.map((item: any) => item.problem)).toEqual([
      null,
      'not_found',
      'unreachable',
    ])
    expect(payload.pullRequests).toHaveLength(1)
  })

  it('reads on through a busy repository, up to a limit it admits to', async () => {
    const github = fakeGitHub()
    const graphql = vi.spyOn(github.api, 'graphql')
    const { ask } = await setup(github, [{ repository: 'acme/busy', workspaceIds: ['w1'] }])
    const { payload } = await ask('pull_request.list', null)
    expect(payload.pullRequests.map((item: any) => item.number)).toEqual([7, 8])
    expect(payload.repositories[0].truncated).toBe(true)
    expect(graphql).toHaveBeenCalledTimes(2)
  })

  it('answers clients asking together from one read', async () => {
    const github = fakeGitHub()
    const graphql = vi.spyOn(github.api, 'graphql')
    const { ask, later } = await setup(github)
    await Promise.all([ask('pull_request.list', null), ask('pull_request.list', null)])
    expect(graphql).toHaveBeenCalledTimes(1)
    later(LIST_FRESH_MS)
    await ask('pull_request.list', null)
    expect(graphql).toHaveBeenCalledTimes(2)
  })
})

describe('pull_request.view', () => {
  const view = async (pr: Record<string, unknown>) => {
    const { ask } = await setup(fakeGitHub(() => pr))
    const { payload } = await ask('pull_request.view', { repository: 'acme/app', number: 7 })
    return payload.pullRequest as PullRequestView
  }

  it('reads everything the page shows', async () => {
    const read = await view(
      pullRequest({
        reviewThreads: {
          nodes: [
            {
              id: 'T1',
              isResolved: false,
              isOutdated: false,
              path: 'src/cart.ts',
              line: 3,
              comments: { nodes: [{ body: 'Why?', author: { login: 'mira' } }] },
            },
          ],
        },
        comments: {
          nodes: [{ id: 'C1', body: 'Nice', author: { __typename: 'Bot', login: 'bot' } }],
        },
        reviews: { nodes: [{ id: 'R1', body: '', author: { login: 'mira' } }] },
      }),
    )
    expect(read).toMatchObject({
      headSha: 'abc123',
      stackedOn: { number: 6, title: 'Below' },
      // The account's default first.
      merge: { methods: ['merge', 'squash'], behindBy: 4, queue: false },
      viewer: { login: 'sam', canMerge: true, canDeleteBranch: true },
      files: [{ path: 'src/cart.ts', status: 'modified', patch: '@@' }],
    })
    // An empty review body says nothing.
    expect(read.threads.map((thread) => [thread.id, thread.path])).toEqual([
      ['T1', 'src/cart.ts'],
      ['C1', null],
    ])
    expect(read.threads[1]!.comments[0]!.bot).toBe(true)
  })

  it('says why a check failed, where GitHub does', async () => {
    const note = (message: string, path = 'src/a.ts') => ({
      annotationLevel: 'FAILURE',
      message,
      path,
      location: { start: { line: 4 } },
    })
    const failed = (id: string, over: Record<string, unknown>) =>
      check({ id, conclusion: 'FAILURE', ...over })
    const read = await view(
      pullRequest({}, [
        failed('a', {
          annotations: {
            nodes: [
              note('Process completed with exit code 1.', '.github'),
              note('expected 200\nstack'),
            ],
          },
        }),
        failed('b', { annotations: { nodes: [note('No space left', '.github')] } }),
        failed('c', { annotations: { nodes: [note('Process completed with exit code 1.')] } }),
        check({ id: 'd', status: 'IN_PROGRESS', conclusion: null }),
        check({ id: 'e', checkSuite: { workflowRun: null } }),
      ]),
    )
    expect(read.checkRuns.map((run) => run.reason)).toEqual([
      'src/a.ts:4  expected 200',
      'No space left',
      null,
      null,
      null,
    ])
    // Only what GitHub Actions ran and has finished can be run again.
    expect(read.checkRuns.map((run) => run.rerunnable)).toEqual([true, true, true, false, false])
  })

  it('refuses a repository no project or session is about', async () => {
    const { ask } = await setup()
    for (const name of ['pull_request.view', 'pull_request.act']) {
      const answer = await ask(name, {
        repository: 'someone/private',
        number: 1,
        action: { type: 'ready' },
      })
      expect(answer.error?.code).toBe('not_found')
    }
  })

  it('opens a renamed repository by its new name, with the chats that link the old one', async () => {
    const { ask, act, database, refreshLinked } = await setup(fakeGitHub(), [
      { repository: 'acme/old', workspaceIds: ['w1'] },
    ])
    database.exec(`
      INSERT INTO workspaces (workspace_id, name, path, created_at, updated_at)
      VALUES ('w1', 'app', '/app', 1, 1);
      INSERT INTO sessions (session_id, workspace_id, provider_id, status, created_at, updated_at)
      VALUES ('s1', 'w1', 'claude', 'idle', 1, 1);
      INSERT INTO session_pull_requests
        (session_id, repository, number, url, linked_at, source, summary_json)
      VALUES ('s1', 'acme/old', 7, 'https://github.com/acme/old/pull/7', 1, 'tool', '{}');
    `)
    // By its address, before any list has told the new name.
    const { payload } = await ask('pull_request.view', { repository: 'acme/app', number: 7 })
    expect(payload.pullRequest).toMatchObject({
      repository: 'acme/app',
      sessions: [{ sessionId: 's1' }],
    })
    const list = await ask('pull_request.list', {})
    expect(list.payload.pullRequests[0].sessions).toHaveLength(1)
    expect((await act({ type: 'ready' })).type).toBe('response')
    expect(refreshLinked).toHaveBeenCalledWith([
      expect.objectContaining({ repository: 'acme/app' }),
      expect.objectContaining({ repository: 'acme/old' }),
    ])
  })

  it('leaves out a diff too large to send, never the file', () => {
    const files = filesOf([
      { filename: 'pnpm-lock.yaml', additions: 9, deletions: 9, patch: 'x'.repeat(PATCH_MAX + 1) },
      { filename: 'a.ts', additions: 1, deletions: 0, patch: '@@' },
    ])
    expect(files.map((file) => file.patch === null)).toEqual([true, false])
  })
})

describe('pull_request.act', () => {
  it('merges the commit the user saw, and tells the sessions linking it', async () => {
    const { act, mutations, refreshLinked } = await setup()
    const answer = await act({ type: 'merge', method: 'squash', headSha: 'abc123' })
    expect(answer.payload.pullRequest.number).toBe(7)
    expect(mutations).toHaveLength(1)
    expect(mutations[0]!.query).toContain('mergePullRequest')
    expect(mutations[0]!.variables).toEqual({ id: 'PR_1', method: 'SQUASH', sha: 'abc123' })
    expect(refreshLinked).toHaveBeenCalled()
  })

  it('does nothing when the branch has moved on', async () => {
    const { act, mutations } = await setup()
    const answer = await act({ type: 'merge', method: 'squash', headSha: 'older' })
    expect(answer.error).toMatchObject({ code: 'conflict' })
    expect(mutations).toHaveLength(0)
  })

  it('passes on why GitHub refused', async () => {
    const { act, refuse } = await setup()
    refuse.mutation = 'At least 1 approving review is required.'
    const answer = await act({ type: 'merge', method: 'merge', headSha: 'abc123' })
    expect(answer.error).toEqual({
      code: 'conflict',
      message: 'At least 1 approving review is required.',
    })
  })

  it('runs again the failed checks, all of them, or one', async () => {
    const checks = [
      check({ id: 'a', databaseId: 1, conclusion: 'FAILURE' }),
      check({ id: 'b', databaseId: 2, conclusion: 'FAILURE' }),
      check({ id: 'c', databaseId: 3, checkSuite: { workflowRun: { databaseId: 6 } } }),
      check({ id: 'd', databaseId: 4, status: 'QUEUED', conclusion: null }),
    ]
    const { act, posts } = await setup(fakeGitHub(() => pullRequest({}, checks)))
    await act({ type: 'rerun', checks: 'failed' })
    expect(posts.splice(0)).toEqual(['/repos/acme/app/actions/runs/5/rerun-failed-jobs'])
    await act({ type: 'rerun', checks: 'all' })
    expect(posts.splice(0)).toEqual([
      '/repos/acme/app/actions/runs/5/rerun',
      '/repos/acme/app/actions/runs/6/rerun',
    ])
    await act({ type: 'rerun', checks: { id: 'c' } })
    expect(posts.splice(0)).toEqual(['/repos/acme/app/actions/jobs/3/rerun'])
    const running = await act({ type: 'rerun', checks: { id: 'd' } })
    expect(running.error?.code).toBe('conflict')
  })

  it('never claims an action failed when GitHub just did not answer', async () => {
    const { act, refuse } = await setup(
      fakeGitHub(() => pullRequest({}, [check({ conclusion: 'FAILURE' })])),
    )
    refuse.rest = new GitHubError('timeout', 'unreachable')
    const answer = await act({ type: 'rerun', checks: 'failed' })
    expect(answer.error).toMatchObject({ code: 'unavailable' })
    expect(answer.error!.message).toContain('Check the pull request')
  })
})

describe('the GitHub API', () => {
  const token = () => ({ get: async () => 't', invalidate: vi.fn() })
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

  it('asks gh for a new token once when GitHub refuses the one held', async () => {
    const held = token()
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(answer(401, {}))
      .mockResolvedValueOnce(answer(200, { data: { ok: true } }))
    const api = createGitHubApi({ token: held, fetch })
    expect((await api.graphql('query', {})).data).toEqual({ ok: true })
    expect(held.invalidate).toHaveBeenCalledTimes(1)
  })

  it('tells a refusal, in GitHub’s words, from not getting through', async () => {
    const api = (response: () => Promise<Response>) =>
      createGitHubApi({ token: token(), fetch: response })
    await expect(
      api(async () => answer(403, { message: 'This run cannot be retried' })).rest('POST', '/x'),
    ).rejects.toMatchObject({ message: 'This run cannot be retried', problem: null })
    await expect(
      api(async () => {
        throw new TypeError('fetch failed')
      }).rest('POST', '/x'),
    ).rejects.toMatchObject({ problem: 'unreachable' })
    await expect(
      api(async () => answer(200, { errors: [{ message: 'rate limited' }] })).graphql('query', {}),
    ).rejects.toMatchObject({ problem: 'unreachable' })
  })
})
