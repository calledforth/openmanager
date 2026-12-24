import { z } from 'zod'
import { CommandEnvelopeSchema, ResponseEnvelopeSchema } from './envelopes.js'

/**
 * Pull requests linked to a session. The agent links one with the
 * OpenManager MCP tool, or the environment links the one `gh pr create`
 * printed; the environment then reads it from GitHub with its own `gh`
 * login, keeps the result, and keeps it fresh. Clients only display it.
 *
 * Additive: the summaries ride on `SessionSummary.pullRequests` and on
 * `session.updated`, which an older client's non-strict object drops, and
 * `pull_request.get` is a capability a client checks before asking. So it
 * needs no protocol version of its own.
 */
export const PULL_REQUEST_GET_CAPABILITY = 'pull_request.get' as const
/**
 * The pull requests of the environment's projects, whether or not a session
 * links them; one of them read in full; and something done to one on GitHub.
 * Each is its own capability, so an environment without them still shows the
 * pull requests its sessions link.
 */
export const PULL_REQUEST_LIST_CAPABILITY = 'pull_request.list' as const
export const PULL_REQUEST_VIEW_CAPABILITY = 'pull_request.view' as const
export const PULL_REQUEST_ACT_CAPABILITY = 'pull_request.act' as const

/**
 * The most pull requests one session lists. It bounds the size of a session
 * summary, which every client holds for every session; the tool tells the
 * agent when a session is full rather than dropping a link silently.
 */
export const PULL_REQUESTS_PER_SESSION_MAX = 100

/**
 * The most check runs a detail lists: one page of the head commit's checks.
 * GitHub's GraphQL API returns at most 100 nodes per page, and reading a
 * second page would cost a request per pull request instead of one for 25.
 * A pull request with more says how many in `checkRunsTotal`.
 */
export const PULL_REQUEST_CHECK_RUNS_MAX = 100

/** GitHub's own cap on a body is 65,536 characters; this leaves room for UTF-16. */
export const PULL_REQUEST_BODY_MAX = 262_144

// Local, not imported from domains.ts: domains.ts imports this file.
const Timestamp = z.iso.datetime({ offset: true })

/** `draft` is an open pull request marked as a draft. */
export const PullRequestStateSchema = z.enum(['open', 'draft', 'merged', 'closed'])

/** A GitHub label, with GitHub's own colour (six hex digits, no `#`). */
export const PullRequestLabelSchema = z.object({
  name: z.string().min(1).max(256),
  color: z.string().regex(/^[0-9a-fA-F]{6}$/),
})

/** The rollup of the head commit's checks. */
export const PullRequestChecksSchema = z.enum(['pending', 'passing', 'failing'])

/** GitHub's review decision for the pull request as a whole. */
export const PullRequestReviewDecisionSchema = z.enum([
  'approved',
  'changes_requested',
  'review_required',
])

/**
 * Why the environment could not read a linked pull request. The link stays;
 * the fields read from GitHub keep their last values (null if never read).
 */
export const PullRequestProblemSchema = z.enum([
  /** `gh` is missing or not signed in on the environment's machine. */
  'not_signed_in',
  /** GitHub says it does not exist, or this login cannot see it. */
  'not_found',
  /** GitHub could not be reached or answered with an error. */
  'unreachable',
])

/** What every client holds for each linked pull request. */
export const PullRequestSummarySchema = z.object({
  /** `https://github.com/{owner}/{name}/pull/{number}`. */
  url: z.string().url().max(2048),
  /** `owner/name`. */
  repository: z.string().min(3).max(256),
  number: z.number().int().positive(),
  /** When it was linked to this session. The list is in this order. */
  linkedAt: Timestamp,
  /** Null until the environment has read it from GitHub once. */
  title: z.string().max(1024).nullable(),
  state: PullRequestStateSchema.nullable(),
  labels: z.array(PullRequestLabelSchema).max(100),
  checks: PullRequestChecksSchema.nullable(),
  reviewDecision: PullRequestReviewDecisionSchema.nullable(),
  additions: z.number().int().nonnegative().nullable(),
  deletions: z.number().int().nonnegative().nullable(),
  /**
   * GitHub's `updatedAt`. A client keeps a detail it fetched until the
   * summary's `updatedAt` moves past the detail's.
   */
  updatedAt: Timestamp.nullable(),
  /**
   * When the environment read the values above from GitHub. A later read
   * that finds nothing changed does not restate the summary (the event log
   * would grow with every poll), so this moves only with a change; a
   * detail from `pull_request.get` carries the latest read that worked.
   * A client keeps a detail until the summary's `syncedAt` moves past it.
   */
  syncedAt: Timestamp.nullable(),
  /** Set while the last read failed; cleared by the next one that works. */
  problem: PullRequestProblemSchema.nullable(),
})

export const PullRequestSummaryListSchema = z
  .array(PullRequestSummarySchema)
  .max(PULL_REQUESTS_PER_SESSION_MAX)

export const PullRequestPersonSchema = z.object({
  login: z.string().min(1).max(256),
  avatarUrl: z.string().url().max(2048).nullable(),
})

export const PullRequestReviewerSchema = PullRequestPersonSchema.extend({
  /** `requested` means asked for a review that has not been given yet. */
  state: z.enum(['approved', 'changes_requested', 'commented', 'requested']),
})

export const PullRequestCheckRunSchema = z.object({
  name: z.string().min(1).max(512),
  state: z.enum(['pending', 'success', 'failure', 'neutral', 'skipped']),
  url: z.string().url().max(2048).nullable(),
})

/** Everything the PR view shows. Read on demand; a client caches it. */
export const PullRequestDetailSchema = PullRequestSummarySchema.extend({
  /** The description as GitHub-flavoured markdown, unrendered. */
  body: z.string().max(PULL_REQUEST_BODY_MAX),
  author: PullRequestPersonSchema.nullable(),
  headRef: z.string().max(1024).nullable(),
  baseRef: z.string().max(1024).nullable(),
  createdAt: Timestamp.nullable(),
  mergedAt: Timestamp.nullable(),
  closedAt: Timestamp.nullable(),
  changedFiles: z.number().int().nonnegative().nullable(),
  commits: z.number().int().nonnegative().nullable(),
  reviewers: z.array(PullRequestReviewerSchema).max(100),
  checkRuns: z.array(PullRequestCheckRunSchema).max(PULL_REQUEST_CHECK_RUNS_MAX),
  /**
   * GitHub's count of the head commit's checks, which is more than
   * `checkRuns` lists when there are more than one page. Absent from an
   * environment that does not say (additive).
   */
  checkRunsTotal: z.number().int().nonnegative().optional(),
})

// ─── The list and the page ──────────────────────────────────────────────────

export const PullRequestMergeMethodSchema = z.enum(['merge', 'squash', 'rebase'])

/** What GitHub says of merging it now. */
export const PullRequestMergeStateSchema = z.object({
  /** `unknown` while GitHub works it out, and once it is merged or closed. */
  mergeable: z.enum(['clean', 'conflicts', 'unknown']),
  /**
   * GitHub's `mergeStateStatus`. `behind`: the base must be merged in first;
   * `blocked`: a rule of the base branch is not met; `unstable`: it can
   * merge, though a check that is not required failed or still runs.
   */
  state: z.enum(['clean', 'behind', 'blocked', 'unstable', 'unknown']),
  /** Set while GitHub is to merge it by itself, and how. */
  autoMerge: PullRequestMergeMethodSchema.nullable(),
  /** Its place in the merge queue, from 1. */
  queuePosition: z.number().int().positive().nullable(),
})

/** A session that links the pull request. */
export const PullRequestSessionSchema = z.object({
  sessionId: z.string().min(1).max(256),
  title: z.string().max(1024).nullable(),
  providerId: z.string().min(1).max(256),
})

const Readable = PullRequestSummarySchema.omit({ linkedAt: true, syncedAt: true, problem: true })

/** One row of the list. */
export const PullRequestListItemSchema = Readable.extend({
  author: PullRequestPersonSchema.nullable(),
  headRef: z.string().max(1024).nullable(),
  baseRef: z.string().max(1024).nullable(),
  createdAt: Timestamp.nullable(),
  reviewers: z.array(PullRequestReviewerSchema).max(100),
  merge: PullRequestMergeStateSchema,
  checkCounts: z.object({
    failing: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    passing: z.number().int().nonnegative(),
  }),
  /** Review threads nobody has resolved, of the first 50. */
  unresolvedThreads: z.number().int().nonnegative(),
  sessions: z.array(PullRequestSessionSchema).max(50),
})

/** A repository the list covers: a project's own, or one a session links into. */
export const PullRequestRepositorySchema = z.object({
  repository: z.string().min(3).max(256),
  /** The projects checked out from it. */
  workspaceIds: z.array(z.string().min(1).max(256)).max(200),
  /** Why it could not be read; its rows are then missing. */
  problem: PullRequestProblemSchema.nullable(),
  /** More pull requests are open than the list holds. */
  truncated: z.boolean(),
})

export const PullRequestCheckSchema = PullRequestCheckRunSchema.extend({
  /** GitHub's id of the check; names it in a `rerun` of one. */
  id: z.string().min(1).max(256),
  /** The base branch's rules need it to pass. */
  required: z.boolean(),
  startedAt: Timestamp.nullable(),
  completedAt: Timestamp.nullable(),
  /** The first thing it reported going wrong, where it said more than "failed". */
  reason: z.string().max(2000).nullable(),
  /** GitHub Actions ran it and it has ended, so it can be run again from here. */
  rerunnable: z.boolean(),
})

/** GitHub's own cap on a comment is 65,536 characters; a longer one than this is cut. */
export const PULL_REQUEST_COMMENT_MAX = 40_000

export const PullRequestCommentSchema = z.object({
  author: PullRequestPersonSchema.nullable(),
  bot: z.boolean(),
  body: z.string().max(PULL_REQUEST_COMMENT_MAX),
  createdAt: Timestamp.nullable(),
  url: z.string().url().max(2048).nullable(),
})

/** A review thread on a line, or (no `path`) one comment on the pull request as a whole. */
export const PullRequestThreadSchema = z.object({
  id: z.string().min(1).max(256),
  path: z.string().max(4096).nullable(),
  line: z.number().int().positive().nullable(),
  resolved: z.boolean(),
  /** The lines it is about have changed since. */
  outdated: z.boolean(),
  comments: z.array(PullRequestCommentSchema).min(1).max(50),
})

/** The files of one page of GitHub's list. */
export const PULL_REQUEST_FILES_MAX = 100

export const PullRequestFileSchema = z.object({
  path: z.string().min(1).max(4096),
  /** Set when it was renamed. */
  previousPath: z.string().max(4096).nullable(),
  status: z.enum(['added', 'removed', 'modified', 'renamed']),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  /** The unified diff's hunks. Null for a binary file, or one too large to send. */
  patch: z.string().nullable(),
})

/** Everything the pull request's own page shows, as GitHub has it now. */
export const PullRequestViewSchema = Readable.extend({
  body: z.string().max(PULL_REQUEST_BODY_MAX),
  author: PullRequestPersonSchema.nullable(),
  headRef: z.string().max(1024).nullable(),
  baseRef: z.string().max(1024).nullable(),
  /** The head commit all of this is about; an action names it, so it never acts on a newer one. */
  headSha: z.string().min(1).max(64),
  createdAt: Timestamp.nullable(),
  mergedAt: Timestamp.nullable(),
  mergedBy: z.string().max(256).nullable(),
  closedAt: Timestamp.nullable(),
  commits: z.number().int().nonnegative().nullable(),
  reviewers: z.array(PullRequestReviewerSchema).max(100),
  merge: PullRequestMergeStateSchema.extend({
    /** Commits on the base that it does not have. Null when GitHub did not say. */
    behindBy: z.number().int().nonnegative().nullable(),
    /** The ways the repository allows, the signed-in account's default first. */
    methods: z.array(PullRequestMergeMethodSchema).max(3),
    /** The base branch merges through a queue. */
    queue: z.boolean(),
  }),
  /** The open pull request whose branch this one merges into. */
  stackedOn: z
    .object({ number: z.number().int().positive(), title: z.string().max(1024) })
    .nullable(),
  checkRuns: z.array(PullRequestCheckSchema).max(PULL_REQUEST_CHECK_RUNS_MAX),
  checkRunsTotal: z.number().int().nonnegative(),
  threads: z.array(PullRequestThreadSchema).max(200),
  files: z.array(PullRequestFileSchema).max(PULL_REQUEST_FILES_MAX),
  filesTotal: z.number().int().nonnegative(),
  /** The account `gh` is signed in to, and what it may do here. */
  viewer: z.object({
    login: z.string().min(1).max(256),
    canMerge: z.boolean(),
    /** It may merge past a rule that is not met. */
    canMergeAsAdmin: z.boolean(),
    canAutoMerge: z.boolean(),
    canUpdateBranch: z.boolean(),
    canUpdate: z.boolean(),
    canReopen: z.boolean(),
    canDeleteBranch: z.boolean(),
  }),
  sessions: z.array(PullRequestSessionSchema).max(50),
  /** When the environment read this. */
  readAt: Timestamp,
})

const HeadSha = z.string().min(1).max(64)

/**
 * One thing done to a pull request on GitHub, as the account `gh` is signed
 * in to. What depends on the code names the head commit the user saw: GitHub
 * refuses it if the branch has moved since.
 */
export const PullRequestActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('merge'), method: PullRequestMergeMethodSchema, headSha: HeadSha }),
  /** Merge it once everything it waits for is met. */
  z.object({
    type: z.literal('auto_merge_on'),
    method: PullRequestMergeMethodSchema,
    headSha: HeadSha,
  }),
  z.object({ type: z.literal('auto_merge_off') }),
  z.object({ type: z.literal('queue'), headSha: HeadSha }),
  z.object({ type: z.literal('dequeue') }),
  /** Run checks again: the ones that failed, all that have ended, or one. */
  z.object({
    type: z.literal('rerun'),
    checks: z.union([z.enum(['failed', 'all']), z.object({ id: z.string().min(1).max(256) })]),
  }),
  /** Merge the base branch into it. */
  z.object({ type: z.literal('update_branch'), headSha: HeadSha }),
  z.object({ type: z.literal('ready') }),
  z.object({ type: z.literal('approve'), headSha: HeadSha }),
  z.object({ type: z.literal('reopen') }),
  z.object({ type: z.literal('delete_branch') }),
])

const command = <N extends string, P extends z.ZodType>(name: N, payload: P) =>
  CommandEnvelopeSchema.extend({ name: z.literal(name), payload })
const response = <P extends z.ZodType>(payload: P) => ResponseEnvelopeSchema.extend({ payload })

const PullRequestTarget = z.object({
  repository: z.string().min(3).max(256),
  number: z.number().int().positive(),
})

export const PullRequestCommandSchemas = {
  /**
   * One linked pull request in full. Answers from what the environment
   * holds; a pull request it has never read in full is read from GitHub
   * first. Fails with `not_found` when the pull request is not linked to
   * the session.
   */
  [PULL_REQUEST_GET_CAPABILITY]: command(
    PULL_REQUEST_GET_CAPABILITY,
    z.object({
      sessionId: z.string().min(1).max(256),
      repository: z.string().min(3).max(256),
      number: z.number().int().positive(),
    }),
  ),
  /**
   * The pull requests of every GitHub repository the environment's projects
   * are checked out from, and of those its sessions link into: all open
   * ones (up to 100 a repository) and the 20 last merged or closed.
   */
  [PULL_REQUEST_LIST_CAPABILITY]: command(PULL_REQUEST_LIST_CAPABILITY, z.null()),
  /**
   * One pull request of those repositories, read from GitHub now. Fails with
   * `not_found` for any other repository: a client reads what this
   * environment works on, not all that its GitHub login can see.
   */
  [PULL_REQUEST_VIEW_CAPABILITY]: command(PULL_REQUEST_VIEW_CAPABILITY, PullRequestTarget),
  /**
   * Do one thing to it. GitHub refusing it is `conflict`, with GitHub's own
   * words; answered with the pull request as it is afterwards.
   */
  [PULL_REQUEST_ACT_CAPABILITY]: command(
    PULL_REQUEST_ACT_CAPABILITY,
    PullRequestTarget.extend({ action: PullRequestActionSchema }),
  ),
} as const

export const PullRequestResponseSchemas = {
  [PULL_REQUEST_GET_CAPABILITY]: response(z.object({ pullRequest: PullRequestDetailSchema })),
  [PULL_REQUEST_LIST_CAPABILITY]: response(
    z.object({
      repositories: z.array(PullRequestRepositorySchema).max(200),
      pullRequests: z.array(PullRequestListItemSchema),
      /** The account `gh` is signed in to; null when it is not. */
      viewer: z.string().min(1).max(256).nullable(),
      readAt: Timestamp,
    }),
  ),
  [PULL_REQUEST_VIEW_CAPABILITY]: response(
    z.object({
      /** Null with a `problem`: why it could not be read. */
      pullRequest: PullRequestViewSchema.nullable(),
      problem: PullRequestProblemSchema.nullable(),
    }),
  ),
  [PULL_REQUEST_ACT_CAPABILITY]: response(
    // Null when it was done and the read after it failed.
    z.object({ pullRequest: PullRequestViewSchema.nullable() }),
  ),
} as const

export type PullRequestState = z.infer<typeof PullRequestStateSchema>
export type PullRequestLabel = z.infer<typeof PullRequestLabelSchema>
export type PullRequestChecks = z.infer<typeof PullRequestChecksSchema>
export type PullRequestReviewDecision = z.infer<typeof PullRequestReviewDecisionSchema>
export type PullRequestProblem = z.infer<typeof PullRequestProblemSchema>
export type PullRequestSummary = z.infer<typeof PullRequestSummarySchema>
export type PullRequestPerson = z.infer<typeof PullRequestPersonSchema>
export type PullRequestReviewer = z.infer<typeof PullRequestReviewerSchema>
export type PullRequestCheckRun = z.infer<typeof PullRequestCheckRunSchema>
export type PullRequestDetail = z.infer<typeof PullRequestDetailSchema>
export type PullRequestGetResult = z.infer<
  (typeof PullRequestResponseSchemas)[typeof PULL_REQUEST_GET_CAPABILITY]
>['payload']
export type PullRequestMergeMethod = z.infer<typeof PullRequestMergeMethodSchema>
export type PullRequestMergeState = z.infer<typeof PullRequestMergeStateSchema>
export type PullRequestSession = z.infer<typeof PullRequestSessionSchema>
export type PullRequestListItem = z.infer<typeof PullRequestListItemSchema>
export type PullRequestRepository = z.infer<typeof PullRequestRepositorySchema>
export type PullRequestCheck = z.infer<typeof PullRequestCheckSchema>
export type PullRequestComment = z.infer<typeof PullRequestCommentSchema>
export type PullRequestThread = z.infer<typeof PullRequestThreadSchema>
export type PullRequestFile = z.infer<typeof PullRequestFileSchema>
export type PullRequestView = z.infer<typeof PullRequestViewSchema>
export type PullRequestAction = z.infer<typeof PullRequestActionSchema>
export type PullRequestListResult = z.infer<
  (typeof PullRequestResponseSchemas)[typeof PULL_REQUEST_LIST_CAPABILITY]
>['payload']
export type PullRequestViewResult = z.infer<
  (typeof PullRequestResponseSchemas)[typeof PULL_REQUEST_VIEW_CAPABILITY]
>['payload']
