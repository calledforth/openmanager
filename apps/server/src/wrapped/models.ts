/** Who made a model, or for other labs' models the provider that ran it. */
export type WrappedFamily = 'claude' | 'codex' | 'gemini' | 'cursor' | 'opencode' | 'other'

export type NamedModel = { name: string; family: WrappedFamily }

const DRIVER_FAMILY: Readonly<Record<string, WrappedFamily>> = {
  claude: 'claude',
  codex: 'codex',
  antigravity: 'gemini',
  cursor: 'cursor',
  opencode: 'opencode',
}

export function familyOf(provider: string, model: string): WrappedFamily {
  if (/claude|^(opus|sonnet|haiku|fable)\b/i.test(model)) return 'claude'
  if (/gemini/i.test(model)) return 'gemini'
  if (/gpt|codex/i.test(model)) return 'codex'
  if (/grok/i.test(model)) return 'cursor'
  return DRIVER_FAMILY[provider] ?? 'other'
}

/** What Claude Code's aliases stood for, newest last, by when each version came out (UTC). */
const ALIASES: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>> = {
  opus: [
    ['2026-01-01T00:00Z', 'claude-opus-5'],
    ['2026-09-22T16:00Z', 'claude-opus-5-5'],
    ['2026-12-21T19:00Z', 'claude-opus-5-6'],
  ],
  sonnet: [
    ['2026-01-01T00:00Z', 'claude-sonnet-5'],
    ['2026-09-28T19:00Z', 'claude-sonnet-5-5'],
    ['2026-12-21T19:00Z', 'claude-sonnet-5-6'],
  ],
  fable: [
    ['2026-01-01T00:00Z', 'claude-fable-5-1'],
    ['2026-11-09T19:00Z', 'claude-fable-5-2'],
  ],
  haiku: [
    ['2026-01-01T00:00Z', 'claude-haiku-4-5'],
    ['2026-10-07T18:00Z', 'claude-haiku-5-5'],
  ],
}

/** `opus[1m]` is `opus`, and `openai/gpt-5.4` is `gpt-5.4`. */
const bare = (id: string) =>
  id
    .trim()
    .toLowerCase()
    .replace(/\[1m\]$/, '')
    .replace(/^[a-z-]+\//, '')

export const isAlias = (id: string) => Object.hasOwn(ALIASES, bare(id))

/** The full id an alias meant at a moment; any other id is returned as it is. */
export function modelAt(id: string, at: number): string {
  const versions = ALIASES[bare(id)]
  if (!versions) return bare(id)
  return (versions.filter(([from]) => Date.parse(from) <= at).at(-1) ?? versions[0]!)[1]
}

/** Whether a Claude model was already out at a moment. Unknown ids are taken to be. */
export function wasOut(id: string, at: number): boolean {
  for (const versions of Object.values(ALIASES)) {
    const version = versions.find(([, model]) => model === id)
    if (version) return Date.parse(version[0]) <= at
  }
  return true
}

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)

/** A public model's name as people say it; undefined for an id this does not know. */
export function nameModel(provider: string, id: string): NamedModel | undefined {
  const model = bare(id).replace(/-\d{8}$/, '')
  const claude = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?$/.exec(model)
  if (claude) {
    const [, line, major, minor] = claude
    return {
      name: `${capital(line!)} ${major}${minor === undefined ? '' : `.${minor}`}`,
      family: 'claude',
    }
  }
  const gpt = /^gpt-(\d+(?:\.\d+)?)((?:-(?:sol|luna|terra|astra|codex|mini|nano|max))*)$/.exec(
    model,
  )
  if (gpt) {
    const rest = gpt[2]!.split('-').filter(Boolean).map(capital)
    return { name: [`GPT-${gpt[1]}`, ...rest].join(' '), family: 'codex' }
  }
  const gemini =
    /^gemini-(\d+(?:\.\d+)?)-(neon|carbon|pro|flash|flash-lite)(?:-(?:minimal|low|medium|high|max|preview))*$/.exec(
      model,
    )
  if (gemini) {
    const rest = gemini[2]!.split('-').map(capital).join(' ')
    return { name: `Gemini ${gemini[1]} ${rest}`, family: 'gemini' }
  }
  const grok = /^grok-(\d+(?:\.\d+)?)$/.exec(model)
  if (grok) return { name: `Grok ${grok[1]}`, family: familyOf(provider, model) }
  return undefined
}

/**
 * API prices in USD per million tokens: input, output, cache read, cache write,
 * one-hour cache write, and what fast mode multiplies them by. From LiteLLM's
 * price table on 2026-12-26.
 */
const PRICES: Readonly<Record<string, readonly [number, number, number, number, number, number]>> =
  {
    'claude-fable-5': [10, 50, 1, 12.5, 20, 1],
    'claude-fable-5-1': [10, 50, 0.25, 12.5, 20, 1],
    'claude-fable-5-2': [8, 40, 0.2, 10, 16, 2],
    'claude-haiku-4-5': [1, 5, 0.1, 1.25, 2, 1],
    'claude-haiku-5-5': [0.1, 0.5, 0.01, 0.125, 0.2, 1],
    'claude-opus-4-5': [5, 25, 0.5, 6.25, 10, 1],
    'claude-opus-4-6': [5, 25, 0.5, 6.25, 10, 1],
    'claude-opus-4-7': [5, 25, 0.5, 6.25, 10, 1],
    'claude-opus-4-8': [5, 25, 0.5, 6.25, 10, 1],
    'claude-opus-5': [5, 25, 0.5, 6.25, 10, 2],
    'claude-opus-5-5': [4, 20, 0.2, 5, 8, 2],
    'claude-opus-5-6': [4, 20, 0.2, 5, 8, 1],
    'claude-sonnet-4-5': [3, 15, 0.3, 3.75, 6, 1],
    'claude-sonnet-4-6': [3, 15, 0.3, 3.75, 6, 1],
    'claude-sonnet-5': [2, 10, 0.2, 2.5, 4, 1],
    'claude-sonnet-5-5': [2, 10, 0.1, 2.5, 4, 1],
    'claude-sonnet-5-6': [2, 10, 0.1, 2.5, 4, 1],
    'gpt-5': [1.25, 10, 0.125, 1.25, 1.25, 1],
    'gpt-5-codex': [1.25, 10, 0.125, 1.25, 1.25, 1],
    'gpt-5-mini': [0.25, 2, 0.025, 0.25, 0.25, 1],
    'gpt-5-nano': [0.05, 0.4, 0.005, 0.05, 0.05, 1],
    'gpt-5.1': [1.25, 10, 0.125, 1.25, 1.25, 1],
    'gpt-5.1-codex': [1.25, 10, 0.125, 1.25, 1.25, 1],
    'gpt-5.1-codex-max': [1.25, 10, 0.125, 1.25, 1.25, 1],
    'gpt-5.1-codex-mini': [0.25, 2, 0.025, 0.25, 0.25, 1],
    'gpt-5.2': [1.75, 14, 0.175, 1.75, 1.75, 1],
    'gpt-5.2-codex': [1.75, 14, 0.175, 1.75, 1.75, 1],
    'gpt-5.3-codex': [1.75, 14, 0.175, 1.75, 1.75, 1],
    'gpt-5.4': [2.5, 15, 0.25, 2.5, 2.5, 1],
    'gpt-5.4-mini': [0.75, 4.5, 0.075, 0.75, 0.75, 1],
    'gpt-5.4-nano': [0.2, 1.25, 0.02, 0.2, 0.2, 1],
    'gpt-5.5': [5, 30, 0.5, 5, 5, 1],
    'gpt-5.6': [5, 30, 0.5, 6.25, 6.25, 1],
    'gpt-5.6-luna': [0.2, 1.2, 0.02, 0.25, 0.25, 1],
    'gpt-5.6-sol': [5, 30, 0.5, 6.25, 6.25, 1],
    'gpt-5.6-terra': [2, 12, 0.2, 2.5, 2.5, 1],
    'gpt-6-astra': [10, 50, 1, 12.5, 12.5, 1],
    'gpt-6-luna': [0.1, 0.5, 0.01, 0.125, 0.125, 1],
    'gpt-6-sol': [2, 10, 0.2, 2.5, 2.5, 1],
    'gpt-6.1-sol': [2, 10, 0.1, 2.5, 2.5, 1],
    'gpt-6.1-terra': [1, 5, 0.05, 1.25, 1.25, 1],
    'gpt-6.2-astra': [8, 40, 0.4, 10, 10, 1],
    'gpt-6.2-sol': [2, 10, 0.1, 2.5, 2.5, 1],
    'gpt-6.3-astra': [8, 40, 0.4, 10, 10, 1],
  }

export type Tokens = {
  /** Neither read from the cache nor written to it. */
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cacheWrite1h: number
  fast: boolean
}

/** What a request cost at API prices, or null for a model without a price here. */
export function priceOf(id: string, tokens: Tokens): number | null {
  const price = PRICES[bare(id).replace(/-\d{8}$/, '')]
  if (!price) return null
  const [input, output, cacheRead, cacheWrite, cacheWrite1h, fast] = price
  const usd =
    (tokens.input * input +
      tokens.output * output +
      tokens.cacheRead * cacheRead +
      tokens.cacheWrite * cacheWrite +
      tokens.cacheWrite1h * cacheWrite1h) /
    1_000_000
  return tokens.fast ? usd * fast : usd
}
