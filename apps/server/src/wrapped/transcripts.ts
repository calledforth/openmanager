import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { priceOf } from './models.ts'

/**
 * What Claude Code and Codex wrote to disk about their own sessions: which
 * model answered when, and how many tokens it used. OpenManager stores neither.
 * Only counts, model ids and times are kept; the text around them is skipped.
 */

export type Transcripts = {
  /** By provider session id: which model answered when, oldest first. */
  models: Map<string, Array<{ at: number; model: string }>>
  /** Every priced request. */
  spend: Array<{
    provider: 'claude' | 'codex'
    sessionId: string
    model: string
    at: number
    usd: number
    /** Codex names the app that started a session. */
    byOpenManager: boolean
  }>
}

type Json = Record<string, unknown>
const obj = (value: unknown): Json =>
  value !== null && typeof value === 'object' ? (value as Json) : {}
const num = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

const CHUNK_BYTES = 256 * 1024
const NEWLINE = 0x0a

/**
 * Hands over each line that holds one of `marks`. Reading is asynchronous per
 * chunk, so gigabytes of history never hold the server up for long.
 */
async function eachLine(
  path: string,
  marks: readonly Buffer[],
  onLine: (line: Json) => void,
): Promise<void> {
  const file = await open(path, 'r')
  try {
    let pending: Buffer[] = []
    const finish = (line: Buffer) => {
      if (!marks.some((mark) => line.includes(mark))) return
      try {
        onLine(obj(JSON.parse(line.toString('utf8'))))
      } catch {
        // The last line of a session that is being written right now.
      }
    }
    for (;;) {
      const chunk = Buffer.allocUnsafe(CHUNK_BYTES)
      const { bytesRead } = await file.read(chunk, 0, CHUNK_BYTES)
      if (bytesRead === 0) break
      let from = 0
      for (;;) {
        const end = chunk.indexOf(NEWLINE, from)
        if (end < 0 || end >= bytesRead) break
        const part = chunk.subarray(from, end)
        finish(pending.length === 0 ? part : Buffer.concat([...pending, part]))
        pending = []
        from = end + 1
      }
      if (from < bytesRead) pending.push(chunk.subarray(from, bytesRead))
    }
    if (pending.length > 0) finish(Buffer.concat(pending))
  } finally {
    await file.close()
  }
}

async function transcriptFiles(root: string, sinceMs: number): Promise<string[]> {
  const names = await readdir(root, { recursive: true }).catch(() => [])
  const files: string[] = []
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue
    const path = join(root, name)
    const info = await stat(path).catch(() => null)
    if (info?.isFile() && info.mtimeMs >= sinceMs) files.push(path)
  }
  return files
}

export async function readTranscripts(options: {
  from: number
  until: number
  env?: NodeJS.ProcessEnv
  home?: string
}): Promise<Transcripts> {
  const { from, until, env = process.env, home = homedir() } = options
  const models: Transcripts['models'] = new Map()
  const answered = (sessionId: string, at: number, model: string) => {
    const list = models.get(sessionId)
    if (list) list.push({ at, model })
    else models.set(sessionId, [{ at, model }])
  }
  const within = (at: number) => at >= from && at < until

  // Claude writes one line per content block, each with the whole request's
  // usage, and a resumed session can repeat lines of the one before it.
  const requests = new Map<string, Transcripts['spend'][number]>()
  const claudeRoot = join(env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude'), 'projects')
  for (const path of await transcriptFiles(claudeRoot, from)) {
    // <project>/<session>.jsonl, and <project>/<session>/subagents/agent-*.jsonl
    const sessionId = relative(claudeRoot, path)
      .split(sep)[1]
      ?.replace(/\.jsonl$/, '')
    if (!sessionId) continue
    await eachLine(path, [Buffer.from('"usage"')], (line) => {
      if (line.type !== 'assistant') return
      const message = obj(line.message)
      const { model, id } = message
      const at = Date.parse(String(line.timestamp))
      if (typeof model !== 'string' || model.startsWith('<') || !within(at)) return
      if (line.isSidechain !== true) answered(sessionId, at, model)
      const usage = obj(message.usage)
      const writes = obj(usage.cache_creation)
      const cacheWrite1h = num(writes.ephemeral_1h_input_tokens)
      const usd = priceOf(model, {
        input: num(usage.input_tokens),
        output: num(usage.output_tokens),
        cacheRead: num(usage.cache_read_input_tokens),
        cacheWrite: Math.max(0, num(usage.cache_creation_input_tokens) - cacheWrite1h),
        cacheWrite1h,
        fast: usage.speed === 'fast',
      })
      if (usd === null) return
      const key = `${String(id)} ${String(line.requestId ?? '')}`
      const known = requests.get(key)
      // The first line of a request can be written before its output is counted.
      if (known) known.usd = Math.max(known.usd, usd)
      else {
        requests.set(key, { provider: 'claude', sessionId, model, at, usd, byOpenManager: false })
      }
    }).catch(() => undefined)
  }

  const spend = Array.from(requests.values())
  const codexHome = env.CODEX_HOME?.trim() || join(home, '.codex')
  const seen = new Set<string>()
  for (const root of [join(codexHome, 'sessions'), join(codexHome, 'archived_sessions')]) {
    for (const path of await transcriptFiles(root, from)) {
      let sessionId = ''
      let byOpenManager = false
      let model = ''
      let counted = -1
      const marks = ['"session_meta"', '"turn_context"', '"token_count"'].map((mark) =>
        Buffer.from(mark),
      )
      await eachLine(path, marks, (line) => {
        const payload = obj(line.payload)
        const at = Date.parse(String(line.timestamp))
        if (line.type === 'session_meta') {
          // A forked session's file also repeats the meta of the one it came from.
          if (sessionId) return
          sessionId = String(payload.id ?? '')
          byOpenManager = payload.originator === 'OpenManager'
        } else if (line.type === 'turn_context') {
          if (typeof payload.model !== 'string') return
          model = payload.model
          if (sessionId && within(at)) answered(sessionId, at, model)
        } else if (payload.type === 'token_count') {
          const info = obj(payload.info)
          const total = num(obj(info.total_token_usage).total_tokens)
          const last = obj(info.last_token_usage)
          // Codex says the same total again when only a limit changed.
          if (total === 0 || total === counted) return
          counted = total
          const key = `${String(line.timestamp)} ${total}`
          if (!sessionId || !within(at) || seen.has(key)) return
          seen.add(key)
          const cacheRead = num(last.cached_input_tokens)
          const cacheWrite = num(last.cache_write_input_tokens)
          const usd = priceOf(model, {
            input: Math.max(0, num(last.input_tokens) - cacheRead - cacheWrite),
            output: num(last.output_tokens),
            cacheRead,
            cacheWrite,
            cacheWrite1h: 0,
            fast: false,
          })
          if (usd !== null) {
            spend.push({ provider: 'codex', sessionId, model, at, usd, byOpenManager })
          }
        }
      }).catch(() => undefined)
    }
  }
  for (const list of models.values()) list.sort((a, b) => a.at - b.at)
  return { models, spend }
}
