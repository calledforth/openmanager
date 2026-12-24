import type {
  PullRequestCheck,
  PullRequestFile,
  PullRequestListItem,
  PullRequestListResult,
  PullRequestReviewer,
  PullRequestSummary,
  PullRequestThread,
  PullRequestView,
} from '@openmanager/protocol'

/** Pull requests as an environment reads them from GitHub, for tests and stories. */

export const VIEWER = 'calledforth'
const REPO = 'calledforth/openmanager'

export const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

export const check = (
  name: string,
  state: PullRequestCheck['state'],
  patch: Partial<PullRequestCheck> = {},
): PullRequestCheck => ({
  id: name,
  name,
  state,
  url: `https://github.com/${REPO}/actions/runs/1`,
  required: true,
  startedAt: minutesAgo(9),
  completedAt: state === 'pending' ? null : minutesAgo(6),
  reason: null,
  rerunnable: state !== 'pending',
  ...patch,
})

export const reviewer = (
  login: string,
  state: PullRequestReviewer['state'],
): PullRequestReviewer => ({ login, state, avatarUrl: null })

export const PASSING = [
  check('Lint', 'success'),
  check('Tests (ubuntu)', 'success'),
  check('Tests (windows)', 'success'),
  check('Typecheck', 'success'),
]
export const FAILING = [
  check('Lint', 'failure', { reason: "handshake.ts:14 'base' is never used" }),
  check('Tests (ubuntu)', 'failure', { reason: 'refresh.test.ts:61 expected 200, received 401' }),
  check('Tests (windows)', 'success'),
  check('Typecheck', 'success'),
]

export const thread = (patch: Partial<PullRequestThread> = {}): PullRequestThread => ({
  id: 'thread-1',
  path: 'apps/server/src/auth/refresh.ts',
  line: 47,
  resolved: false,
  outdated: false,
  comments: [
    {
      author: { login: 'rajku', avatarUrl: null },
      bot: false,
      body: 'Two tabs refreshing at once both send the same token. Allow a few seconds of reuse.',
      createdAt: minutesAgo(12),
      url: null,
    },
  ],
  ...patch,
})

const FILES: PullRequestFile[] = [
  {
    path: 'apps/server/src/auth/refresh.ts',
    previousPath: null,
    status: 'modified',
    additions: 4,
    deletions: 1,
    patch: `@@ -41,3 +41,6 @@ export async function rotate(token: string)
   const row = await tokens.find(hash(token))
-  if (!row || row.expiresAt < now()) throw unauthorized()
+  if (!row) throw unauthorized()
+  if (row.usedAt) await tokens.revokeFamily(row.familyId)
+  await tokens.markUsed(row.id)
+  return issue(row.sessionId, row.familyId)`,
  },
  {
    path: 'apps/server/src/db/migrations/0031_token_family.sql',
    previousPath: null,
    status: 'added',
    additions: 6,
    deletions: 0,
    patch: null,
  },
]

const count = (checks: readonly PullRequestCheck[], state: PullRequestCheck['state']) =>
  checks.filter((item) => item.state === state).length
const rollup = (checks: readonly PullRequestCheck[]): PullRequestSummary['checks'] =>
  count(checks, 'failure')
    ? 'failing'
    : count(checks, 'pending')
      ? 'pending'
      : checks.length
        ? 'passing'
        : null

/** Open, approved, with every check passed: ready to merge unless patched. */
export function pullRequestView(
  patch: Omit<Partial<PullRequestView>, 'merge' | 'viewer'> & {
    merge?: Partial<PullRequestView['merge']>
    viewer?: Partial<PullRequestView['viewer']>
  } = {},
): PullRequestView {
  const { merge, viewer, ...rest } = patch
  const number = patch.number ?? 418
  const repository = patch.repository ?? REPO
  const checkRuns = patch.checkRuns ?? PASSING
  const files = patch.files ?? FILES
  const live = !patch.state || patch.state === 'open' || patch.state === 'draft'
  return {
    url: `https://github.com/${repository}/pull/${number}`,
    repository,
    number,
    title: 'Harden session tokens',
    state: 'open',
    labels: [{ name: 'server', color: '0e8a16' }],
    checks: rollup(checkRuns),
    reviewDecision: 'approved',
    additions: 10,
    deletions: 1,
    updatedAt: minutesAgo(5),
    body: 'Closes the places a session token could leak.\n\n- **Refresh tokens** are single-use.\n- **Session cookie** is `HttpOnly; Secure; SameSite=Strict`.',
    author: { login: VIEWER, avatarUrl: null },
    headRef: 'fix/session-tokens',
    baseRef: 'main',
    headSha: 'a1b2c3d',
    createdAt: minutesAgo(180),
    mergedAt: patch.state === 'merged' ? minutesAgo(35) : null,
    mergedBy: patch.state === 'merged' ? VIEWER : null,
    closedAt: live ? null : minutesAgo(35),
    commits: 5,
    reviewers: [reviewer('rajku', 'approved')],
    stackedOn: null,
    checkRuns,
    checkRunsTotal: checkRuns.length,
    threads: [],
    files,
    filesTotal: files.length,
    sessions: [],
    readAt: new Date().toISOString(),
    ...rest,
    merge: {
      mergeable: 'clean',
      state: 'clean',
      autoMerge: null,
      queuePosition: null,
      behindBy: 0,
      methods: ['squash', 'merge', 'rebase'],
      queue: false,
      ...merge,
    },
    viewer: {
      login: VIEWER,
      canMerge: true,
      canMergeAsAdmin: false,
      canAutoMerge: false,
      canUpdateBranch: false,
      canUpdate: true,
      canReopen: false,
      canDeleteBranch: false,
      ...viewer,
    },
  }
}

/** The same pull request as the list has it. */
export function listItem(view: PullRequestView): PullRequestListItem {
  return {
    url: view.url,
    repository: view.repository,
    number: view.number,
    title: view.title,
    state: view.state,
    labels: view.labels,
    checks: view.checks,
    reviewDecision: view.reviewDecision,
    additions: view.additions,
    deletions: view.deletions,
    updatedAt: view.updatedAt,
    author: view.author,
    headRef: view.headRef,
    baseRef: view.baseRef,
    createdAt: view.createdAt,
    reviewers: view.reviewers,
    merge: {
      mergeable: view.merge.mergeable,
      state: view.merge.state,
      autoMerge: view.merge.autoMerge,
      queuePosition: view.merge.queuePosition,
    },
    checkCounts: {
      failing: count(view.checkRuns, 'failure'),
      pending: count(view.checkRuns, 'pending'),
      passing: count(view.checkRuns, 'success'),
    },
    unresolvedThreads: view.threads.filter((item) => item.path !== null && !item.resolved).length,
    sessions: view.sessions,
  }
}

/** And as a chat that made it does. */
export const summaryOf = (view: PullRequestView, linkedMinutesAgo = 60): PullRequestSummary => ({
  url: view.url,
  repository: view.repository,
  number: view.number,
  linkedAt: minutesAgo(linkedMinutesAgo),
  title: view.title,
  state: view.state,
  labels: view.labels,
  checks: view.checks,
  reviewDecision: view.reviewDecision,
  additions: view.additions,
  deletions: view.deletions,
  updatedAt: view.updatedAt,
  syncedAt: minutesAgo(1),
  problem: null,
})

export const listOf = (
  views: readonly PullRequestView[],
  workspaceIds: Record<string, string[]> = {},
): PullRequestListResult => ({
  repositories: [...new Set(views.map((view) => view.repository))].map((repository) => ({
    repository,
    workspaceIds: workspaceIds[repository] ?? [],
    problem: null,
    truncated: false,
  })),
  pullRequests: views.map(listItem),
  viewer: VIEWER,
  readAt: new Date().toISOString(),
})

/** One of each way a pull request can stand, by name. */
export const SCENARIOS: Record<string, PullRequestView> = {
  'Checks failing': pullRequestView({
    checkRuns: FAILING,
    reviewDecision: 'review_required',
    reviewers: [reviewer('rajku', 'requested')],
    threads: [thread()],
    merge: { state: 'blocked' },
  }),
  Conflicts: pullRequestView({ merge: { mergeable: 'conflicts', state: 'blocked', behindBy: 7 } }),
  'Changes requested': pullRequestView({
    reviewDecision: 'changes_requested',
    reviewers: [reviewer('rajku', 'changes_requested')],
    threads: [thread(), thread({ id: 'done', resolved: true })],
    merge: { state: 'blocked' },
  }),
  Behind: pullRequestView({
    merge: { state: 'behind', behindBy: 4 },
    viewer: { canUpdateBranch: true },
  }),
  'Draft on another': pullRequestView({
    state: 'draft',
    reviewDecision: null,
    reviewers: [],
    stackedOn: { number: 415, title: 'Pair devices over the local network' },
  }),
  Running: pullRequestView({
    checkRuns: [...PASSING.slice(0, 2), check('Tests (windows)', 'pending')],
    merge: { state: 'blocked' },
    viewer: { canAutoMerge: true },
  }),
  'Waiting for review': pullRequestView({
    reviewDecision: 'review_required',
    reviewers: [reviewer('rajku', 'requested')],
    merge: { state: 'blocked' },
  }),
  'Your review': pullRequestView({
    author: { login: 'rajku', avatarUrl: null },
    reviewDecision: 'review_required',
    reviewers: [reviewer(VIEWER, 'requested')],
    merge: { state: 'blocked' },
  }),
  Queued: pullRequestView({ merge: { queue: true, queuePosition: 2 } }),
  Ready: pullRequestView(),
  'No checks': pullRequestView({ checkRuns: [], reviewers: [], reviewDecision: null, body: '' }),
  Merged: pullRequestView({ state: 'merged', viewer: { canDeleteBranch: true } }),
  Closed: pullRequestView({ state: 'closed', viewer: { canReopen: true } }),
}
