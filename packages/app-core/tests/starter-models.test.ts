import { describe, expect, it } from 'vitest'
import { withStarterModels } from '../src/providers/starter-models'

describe('starter models', () => {
  it("offers Claude Code's aliases before its first catalog arrives", () => {
    expect(withStarterModels('claude', undefined)?.availableModels?.map((m) => m.modelId)).toEqual([
      'default',
      'opus',
      'fable',
      'sonnet',
      'haiku',
    ])
    const handshakeOnly = { agentInfo: { name: 'Claude Code' }, updatedAt: 5 }
    expect(withStarterModels('claude', handshakeOnly)).toMatchObject({
      agentInfo: { name: 'Claude Code' },
      updatedAt: 5,
    })
  })

  it("gives way to the provider's own list", () => {
    const listed = {
      availableModels: [{ modelId: 'claude-opus-5-5', name: 'Opus 5.5' }],
      updatedAt: 1,
    }
    expect(withStarterModels('claude', listed)).toBe(listed)
  })

  it('leaves a provider with no starter list as it is', () => {
    expect(withStarterModels('cursor', undefined)).toBeUndefined()
  })
})
