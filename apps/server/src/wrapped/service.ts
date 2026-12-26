import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AccessCapability } from '@openmanager/protocol/node'
import { BUSY_TIMEOUT_MS, DATABASE_FILENAME } from '../db/database.ts'
import type { RateLimiter } from '../rate-limit.ts'
import {
  readExtras,
  readHistory,
  WRAPPED_FROM_MS,
  WRAPPED_UNTIL_MS,
  type WrappedAnswer,
} from './history.ts'
import { readTranscripts } from './transcripts.ts'

/**
 * OpenManager Wrapped 2026: this machine's year, for the web app's /wrapped.
 * A one-off. To remove it, delete this folder and its two uses in server.ts,
 * and `apps/web/src/wrapped` with the places that import it.
 *
 * Reading the transcripts of a year can take longer than a tunnel lets a
 * request wait, so `GET /wrapped` answers at once with `{ status: 'reading' }`
 * and the page asks again until it is ready. Nothing runs until then.
 */
export const WRAPPED_PATH = '/wrapped'

/** The year is over, but a session on disk can still be synced in. */
const KEEP_MS = 10 * 60_000

export type WrappedOptions = {
  dataDir: string
  authenticate: (
    credential: string | undefined,
  ) => { capabilities: readonly AccessCapability[] } | undefined
  rateLimiter: RateLimiter
  budgetKey: (request: IncomingMessage) => string
  log: (level: 'info' | 'error', message: string, details?: Record<string, unknown>) => void
}

export async function readWrapped(
  dataDir: string,
  sources: { env?: NodeJS.ProcessEnv; home?: string } = {},
): Promise<WrappedAnswer> {
  const transcripts = await readTranscripts({
    ...sources,
    from: WRAPPED_FROM_MS,
    until: WRAPPED_UNTIL_MS,
  })
  // Its own connection, so these reads never sit inside one of the server's writes.
  const database = new DatabaseSync(join(dataDir, DATABASE_FILENAME), {
    readOnly: true,
    timeout: BUSY_TIMEOUT_MS,
  })
  try {
    return { ...(await readHistory(database, transcripts)), extras: await readExtras(database) }
  } finally {
    database.close()
  }
}

export function createWrappedService(options: WrappedOptions) {
  let state:
    | { status: 'reading' }
    | { status: 'failed'; at: number }
    | { status: 'ready'; at: number; body: string }
    | undefined

  const read = () => {
    state = { status: 'reading' }
    const startedAt = Date.now()
    readWrapped(options.dataDir).then(
      (answer) => {
        state = {
          status: 'ready',
          at: Date.now(),
          body: JSON.stringify({ status: 'ready', ...answer }),
        }
        options.log('info', 'wrapped read', { durationMs: Date.now() - startedAt })
      },
      (error: unknown) => {
        state = { status: 'failed', at: Date.now() }
        options.log('error', 'wrapped could not be read', { reason: String(error) })
      },
    )
  }

  return {
    handle(request: IncomingMessage, response: ServerResponse): boolean {
      if (request.url?.split('?')[0] !== WRAPPED_PATH) return false
      const answer = (status: number, body: string) => {
        response.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        response.end(body)
        return true
      }
      const refuse = (status: number, code: string, message: string) =>
        answer(status, JSON.stringify({ error: { code, message } }))

      if (request.method === 'OPTIONS') {
        response.writeHead(204, {
          'access-control-allow-methods': 'GET',
          'access-control-allow-headers': 'authorization',
          'access-control-max-age': '600',
          'cache-control': 'no-store',
        })
        response.end()
        return true
      }
      if (request.method !== 'GET') {
        response.setHeader('allow', 'GET')
        return refuse(405, 'validation', 'Use GET.')
      }
      const budget = options.budgetKey(request)
      if (!options.rateLimiter.blocked('auth_failure', budget).allowed) {
        return refuse(429, 'unavailable', 'Too many failed credential attempts.')
      }
      const client = options.authenticate(
        /^Bearer (\S+)$/.exec(request.headers.authorization ?? '')?.[1],
      )
      if (!client) {
        options.rateLimiter.consume('auth_failure', budget)
        return refuse(401, 'auth', 'A valid client credential is required.')
      }
      if (!client.capabilities.includes('read')) {
        return refuse(403, 'capability_missing', 'This client may not read history.')
      }

      if (!state || (state.status !== 'reading' && Date.now() - state.at > KEEP_MS)) read()
      if (state?.status === 'ready') return answer(200, state.body)
      if (state?.status === 'failed') {
        // Told once; asking again reads again.
        state = undefined
        return refuse(500, 'unavailable', 'This year could not be read.')
      }
      return answer(200, JSON.stringify({ status: 'reading' }))
    },
  }
}
