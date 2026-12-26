import { z } from 'zod'
import { CommandEnvelopeSchema, ResponseEnvelopeSchema } from './envelopes.js'
import { EntityIdSchema } from './domains.js'

export const UPLOAD_TICKET_CAPABILITY = 'upload.ticket.create' as const
/** The ticket is the last path segment: `PUT /uploads/<ticket>`. */
export const UPLOAD_PATH_PREFIX = '/uploads/' as const

/** Stored bytes are read back with `GET /artifacts/<session-id>/<artifact-id>`. */
export const ARTIFACT_PATH_PREFIX = '/artifacts/' as const

/**
 * Where an artifact's bytes live, relative to the environment's HTTP origin.
 * Local and remote clients resolve it against whichever endpoint they reached
 * the environment through, so both end up on the same route.
 */
export const artifactPath = (sessionId: string, artifactId: string) =>
  `${ARTIFACT_PATH_PREFIX}${encodeURIComponent(sessionId)}/${encodeURIComponent(artifactId)}`

/**
 * Where a client asks to stream an artifact: `GET` it with the client's
 * credential and the environment answers `ArtifactStreamGrantSchema`, a path
 * a media player can read with no headers of its own.
 */
export const artifactStreamPath = (sessionId: string, artifactId: string) =>
  `${artifactPath(sessionId, artifactId)}/stream`

/**
 * Streamed media is read at `GET /media/<grant>`, in byte ranges. The grant in
 * the path is the credential: a `<video>` element, or a phone's player, cannot
 * send an `Authorization` header. A grant names one artifact for one client,
 * expires, and ends with that client's access.
 */
export const MEDIA_PATH_PREFIX = '/media/' as const
export const MEDIA_POSTER_SUFFIX = '/poster' as const

export const ArtifactStreamGrantSchema = z.object({
  /** Relative to the environment's HTTP origin, like `artifactPath`. */
  path: z.string().startsWith(MEDIA_PATH_PREFIX),
  /** When the grant stops answering, in ms since the epoch; ask again for a new one. */
  expiresAt: z.number().int().positive(),
  /** Relative to the environment's HTTP origin: a compact JPEG poster frame for the card. */
  posterPath: z.string().startsWith(MEDIA_PATH_PREFIX).optional(),
  /** Upright display width in pixels, when readable from the video container. */
  width: z.number().int().positive().optional(),
  /** Upright display height in pixels, when readable from the video container. */
  height: z.number().int().positive().optional(),
  /** Duration in seconds, when readable from the video container. */
  durationSeconds: z.number().positive().optional(),
})
export type ArtifactStreamGrant = z.infer<typeof ArtifactStreamGrantSchema>

/**
 * A new-session draft's images have no session yet. They are read back with
 * `GET /draft-artifacts/<draft-id>/<artifact-id>`, which answers only while
 * the draft names the image, so any device that can list the draft can show it.
 */
export const DRAFT_ARTIFACT_PATH_PREFIX = '/draft-artifacts/' as const

/** Where a draft's held image is read, like `artifactPath`. */
export const draftArtifactPath = (draftId: string, artifactId: string) =>
  `${DRAFT_ARTIFACT_PATH_PREFIX}${encodeURIComponent(draftId)}/${encodeURIComponent(artifactId)}`

/**
 * Advertised by an environment that answers `<artifact path>/preview`: the
 * image scaled to fit a phone's screen and re-encoded, a fraction of the
 * bytes, or the original when it has no smaller copy. For tiles read over a
 * slow link; the viewer still reads the original. Not a command: an
 * environment without it answers the route 404, and a client reads the
 * original instead. Needs no protocol version: nothing on the wire changes.
 */
export const ARTIFACT_PREVIEW_CAPABILITY = 'artifact.preview' as const

/** Where an artifact's preview is read, for either of the two paths above. */
export const artifactPreviewPath = (artifactPath: string) => `${artifactPath}/preview`

const command = <N extends string, P extends z.ZodType>(name: N, payload: P) =>
  CommandEnvelopeSchema.extend({ name: z.literal(name), payload })
const response = <P extends z.ZodType>(payload: P) => ResponseEnvelopeSchema.extend({ payload })

/** A display name only. It never becomes a path on the environment. */
export const UploadNameSchema = z.string().trim().min(1).max(255)
export const UploadMimeTypeSchema = z
  .string()
  .max(255)
  .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i)
export const UploadSizeSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)

/**
 * File bytes never travel on the WebSocket. A client declares the file on the
 * command channel, receives a short-lived single-use ticket bound to its
 * credential and the session, and PUTs the raw bytes to `uploadPath` over HTTP.
 *
 * A draft has no session yet, so it names its workspace instead. That upload
 * is held for the workspace until the `session.create` that launches the
 * draft names it in `artifactIds`. The client that sent it can claim it, and
 * so can any client sending the draft that names it. A held image lives as
 * long as a saved draft names it, follows that draft to another project, and
 * is freed with the draft; one no draft names expires after a day.
 */
export const UploadCommandSchemas = {
  [UPLOAD_TICKET_CAPABILITY]: command(
    UPLOAD_TICKET_CAPABILITY,
    z
      .strictObject({
        sessionId: EntityIdSchema.optional(),
        workspaceId: EntityIdSchema.optional(),
        name: UploadNameSchema,
        mimeType: UploadMimeTypeSchema,
        sizeBytes: UploadSizeSchema,
      })
      .refine((upload) => (upload.sessionId === undefined) !== (upload.workspaceId === undefined), {
        message: 'An upload belongs to a session or, for a draft, to a workspace.',
        path: ['sessionId'],
      }),
  ),
} as const

export const UploadResponseSchemas = {
  [UPLOAD_TICKET_CAPABILITY]: response(
    z.strictObject({
      ticket: z.string().min(1).max(256),
      /** Relative to the environment's HTTP origin, so local and remote routes agree. */
      uploadPath: z.string().min(1).max(512),
      expiresAt: z.iso.datetime(),
      maxBytes: UploadSizeSchema,
    }),
  ),
} as const

/**
 * The body of a successful `PUT`. A message references the artifact by this
 * id. No `sessionId` means a draft's upload, held for `workspaceId`.
 */
export const UploadResultSchema = z.strictObject({
  artifactId: EntityIdSchema,
  sessionId: EntityIdSchema.optional(),
  workspaceId: EntityIdSchema,
  name: UploadNameSchema,
  mimeType: UploadMimeTypeSchema,
  sizeBytes: UploadSizeSchema,
})

export type UploadTicket = z.infer<
  (typeof UploadResponseSchemas)[typeof UPLOAD_TICKET_CAPABILITY]
>['payload']
export type UploadResult = z.infer<typeof UploadResultSchema>
