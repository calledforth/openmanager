import { z } from 'zod'
import { WorkspaceSchema } from './domains.js'
import { CommandEnvelopeSchema, ResponseEnvelopeSchema } from './envelopes.js'

/**
 * Add project with a folder that is not there yet. Each command makes the
 * folder on the environment's machine and registers it as a project, in one
 * step: `workspace.create` makes an empty one, `workspace.clone` clones a
 * GitHub repository into one. Both are additive: capabilities a client
 * checks before offering them, so they need no protocol version of their own.
 */
export const WORKSPACE_CREATE_CAPABILITY = 'workspace.create' as const
export const WORKSPACE_CLONE_CAPABILITY = 'workspace.clone' as const

const command = <N extends string, P extends z.ZodType>(name: N, payload: P) =>
  CommandEnvelopeSchema.extend({ name: z.literal(name), payload })
const response = <P extends z.ZodType>(payload: P) => ResponseEnvelopeSchema.extend({ payload })

export const NewProjectCommandSchemas = {
  [WORKSPACE_CREATE_CAPABILITY]: command(
    WORKSPACE_CREATE_CAPABILITY,
    z.object({
      /**
       * The new folder, as a path on the environment (`~` allowed). Its
       * parent must exist and it must not: nothing is created on the way and
       * nothing already there is taken over.
       */
      path: z.string().min(1).max(4096),
    }),
  ),
  [WORKSPACE_CLONE_CAPABILITY]: command(
    WORKSPACE_CLONE_CAPABILITY,
    z.object({
      /**
       * The repository as the user pasted it: an `https://github.com/…` URL
       * (a link to a file or branch in it is fine), `github.com/owner/repo`,
       * an SSH remote (`git@github.com:owner/repo.git`) or `owner/repo`.
       */
      url: z.string().trim().min(1).max(2048),
      /**
       * The folder the clone goes inside, as a path on the environment (`~`
       * allowed). Omitted, it is where Add project starts. The clone itself
       * is a new folder named after the repository.
       */
      parentPath: z.string().min(1).max(4096).optional(),
    }),
  ),
} as const

export const NewProjectResponseSchemas = {
  [WORKSPACE_CREATE_CAPABILITY]: response(z.object({ workspace: WorkspaceSchema })),
  [WORKSPACE_CLONE_CAPABILITY]: response(z.object({ workspace: WorkspaceSchema })),
} as const

/** A GitHub repository read from what a user pasted. */
export interface GitHubRepository {
  owner: string
  repo: string
  /** What `git clone` is given: SSH stays SSH, everything else is HTTPS. */
  cloneUrl: string
}

// GitHub's own rules: an owner is letters, digits and single hyphens; a
// repository name is letters, digits, `.`, `-` and `_`, and never `.` or `..`.
const OWNER = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i
const REPO = /^[\w.-]{1,100}$/
/** github.com pages that read like `owner/repo` but are not a repository. */
const NOT_OWNERS = new Set([
  'orgs',
  'settings',
  'topics',
  'sponsors',
  'marketplace',
  'explore',
  'notifications',
  'login',
  'features',
  'collections',
  'trending',
  'search',
  'apps',
  'users',
  'organizations',
])

/**
 * Read a GitHub repository from a pasted URL, or null when the text does not
 * name one. Shared by the client, which previews the clone as the user
 * types, and the environment, which clones exactly what it previewed.
 */
export function parseGitHubRepository(input: string): GitHubRepository | null {
  const text = input.trim()
  let owner: string | undefined
  let repo: string | undefined
  let ssh = false

  const sshMatch = /^(?:ssh:\/\/)?git@github\.com[:/]([^/]+)\/([^/]+?)\/?$/i.exec(text)
  if (sshMatch) {
    ;[, owner, repo] = sshMatch
    ssh = true
  } else {
    const web = /^(?:(?:https?|git):\/\/)?(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)/i.exec(text)
    if (web) [, owner, repo] = web
    else {
      const short = /^([^/\s:]+)\/([^/\s:]+?)\/?$/.exec(text)
      if (short) [, owner, repo] = short
    }
  }
  if (!owner || !repo) return null
  repo = repo.replace(/\.git$/i, '')
  if (!OWNER.test(owner) || !REPO.test(repo) || repo === '.' || repo === '..') return null
  if (NOT_OWNERS.has(owner.toLowerCase())) return null
  return {
    owner,
    repo,
    cloneUrl: ssh
      ? `git@github.com:${owner}/${repo}.git`
      : `https://github.com/${owner}/${repo}.git`,
  }
}

/**
 * Whether the text looks like it is meant as a GitHub URL rather than a
 * folder path, so Add project can offer to clone it. A bare `owner/repo` is
 * not enough here: it reads just as well as a relative folder.
 */
export function looksLikeGitHubUrl(input: string): boolean {
  return /^(?:(?:https?|git|ssh):\/\/)?(?:www\.|git@)?github\.com[/:]/i.test(input.trim())
}
