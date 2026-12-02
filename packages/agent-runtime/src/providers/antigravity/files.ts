// Ported from T3 Code (MIT): apps/server/src/provider/acp/AntigravityClientFiles.ts.
import type * as acp from '@agentclientprotocol/sdk'
import { RequestError } from '@agentclientprotocol/sdk'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Largest file served over `fs/read_text_file`. */
export const CLIENT_FILE_MAX_BYTES = 8 * 1024 * 1024

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** The real path a request names, provided it is inside one of `roots`.
 * Every link is resolved first, the last component's included, so a link in
 * the workspace cannot reach outside it; a missing tail is resolved through
 * its deepest existing ancestor. */
async function resolveInside(requested: string, cwd: string, roots: readonly string[]) {
  const outside = new RequestError(-32602, `Path '${requested}' is outside the session workspace.`)
  let candidate = isAbsolute(requested) ? resolve(requested) : resolve(cwd, requested)
  const missing: string[] = []
  let real: string
  for (;;) {
    const canonical = await realpath(candidate).catch(() => undefined)
    if (canonical !== undefined) {
      real = join(canonical, ...missing)
      break
    }
    // Walk up only past entries that do not exist: a dangling or unreadable
    // link is refused, never skipped.
    const present = await lstat(candidate).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code !== 'ENOENT',
    )
    const parent = dirname(candidate)
    if (present || parent === candidate) throw outside
    missing.unshift(basename(candidate))
    candidate = parent
  }
  const realRoots = await Promise.all(
    roots.map((root) => realpath(root).catch(() => resolve(root))),
  )
  if (!realRoots.some((root) => inside(root, real))) throw outside
  return real
}

/**
 * `fs/read_text_file` for an agent, confined to the session's folder: UTF-8
 * text under `CLIENT_FILE_MAX_BYTES`, sliced by ACP's 1-based `line` and
 * line-count `limit`.
 */
export async function readClientTextFile(
  params: acp.ReadTextFileRequest,
  context: { cwd: string; roots?: readonly string[] },
): Promise<acp.ReadTextFileResponse> {
  const path = await resolveInside(params.path, context.cwd, context.roots ?? [context.cwd])
  const info = await stat(path).catch(() => undefined)
  if (!info) throw new RequestError(-32002, `File '${params.path}' not found.`)
  if (!info.isFile() || info.size > CLIENT_FILE_MAX_BYTES)
    throw new RequestError(
      -32602,
      `File '${params.path}' is not a readable text file under ${CLIENT_FILE_MAX_BYTES} bytes.`,
    )
  const bytes = await readFile(path).catch(() => {
    throw new RequestError(-32603, `Could not read '${params.path}'.`)
  })
  let content: string
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new RequestError(-32602, `File '${params.path}' is not a UTF-8 text file.`)
  }
  if (content.includes('\0'))
    throw new RequestError(-32602, `File '${params.path}' contains binary data.`)
  const line = typeof params.line === 'number' && params.line > 0 ? params.line : undefined
  const limit = typeof params.limit === 'number' && params.limit >= 0 ? params.limit : undefined
  if (line === undefined && limit === undefined) return { content }
  const lines = content.split('\n')
  const start = (line ?? 1) - 1
  const end = limit === undefined ? lines.length : Math.min(lines.length, start + limit)
  return { content: lines.slice(start, end).join('\n') }
}

const CLIENT_READ_TITLES = new Set(['Running client_view_file', 'Run client_view_file?'])

/**
 * agy never completes a subagent's `client_view_file` call, then fails every
 * open one with the next unrelated step's error. A read this client served is
 * reported as completed instead. One per session process.
 */
export function createClientReadRepair() {
  type Outcome = 'served' | 'refused'
  const open = new Map<string, { path: string; outcome?: Outcome }>()
  // agy runs a client tool in the background, so its read can arrive before
  // the call that announces it.
  const early: Array<{ path: string; outcome: Outcome }> = []
  return {
    reset(): void {
      open.clear()
      early.length = 0
    },
    /** Each read answers the oldest open call for its path. */
    attempted(path: string, served: boolean): void {
      const outcome: Outcome = served ? 'served' : 'refused'
      for (const read of open.values()) {
        if (read.path !== path || read.outcome !== undefined) continue
        read.outcome = outcome
        return
      }
      early.push({ path, outcome })
      if (early.length > 64) early.shift()
    },
    repair(update: Record<string, unknown>): Record<string, unknown> {
      const id = typeof update.toolCallId === 'string' ? update.toolCallId : undefined
      if (!id) return update
      const title = typeof update.title === 'string' ? update.title : undefined
      if (title && CLIENT_READ_TITLES.has(title) && !open.has(id)) {
        const locations = Array.isArray(update.locations) ? update.locations : []
        const located = (locations[0] as { path?: unknown } | undefined)?.path
        const input = (update.rawInput ?? {}) as { absolute_path?: unknown }
        const path = typeof located === 'string' ? located : input.absolute_path
        if (typeof path === 'string' && path) {
          const index = early.findIndex((entry) => entry.path === path)
          const outcome = index === -1 ? undefined : early.splice(index, 1)[0]?.outcome
          open.set(id, outcome === undefined ? { path } : { path, outcome })
        }
      }
      const read = open.get(id)
      if (!read) return update
      if (update.status === 'pending' || update.status === 'in_progress')
        return read.outcome === 'served' ? { ...update, status: 'completed' } : update
      if (update.status !== 'completed' && update.status !== 'failed') return update
      open.delete(id)
      if (update.status === 'completed' || read.outcome !== 'served') return update
      const { rawOutput: _stepError, ...rest } = update
      return { ...rest, status: 'completed' }
    },
  }
}
