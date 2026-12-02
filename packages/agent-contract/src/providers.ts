import type { ProviderCapabilities } from './capabilities.js'
import type { SessionConfigOption } from './events.js'

export const PROVIDER_IDS = ['opencode', 'cursor', 'claude', 'codex', 'antigravity'] as const

export type ProviderId = (typeof PROVIDER_IDS)[number]

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && (PROVIDER_IDS as readonly string[]).includes(value)
}

export type ModelOption = {
  id: string
  displayName: string
  description?: string
  contextWindowTokens?: number
  /** The concrete model an alias row resolves to (`default` → `claude-sonnet-5`).
   *
   * Only meaningful for rows that are aliases rather than models. The composer
   * uses it to say what "Default (recommended)" currently gets you, which is
   * otherwise unknowable from the row itself. */
  resolvedModel?: string
  /** Reasoning-effort levels this model accepts, cheapest first. Empty or
   * absent means the model has no effort control at all — which is a real
   * state, not a gap: Claude's Haiku rows report no levels, and offering one
   * anyway sends a setting the CLI will ignore. */
  effortLevels?: string[]
  /** Whether this model can serve under fast mode. The toggle is global but
   * its effect is per-model, so a composer that offers it on a model without
   * support shows a control that silently does nothing. */
  supportsFastMode?: boolean
  /** Whether the classifier-driven `auto` permission mode works on this model.
   * The CLI hard-rejects `setPermissionMode('auto')` otherwise, so the mode
   * picker has to filter on this rather than let the write fail. */
  supportsAutoMode?: boolean
  /** Whether this model can read an image in the prompt. Absent means nobody
   * has been able to say — an ACP catalog carries no such flag, and only some
   * providers can be asked out of band — which the composer treats as "let it
   * through", the same way it treats a provider it cannot ask at all. `false`
   * is a real answer and blocks the attach. */
  supportsImageInput?: boolean
  /** The settings this model offers beyond model and mode (reasoning effort,
   * context window, fast mode) in the shape a session on it would list them,
   * with the provider's defaults as current values.
   *
   * Read from the catalog so a composer with no session yet can show them. A
   * session's own `configOptions` are still the truth once one exists; these
   * only stand in until then. Absent means the catalog could not say, not that
   * the model has no settings. */
  configOptions?: SessionConfigOption[]
  /** The provider recommends moving off this model: what to, why, and when
   * it stops being served. Absent when the catalog says nothing. */
  upgrade?: ModelUpgrade
}

export type ModelUpgrade = {
  /** The model to move to. */
  modelId: string
  /** The provider's own words for the move. */
  message?: string
  /** Where to read more. */
  link?: string
  /** When this model is scheduled to stop being served, ISO 8601. */
  retiresAt?: string
}

/** Choices a provider's own configuration rules out before any session
 * exists: a policy an administrator manages, or a feature that is switched
 * off. Each entry says why, so a composer can disable the choice with the
 * reason or hide it. An empty policy is a real answer ("nothing is ruled
 * out"); an absent one is "could not say". */
export type ProviderPolicy = {
  /** Mode ids that may not be chosen. */
  blockedModes?: ProviderPolicyBlock[]
  /** Values of a setting (by config option id) that may not be chosen. */
  blockedConfigValues?: Array<ProviderPolicyBlock & { configId: string }>
}

export type ProviderPolicyBlock = {
  /** The mode id, or the config value. */
  id: string
  reason: string
}

export type ModelListing = {
  availableModels?: ModelOption[]
  currentModelId?: string
}

export type ModeOption = {
  id: string
  displayName: string
  description?: string
}

export type ModeListing = {
  availableModes?: ModeOption[]
  currentModeId?: string
}

export type ProviderMetadata = {
  id: ProviderId
  displayName: string
  description?: string
  capabilities: ProviderCapabilities
  models?: ModelListing
  modes?: ModeListing
}

export type ProviderSessionInfo = {
  sessionId: string
  cwd: string
  title?: string
  updatedAt?: string
}

export type ProviderModelSelection = {
  providerId: ProviderId
  modelId: string
}
