import { z } from 'zod'
import { ErrorCodeSchema, ProtocolErrorSchema } from './errors.js'
import { CommandEnvelopeSchema, ErrorEnvelopeSchema, ResponseEnvelopeSchema } from './envelopes.js'
import { EntityIdSchema } from './domains.js'
import { MessageNameSchema, RequestIdSchema } from './primitives.js'
import {
  PROVIDER_DISCOVERY_CAPABILITY,
  PROVIDER_HEALTH_CAPABILITY,
  ProviderBootstrapListSchema,
} from './providers.js'

/** Increment only when the wire contract changes incompatibly. */
// Version 2 adds interaction.expired; v1 clients cannot fold or replay it.
// Version 3 adds `availableCommands` to the session composer selection, which
// a v2 client's strict schema rejects along with the summary or event around it.
// Version 4 adds `usage` to the same strict selection, for the same reason.
// Version 5 adds `promptCapabilities` to the provider composer profile and
// `supportsImageInput` to its model rows; both objects are strict, so a v4
// client would reject every catalog and `provider.catalog.updated` event.
// Version 6 adds the draft's `preference` and `modeId` to `session.create`. The
// payload is not strict, so a v5 environment would drop both and start the
// chat in the wrong mode.
// Version 7 adds `artifactIds` to `session.create`, which a v6 environment would
// drop along with the images, and lets an upload name a workspace in place of a
// session, which the upload result says by carrying `workspaceId`.
// Version 8 adds folder browsing (`filesystem.browse`) and environment-wide
// settings (`environment.settings.get`/`.set`) for Add project's picker.
// Version 9 adds the `generated` title source, which a v8 client's enum
// rejects along with the session summary or event carrying it, the
// `titleGeneration` environment setting, and `session.title.regenerate`.
// Version 10 adds `configOptions` to the provider composer profile's model
// rows, which a v9 client's strict row schema rejects along with the catalog.
// Version 11 adds background work: a turn the provider began by itself, whose
// `turn.started` names `origin: 'background'` and carries no `userMessage`,
// which a v10 client's schema rejects and its fold cannot place;
// `backgroundTasks` on the session summary and on `session.updated`; and
// `session.background.stop`.
// Version 12 adds composer drafts the environment keeps (`draft.list`,
// `draft.save`, `draft.delete`, and the `draft.saved`/`draft.deleted` events),
// and `sessionId`/`draftId` on `session.create`, which a v11 environment would
// drop, leaving the sent draft behind and the session under another id.
// Version 13 adds pairing: `pairing.create`, `pairing.list` and
// `pairing.revoke` for admin clients, and the `POST /pair` exchange behind the
// `pairing.exchange` bootstrap capability.
// Version 14 adds the device list (`client.list`, `client.rename`,
// `client.revoke`, `client.revoke_others`, `client.owner.rotate` and the
// `client.list.changed` event), and a revoked client's socket now closes with
// 4401 `revoked`, which a client must treat as terminal rather than redial.
// Version 15 adds `ifRevision` to `draft.delete`: a conditional delete,
// refused as a `conflict` with `DraftChangedDetails` unless the draft is at
// exactly that revision. The payload is strict, so a v14 environment would
// refuse every discard that names it.
// Version 16 keeps a draft's images with the draft: they are uploaded when
// attached and named in its `artifactIds`, read back on any device through
// `GET /draft-artifacts/<draft-id>/<artifact-id>`, and claimable by whichever
// client sends the draft. A v15 environment has no such route, refuses
// another device's images at launch, and expires them after a day.
// Version 17 makes the server the only author of what a client shows
// (docs/sync-foundations.md, F3): a turn's end and a restart close every open
// tool (`cancelled`), thought and request (`interaction.cancelled`) with their
// own events; `turn.interrupted` names who interrupted it and every
// interaction event names the turn's state; a turn carries its `commandId`,
// `failure` and `interruptedBy`, and `turn.started` always says when. A v16
// client cannot fold any of it. The three F3 pull requests share this one
// version and ship together.
// Version 18 sends everything through one ordered queue (docs/sync-foundations.md
// §5, F4). A thread's transient `turn.notice` is no longer broadcast bare to
// every socket: it goes only to the subscriptions of its scope, as
// `subscription.transient`, placed after the durable record it followed
// (`after`). A frame the server cannot send closes that socket instead of
// being skipped. A v17 client would never see a notice.
// Version 19 replaces ping/pong with upstream beats, server keepalives and
// flow control (docs/sync-foundations.md §7, F5a): messages larger than one
// fragment arrive as binary fragments, the client acknowledges received
// bytes, and a scope whose live frames outrun the link is told it is
// lagging and then caught up (`subscription.lagging`, `subscription.catchup`).
// There is no size-based close any more. A v18 client would answer no beat.
// Version 20 makes catch-up whole (docs/sync-foundations.md §6, F5b): a
// snapshot is the whole chat or the whole environment (every session, every
// composer preference and provider profile) and replaces the client's copy;
// a replay is uncapped and is chosen only when not larger than the snapshot
// (`snapshot_smaller`). `session.list`, `session.history` and
// `composer.preferences.get` are gone. A session summary no longer carries
// what the provider lists: a chat gets its listing in the thread snapshot and
// by `thread.listing.updated`, and a new chat borrows the one the environment
// keeps per provider and workspace (`composer.listing.updated`). A v19 client
// would page a chat it already holds whole.
// v21: a tool call carries the provider's name, its input, its paths, its line
// counts, its times and the `declined` outcome. Text travels while a tool runs
// (`output`, `outputDelta`); once it settles, `outputBytes` says how much is
// waiting at `toolOutputPath`. A v20 client's status enum refuses `declined`.
// Provider problems are typed too. `turn.failed` and `Turn.failure` gain
// reasons (`context_window_exceeded`, `usage_limit`, `rate_limited`,
// `overloaded`, `refused`) a v20 enum refuses, plus `action`, `resetsAt` and
// `detail`. `turn.notice` becomes a typed live notice that lasts until
// `turn.notice.cleared`. The durable `turn.notice.recorded` is stored and
// placed in `order` under kind `notice`, and a thread snapshot lists `notices`.
// v22: every provider entry carries `limits` (usage-limit windows, kept with
// their age), `provider_limits_changed` is broadcast, and
// `provider.limits.refresh` reads them again. A v21 client's strict provider
// entry refuses the new field.
// v23: a chat holds messages back while a turn runs (`queue.add`,
// `queue.remove`, `queue.resume`), and a message can join the running turn
// (`turn.steer`, gated by the provider's `canSteer`). The queue travels as
// `thread.queue.updated` and in the thread snapshot's `queue`, which a v22
// client's snapshot drops; a v22 client's strict capabilities refuse
// `canSteer`. A steered message is a user `message.delta` inside the turn.
// v24: a model row in the provider composer profile can carry `upgrade` (what
// to move to, and when the model retires), and the profile carries `policy`
// (the modes and config values the provider's own configuration rules out,
// Codex's managed policy). Both objects are strict, so a v23 client would
// reject every catalog and `provider.catalog.updated` event carrying them.
// v25: a provider's limits reading can carry `plan` (display text) and
// `credits` (Codex's prepaid balance). The reading is strict, so a v24
// client would reject every Codex provider entry and `provider_limits_changed`.
// v26: operation turns. A turn's `origin` can be `review` or `compact` (a
// message that ran a provider operation, `/review` or `/compact`, instead of
// a prompt), which a v25 client's enum refuses along with the turn; an `info`
// notice can carry `review` (a review turn's markers); and a provider's
// capabilities can carry `operations`, which a v25 client's strict schema
// refuses along with every provider entry.
// v27: signing a provider in from a client (`provider.auth.start`, `.submit`,
// `.cancel`, `.get`, `.sign_out`, and `provider_auth_changed`), first for
// Antigravity's Google sign-in. A provider entry can carry `signIn`, which a
// v26 client's strict schema refuses along with every provider entry.
// v28: a model row in the provider composer profile can carry `resolvedModel`
// (the concrete model an alias row runs as), and a session's composer
// selection can carry `resolvedModel` (what its model ran as when it last
// ran). Both objects are strict, so a v27 client would reject every catalog,
// every session summary and the events carrying them.
export const PROTOCOL_VERSION = 28 as const

export const ProtocolVersionSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
export const CapabilitySchema = MessageNameSchema
export const CapabilityListSchema = z
  .array(CapabilitySchema)
  .max(256)
  .superRefine((items, ctx) => {
    const seen = new Set<string>()
    for (const [index, item] of items.entries()) {
      if (seen.has(item)) {
        ctx.addIssue({ code: 'custom', path: [index], message: 'Capabilities must be unique' })
      }
      seen.add(item)
    }
  })

/**
 * HTTP bootstrap fields owned by the protocol package. Unknown fields are
 * preserved so later bootstrap work can add connection metadata additively.
 */
export const BootstrapResponseSchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    environmentId: EntityIdSchema,
    capabilities: CapabilityListSchema,
    providers: ProviderBootstrapListSchema.optional(),
  })
  .catchall(z.json())
  .superRefine((bootstrap, ctx) => {
    const advertisesProviders = bootstrap.capabilities.includes(PROVIDER_DISCOVERY_CAPABILITY)
    const advertisesHealth = bootstrap.capabilities.includes(PROVIDER_HEALTH_CAPABILITY)
    if ((advertisesProviders || advertisesHealth) && bootstrap.providers === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['providers'],
        message: 'Provider discovery and health capabilities require a provider bootstrap snapshot',
      })
    }
  })

export type ProtocolVersion = z.infer<typeof ProtocolVersionSchema>
export type Capability = z.infer<typeof CapabilitySchema>
export type BootstrapResponse = z.infer<typeof BootstrapResponseSchema>

export type BootstrapRequirements = {
  protocolVersion?: ProtocolVersion
  requiredCapabilities?: readonly Capability[]
}

export type BootstrapState =
  | { state: 'ready'; bootstrap: BootstrapResponse }
  | {
      state: 'incompatible_protocol'
      bootstrap: BootstrapResponse
      clientProtocolVersion: ProtocolVersion
      serverProtocolVersion: ProtocolVersion
    }
  | {
      state: 'capability_missing'
      bootstrap: BootstrapResponse
      missingCapabilities: Capability[]
    }

/** Derive the complete client gate from one validated bootstrap response. */
export function evaluateBootstrap(
  input: unknown,
  requirements: BootstrapRequirements = {},
): BootstrapState {
  const bootstrap = BootstrapResponseSchema.parse(input)
  const clientProtocolVersion = ProtocolVersionSchema.parse(
    requirements.protocolVersion ?? PROTOCOL_VERSION,
  )
  if (bootstrap.protocolVersion !== clientProtocolVersion) {
    return {
      state: 'incompatible_protocol',
      bootstrap,
      clientProtocolVersion,
      serverProtocolVersion: bootstrap.protocolVersion,
    }
  }

  const requiredCapabilities = CapabilityListSchema.parse(requirements.requiredCapabilities ?? [])
  const available = new Set(bootstrap.capabilities)
  const missingCapabilities = requiredCapabilities.filter(
    (capability) => !available.has(capability),
  )
  if (missingCapabilities.length > 0) {
    return { state: 'capability_missing', bootstrap, missingCapabilities }
  }
  return { state: 'ready', bootstrap }
}

export const ProtocolHandshakeCommandSchema = CommandEnvelopeSchema.extend({
  name: z.literal('protocol.handshake'),
  payload: z.object({
    protocolVersion: ProtocolVersionSchema,
    requiredCapabilities: CapabilityListSchema,
  }),
})

// Version detection must not depend on the rest of the version-specific payload.
const ProtocolHandshakeVersionProbeSchema = CommandEnvelopeSchema.extend({
  name: z.literal('protocol.handshake'),
  payload: z.object({ protocolVersion: ProtocolVersionSchema }).catchall(z.json()),
})

/**
 * The handshake answer: the bootstrap, plus the server process's own id,
 * random per boot. Stream epochs survive a restart, so this is how a client
 * reconnecting tells that the server restarted, and reopens its active chat
 * (docs/sync-foundations.md §4.7.3).
 */
export const ProtocolHandshakeResponseSchema = ResponseEnvelopeSchema.extend({
  payload: z.intersection(BootstrapResponseSchema, z.object({ instanceId: EntityIdSchema })),
})

const IncompatibleProtocolErrorSchema = ProtocolErrorSchema.extend({
  code: z.literal('protocol_incompatible'),
  details: z.object({
    clientProtocolVersion: ProtocolVersionSchema,
    serverProtocolVersion: ProtocolVersionSchema,
  }),
})
const MissingCapabilityErrorSchema = ProtocolErrorSchema.extend({
  code: z.literal('capability_missing'),
  details: z.object({ missingCapabilities: CapabilityListSchema.min(1) }),
})
const OtherHandshakeErrorSchema = ProtocolErrorSchema.extend({
  code: ErrorCodeSchema.exclude(['protocol_incompatible', 'capability_missing']),
})

export const ProtocolHandshakeErrorSchema = ErrorEnvelopeSchema.extend({
  requestId: RequestIdSchema,
  error: z.union([
    IncompatibleProtocolErrorSchema,
    MissingCapabilityErrorSchema,
    OtherHandshakeErrorSchema,
  ]),
})

export const ProtocolHandshakeResultSchema = z.union([
  ProtocolHandshakeResponseSchema,
  ProtocolHandshakeErrorSchema,
])

export type ProtocolHandshakeCommand = z.infer<typeof ProtocolHandshakeCommandSchema>
export type ProtocolHandshakeResponse = z.infer<typeof ProtocolHandshakeResponseSchema>
export type ProtocolHandshakeError = z.infer<typeof ProtocolHandshakeErrorSchema>
export type ProtocolHandshakeResult = z.infer<typeof ProtocolHandshakeResultSchema>

/** Produce the application-level result that a WebSocket host sends before dispatch. */
export function negotiateProtocolHandshake(
  input: unknown,
  bootstrapInput: unknown,
): ProtocolHandshakeResult {
  const versionProbe = ProtocolHandshakeVersionProbeSchema.parse(input)
  const bootstrap = BootstrapResponseSchema.parse(bootstrapInput)
  if (versionProbe.payload.protocolVersion !== bootstrap.protocolVersion) {
    return ProtocolHandshakeErrorSchema.parse({
      type: 'error',
      requestId: versionProbe.requestId,
      error: {
        code: 'protocol_incompatible',
        message: `Client protocol version ${versionProbe.payload.protocolVersion} is incompatible with server protocol version ${bootstrap.protocolVersion}`,
        details: {
          clientProtocolVersion: versionProbe.payload.protocolVersion,
          serverProtocolVersion: bootstrap.protocolVersion,
        },
      },
    })
  }

  const command = ProtocolHandshakeCommandSchema.parse(input)
  const state = evaluateBootstrap(bootstrap, {
    protocolVersion: command.payload.protocolVersion,
    requiredCapabilities: command.payload.requiredCapabilities,
  })

  // The early version check makes this unreachable for a valid host bootstrap.
  if (state.state === 'incompatible_protocol')
    throw new Error('Protocol version changed during handshake')
  if (state.state === 'capability_missing') {
    return ProtocolHandshakeErrorSchema.parse({
      type: 'error',
      requestId: command.requestId,
      error: {
        code: 'capability_missing',
        message: 'Environment is missing one or more required capabilities',
        details: { missingCapabilities: state.missingCapabilities },
      },
    })
  }
  return ProtocolHandshakeResponseSchema.parse({
    type: 'response',
    requestId: command.requestId,
    payload: state.bootstrap,
  })
}

/** Validate a handshake result against the request that opened the socket. */
export function parseProtocolHandshakeResult(
  commandInput: unknown,
  resultInput: unknown,
): ProtocolHandshakeResult {
  const command = ProtocolHandshakeCommandSchema.parse(commandInput)
  const result = ProtocolHandshakeResultSchema.parse(resultInput)
  if (result.requestId !== command.requestId) {
    throw new Error('Protocol handshake result does not match the pending request ID')
  }
  if (result.type === 'response') {
    const state = evaluateBootstrap(result.payload, {
      protocolVersion: command.payload.protocolVersion,
      requiredCapabilities: command.payload.requiredCapabilities,
    })
    if (state.state === 'incompatible_protocol') {
      throw new Error('Protocol handshake accepted an incompatible protocol version')
    }
    if (state.state === 'capability_missing') {
      throw new Error('Protocol handshake accepted without required capabilities')
    }
  }
  if (
    result.type === 'error' &&
    result.error.code === 'protocol_incompatible' &&
    (result.error.details.clientProtocolVersion !== command.payload.protocolVersion ||
      result.error.details.serverProtocolVersion === command.payload.protocolVersion)
  ) {
    throw new Error('Protocol handshake rejection contradicts the requested protocol version')
  }
  if (
    result.type === 'error' &&
    result.error.code === 'capability_missing' &&
    result.error.details.missingCapabilities.some(
      (capability) => !command.payload.requiredCapabilities.includes(capability),
    )
  ) {
    throw new Error('Protocol handshake rejection names an unrequested capability')
  }
  return result
}
