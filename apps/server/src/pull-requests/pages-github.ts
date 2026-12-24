import {
  PULL_REQUEST_CHECK_RUNS_MAX,
  PULL_REQUEST_COMMENT_MAX,
  PULL_REQUEST_FILES_MAX,
  type PullRequestCheck,
  type PullRequestComment,
  type PullRequestFile,
  type PullRequestListItem,
  type PullRequestMergeMethod,
  type PullRequestMergeState,
  type PullRequestThread,
  type PullRequestView,
} from '@openmanager/protocol/node'
import {
  CHECK_ROLLUP,
  CONCLUSION,
  DECISION,
  STATUS_STATE,
  clip,
  count,
  labelsOf,
  nodes,
  obj,
  person,
  reviewersOf,
  stateOf,
  str,
  timestamp,
  url,
  type Json,
} from './github.ts'

/** What the list and the page ask GitHub for, and how its answers read as the protocol's. */

/**
 * Open pull requests read at a time, and the most pages of them. GitHub
 * charges a read by what it asks for, whether or not it is there, and allows
 * an account 5,000 points an hour for everything it does: a page of 50 costs
 * four, so most repositories are asked for no more than they need.
 */
export const LIST_PAGE = 50
export const LIST_PAGES_MAX = 2
/** Merged and closed ones, the last touched first. */
export const LIST_ENDED_MAX = 20
/** Review threads looked through for ones still open. */
const LIST_THREADS_MAX = 50

const READABLE_FIELDS = `
  number url title state isDraft merged
  author { __typename login avatarUrl }
  headRefName baseRefName additions deletions changedFiles
  createdAt updatedAt mergedAt closedAt reviewDecision
  mergeable mergeStateStatus
  autoMergeRequest { mergeMethod }
  mergeQueueEntry { position }
  labels(first: 100) { nodes { name color } }
  latestReviews(first: 50) { nodes { state author { login avatarUrl } } }
  reviewRequests(first: 50) {
    nodes {
      requestedReviewer {
        __typename
        ... on User { login avatarUrl }
        ... on Bot { login avatarUrl }
        ... on Mannequin { login avatarUrl }
        ... on Team { slug }
      }
    }
  }
`

export const LIST_QUERY = `
query ($owner: String!, $name: String!, $after: String, $ended: Boolean!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    nameWithOwner
    open: pullRequests(first: ${LIST_PAGE}, after: $after, states: OPEN, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { ...Row }
    }
    ended: pullRequests(first: ${LIST_ENDED_MAX}, states: [MERGED, CLOSED], orderBy: { field: UPDATED_AT, direction: DESC }) @include(if: $ended) {
      nodes { ...Row }
    }
  }
}
fragment Row on PullRequest {
  ${READABLE_FIELDS}
  reviewThreads(first: ${LIST_THREADS_MAX}) { nodes { isResolved } }
  headCommit: commits(last: 1) {
    nodes {
      commit {
        statusCheckRollup {
          state
          contexts(first: 1) {
            checkRunCountsByState { state count }
            statusContextCountsByState { state count }
          }
        }
      }
    }
  }
}`

export const VIEW_QUERY = `
query ($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    nameWithOwner
    viewerPermission
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed
    viewerDefaultMergeMethod
    pullRequest(number: $number) {
      ${READABLE_FIELDS}
      id body headRefOid isMergeQueueEnabled
      commits { totalCount }
      mergedBy { login }
      headRef { id }
      headRepositoryOwner { login }
      viewerCanMergeAsAdmin viewerCanEnableAutoMerge viewerCanUpdateBranch
      viewerCanUpdate viewerCanReopen viewerCanDeleteHeadRef
      comments(last: 50) {
        nodes { id body createdAt url author { __typename login avatarUrl } }
      }
      reviews(last: 50) {
        nodes { id body createdAt url author { __typename login avatarUrl } }
      }
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line originalLine
          comments(first: 20) {
            nodes { body createdAt url author { __typename login avatarUrl } }
          }
        }
      }
      headCommit: commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              state
              contexts(first: ${PULL_REQUEST_CHECK_RUNS_MAX}) {
                totalCount
                nodes {
                  __typename
                  ... on CheckRun {
                    id databaseId name status conclusion detailsUrl startedAt completedAt title
                    isRequired(pullRequestNumber: $number)
                    checkSuite { workflowRun { databaseId workflow { name } } }
                    annotations(first: 5) { nodes { annotationLevel message path location { start { line } } } }
                  }
                  ... on StatusContext {
                    id context state targetUrl description createdAt
                    isRequired(pullRequestNumber: $number)
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`

/** What depends on the base branch's name: how far behind it is, and what it is stacked on. */
export const BASE_QUERY = `
query ($owner: String!, $name: String!, $base: String!, $baseRef: String!, $head: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $baseRef) { compare(headRef: $head) { behindBy } }
    pullRequests(headRefName: $base, states: OPEN, first: 1) { nodes { number title } }
  }
}`

/** What an action needs to know of the pull request, read as it runs. */
export const TARGET_QUERY = `
query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id headRefOid
      headRef { id }
      headCommit: commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: ${PULL_REQUEST_CHECK_RUNS_MAX}) {
                nodes {
                  __typename
                  ... on CheckRun {
                    id databaseId status conclusion
                    checkSuite { workflowRun { databaseId } }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`

/** One mutation on a pull request (or its branch), answered with nothing the caller reads. */
export const MUTATIONS = {
  merge: `mutation ($id: ID!, $method: PullRequestMergeMethod!, $sha: GitObjectID!) {
    mergePullRequest(input: { pullRequestId: $id, mergeMethod: $method, expectedHeadOid: $sha }) { clientMutationId }
  }`,
  autoMergeOn: `mutation ($id: ID!, $method: PullRequestMergeMethod!, $sha: GitObjectID!) {
    enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method, expectedHeadOid: $sha }) { clientMutationId }
  }`,
  autoMergeOff: `mutation ($id: ID!) {
    disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId }
  }`,
  queue: `mutation ($id: ID!, $sha: GitObjectID!) {
    enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $sha }) { clientMutationId }
  }`,
  dequeue: `mutation ($id: ID!) {
    dequeuePullRequest(input: { id: $id }) { clientMutationId }
  }`,
  updateBranch: `mutation ($id: ID!, $sha: GitObjectID!) {
    updatePullRequestBranch(input: { pullRequestId: $id, expectedHeadOid: $sha }) { clientMutationId }
  }`,
  ready: `mutation ($id: ID!) {
    markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId }
  }`,
  approve: `mutation ($id: ID!, $sha: GitObjectID!) {
    addPullRequestReview(input: { pullRequestId: $id, commitOID: $sha, event: APPROVE }) { clientMutationId }
  }`,
  reopen: `mutation ($id: ID!) {
    reopenPullRequest(input: { pullRequestId: $id }) { clientMutationId }
  }`,
  deleteBranch: `mutation ($id: ID!) {
    deleteRef(input: { refId: $id }) { clientMutationId }
  }`,
} as const

const METHOD: Record<string, PullRequestMergeMethod> = {
  MERGE: 'merge',
  SQUASH: 'squash',
  REBASE: 'rebase',
}
const MERGEABLE: Record<string, PullRequestMergeState['mergeable']> = {
  MERGEABLE: 'clean',
  CONFLICTING: 'conflicts',
}
const MERGE_STATE: Record<string, PullRequestMergeState['state']> = {
  CLEAN: 'clean',
  HAS_HOOKS: 'clean',
  BEHIND: 'behind',
  BLOCKED: 'blocked',
  UNSTABLE: 'unstable',
}

const mergeStateOf = (pr: Json): PullRequestMergeState => {
  const auto = str(obj(pr.autoMergeRequest).mergeMethod)
  return {
    mergeable: MERGEABLE[str(pr.mergeable) ?? ''] ?? 'unknown',
    state: MERGE_STATE[str(pr.mergeStateStatus) ?? ''] ?? 'unknown',
    autoMerge: auto ? (METHOD[auto] ?? 'merge') : null,
    queuePosition: count(obj(pr.mergeQueueEntry).position) || null,
  }
}

const rollupOf = (pr: Json): Json => obj(obj(nodes(pr.headCommit)[0]?.commit).statusCheckRollup)
const text = (value: unknown, max: number): string | null => {
  const read = str(value)
  return read === null ? null : clip(read, max)
}

/** The fields a row and a page share. */
const readableOf = (repository: string, pr: Json) => ({
  url: url(pr.url) ?? `https://github.com/${repository}/pull/${count(pr.number) ?? 0}`,
  repository,
  number: count(pr.number) ?? 0,
  title: text(pr.title, 1024),
  state: stateOf(pr),
  labels: labelsOf(pr),
  checks: CHECK_ROLLUP[str(rollupOf(pr).state) ?? ''] ?? null,
  reviewDecision: DECISION[str(pr.reviewDecision) ?? ''] ?? null,
  additions: count(pr.additions),
  deletions: count(pr.deletions),
  updatedAt: timestamp(pr.updatedAt),
  author: person(pr.author),
  headRef: text(pr.headRefName, 1024),
  baseRef: text(pr.baseRefName, 1024),
  createdAt: timestamp(pr.createdAt),
  reviewers: reviewersOf(pr),
})

/** How many checks stand where. A skipped or neutral one is not counted: it says nothing. */
const checkCountsOf = (pr: Json): PullRequestListItem['checkCounts'] => {
  const counts = { failing: 0, pending: 0, passing: 0 }
  const contexts = obj(rollupOf(pr).contexts)
  const list = (value: unknown) => (Array.isArray(value) ? value.map(obj) : [])
  const add = (state: PullRequestCheck['state'], by: unknown) => {
    const amount = count(by) ?? 0
    if (state === 'failure') counts.failing += amount
    else if (state === 'pending') counts.pending += amount
    else if (state === 'success') counts.passing += amount
  }
  for (const entry of list(contexts.checkRunCountsByState)) {
    // A check run's state is its conclusion once it has one, else its status.
    add(CONCLUSION[str(entry.state) ?? ''] ?? 'pending', entry.count)
  }
  for (const entry of list(contexts.statusContextCountsByState)) {
    add(STATUS_STATE[str(entry.state) ?? ''] ?? 'pending', entry.count)
  }
  return counts
}

export const listItemOf = (
  repository: string,
  pr: Json,
): Omit<PullRequestListItem, 'sessions'> => ({
  ...readableOf(repository, pr),
  merge: mergeStateOf(pr),
  checkCounts: checkCountsOf(pr),
  unresolvedThreads: nodes(pr.reviewThreads).filter((thread) => thread.isResolved === false).length,
})

/** What GitHub Actions says of any failed step; it names no cause. */
const SAYS_NOTHING = /^process completed with exit code \d+\.?$/i

/** The first thing a failed check reported, as `file:line  message` where it named a file. */
const reasonOf = (check: Json): string | null => {
  for (const note of nodes(check.annotations)) {
    const message = str(note.message)?.trim().split('\n')[0]?.trim()
    if (note.annotationLevel !== 'FAILURE' || !message || SAYS_NOTHING.test(message)) continue
    const path = str(note.path)
    const line = count(obj(obj(note.location).start).line)
    // `.github` is where Actions files what no file caused.
    const at = path && path !== '.github' ? `${path}${line ? `:${line}` : ''}  ` : ''
    return clip(`${at}${message}`, 2000)
  }
  return text(check.title, 2000)
}

const checkOf = (context: Json): PullRequestCheck | null => {
  const id = str(context.id)
  if (!id) return null
  const required = context.isRequired === true
  if (context.__typename === 'CheckRun') {
    const name = str(context.name)
    if (!name) return null
    const ended = context.status === 'COMPLETED'
    const state = ended ? (CONCLUSION[str(context.conclusion) ?? ''] ?? 'neutral') : 'pending'
    const run = obj(obj(context.checkSuite).workflowRun)
    return {
      id,
      name: clip(name, 512),
      state,
      url: url(context.detailsUrl),
      required,
      startedAt: timestamp(context.startedAt),
      completedAt: timestamp(context.completedAt),
      reason: state === 'failure' ? reasonOf(context) : null,
      rerunnable: ended && state !== 'skipped' && count(run.databaseId) !== null,
    }
  }
  const name = str(context.context)
  if (!name) return null
  const state = STATUS_STATE[str(context.state) ?? ''] ?? 'pending'
  return {
    id,
    name: clip(name, 512),
    state,
    url: url(context.targetUrl),
    required,
    startedAt: null,
    completedAt: null,
    reason: state === 'failure' ? text(context.description, 2000) : null,
    rerunnable: false,
  }
}

const commentOf = (comment: Json): PullRequestComment => ({
  author: person(comment.author),
  bot: obj(comment.author).__typename === 'Bot',
  body: clip(str(comment.body) ?? '', PULL_REQUEST_COMMENT_MAX),
  createdAt: timestamp(comment.createdAt),
  url: url(comment.url),
})

const threadsOf = (pr: Json): PullRequestThread[] => {
  const onLines = nodes(pr.reviewThreads).flatMap((thread): PullRequestThread[] => {
    const id = str(thread.id)
    const comments = nodes(thread.comments).map(commentOf)
    if (!id || comments.length === 0) return []
    return [
      {
        id,
        path: text(thread.path, 4096),
        line: count(thread.line) || count(thread.originalLine) || null,
        resolved: thread.isResolved === true,
        outdated: thread.isOutdated === true,
        comments,
      },
    ]
  })
  // A review says its piece in a body of its own, beside its threads.
  const onTheWhole = [...nodes(pr.comments), ...nodes(pr.reviews)].flatMap(
    (comment): PullRequestThread[] => {
      const id = str(comment.id)
      if (!id || !str(comment.body)?.trim()) return []
      return [
        {
          id,
          path: null,
          line: null,
          resolved: false,
          outdated: false,
          comments: [commentOf(comment)],
        },
      ]
    },
  )
  const at = (thread: PullRequestThread) => thread.comments[0]?.createdAt ?? ''
  return [
    ...onLines,
    ...onTheWhole.sort((left, right) => at(left).localeCompare(at(right))).slice(-100),
  ]
}

/** One file's diff past this is left out: a lockfile is not read here. */
export const PATCH_MAX = 60_000
/** All of a page's diffs together. */
export const PATCHES_MAX = 600_000

const FILE_STATUS: Record<string, PullRequestFile['status']> = {
  added: 'added',
  copied: 'added',
  removed: 'removed',
  renamed: 'renamed',
}

/** GitHub's REST list of changed files, with their diffs as far as there is room. */
export const filesOf = (body: unknown): PullRequestFile[] => {
  let room = PATCHES_MAX
  return (Array.isArray(body) ? body.map(obj) : [])
    .flatMap((file): PullRequestFile[] => {
      const path = str(file.filename)
      if (!path) return []
      const diff = str(file.patch)
      const patch = diff !== null && diff.length <= PATCH_MAX && diff.length <= room ? diff : null
      if (patch) room -= patch.length
      return [
        {
          path: clip(path, 4096),
          previousPath: text(file.previous_filename, 4096),
          status: FILE_STATUS[str(file.status) ?? ''] ?? 'modified',
          additions: count(file.additions) ?? 0,
          deletions: count(file.deletions) ?? 0,
          patch,
        },
      ]
    })
    .slice(0, PULL_REQUEST_FILES_MAX)
}

const MAY_WRITE = new Set(['WRITE', 'MAINTAIN', 'ADMIN'])

export const viewOf = (answers: {
  data: Json
  files: PullRequestFile[]
  base: Json
}): Omit<PullRequestView, 'sessions' | 'readAt'> | null => {
  const repository = obj(answers.data.repository)
  const pr = obj(repository.pullRequest)
  const name = str(repository.nameWithOwner)
  const headSha = str(pr.headRefOid)
  if (!name || !headSha) return null
  const contexts = obj(rollupOf(pr).contexts)
  const checkRuns = nodes(contexts).flatMap((context) => checkOf(context) ?? [])
  const base = obj(answers.base.repository)
  const under = nodes(base.pullRequests)[0]
  const underNumber = count(under?.number)
  const preferred = METHOD[str(repository.viewerDefaultMergeMethod) ?? '']
  const allowed: PullRequestMergeMethod[] = [
    ...(repository.squashMergeAllowed === true ? (['squash'] as const) : []),
    ...(repository.mergeCommitAllowed === true ? (['merge'] as const) : []),
    ...(repository.rebaseMergeAllowed === true ? (['rebase'] as const) : []),
  ]
  const readable = readableOf(name, pr)
  return {
    ...readable,
    body: clip(str(pr.body) ?? '', 262_144),
    headSha,
    mergedAt: timestamp(pr.mergedAt),
    mergedBy: text(obj(pr.mergedBy).login, 256),
    closedAt: timestamp(pr.closedAt),
    commits: count(obj(pr.commits).totalCount),
    merge: {
      ...mergeStateOf(pr),
      behindBy: count(obj(obj(base.ref).compare).behindBy),
      methods: [...allowed].sort(
        (left, right) => Number(right === preferred) - Number(left === preferred),
      ),
      queue: pr.isMergeQueueEnabled === true,
    },
    stackedOn:
      under && underNumber && underNumber !== readable.number
        ? { number: underNumber, title: clip(str(under.title) ?? '', 1024) }
        : null,
    checkRuns,
    checkRunsTotal: count(contexts.totalCount) ?? checkRuns.length,
    threads: threadsOf(pr),
    files: answers.files,
    filesTotal: count(pr.changedFiles) ?? answers.files.length,
    viewer: {
      login: str(obj(answers.data.viewer).login) ?? 'unknown',
      canMerge: MAY_WRITE.has(str(repository.viewerPermission) ?? ''),
      canMergeAsAdmin: pr.viewerCanMergeAsAdmin === true,
      canAutoMerge: pr.viewerCanEnableAutoMerge === true,
      canUpdateBranch: pr.viewerCanUpdateBranch === true,
      canUpdate: pr.viewerCanUpdate === true,
      canReopen: pr.viewerCanReopen === true,
      canDeleteBranch: pr.viewerCanDeleteHeadRef === true && str(obj(pr.headRef).id) !== null,
    },
  }
}
