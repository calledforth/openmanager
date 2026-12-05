import type { ProviderId } from '@agentpack/contract'
import type {
  ComposerModelOption,
  ProviderComposerProfile,
} from '@openmanager/shared/contracts/composer-profile'

/** What the composer offers for a provider before the environment has asked
 * it for its models.
 *
 * A provider's catalog arrives from its first probe, which for Claude Code is
 * a CLI start of several seconds, so a fresh environment had an empty picker
 * until then. These rows stand in for that wait and give way to the
 * provider's own list the moment it arrives.
 *
 * Only Claude Code's aliases, never versioned ids: `opus` means the latest
 * Opus whatever ships next, so this list never goes stale and never offers a
 * model a release has retired. Each is a name the CLI accepts as a model on
 * every install. No effort levels or settings either: those are per model, and
 * only the catalog can say which. */
const STARTER_MODELS: Partial<Record<ProviderId, readonly ComposerModelOption[]>> = {
  claude: [
    {
      modelId: 'default',
      name: 'Default (recommended)',
      description: 'The model Claude Code picks for your account',
    },
    { modelId: 'opus', name: 'Opus', description: 'For complex work and everyday tasks' },
    { modelId: 'fable', name: 'Fable', description: 'For your toughest challenges' },
    { modelId: 'sonnet', name: 'Sonnet', description: 'Most efficient for simpler tasks' },
    { modelId: 'haiku', name: 'Haiku', description: 'Fastest for quick answers' },
  ],
}

/** `profile`, or the provider's starter rows while it lists no models yet. */
export function withStarterModels(
  providerId: ProviderId,
  profile: ProviderComposerProfile | undefined,
): ProviderComposerProfile | undefined {
  if (profile?.availableModels?.length) return profile
  const starter = STARTER_MODELS[providerId]
  if (!starter) return profile
  return { ...(profile ?? { updatedAt: 0 }), availableModels: [...starter] }
}
