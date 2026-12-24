import type { ModelInfo, PermissionMode } from '@anthropic-ai/claude-agent-sdk'
import {
  ACCESS_MODE_IDS,
  DEFAULT_ACCESS_MODE,
  accessModeOptions,
  normalizeModeId,
  type AccessModeId,
} from '@agentpack/contract'
import type {
  ModeListing,
  ModelListing,
  ModeOption,
  ModelOption,
  SessionConfigOption,
} from '@agentpack/contract'

/** Claude Code's permission modes behind the shared access levels
 * (`@agentpack/contract`'s `access.ts`).
 *
 * Modes are not on the wire: `initialize` answers commands, models, agents
 * and output styles, but never modes, so the mapping below is the catalog.
 * The SDK's `PermissionMode` union keeps it honest: a level mapped to a mode
 * the CLI dropped fails to build.
 *
 * `dontAsk` is not offered: no level means "deny whatever is not
 * pre-approved", and it reads as "allow" to anyone who has not read the SDK.
 * A CLI that reports it reads as no level at all. Neither is `plan`: the
 * session never enters it (`EnterPlanMode` is a disallowed tool), and a
 * remembered `plan` starts the session in the default. */
const LEVEL_TO_MODE: Record<AccessModeId, PermissionMode> = {
  'full-access': 'bypassPermissions',
  auto: 'auto',
  'accept-edits': 'acceptEdits',
  supervised: 'default',
}

/** Every level: Claude Code runs them all. */
const CLAUDE_MODE_OPTIONS: readonly ModeOption[] = accessModeOptions(ACCESS_MODE_IDS)

/** What a session runs in when nothing asked for another mode: a new chat in
 * a workspace with no remembered pick, a `spawn_agent` child, a session whose
 * remembered mode is no longer offered, and a plan the user approved (the CLI
 * leaves plan for its own `default`). Always sent at launch, so the CLI's
 * own default is never in force unless the user picked Ask first. */
export const CLAUDE_DEFAULT_MODE: PermissionMode = LEVEL_TO_MODE[DEFAULT_ACCESS_MODE]

/** Narrow a mode id (a level, or an id remembered from before the
 * levels were shared) to the permission mode the CLI runs it as.
 *
 * Refused here rather than sent on: `setPermissionMode` rejects an unknown mode
 * asynchronously, with the turn already dispatched. */
export function claudePermissionMode(modeId: string | undefined): PermissionMode | undefined {
  const normalized = normalizeModeId(modeId)
  return normalized === undefined ? undefined : LEVEL_TO_MODE[normalized]
}

/** The level a permission mode is shown as. */
export function claudeModeId(mode: string | undefined): string | undefined {
  return (Object.keys(LEVEL_TO_MODE) as Array<keyof typeof LEVEL_TO_MODE>).find(
    (id) => LEVEL_TO_MODE[id] === mode,
  )
}

/** The catalog plus whichever mode is currently in force (a permission mode,
 * shown as its level), narrowed to what the given model supports. Omit the
 * model, as the probe does before anything is selected, to get the
 * unfiltered list. */
export function claudeModeListing(currentMode?: string, model?: ModelOption): ModeListing {
  const currentModeId = claudeModeId(currentMode)
  return {
    availableModes: claudeModeOptionsFor(model),
    ...(currentModeId ? { currentModeId } : {}),
  }
}

/** `ModelInfo[]` from the handshake, narrowed to what the composer shows.
 *
 * `models` is non-optional in the SDK's own types, but the response comes off
 * a wire from whatever `claude` binary is on this machine — a CLI old enough
 * to predate the field sends nothing, and a runtime `undefined` through a
 * `.map()` would fail the whole probe over a model list. An empty catalog is
 * the honest answer there; guessing one is how you offer a model the CLI will
 * reject. `contextWindowTokens` is left unset because `ModelInfo` carries no
 * window size to set it from.
 *
 * The CLI puts the *marketing* name in `description`, not `displayName`:
 * `{displayName: 'Opus', description: 'Opus 5 · Best for everyday, complex
 * tasks · ~2× usage vs Sonnet'}`. Both are carried through — the picker needs
 * the second one to tell "Opus" from "Opus 5", and to explain what the
 * `default` row currently resolves to. */
export function claudeModelCatalog(models: readonly ModelInfo[] | undefined): ModelOption[] {
  return (models ?? []).map((model) => {
    const row: ModelOption = {
      id: model.value,
      displayName: model.displayName,
      ...(model.description ? { description: model.description } : {}),
      ...(model.resolvedModel ? { resolvedModel: model.resolvedModel } : {}),
      // `supportsEffort` and the level list disagree on older CLIs; the list is
      // what the setter actually accepts, so it is the one carried. A model with
      // no levels has no effort control, which is a real state — Haiku reports
      // none at all.
      ...(model.supportsEffort && model.supportedEffortLevels?.length
        ? { effortLevels: [...model.supportedEffortLevels] }
        : {}),
      ...(model.supportsFastMode ? { supportsFastMode: true } : {}),
      ...(model.supportsAutoMode ? { supportsAutoMode: true } : {}),
    }
    // Each row also carries the settings a session on it would list, so a
    // draft can offer effort, fast mode and the context window before any
    // session exists. Output style is left out: it is not per model, and the
    // probe reading this catalog does not know which style a session starts in.
    const fixedWindow = claudeContextWindow(row)?.fixedTokens
    return {
      ...row,
      ...(fixedWindow ? { contextWindowTokens: fixedWindow } : {}),
      configOptions: claudeConfigOptions({
        model: row,
        effort: undefined,
        fastMode: false,
        contextChoice: claudeSupportsContextChoice(row),
        contextWindow: undefined,
        outputStyle: undefined,
        outputStyles: [],
      }),
    }
  })
}

/** What Claude Code offers for a model's context window.
 *
 * Hand-maintained, like the mode mapping above, because nothing on the wire says
 * it: `ModelInfo` carries no window size and lists no `[1m]` variants. The
 * CLI accepts a `[1m]` suffix on any model id and trusts it blindly (Haiku
 * with `[1m]` reports a 1M window it does not have), so offering the choice
 * only where the model really has it is this table's whole job. Measured on
 * CLI 2.1.283, 2026-09-28:
 *
 * - `opus`, `sonnet`, `claude-fable-5-1`, `claude-opus-4-8` and `default`
 *   already run at 1M with no suffix on a Max account; the suffix is what
 *   asks for 1M where the account default is smaller.
 * - 200K is only reachable through `CLAUDE_CODE_DISABLE_1M_CONTEXT`, which
 *   `applyFlagSettings({env})` switches mid-session in either direction.
 * - Haiku 4.5 is 200K and has no larger window.
 *
 * Fable 5.2, Sonnet 5.5 and Haiku 5.5 measured the same way on CLI 2.1.332,
 * 2026-12-02: 1M with no suffix, 200K under the switch.
 *
 * From CLI 2.1.334 on (rolling out by account) a model nobody asked a window
 * of is still a 1M one but compacts at 400K, and reports 1M until its first
 * turn is over (measured on 2.1.358, 2026-12-24). What keeps the whole 1M is
 * `CLAUDE_CODE_AUTO_COMPACT_WINDOW`.
 *
 * Keyed by family and version as the CLI names them in ids and labels
 * (`claude-opus-5-5`, "Opus 5.5"). A model missing here gets no control: a
 * new release shows up without one until it is added, which is the safe way
 * round. */
const CLAUDE_CONTEXT_WINDOWS: Record<string, { choice: true } | { fixedTokens: number }> = {
  'fable-5-2': { choice: true },
  'fable-5-1': { choice: true },
  'fable-5': { choice: true },
  'opus-5-6': { choice: true },
  'opus-5-5': { choice: true },
  'opus-5': { choice: true },
  'opus-4-8': { choice: true },
  'opus-4-7': { choice: true },
  'opus-4-6': { choice: true },
  'sonnet-5-6': { choice: true },
  'sonnet-5-5': { choice: true },
  'sonnet-5': { choice: true },
  'sonnet-4-6': { choice: true },
  'haiku-5-5': { choice: true },
  'haiku-4-5': { fixedTokens: 200_000 },
}

export const CLAUDE_CONTEXT_WINDOW = {
  standard: '200k',
  extended: '1m',
} as const
export type ClaudeContextWindow =
  (typeof CLAUDE_CONTEXT_WINDOW)[keyof typeof CLAUDE_CONTEXT_WINDOW]

export function isClaudeContextWindow(value: unknown): value is ClaudeContextWindow {
  return value === CLAUDE_CONTEXT_WINDOW.standard || value === CLAUDE_CONTEXT_WINDOW.extended
}

/** The family-version key a catalog row belongs to, e.g. `opus-5-5`.
 *
 * Alias rows (`default`, `opus`, `sonnet`) name no version in their id, so the
 * resolved model and then the labels are read too: the CLI's own row for
 * `default` says "Opus 5.5 · Best for everyday, complex tasks". */
function claudeModelKey(model: Pick<ModelOption, 'id' | 'displayName' | 'description' | 'resolvedModel'>): string | undefined {
  for (const text of [model.resolvedModel, model.id, model.displayName, model.description]) {
    const match = /(opus|sonnet|fable|haiku)[\s-]+(\d+(?:[.-]\d+)?)/i.exec(text ?? '')
    if (!match) continue
    const key = `${match[1].toLowerCase()}-${match[2].replace('.', '-')}`
    if (CLAUDE_CONTEXT_WINDOWS[key]) return key
  }
  return undefined
}

export function claudeContextWindow(
  model: Pick<ModelOption, 'id' | 'displayName' | 'description' | 'resolvedModel'> | undefined,
): { choice: boolean; fixedTokens?: number } | undefined {
  const key = model ? claudeModelKey(model) : undefined
  const entry = key ? CLAUDE_CONTEXT_WINDOWS[key] : undefined
  if (!entry) return undefined
  return 'choice' in entry ? { choice: true } : { choice: false, fixedTokens: entry.fixedTokens }
}

/** Whether the model offers both a 200K and a 1M window. */
export function claudeSupportsContextChoice(model: ModelOption | undefined): boolean {
  return claudeContextWindow(model)?.choice === true
}

/** The choice a token count is, if it is one: Claude Code's own default, 400K,
 * is neither. */
function claudeContextWindowOf(tokens: number): ClaudeContextWindow | undefined {
  if (tokens >= 1_000_000) return CLAUDE_CONTEXT_WINDOW.extended
  return tokens === 200_000 ? CLAUDE_CONTEXT_WINDOW.standard : undefined
}

/** "400K", "1M". */
function shortTokens(tokens: number): string {
  return tokens >= 1_000_000
    ? `${+(tokens / 1_000_000).toFixed(1)}M`
    : `${Math.round(tokens / 1_000)}K`
}

/** The modes this *model* can actually run in.
 *
 * Not cosmetic filtering: the CLI rejects `setPermissionMode('auto')` outright
 * on a model without classifier support — verified against 2.1.220, where
 * `haiku + auto` fails with "auto mode unavailable for this model" while all
 * five other modes succeed. Offering it would turn a mode switch into an error
 * toast. Every other mode is model-independent.
 *
 * An unknown model (nothing selected yet, or a row this catalog has never
 * seen) keeps the full list: hiding a mode because we could not confirm it is
 * how a working control disappears. */
export function claudeModeOptionsFor(model: ModelOption | undefined): ModeOption[] {
  if (model && !model.supportsAutoMode)
    return CLAUDE_MODE_OPTIONS.filter((mode) => mode.id !== 'auto')
  return [...CLAUDE_MODE_OPTIONS]
}

/** The catalog plus whichever model is currently in force. */
export function claudeModelListing(
  models: readonly ModelInfo[] | undefined,
  currentModelId?: string,
): ModelListing {
  return {
    availableModels: claudeModelCatalog(models),
    ...(currentModelId ? { currentModelId } : {}),
  }
}

/** The CLI's "let Claude choose" alias row. Present in every catalog the
 * current CLI reports, and what a session runs under when nothing passed
 * `options.model`. */
export const CLAUDE_DEFAULT_MODEL_ID = 'default'

/** Config ids the composer and the runtime agree on. Strings rather than an
 * enum because they cross an IPC boundary as opaque keys. */
export const CLAUDE_CONFIG = {
  effort: 'effort',
  contextWindow: 'context_window',
  fastMode: 'fast_mode',
  outputStyle: 'output_style',
} as const

/** Effort levels are worth spelling out: the CLI's ids are terse and `xhigh`
 * versus `max` is not self-evident. Kept in the SDK's own order, cheapest
 * first, because that is the order the level list arrives in. */
const EFFORT_DETAIL: Record<string, string> = {
  low: 'Minimal thinking, fastest responses',
  medium: 'Moderate thinking',
  high: 'Deep reasoning',
  xhigh: 'Deeper than high',
  max: 'Maximum effort. Session-scoped — never persisted.',
}

/** The per-session settings Claude Code exposes beyond model and mode.
 *
 * All three ride the generic `SessionConfigOption` channel rather than getting
 * bespoke contract fields, because that channel already carries exactly what
 * they need: per-workspace persistence, re-application at launch, and a
 * renderer that knows how to draw a select and a switch.
 *
 * `effort` is emitted only when the selected model has levels — Haiku has
 * none, and a picker offering "high" on a model that ignores it is a lie. Fast
 * mode is likewise gated on the model, since the flag is global but its effect
 * is not. */
export function claudeConfigOptions(args: {
  model: ModelOption | undefined
  effort: string | undefined
  fastMode: boolean
  /** Whether the model runs at 200K or 1M as the user picks. */
  contextChoice: boolean
  /** The window the user asked for, if they did. */
  contextWindow: ClaudeContextWindow | undefined
  /** The size of the window in force, when known. */
  contextTokens?: number | undefined
  outputStyle: string | undefined
  outputStyles: readonly string[]
}): SessionConfigOption[] {
  const options: SessionConfigOption[] = []
  const levels = args.model?.effortLevels ?? []
  if (levels.length > 0)
    options.push({
      type: 'select',
      id: CLAUDE_CONFIG.effort,
      name: 'Reasoning effort',
      category: 'effort',
      description: 'How much thinking Claude puts into each response.',
      currentValue: levels.includes(args.effort ?? '') ? (args.effort as string) : '',
      options: levels.map((level) => ({
        value: level,
        name: level,
        ...(EFFORT_DETAIL[level] ? { description: EFFORT_DETAIL[level] } : {}),
      })),
    })
  if (args.contextChoice) {
    // Blank, like effort, when nobody asked: Claude Code's own window is
    // neither choice, and marking one would claim a setting never sent. Blank
    // too when the CLI is on another window than the one asked for.
    const { contextWindow, contextTokens } = args
    const inForce =
      contextTokens === undefined || claudeContextWindowOf(contextTokens) === contextWindow
    const current = (inForce && contextWindow) || ''
    options.push({
      type: 'select',
      id: CLAUDE_CONFIG.contextWindow,
      name: 'Context window',
      category: 'model_config',
      description: `How much of the conversation Claude keeps before compacting.${
        current
          ? ''
          : ` Claude Code is using ${contextTokens ? shortTokens(contextTokens) : 'its own default'}.`
      }`,
      currentValue: current,
      options: [
        { value: CLAUDE_CONTEXT_WINDOW.standard, name: '200K', description: '200,000 tokens' },
        { value: CLAUDE_CONTEXT_WINDOW.extended, name: '1M', description: '1,000,000 tokens' },
      ],
    })
  }
  if (args.model?.supportsFastMode)
    options.push({
      type: 'boolean',
      id: CLAUDE_CONFIG.fastMode,
      name: 'Fast mode',
      category: 'fast_mode',
      description: 'Trades extra usage for lower latency. Supported on this model.',
      currentValue: args.fastMode,
    })
  if (args.outputStyles.length > 0)
    options.push({
      type: 'select',
      id: CLAUDE_CONFIG.outputStyle,
      name: 'Output style',
      category: 'output_style',
      description: "How Claude writes back. Reads the CLI's own installed styles.",
      currentValue: args.outputStyle ?? args.outputStyles[0],
      options: args.outputStyles.map((style) => ({ value: style, name: style })),
    })
  return options
}
