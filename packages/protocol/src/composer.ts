import { z } from 'zod'
import { CommandEnvelopeSchema, ResponseEnvelopeSchema } from './envelopes.js'
import { EntityIdSchema, TimestampSchema } from './domains.js'
import { ProviderBootstrapSchema } from './providers.js'
import { ComposerConfigOptionSchema, ComposerConfigValuesSchema } from './session-composer.js'

export * from './session-composer.js'

export const PROVIDER_CATALOG_CAPABILITY = 'provider.catalog.get' as const
export const COMPOSER_PREFERENCES_SET_CAPABILITY = 'composer.preferences.set' as const
export const COMPOSER_MODEL_SET_CAPABILITY = 'composer.model.set' as const
export const COMPOSER_MODE_SET_CAPABILITY = 'composer.mode.set' as const
export const COMPOSER_CONFIG_OPTION_SET_CAPABILITY = 'composer.config_option.set' as const
/**
 * The environment pushes `session.composer.updated`,
 * `composer.preferences.updated` and `provider.catalog.updated`, and session
 * summaries carry `composer`. Without it a client only learns composer state
 * from its own command responses.
 */
export const COMPOSER_EVENTS_CAPABILITY = 'composer.events' as const

const command = <N extends string, P extends z.ZodType>(name: N, payload: P) =>
  CommandEnvelopeSchema.extend({ name: z.literal(name), payload })
const response = <P extends z.ZodType>(payload: P) => ResponseEnvelopeSchema.extend({ payload })

export const ComposerModelOptionSchema = z.strictObject({
  modelId: z.string().min(1).max(1_024),
  name: z.string().min(1).max(512),
  description: z.string().max(8_192).optional(),
  /**
   * The concrete model this row runs as today, when the provider says. An
   * alias row (Claude's `fable`, `opus`, `default`) names a different model
   * from one release to the next; this is how a composer matches a stored
   * alias to a row listing the concrete id, and the other way round.
   */
  resolvedModel: z.string().min(1).max(1_024).optional(),
  contextWindowTokens: z.number().int().positive().optional(),
  effortLevels: z.array(z.string().min(1).max(128)).max(64).optional(),
  supportsFastMode: z.boolean().optional(),
  supportsAutoMode: z.boolean().optional(),
  /**
   * Whether the model can read an image in a prompt. Absent means the
   * environment could not find out (ACP catalogs carry no such flag), which
   * the composer treats as "let it through"; `false` blocks the attach.
   */
  supportsImageInput: z.boolean().optional(),
  /**
   * The model's own settings (effort, context window, fast mode) as a session
   * on it would list them, so a draft can offer them before any session
   * exists. A live session's `configOptions` replace them once it reports.
   */
  configOptions: z.array(ComposerConfigOptionSchema).max(64).optional(),
  /**
   * The provider recommends moving off this model: to `modelId`, in its own
   * words, and until `retiresAt` when it names a retirement.
   */
  upgrade: z
    .strictObject({
      modelId: z.string().min(1).max(1_024),
      message: z.string().max(8_192).optional(),
      link: z.string().max(2_048).optional(),
      retiresAt: TimestampSchema.optional(),
    })
    .optional(),
})

/** One choice a provider's own configuration rules out, and why. */
export const ProviderPolicyBlockSchema = z.strictObject({
  id: z.string().max(1_024),
  reason: z.string().min(1).max(1_024),
})

/**
 * What the provider's own configuration rules out before any session exists:
 * a policy an administrator manages, or a feature switched off. A composer
 * disables (with the reason) or hides each blocked choice. Empty is "nothing
 * is ruled out"; absent is "the environment could not say".
 */
export const ProviderPolicySchema = z.strictObject({
  /** Mode ids that may not be chosen. */
  blockedModes: z.array(ProviderPolicyBlockSchema).max(256).optional(),
  /** Values of a config option (by its id) that may not be chosen. */
  blockedConfigValues: z
    .array(ProviderPolicyBlockSchema.extend({ configId: z.string().min(1).max(1_024) }))
    .max(1_024)
    .optional(),
})

export const ComposerModeOptionSchema = z.strictObject({
  id: z.string().min(1).max(1_024),
  name: z.string().min(1).max(512),
  description: z.string().max(8_192).optional(),
})

/**
 * The prompt content a provider accepts, as its process advertised at
 * `initialize`. Every field is required: an agent that omits one has said
 * `false`, and the environment records that answer rather than an absence a
 * client would keep waiting on.
 */
export const PromptCapabilitiesSchema = z.strictObject({
  image: z.boolean(),
  audio: z.boolean(),
  embeddedContext: z.boolean(),
})

export const ProviderComposerProfileSchema = z.strictObject({
  providerId: EntityIdSchema,
  agentInfo: z
    .strictObject({
      name: z.string().max(512).optional(),
      version: z.string().max(512).optional(),
    })
    .optional(),
  /** Absent until a process of this provider has completed a handshake. */
  promptCapabilities: PromptCapabilitiesSchema.optional(),
  availableModels: z.array(ComposerModelOptionSchema).max(2_048).optional(),
  availableModes: z.array(ComposerModeOptionSchema).max(256).optional(),
  defaultModelId: z.string().min(1).max(1_024).optional(),
  defaultModeId: z.string().min(1).max(1_024).optional(),
  /** Absent until a probe that can read it has (Codex's managed policy). */
  policy: ProviderPolicySchema.optional(),
  updatedAt: z.number().int().nonnegative(),
})

export const WorkspaceComposerPreferenceSchema = z.strictObject({
  modelId: z.string().min(1).max(1_024).optional(),
  modeId: z.string().min(1).max(1_024).optional(),
  configValues: ComposerConfigValuesSchema.optional(),
})

export const ProviderCatalogEntrySchema = ProviderBootstrapSchema.extend({
  profile: ProviderComposerProfileSchema.optional(),
})

/**
 * How many times a workspace's preference for a provider has changed: the
 * server counts it in the projection that writes it (docs/sync-foundations.md
 * §3.2). A set command's answer names the revision its change produced, and
 * every `composer.preferences.updated` the one it carries, so an answer and an
 * event are ordered by the server's number, never by when they arrived.
 */
export const PreferenceRevisionSchema = z.number().int().nonnegative()

export const ComposerPreferenceTargetSchema = z.strictObject({
  workspaceId: EntityIdSchema,
  providerId: EntityIdSchema,
})
export type ComposerPreferenceTarget = z.infer<typeof ComposerPreferenceTargetSchema>
const preferenceTarget = ComposerPreferenceTargetSchema
const sessionTarget = z.strictObject({ sessionId: EntityIdSchema })

export const ComposerCommandSchemas = {
  [PROVIDER_CATALOG_CAPABILITY]: command(PROVIDER_CATALOG_CAPABILITY, z.null()),
  [COMPOSER_PREFERENCES_SET_CAPABILITY]: command(
    COMPOSER_PREFERENCES_SET_CAPABILITY,
    preferenceTarget.extend({ preference: WorkspaceComposerPreferenceSchema }),
  ),
  [COMPOSER_MODEL_SET_CAPABILITY]: command(
    COMPOSER_MODEL_SET_CAPABILITY,
    sessionTarget.extend({ modelId: z.string().min(1).max(1_024) }),
  ),
  [COMPOSER_MODE_SET_CAPABILITY]: command(
    COMPOSER_MODE_SET_CAPABILITY,
    sessionTarget.extend({ modeId: z.string().min(1).max(1_024) }),
  ),
  [COMPOSER_CONFIG_OPTION_SET_CAPABILITY]: command(
    COMPOSER_CONFIG_OPTION_SET_CAPABILITY,
    sessionTarget.extend({
      configId: z.string().min(1).max(1_024),
      value: z.union([z.string().max(8_192), z.boolean()]),
    }),
  ),
} as const

export const ComposerResponseSchemas = {
  [PROVIDER_CATALOG_CAPABILITY]: response(
    z.strictObject({ providers: z.array(ProviderCatalogEntrySchema).max(64) }),
  ),
  [COMPOSER_PREFERENCES_SET_CAPABILITY]: response(
    z.strictObject({
      preference: WorkspaceComposerPreferenceSchema,
      revision: PreferenceRevisionSchema,
    }),
  ),
  [COMPOSER_MODEL_SET_CAPABILITY]: response(
    z.strictObject({
      preference: WorkspaceComposerPreferenceSchema,
      revision: PreferenceRevisionSchema,
    }),
  ),
  [COMPOSER_MODE_SET_CAPABILITY]: response(
    z.strictObject({
      preference: WorkspaceComposerPreferenceSchema,
      revision: PreferenceRevisionSchema,
    }),
  ),
  [COMPOSER_CONFIG_OPTION_SET_CAPABILITY]: response(
    z.strictObject({
      preference: WorkspaceComposerPreferenceSchema,
      revision: PreferenceRevisionSchema,
    }),
  ),
} as const

export type ComposerModelOption = z.infer<typeof ComposerModelOptionSchema>
export type ComposerModeOption = z.infer<typeof ComposerModeOptionSchema>
export type PromptCapabilities = z.infer<typeof PromptCapabilitiesSchema>
export type ProviderPolicy = z.infer<typeof ProviderPolicySchema>
export type ProviderComposerProfile = z.infer<typeof ProviderComposerProfileSchema>
export type WorkspaceComposerPreference = z.infer<typeof WorkspaceComposerPreferenceSchema>
export type ProviderCatalogEntry = z.infer<typeof ProviderCatalogEntrySchema>
