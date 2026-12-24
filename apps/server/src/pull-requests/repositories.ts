import { execFile as nodeExecFile } from 'node:child_process'
import { parseGitHubRepository } from '@openmanager/protocol/node'

/** Reading a folder's git config is a few milliseconds; a drive that hangs is not waited for. */
const GIT_TIMEOUT_MS = 5_000
/** How long a folder's remotes are believed: they change about never. */
const REMOTES_FRESH_MS = 5 * 60_000

/** Runs `git config` in a folder and gives what it printed. */
export type ReadRemotes = (root: string) => Promise<string>

const readRemotesWithGit: ReadRemotes = (root) =>
  new Promise((resolve) => {
    nodeExecFile(
      'git',
      ['-C', root, 'config', '--get-regexp', '^remote\\.(origin|upstream)\\.url$'],
      { timeout: GIT_TIMEOUT_MS, windowsHide: true },
      // Not a checkout, or one with neither remote.
      (error, stdout) => resolve(error ? '' : String(stdout)),
    )
  })

/** The GitHub repositories named by `git config` lines, as `owner/name`. */
export function repositoriesOfRemotes(printed: string): string[] {
  const found = new Map<string, string>()
  for (const line of printed.split('\n')) {
    const remote = line.slice(line.indexOf(' ') + 1).trim()
    // A credential kept in the URL is no part of the name.
    const bare = remote.replace(/^(https?:\/\/)[^/@]*@/i, '$1')
    if (!/github\.com[/:]/i.test(bare)) continue
    const parsed = parseGitHubRepository(bare)
    if (!parsed) continue
    const name = `${parsed.owner}/${parsed.repo}`
    found.set(name.toLowerCase(), name)
  }
  return [...found.values()]
}

/**
 * The GitHub repositories of the environment's projects: each folder's
 * `origin`, and `upstream` for a fork, whose pull requests live there.
 */
export function createProjectRepositories(deps: {
  projects: () => readonly { workspaceId: string; root: string }[]
  readRemotes?: ReadRemotes
  now?: () => number
}) {
  const readRemotes = deps.readRemotes ?? readRemotesWithGit
  const now = deps.now ?? Date.now
  const held = new Map<string, { at: number; repositories: Promise<string[]> }>()
  const of = (root: string): Promise<string[]> => {
    const known = held.get(root)
    if (known && now() - known.at < REMOTES_FRESH_MS) return known.repositories
    const repositories = readRemotes(root).then(repositoriesOfRemotes, () => [])
    held.set(root, { at: now(), repositories })
    return repositories
  }
  return async (): Promise<{ repository: string; workspaceIds: string[] }[]> => {
    const projects = deps.projects()
    const found = await Promise.all(projects.map(({ root }) => of(root)))
    const all = new Map<string, { repository: string; workspaceIds: string[] }>()
    projects.forEach(({ workspaceId }, index) => {
      for (const repository of found[index]!) {
        const key = repository.toLowerCase()
        const entry = all.get(key) ?? { repository, workspaceIds: [] }
        entry.workspaceIds.push(workspaceId)
        all.set(key, entry)
      }
    })
    return [...all.values()]
  }
}

export type ProjectRepositories = ReturnType<typeof createProjectRepositories>
