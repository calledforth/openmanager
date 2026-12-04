import { describe, expect, it } from 'vitest'
import { claudeContextWindow } from './claude-catalog'

describe('claudeContextWindow', () => {
  // Measured on CLI 2.1.332, 2026-12-02: 1M with no suffix, 200K under
  // CLAUDE_CODE_DISABLE_1M_CONTEXT.
  it.each([
    ['claude-fable-5-2', 'Fable 5.2'],
    ['claude-sonnet-5-5', 'Sonnet 5.5'],
    ['claude-haiku-5-5', 'Haiku 5.5'],
  ])('offers the 200K / 1M choice on %s', (id, displayName) => {
    expect(claudeContextWindow({ id, displayName })).toEqual({ choice: true })
  })

  it('reads an alias row by the model it runs as', () => {
    expect(
      claudeContextWindow({ id: 'fable', displayName: 'Fable 5.2', resolvedModel: 'claude-fable-5-2' }),
    ).toEqual({ choice: true })
  })

  it('keeps Haiku 4.5 at its fixed 200K', () => {
    expect(
      claudeContextWindow({ id: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5' }),
    ).toMatchObject({ choice: false, fixedTokens: 200_000 })
  })
})
