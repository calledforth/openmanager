import { z } from 'zod'

const id = z.string().min(1).max(1_024)
const label = z.string().min(1).max(512)
const description = z.string().max(8_192).optional()

export const ComposerConfigValueSchema = z.union([z.string().max(8_192), z.boolean()])
export const ComposerConfigValuesSchema = z.record(id, ComposerConfigValueSchema)

/** A setting the provider offers on a live session, with the value it reports. */
export const ComposerConfigOptionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('select'),
    id,
    name: label,
    description,
    category: z.string().max(128).optional(),
    currentValue: z.string().max(8_192),
    options: z
      .array(z.strictObject({ value: z.string().max(8_192), name: label, description }))
      .max(256),
  }),
  z.strictObject({
    type: z.literal('boolean'),
    id,
    name: label,
    description,
    category: z.string().max(128).optional(),
    currentValue: z.boolean(),
  }),
])

/**
 * A slash command the provider offers on a live session. Invoking one is plain
 * prompt text (`/name …`), so the listing is all a client needs.
 */
export const ComposerCommandOptionSchema = z.strictObject({
  name: z.string().min(1).max(256),
  description: z.string().max(8_192),
  /** Hint for the free text a command takes after its name. */
  placeholder: z.string().max(512).optional(),
})

/**
 * How full the session's context window is, as the provider last reported it.
 * `size` is never zero: a meter without a denominator is not a meter.
 */
export const ComposerUsageSchema = z.strictObject({
  used: z.number().int().nonnegative(),
  size: z.number().int().positive(),
  /** Cumulative cost of the session so far. */
  cost: z
    .strictObject({ amount: z.number().nonnegative(), currency: z.string().min(1).max(16) })
    .optional(),
})

/**
 * What one session's composer shows. The selection belongs to the session:
 * two sessions in one workspace can run different models. The workspace
 * preference only seeds a session that has no selection of its own yet.
 *
 * `modelId` and `configValues` are the user's choice, which the environment
 * re-applies before a prompt. `modeId` follows the provider, which may switch
 * modes itself mid-turn. `usage` is the provider's latest reading; a provider
 * that reports none leaves it absent, and the composer shows no meter.
 *
 * This travels with every session in the sidebar, so it stays small: what the
 * provider offers is a `ComposerListing`, which travels with the chat.
 */
export const SessionComposerStateSchema = z.strictObject({
  modelId: id.optional(),
  /**
   * What `modelId` ran as when the session's own provider last listed it (an
   * alias's concrete model). Kept across a later list that drops the row, so
   * the composer can still find the session's model in a catalog that names
   * it by another id. Absent until the session has run.
   */
  resolvedModel: id.optional(),
  modeId: id.optional(),
  configValues: ComposerConfigValuesSchema.optional(),
  usage: ComposerUsageSchema.optional(),
})

/**
 * What a provider offers a chat: its settings and its slash commands, as the
 * provider last listed them. A list of commands can run to tens of kilobytes,
 * so a browser gets one only for the chat it has open.
 */
export const ComposerListingSchema = z.strictObject({
  configOptions: z.array(ComposerConfigOptionSchema).max(256).optional(),
  availableCommands: z.array(ComposerCommandOptionSchema).max(1_024).optional(),
})

export type ComposerConfigValue = z.infer<typeof ComposerConfigValueSchema>
export type ComposerConfigOption = z.infer<typeof ComposerConfigOptionSchema>
export type ComposerCommandOption = z.infer<typeof ComposerCommandOptionSchema>
export type ComposerUsage = z.infer<typeof ComposerUsageSchema>
export type SessionComposerState = z.infer<typeof SessionComposerStateSchema>
export type ComposerListing = z.infer<typeof ComposerListingSchema>
