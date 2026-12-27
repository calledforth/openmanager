import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createWriteStream, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  ARTIFACT_PATH_PREFIX,
  DRAFT_ARTIFACT_PATH_PREFIX,
  MEDIA_PATH_PREFIX,
  MEDIA_POSTER_SUFFIX,
  TOOL_OUTPUT_PATH_PREFIX,
  UPLOAD_PATH_PREFIX,
  UPLOAD_TICKET_CAPABILITY,
  UploadCommandSchemas,
  UploadResponseSchemas,
  UploadResultSchema,
  type CommandEnvelope,
  type ErrorCode,
} from '@openmanager/protocol/node'
import { createArtifactStore, type ArtifactStore } from './artifacts.ts'
import { auditValue, type AuditLog, type AuditValue } from './audit.ts'
import type { AuthenticatedClient } from './authorized-clients.ts'
import type { CommandContext } from './command-context.ts'
import type { Logger } from './logger.ts'
import { createMediaGrants, sendFile, type MediaGrants } from './media-stream.ts'
import { remoteAddressKey, type BudgetKey } from './budget-key.ts'
import type { RateLimiter } from './rate-limit.ts'
import { isAllowedUploadType, isOversizedUpload, MAX_ATTACHMENT_BYTES } from './upload-limits.ts'

/** A ticket only has to outlive the gap between the command and the start of the PUT. */
export const UPLOAD_TICKET_TTL_MS = 2 * 60_000
/** A transfer that has not finished by now is cut and its partial file removed. */
export const UPLOAD_TRANSFER_TIMEOUT_MS = 5 * 60_000
/** A draft's upload that no launch claimed by then is removed with its bytes. */
export const HELD_UPLOAD_TTL_MS = 24 * 60 * 60_000
/** How often issuing a ticket also sweeps expired held uploads. */
export const HELD_UPLOAD_SWEEP_INTERVAL_MS = 15 * 60_000
export const UPLOAD_MAX_TICKETS_PER_CLIENT = 32
export const UPLOAD_MAX_TICKETS = 1024
export const UPLOAD_DIRECTORY = 'uploads'
/** Every in-flight transfer writes here, so one sweep of it finds every partial file. */
export const UPLOAD_PARTIAL_DIRECTORY = 'partial'

type Ticket = {
  clientId: string
  /** Absent for a draft's upload, which is held for the workspace instead. */
  sessionId?: string
  workspaceId: string
  name: string
  mimeType: string
  sizeBytes: number
  expiresAt: number
}

const errorResult = (requestId: string | null, code: ErrorCode, message: string) => ({
  type: 'error' as const,
  requestId,
  error: { code, message },
})

/** What an audit record says the upload was for. */
const scopeOf = (ticket: Pick<Ticket, 'sessionId' | 'workspaceId'>): Record<string, AuditValue> =>
  ticket.sessionId === undefined
    ? { workspaceId: ticket.workspaceId }
    : { sessionId: ticket.sessionId }

/** Both path segments, or undefined when one is not valid percent-encoding. */
function decodePair(first: string, second: string): [string, string] | undefined {
  try {
    return [decodeURIComponent(first), decodeURIComponent(second)]
  } catch {
    return undefined
  }
}

const hashTicket = (ticket: string) => createHash('sha256').update(ticket, 'utf8').digest('hex')

/**
 * Request-scoped upload tickets (threat model T14, D9). File bytes stay off
 * the WebSocket: `upload.ticket.create` declares one file for one session (or,
 * for a draft that has none yet, for its workspace) and
 * answers a single-use ticket, and `PUT /uploads/<ticket>` streams the bytes to
 * environment blob storage and answers the artifact id a message references.
 *
 * The ticket is not a credential. The PUT must also present the credential of
 * the client the ticket was issued to, so a leaked ticket is useless alone and
 * revoking a client ends its outstanding tickets with it. Tickets live in
 * memory only: a restart invalidates them all, which fails safe.
 */
export function createUploadService(options: {
  dataDir: string
  artifacts?: ArtifactStore
  database: DatabaseSync
  audit: AuditLog
  log: Logger
  rateLimiter: RateLimiter
  /** Who a failed credential is counted against; see `budget-key.ts`. */
  budgetKey?: BudgetKey
  authenticate: (credential: string | undefined) => AuthenticatedClient | undefined
  /** The workspace that owns a session, or `undefined` when the session does not exist. */
  sessionWorkspace: (sessionId: string) => string | undefined
  /** A settled tool's text, by the session and call a client names; undefined when it has none. */
  toolOutput?: (
    sessionId: string,
    toolCallId: string,
  ) => { text: string; workspaceId: string } | undefined
  /** Whether the caller may reach the workspace; a refusal is audited by the resolver. */
  resolveWorkspace: (workspaceId: string, context?: CommandContext) => unknown | undefined
  clock?: () => number
  ticketTtlMs?: number
  transferTimeoutMs?: number
  /** Grants that let a media player stream an artifact; see `media-stream.ts`. */
  mediaGrants?: MediaGrants
}) {
  const clock = options.clock ?? (() => Date.now())
  const ticketTtlMs = options.ticketTtlMs ?? UPLOAD_TICKET_TTL_MS
  const transferTimeoutMs = options.transferTimeoutMs ?? UPLOAD_TRANSFER_TIMEOUT_MS
  const blobDirectory = join(options.dataDir, UPLOAD_DIRECTORY)
  const partialDirectory = join(blobDirectory, UPLOAD_PARTIAL_DIRECTORY)
  const tickets = new Map<string, Ticket>()
  const mediaGrants = options.mediaGrants ?? createMediaGrants({ clock })
  /** In-flight transfers and the client each belongs to. */
  const transfers = new Map<(reason?: string) => void, string>()

  mkdirSync(partialDirectory, { recursive: true })
  const artifacts = options.artifacts ?? createArtifactStore(options.database, options.dataDir)
  // A draft that was abandoned leaves its held uploads behind. Swept at
  // startup and, while the server runs, whenever a ticket is issued.
  let lastHeldSweep = clock()
  const sweepHeld = () => {
    lastHeldSweep = clock()
    try {
      const expired = artifacts.expireHeld(lastHeldSweep - HELD_UPLOAD_TTL_MS)
      if (expired.length > 0) options.log('info', 'expired held uploads', { count: expired.length })
    } catch (error) {
      options.log('error', 'held uploads could not be swept', {
        reason: error instanceof Error ? error.message : 'unknown',
      })
    }
  }
  sweepHeld()
  // Nothing is in flight when the process starts, so whatever is here was cut
  // off by a crash or a kill that the per-request cleanup never got to see.
  for (const entry of readdirSync(partialDirectory)) {
    rmSync(join(partialDirectory, entry), { force: true })
  }
  // A blob is renamed into place just before its row is written. A crash in
  // between leaves a finished blob nothing names, so startup removes those too.
  const recorded = options.database.prepare(
    'SELECT 1 FROM attachments WHERE storage_key = ? LIMIT 1',
  )
  for (const entry of readdirSync(blobDirectory, { withFileTypes: true })) {
    if (entry.isFile() && !recorded.get(`${UPLOAD_DIRECTORY}/${entry.name}`)) {
      rmSync(join(blobDirectory, entry.name), { force: true })
    }
  }
  // A preview or video poster whose artifact went while the server was down goes too.
  artifacts.previews.sweep((artifactId) => !!recorded.get(`${UPLOAD_DIRECTORY}/${artifactId}`))
  artifacts.videoPosters.sweep((artifactId) => !!recorded.get(`${UPLOAD_DIRECTORY}/${artifactId}`))

  const pruneExpired = () => {
    const now = clock()
    for (const [key, ticket] of tickets) if (ticket.expiresAt <= now) tickets.delete(key)
  }

  const reject = (
    reason: string,
    details: Record<string, AuditValue>,
    who: { clientId?: string; remoteAddress?: string; command: string },
  ) =>
    options.audit.record({
      type: 'upload.rejected',
      clientId: who.clientId,
      remoteAddress: who.remoteAddress,
      command: who.command,
      details: { reason, ...details },
    })

  const respond = (
    response: ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ) => {
    if (response.headersSent || response.destroyed) return
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    })
    response.end(JSON.stringify(body))
  }

  /**
   * Refuse a PUT whose body may still be arriving. The rest of it is read and
   * discarded, never kept, and `Connection: close` ends the socket after.
   */
  const refuse = (
    request: IncomingMessage,
    response: ServerResponse,
    status: number,
    code: ErrorCode,
    message: string,
  ) => {
    request.resume()
    respond(response, status, errorResult(null, code, message), { connection: 'close' })
  }

  const createTicket = (command: CommandEnvelope, context?: CommandContext) => {
    const parsed = UploadCommandSchemas[UPLOAD_TICKET_CAPABILITY].safeParse(command)
    if (!parsed.success || !context) {
      return errorResult(command.requestId, 'validation', 'Invalid upload request.')
    }
    const input = parsed.data.payload
    const who = { clientId: context.clientId, command: command.name }
    if (!isAllowedUploadType(input.mimeType)) {
      reject('unsupported_type', { mimeType: input.mimeType }, who)
      return errorResult(
        command.requestId,
        'validation',
        'Attachments must be PNG, JPEG or WebP images.',
      )
    }
    if (isOversizedUpload(input.sizeBytes)) {
      reject('oversized', { sizeBytes: input.sizeBytes, maxBytes: MAX_ATTACHMENT_BYTES }, who)
      return errorResult(
        command.requestId,
        'validation',
        `Attachments are limited to ${MAX_ATTACHMENT_BYTES} bytes.`,
      )
    }
    const workspaceId =
      input.sessionId === undefined ? input.workspaceId! : options.sessionWorkspace(input.sessionId)
    if (workspaceId === undefined || !options.resolveWorkspace(workspaceId, context)) {
      return errorResult(
        command.requestId,
        'not_found',
        input.sessionId === undefined ? 'Workspace not found.' : 'Session not found.',
      )
    }
    pruneExpired()
    if (clock() - lastHeldSweep >= HELD_UPLOAD_SWEEP_INTERVAL_MS) sweepHeld()
    let held = 0
    for (const ticket of tickets.values()) if (ticket.clientId === context.clientId) held += 1
    if (held >= UPLOAD_MAX_TICKETS_PER_CLIENT || tickets.size >= UPLOAD_MAX_TICKETS) {
      reject('ticket_limit', scopeOf({ sessionId: input.sessionId, workspaceId }), who)
      return errorResult(command.requestId, 'unavailable', 'Too many uploads are pending.')
    }
    const ticket = randomBytes(32).toString('base64url')
    const expiresAt = clock() + ticketTtlMs
    tickets.set(hashTicket(ticket), {
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      name: input.name,
      mimeType: input.mimeType.toLowerCase(),
      sizeBytes: input.sizeBytes,
      clientId: context.clientId,
      workspaceId,
      expiresAt,
    })
    return UploadResponseSchemas[UPLOAD_TICKET_CAPABILITY].parse({
      type: 'response',
      requestId: command.requestId,
      payload: {
        ticket,
        uploadPath: `${UPLOAD_PATH_PREFIX}${ticket}`,
        expiresAt: new Date(expiresAt).toISOString(),
        maxBytes: input.sizeBytes,
      },
    })
  }

  const receive = (
    request: IncomingMessage,
    response: ServerResponse,
    ticket: Ticket,
    who: { clientId: string; remoteAddress: string; command: string },
  ) => {
    const artifactId = randomUUID()
    // The stored name is minted here. The client's file name is display text
    // in the metadata row and never reaches the filesystem.
    const partialPath = join(partialDirectory, artifactId)
    const finalPath = join(blobDirectory, artifactId)
    const file = createWriteStream(partialPath, { flags: 'wx' })
    let received = 0
    let written = false
    let settled = false

    const settle = () => {
      if (settled) return false
      settled = true
      clearTimeout(deadline)
      transfers.delete(cut)
      return true
    }
    // Windows refuses to unlink an open file, so a partial file is only
    // removed once its descriptor has closed; the `close` handler does it.
    const abandon = () => {
      if (!settle()) return false
      request.unpipe(file)
      if (file.closed) rmSync(partialPath, { force: true })
      else file.destroy()
      return true
    }
    const fail = (reason: string, status: number, code: ErrorCode, message: string) => {
      if (!abandon()) return
      reject(reason, { ...scopeOf(ticket), receivedBytes: received }, who)
      refuse(request, response, status, code, message)
    }
    // Shutdown cuts silently; a revocation is recorded against the client.
    const cut = (reason?: string) => {
      if (!abandon()) return
      if (reason) reject(reason, { ...scopeOf(ticket), receivedBytes: received }, who)
      request.destroy()
    }
    const deadline = setTimeout(
      () => fail('timeout', 408, 'unavailable', 'The upload took too long.'),
      transferTimeoutMs,
    )
    deadline.unref()
    transfers.set(cut, ticket.clientId)

    const complete = () => {
      if (received !== ticket.sizeBytes) {
        fail('size_mismatch', 400, 'validation', 'The upload does not match the declared size.')
        return
      }
      // The row carries no foreign key to the session, so a session deleted
      // while the bytes were arriving has to be caught here. A held upload has
      // no session to lose; the workspace's foreign key covers its removal.
      if (
        ticket.sessionId !== undefined &&
        options.sessionWorkspace(ticket.sessionId) !== ticket.workspaceId
      ) {
        fail('session_gone', 404, 'not_found', 'Session not found.')
        return
      }
      if (!settle()) return
      try {
        renameSync(partialPath, finalPath)
        artifacts.record(
          {
            artifactId,
            ...(ticket.sessionId === undefined ? {} : { sessionId: ticket.sessionId }),
            workspaceId: ticket.workspaceId,
            name: ticket.name,
            mimeType: ticket.mimeType,
            sizeBytes: received,
            source: 'prompt',
            createdAt: clock(),
          },
          ticket.clientId,
        )
      } catch (error) {
        // A workspace deleted mid-transfer fails the insert; the bytes must
        // not outlive the row that would have named them.
        rmSync(partialPath, { force: true })
        rmSync(finalPath, { force: true })
        options.log('error', 'upload could not be recorded', {
          reason: error instanceof Error ? error.message : 'unknown',
        })
        reject('storage', { ...scopeOf(ticket), receivedBytes: received }, who)
        respond(response, 500, errorResult(null, 'internal', 'The upload could not be stored.'))
        return
      }
      respond(
        response,
        201,
        UploadResultSchema.parse({
          artifactId,
          ...(ticket.sessionId === undefined ? {} : { sessionId: ticket.sessionId }),
          workspaceId: ticket.workspaceId,
          name: ticket.name,
          mimeType: ticket.mimeType,
          sizeBytes: received,
        }),
      )
    }

    request.on('data', (chunk: Buffer) => {
      received += chunk.byteLength
      if (received > ticket.sizeBytes) {
        fail('oversized', 413, 'validation', 'The upload is larger than the ticket allows.')
      }
    })
    // A dropped connection ends the request without `end`, as an error, a
    // bare close, or both.
    const interrupted = () => {
      if (!request.complete && abandon()) {
        reject('interrupted', { ...scopeOf(ticket), receivedBytes: received }, who)
      }
    }
    request.on('close', interrupted)
    request.on('error', interrupted)
    file.on('error', () => fail('storage', 500, 'internal', 'The upload could not be stored.'))
    file.on('finish', () => {
      written = true
    })
    file.on('close', () => {
      if (written && !settled) complete()
      else rmSync(partialPath, { force: true })
    })
    request.pipe(file)
  }

  /**
   * `GET /media/<grant>` (and `/media/<grant>/poster`): an artifact a player
   * streams in ranges, or its compact JPEG poster frame. The grant is the
   * credential, and access is checked again on every request, so a client that
   * loses the project stops mid-video.
   */
  const streamMedia = (request: IncomingMessage, response: ServerResponse, rest: string) => {
    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'access-control-allow-methods': 'GET, HEAD',
        'access-control-allow-headers': 'range',
        'access-control-max-age': '600',
        'cache-control': 'no-store',
      })
      response.end()
      return
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      respond(response, 405, errorResult(null, 'validation', 'Media uses GET.'), {
        allow: 'GET, HEAD',
      })
      return
    }
    const isPoster = rest.endsWith(MEDIA_POSTER_SUFFIX)
    const token = isPoster ? rest.slice(0, -MEDIA_POSTER_SUFFIX.length) : rest
    if (!token || token.includes('/')) {
      respond(response, 404, errorResult(null, 'not_found', 'Media not found.'))
      return
    }
    const grant = mediaGrants.lookup(token)
    const metadata = grant ? artifacts.get(grant.sessionId, grant.artifactId) : undefined
    const reachable =
      grant &&
      metadata &&
      !!options.resolveWorkspace(metadata.workspaceId, {
        clientId: grant.clientId,
        command: `GET ${MEDIA_PATH_PREFIX}`,
      })
    if (!metadata || !reachable) {
      respond(response, 404, errorResult(null, 'not_found', 'Media not found.'))
      return
    }
    let fileInfo: { path: string; sizeBytes: number }
    try {
      fileInfo = artifacts.file(metadata)
    } catch {
      respond(response, 404, errorResult(null, 'not_found', 'Media bytes are unavailable.'))
      return
    }
    if (isPoster) {
      artifacts.videoPosters
        .get(metadata.artifactId, { path: fileInfo.path, mimeType: metadata.mimeType })
        .then(
          (poster) => {
            if (response.destroyed) return
            // Re-verify grant & workspace reachability after async poster extraction
            // so a client revoked while ffmpeg ran never receives the poster.
            const activeGrant = mediaGrants.lookup(token)
            const stillReachable =
              activeGrant &&
              !!options.resolveWorkspace(metadata.workspaceId, {
                clientId: activeGrant.clientId,
                command: `GET ${MEDIA_PATH_PREFIX}`,
              })
            if (!poster || !stillReachable) {
              respond(response, 404, errorResult(null, 'not_found', 'Poster is unavailable.'))
              return
            }
            sendFile(request, response, poster, { 'content-disposition': 'inline' })
          },
          () => {
            if (!response.destroyed) {
              respond(response, 404, errorResult(null, 'not_found', 'Poster is unavailable.'))
            }
          },
        )
      return
    }
    sendFile(
      request,
      response,
      { ...fileInfo, mimeType: metadata.mimeType },
      { 'content-disposition': 'inline' },
    )
  }

  return {
    get pendingTicketCount() {
      pruneExpired()
      return tickets.size
    },

    dispatch(command: CommandEnvelope, context?: CommandContext): unknown | undefined {
      return command.name === UPLOAD_TICKET_CAPABILITY ? createTicket(command, context) : undefined
    },

    /** Handle an upload route. Returns false when the request is not one. */
    handle(request: IncomingMessage, response: ServerResponse): boolean {
      const path = request.url?.split('?')[0] ?? ''
      if (path.startsWith(MEDIA_PATH_PREFIX)) {
        streamMedia(request, response, path.slice(MEDIA_PATH_PREFIX.length))
        return true
      }
      const draftDownload = path.startsWith(DRAFT_ARTIFACT_PATH_PREFIX)
      const toolOutputRead = path.startsWith(TOOL_OUTPUT_PATH_PREFIX)
      const download = draftDownload || toolOutputRead || path.startsWith(ARTIFACT_PATH_PREFIX)
      if (!download && !path.startsWith(UPLOAD_PATH_PREFIX)) return false
      if (request.method === 'OPTIONS') {
        response.writeHead(204, {
          'access-control-allow-methods': download ? 'GET' : 'PUT',
          'access-control-allow-headers': 'authorization, content-type',
          'access-control-max-age': '600',
          'cache-control': 'no-store',
        })
        response.end()
        return true
      }
      if (request.method !== (download ? 'GET' : 'PUT')) {
        respond(
          response,
          405,
          errorResult(null, 'validation', download ? 'Artifacts use GET.' : 'Uploads use PUT.'),
          {
            allow: download ? 'GET' : 'PUT',
          },
        )
        return true
      }
      const remoteAddress = request.socket.remoteAddress ?? 'unknown'
      const command = draftDownload
        ? `GET ${DRAFT_ARTIFACT_PATH_PREFIX}`
        : toolOutputRead
          ? `GET ${TOOL_OUTPUT_PATH_PREFIX}`
          : download
            ? `GET ${ARTIFACT_PATH_PREFIX}`
            : `PUT ${UPLOAD_PATH_PREFIX}`
      const budget = (options.budgetKey ?? remoteAddressKey)(request)
      const lockout = options.rateLimiter.blocked('auth_failure', budget)
      if (!lockout.allowed) {
        options.audit.record({
          type: 'rate_limited',
          remoteAddress,
          command,
          details: { policy: 'auth_failure', retryAfterMs: lockout.retryAfterMs },
        })
        respond(
          response,
          429,
          errorResult(null, 'unavailable', 'Too many failed credential attempts.'),
          { 'retry-after': String(Math.ceil(lockout.retryAfterMs / 1000)), connection: 'close' },
        )
        return true
      }
      const client = options.authenticate(
        /^Bearer (\S+)$/.exec(request.headers.authorization ?? '')?.[1],
      )
      if (!client) {
        options.rateLimiter.consume('auth_failure', budget)
        options.audit.record({
          type: 'auth.failed',
          remoteAddress,
          command,
          details: {
            presented: request.headers.authorization !== undefined,
            origin: auditValue(request.headers.origin),
          },
        })
        refuse(request, response, 401, 'auth', 'A valid client credential is required.')
        return true
      }
      if (toolOutputRead) {
        // /tool-output/<session-id>/<tool-call-id>. Whoever may read the
        // session may read its tools. The answer is text, so it is compressed
        // on the way by any proxy that compresses text, which the socket's
        // frames are not; and it does not wait in that connection's queue.
        // A client learns of a settled tool only after its write commits, so
        // this reads the rows and flushes nothing; and an error here must not
        // reach the listener, where it would take the server down.
        try {
          const match = /^\/tool-output\/([^/]+)\/([^/]+)$/.exec(path)
          const decoded = match ? decodePair(match[1]!, match[2]!) : undefined
          const found =
            decoded && client.capabilities.includes('read')
              ? options.toolOutput?.(decoded[0], decoded[1])
              : undefined
          if (
            !found ||
            !options.resolveWorkspace(found.workspaceId, { clientId: client.clientId, command })
          ) {
            respond(response, 404, errorResult(null, 'not_found', 'Tool output not found.'))
            return true
          }
          const bytes = Buffer.from(found.text, 'utf8')
          // Never cached, like an artifact, for the same reason.
          response.writeHead(200, {
            'content-type': 'text/plain; charset=utf-8',
            'content-length': bytes.length,
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          })
          response.end(bytes)
        } catch (error) {
          options.log('error', 'tool output could not be read', {
            error: error instanceof Error ? error.message : String(error),
          })
          respond(response, 503, errorResult(null, 'unavailable', 'Tool output is unavailable.'))
        }
        return true
      }
      if (download) {
        // /artifacts/<session-id>/<artifact-id>[/metadata], or a draft's held
        // image at /draft-artifacts/<draft-id>/<artifact-id>[/metadata], which
        // answers only while that draft names it: whoever may list the draft
        // may see its images. No client paths reach disk.
        const match =
          /^\/(draft-)?artifacts\/([^/]+)\/([^/]+)(\/metadata|\/stream|\/preview)?$/.exec(path)
        const metadata = !match
          ? undefined
          : draftDownload
            ? artifacts.getHeld(match[2]!, match[3]!)
            : artifacts.get(match[2]!, match[3]!)
        // A held image whose project was removed is the draft's alone now.
        const reader = { clientId: client.clientId, command }
        const reachable =
          metadata?.workspaceId === null ||
          (metadata !== undefined && !!options.resolveWorkspace(metadata.workspaceId, reader))
        if (!client.capabilities.includes('read') || !metadata || !reachable) {
          respond(response, 404, errorResult(null, 'not_found', 'Artifact not found.'))
          return true
        }
        if (match![4] === '/metadata') {
          respond(response, 200, metadata)
          return true
        }
        if (match![4] === '/stream') {
          // A draft's image is only ever shown whole; it has nothing to stream.
          if (draftDownload) {
            respond(response, 404, errorResult(null, 'not_found', 'Artifact not found.'))
            return true
          }
          const grant = mediaGrants.mint({
            clientId: client.clientId,
            sessionId: match![2]!,
            artifactId: metadata.artifactId,
          })
          const baseGrant = {
            path: `${MEDIA_PATH_PREFIX}${grant.token}`,
            expiresAt: grant.expiresAt,
          }
          if (!metadata.mimeType.startsWith('video/')) {
            respond(response, 200, baseGrant)
            return true
          }
          let fileInfo: { path: string; sizeBytes: number } | undefined
          try {
            fileInfo = artifacts.file(metadata)
          } catch {
            fileInfo = undefined
          }
          if (!fileInfo) {
            respond(response, 200, baseGrant)
            return true
          }
          Promise.all([
            artifacts.videoPosters.metadata(metadata.artifactId, {
              path: fileInfo.path,
              mimeType: metadata.mimeType,
            }),
            artifacts.videoPosters.available(metadata.artifactId, metadata.mimeType),
          ]).then(
            ([videoMeta, posterAvailable]) => {
              if (response.destroyed) return
              respond(response, 200, {
                ...baseGrant,
                ...(posterAvailable
                  ? { posterPath: `${MEDIA_PATH_PREFIX}${grant.token}${MEDIA_POSTER_SUFFIX}` }
                  : {}),
                ...(videoMeta?.width !== undefined && videoMeta?.height !== undefined
                  ? { width: videoMeta.width, height: videoMeta.height }
                  : {}),
                ...(videoMeta?.durationSeconds !== undefined
                  ? { durationSeconds: videoMeta.durationSeconds }
                  : {}),
              })
            },
            () => {
              if (!response.destroyed) respond(response, 200, baseGrant)
            },
          )
          return true
        }
        if (match![4] === '/preview') {
          // A smaller copy for a tile (`image-preview.ts`), or the original
          // when it has none: whatever goes wrong here, the image is sent.
          let original: { path: string; sizeBytes: number }
          try {
            original = artifacts.file(metadata)
          } catch {
            respond(
              response,
              404,
              errorResult(null, 'not_found', 'Artifact bytes are unavailable.'),
            )
            return true
          }
          const sendOriginal = () =>
            sendFile(
              request,
              response,
              { ...original, mimeType: metadata.mimeType },
              { 'content-disposition': 'inline' },
            )
          if (!metadata.mimeType.startsWith('image/')) {
            sendOriginal()
            return true
          }
          artifacts.previews
            .get(metadata.artifactId, { path: original.path, mimeType: metadata.mimeType })
            .then(
              (preview) => {
                if (response.destroyed) return
                if (!preview) return sendOriginal()
                sendFile(request, response, preview, { 'content-disposition': 'inline' })
              },
              () => {
                if (!response.destroyed) sendOriginal()
              },
            )
          return true
        }
        try {
          // Sent from disk, in the range asked for, so a shared video is
          // never read whole into memory. Never cached: the browser keys its
          // cache by URL, not credential, so a stored copy would outlive a
          // revoked credential and answer another client on the same
          // machine. Reuse lives in the client.
          sendFile(
            request,
            response,
            { ...artifacts.file(metadata), mimeType: metadata.mimeType },
            { 'content-disposition': 'attachment' },
          )
        } catch {
          respond(response, 404, errorResult(null, 'not_found', 'Artifact bytes are unavailable.'))
        }
        return true
      }
      const who = { clientId: client.clientId, remoteAddress, command }
      const key = hashTicket(path.slice(UPLOAD_PATH_PREFIX.length))
      const ticket = tickets.get(key)
      // Unknown, already used and swept tickets are one answer on purpose.
      if (!ticket) {
        reject('unknown_ticket', {}, who)
        refuse(request, response, 404, 'not_found', 'The upload ticket is not valid.')
        return true
      }
      if (ticket.clientId !== client.clientId) {
        // The ticket stays valid for its owner: a stranger must not be able
        // to burn it by presenting it.
        reject('foreign_ticket', scopeOf(ticket), who)
        refuse(request, response, 404, 'not_found', 'The upload ticket is not valid.')
        return true
      }
      // Single use: the ticket is spent before a byte is read, so a second
      // PUT racing the first finds nothing.
      tickets.delete(key)
      if (ticket.expiresAt <= clock()) {
        reject('expired_ticket', scopeOf(ticket), who)
        refuse(request, response, 410, 'not_found', 'The upload ticket has expired.')
        return true
      }
      if (!client.capabilities.includes('operate')) {
        options.audit.record({
          type: 'capability.denied',
          clientId: client.clientId,
          remoteAddress,
          command,
          details: { requiredCapability: 'operate' },
        })
        refuse(
          request,
          response,
          403,
          'capability_missing',
          'Uploads require the operate capability.',
        )
        return true
      }
      if (
        (ticket.sessionId !== undefined &&
          options.sessionWorkspace(ticket.sessionId) !== ticket.workspaceId) ||
        !options.resolveWorkspace(ticket.workspaceId, { clientId: client.clientId, command })
      ) {
        const reason = ticket.sessionId === undefined ? 'workspace_gone' : 'session_gone'
        reject(reason, scopeOf(ticket), who)
        refuse(
          request,
          response,
          404,
          'not_found',
          ticket.sessionId === undefined ? 'Workspace not found.' : 'Session not found.',
        )
        return true
      }
      const declared = request.headers['content-length']
      if (declared !== undefined && Number(declared) !== ticket.sizeBytes) {
        reject(
          Number(declared) > ticket.sizeBytes ? 'oversized' : 'size_mismatch',
          { ...scopeOf(ticket), contentLength: auditValue(declared) },
          who,
        )
        refuse(
          request,
          response,
          Number(declared) > ticket.sizeBytes ? 413 : 400,
          'validation',
          'The upload does not match the declared size.',
        )
        return true
      }
      receive(request, response, ticket, who)
      return true
    },

    /**
     * End a client's uploads, e.g. after its credential is revoked: outstanding
     * tickets are dropped and transfers already past authentication are cut.
     */
    revokeClient(clientId: string): void {
      mediaGrants.revokeClient(clientId)
      for (const [key, ticket] of tickets) if (ticket.clientId === clientId) tickets.delete(key)
      for (const [cut, owner] of [...transfers]) if (owner === clientId) cut('revoked')
    },

    /** Cut every in-flight transfer and remove its partial file. */
    close(): void {
      tickets.clear()
      for (const cut of [...transfers.keys()]) cut()
    },
  }
}

export type UploadService = ReturnType<typeof createUploadService>
