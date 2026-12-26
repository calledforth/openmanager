/** What `GET /wrapped` answers: apps/server/src/wrapped/history.ts has the same shape. */

export type WrappedFamily = 'claude' | 'codex' | 'gemini' | 'cursor' | 'opencode' | 'other'

export type WrappedModel = { readonly name: string; readonly family: WrappedFamily }

/** `t` is an index into `threads`; `m`, `from` and `to` are indexes into `models`. */
export type WrappedHistory = {
  readonly threads: ReadonlyArray<string>
  readonly models: ReadonlyArray<WrappedModel>
  /** Everything the user sent. `g` marks a model worked out from an alias such as "opus". */
  readonly prompts: ReadonlyArray<{
    readonly t: number
    readonly at: number
    readonly f: WrappedFamily
    readonly m?: number
    readonly g?: 1
    readonly untyped?: 1
  }>
  readonly settled: ReadonlyArray<readonly [number, number]>
  /** Thread, start, end, and 1 for a subagent the provider runs inside its own session. */
  readonly turns: ReadonlyArray<readonly [number, number, number, 0 | 1]>
  /** `own` is a task handed over through OpenManager, not by the provider itself. */
  readonly tasks: ReadonlyArray<{
    readonly t: number
    readonly at: number
    readonly from?: number
    readonly to?: number
    readonly own?: 1
  }>
  readonly spend: {
    readonly since: number
    readonly items: ReadonlyArray<{
      readonly t: number
      readonly m?: number
      readonly d: string
      readonly usd: number
    }>
    readonly byDay: ReadonlyArray<readonly [number, number, number]>
  }
}

export type WrappedPullRequest = {
  readonly repository: string
  readonly number: number
  readonly state: string
  readonly at: number
}

export type WrappedAnswer = {
  readonly history: WrappedHistory
  readonly usage: { readonly ownUsd: number; readonly usd: number; readonly isComplete: boolean }
  readonly extras: {
    readonly pullRequests: ReadonlyArray<WrappedPullRequest>
    readonly tools: Readonly<Record<string, number>>
  }
  readonly titles: Readonly<Record<string, string>>
}

export type MachineKind = 'laptop' | 'desktop' | 'server'

export type WrappedMachine = {
  readonly id: string
  readonly label: string
  readonly kind: MachineKind
  /** API-price USD of what OpenManager ran, and of every tool with a history on disk. */
  readonly t3Usd: number
  readonly usd: number
  readonly countsOtherTools: boolean
  readonly isComplete: boolean
}

export type WrappedMachines = {
  /** Most first. */
  readonly list: ReadonlyArray<WrappedMachine>
  readonly t3Usd: number
  readonly usd: number
  readonly countsOtherTools: boolean
  readonly isComplete: boolean
}

/** What OpenManager adds to T3 Code's story. */
export type WrappedExtras = {
  readonly pullRequests?: {
    readonly total: number
    readonly merged: number
    /** Most first. */
    readonly repositories: ReadonlyArray<{
      readonly name: string
      readonly states: ReadonlyArray<string>
    }>
  }
  readonly tools?: {
    readonly total: number
    /** Most first. */
    readonly kinds: ReadonlyArray<{ readonly kind: string; readonly calls: number }>
  }
}
