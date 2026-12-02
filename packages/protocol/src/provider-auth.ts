import { z } from 'zod'
import { EntityIdSchema, TimestampSchema } from './domains.js'
import { CommandEnvelopeSchema, EventEnvelopeSchema, ResponseEnvelopeSchema } from './envelopes.js'

/**
 * Signing a provider in to its account from a client, for a provider whose
 * CLI runs on the environment and cannot open a browser there (Antigravity:
 * `agy acp --login`). The environment runs the provider's own sign-in and
 * relays two things: the provider's sign-in link out, and the code the
 * provider's page shows back in. The environment never talks to the
 * provider's identity service itself and never handles a token.
 *
 * One sign-in per provider at a time. The link goes only to the client that
 * started it; every other client sees that a sign-in is running, without the
 * link, so a sign-in someone else is completing cannot be finished from a
 * second device. A provider entry carries `signIn` when it can be signed in
 * this way, and an environment lists these commands when it can run them.
 *
 * Starting, finishing and ending a sign-in are `admin`: they bind the
 * environment to an account whose usage the owner pays for, as linking the
 * environment's own account does. Reading the state is `read`.
 */
export const PROVIDER_AUTH_START_CAPABILITY = 'provider.auth.start' as const
export const PROVIDER_AUTH_SUBMIT_CAPABILITY = 'provider.auth.submit' as const
export const PROVIDER_AUTH_CANCEL_CAPABILITY = 'provider.auth.cancel' as const
export const PROVIDER_AUTH_GET_CAPABILITY = 'provider.auth.get' as const
export const PROVIDER_AUTH_SIGN_OUT_CAPABILITY = 'provider.auth.sign_out' as const
/**
 * A provider's sign-in state changed. Built per connection: `ownedByYou` and
 * `authorizationUrl` differ by who started the sign-in. A current reading,
 * not history; a client that was away asks `provider.auth.get`.
 */
export const PROVIDER_AUTH_CHANGED_EVENT = 'provider_auth_changed' as const

/** How a provider entry says it can be signed in from a client. `google`: a
 * Google sign-in link, answered with the code Google's page shows. */
export const ProviderSignInSchema = z.strictObject({
  kind: z.literal('google'),
})

export const ProviderAuthPhaseSchema = z.enum([
  /** No sign-in running. `signedIn` says whether the provider holds one. */
  'idle',
  'starting',
  /** The link is out; the environment waits for the code. */
  'waiting_for_code',
  /** The code went to the provider; it is finishing with its identity service. */
  'verifying',
  'signed_in',
  'cancelled',
  'timeout',
  'failed',
])

/** Where every sign-in link must lead (`authorizationUrl`). */
export const PROVIDER_AUTH_URL_PREFIX = 'https://accounts.google.com/'

/** The longest link or pasted reply carried. Sign-in links run to ~1 KB. */
export const PROVIDER_AUTH_MAX_URL_LENGTH = 16_384

export const ProviderAuthStateSchema = z.strictObject({
  providerId: EntityIdSchema,
  /** The running or last sign-in, to name in `submit` and `cancel`. */
  flowId: z.string().min(1).max(128).nullable(),
  phase: ProviderAuthPhaseSchema,
  /** The sign-in link, validated by the environment. Only to the client that
   * started the sign-in, and only while it waits for the code. Always Google's
   * sign-in page: a client opens it, and on the desktop an opened link goes to
   * the operating system, which would also run `file:`, `smb:` or an app's
   * own scheme. */
  authorizationUrl: z
    .string()
    .min(1)
    .max(PROVIDER_AUTH_MAX_URL_LENGTH)
    .refine((url) => url.startsWith(PROVIDER_AUTH_URL_PREFIX), {
      message: `A sign-in link must start with ${PROVIDER_AUTH_URL_PREFIX}.`,
    })
    .nullable(),
  /** What to paste back: `code`, the code the provider's page shows (or that
   * page's address); `loopback`, the address the browser was sent on to. */
  redirectKind: z.enum(['code', 'loopback']).nullable(),
  /** One sentence for the user, decided by the environment. */
  message: z.string().max(1_000).nullable(),
  /** The provider's own words for a failure, with nothing secret in them. */
  detail: z.string().max(400).nullable(),
  /** When the current wait gives up. */
  deadline: TimestampSchema.nullable(),
  /** This connection started the sign-in. */
  ownedByYou: z.boolean(),
  /** Whether the provider holds a sign-in, as its stored credential says;
   * null when unknown. A stored sign-in can still have been revoked. */
  signedIn: z.boolean().nullable(),
})

const command = <N extends string, P extends z.ZodType>(name: N, payload: P) =>
  CommandEnvelopeSchema.extend({ name: z.literal(name), payload })
const stateResponse = () =>
  ResponseEnvelopeSchema.extend({ payload: z.strictObject({ state: ProviderAuthStateSchema }) })

const FlowIdSchema = z.string().min(1).max(128)

export const ProviderAuthCommandSchemas = {
  [PROVIDER_AUTH_START_CAPABILITY]: command(
    PROVIDER_AUTH_START_CAPABILITY,
    z.strictObject({ providerId: EntityIdSchema }),
  ),
  [PROVIDER_AUTH_SUBMIT_CAPABILITY]: command(
    PROVIDER_AUTH_SUBMIT_CAPABILITY,
    z.strictObject({
      providerId: EntityIdSchema,
      flowId: FlowIdSchema,
      /** The code, or the full address of the page that showed it. Never
       * logged or audited. */
      authorizationCode: z.string().min(1).max(PROVIDER_AUTH_MAX_URL_LENGTH),
    }),
  ),
  [PROVIDER_AUTH_CANCEL_CAPABILITY]: command(
    PROVIDER_AUTH_CANCEL_CAPABILITY,
    z.strictObject({ providerId: EntityIdSchema, flowId: FlowIdSchema }),
  ),
  [PROVIDER_AUTH_GET_CAPABILITY]: command(
    PROVIDER_AUTH_GET_CAPABILITY,
    z.strictObject({ providerId: EntityIdSchema }),
  ),
  [PROVIDER_AUTH_SIGN_OUT_CAPABILITY]: command(
    PROVIDER_AUTH_SIGN_OUT_CAPABILITY,
    z.strictObject({ providerId: EntityIdSchema }),
  ),
} as const

export const ProviderAuthResponseSchemas = {
  [PROVIDER_AUTH_START_CAPABILITY]: stateResponse(),
  [PROVIDER_AUTH_SUBMIT_CAPABILITY]: stateResponse(),
  [PROVIDER_AUTH_CANCEL_CAPABILITY]: stateResponse(),
  [PROVIDER_AUTH_GET_CAPABILITY]: stateResponse(),
  [PROVIDER_AUTH_SIGN_OUT_CAPABILITY]: stateResponse(),
} as const

export const ProviderAuthChangedEventSchema = EventEnvelopeSchema.extend({
  name: z.literal(PROVIDER_AUTH_CHANGED_EVENT),
  payload: z.strictObject({ state: ProviderAuthStateSchema }),
})

export type ProviderSignIn = z.infer<typeof ProviderSignInSchema>
export type ProviderAuthPhase = z.infer<typeof ProviderAuthPhaseSchema>
export type ProviderAuthState = z.infer<typeof ProviderAuthStateSchema>
export type ProviderAuthCommandName = keyof typeof ProviderAuthCommandSchemas
export type ProviderAuthChangedEvent = z.infer<typeof ProviderAuthChangedEventSchema>
