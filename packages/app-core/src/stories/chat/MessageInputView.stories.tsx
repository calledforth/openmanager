import type { Meta, StoryObj } from '@storybook/react-vite'
import { ACCESS_MODE_IDS, DEFAULT_ACCESS_MODE, accessModeOptions } from '@agentpack/contract'
import { MessageInputView } from '../../components/chat/MessageInputView'
import { ThemeProvider } from '../../providers/theme-provider'

const meta = {
  title: 'App/MessageInputView',
  component: MessageInputView,
  parameters: { layout: 'fullscreen' },
  tags: ['autodocs'],
  decorators: [
    (Story) => (
      <ThemeProvider>
        <div className="flex min-h-screen items-end bg-[var(--basis-canvas-bg)] p-6">
          <Story />
        </div>
      </ThemeProvider>
    ),
  ],
  args: {
    disabled: false,
    pendingDraftSessionStart: false,
    activeWorkspacePath: '/workspace/openmanager',
    activeSessionId: 'sess-001',
    isSessionDraftOpen: false,
    providerReady: true,
    currentProviderId: 'opencode',
    providerModelGroups: [
      {
        providerId: 'claude',
        providerName: 'Claude Code',
        models: [
          {
            id: 'sonnet',
            name: 'Sonnet',
            description: 'Sonnet 4.5 · Best for everyday tasks',
            effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
            supportsFastMode: true,
            supportsAutoMode: true,
          },
          {
            id: 'opus',
            name: 'Opus',
            description: 'Opus 4.1 · Best for complex tasks',
            effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
            supportsFastMode: true,
            supportsAutoMode: true,
          },
          {
            id: 'haiku',
            name: 'Haiku',
            description: 'Haiku 4.5 · Fastest',
            supportsFastMode: false,
            supportsAutoMode: false,
          },
          {
            id: 'default',
            name: 'Default (recommended)',
            description: 'Sonnet 5 · Efficient for most tasks',
            resolvedModel: 'claude-sonnet-5',
            effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
            supportsFastMode: true,
            supportsAutoMode: true,
          },
        ],
      },
      {
        providerId: 'cursor',
        providerName: 'Cursor',
        models: [
          { id: 'composer-2.5', name: 'Composer 2.5' },
          { id: 'cursor/default', name: 'Default' },
          { id: 'cursor/fast', name: 'Fast' },
        ],
      },
      {
        providerId: 'opencode',
        providerName: 'OpenCode',
        models: [
          { id: 'gpt-5.1', name: 'GPT-5.1' },
          { id: 'claude-sonnet', name: 'Claude Sonnet' },
          { id: 'claude-opus', name: 'Claude Opus' },
        ],
      },
      {
        providerId: 'codex',
        providerName: 'Codex',
        models: [
          {
            id: 'gpt-6.2-sol',
            name: 'gpt-6.2-sol',
            description: 'Latest frontier agentic coding model.',
            effortLevels: ['low', 'medium', 'high', 'xhigh'],
          },
          {
            id: 'gpt-6-luna',
            name: 'gpt-6-luna',
            description: 'Smaller and faster, for quick everyday edits.',
            effortLevels: ['low', 'medium', 'high', 'xhigh'],
          },
        ],
      },
    ],
    currentModelId: 'gpt-5.1',
    configOptions: [
      {
        type: 'select',
        id: 'thought_level',
        name: 'Reasoning effort',
        category: 'thought_level',
        currentValue: 'medium',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        type: 'select',
        id: 'fast',
        name: 'Fast',
        currentValue: 'false',
        options: [
          { value: 'false', name: 'Off' },
          { value: 'true', name: 'On' },
        ],
      },
    ],
    // The shared access levels every provider offers, then plan.
    modeOptions: [
      ...accessModeOptions(ACCESS_MODE_IDS, { plan: true }).map((mode) => ({
        id: mode.id,
        name: mode.displayName,
        ...(mode.description ? { description: mode.description } : {}),
      })),
    ],
    currentModeId: DEFAULT_ACCESS_MODE,
    // The five levels Claude Code reports for an effort-capable model.
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    currentEffort: 'high',
    canChangeSettings: true,
    canChangeProvider: true,
    showModeControl: true,
    showModelControl: true,
    isStreaming: false,
    draftKey: 'session:sess-001',
    imageUploadEnabled: true,
    imageSupportMessage: null,
    onModeChange: () => undefined,
    onProviderModelChange: () => undefined,
    onConfigOptionChange: () => undefined,
    onSend: async () => undefined,
    onAbort: () => undefined,
  },
} satisfies Meta<typeof MessageInputView>

export default meta
type Story = StoryObj<typeof meta>

export const Connected: Story = {}

export const DraftStarting: Story = {
  args: {
    activeSessionId: null,
    isSessionDraftOpen: true,
    pendingDraftSessionStart: true,
    disabled: true,
  },
}

export const Disconnected: Story = {
  args: {
    providerReady: false,
  },
}

export const PlanMode: Story = {
  args: {
    currentModeId: 'plan',
  },
}

export const AcceptEdits: Story = {
  args: {
    currentModeId: 'accept-edits',
  },
}
