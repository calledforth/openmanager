import { useCallback, useEffect, useLayoutEffect, useState } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { ScratchpadPanel, type ScratchpadEdit } from '../../components/scratchpad/ScratchpadPanel'
import { PanelKeys } from '../../components/side-panel/PanelKeys'
import { TooltipProvider } from '../../components/fluid/ui/tooltip'

type Theme = 'neutral' | 'neutral-light' | 'paper' | 'paper-light' | 'dark' | 'light'

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()

const NOTES = `# Sidebar revamp

Keep the look; change how it is **reached**.

## Now
- [x] PR list first, open one on its own page
- [x] Home view with a key per view (P, S)
- [ ] Scratchpad shared with agents

## Decisions
- Scratchpad is **per project**, not per session
- Agents are told where it is (\`.openmanager/scratchpad.md\`) and read it with their own tools
- Keys only answer while the panel shows and nobody is typing

## Links
- Fluid Functionalism: https://www.fluidfunctionalism.com
`

/** What the agent's edit does: ticks the sharing item and adds open questions. */
const agentEdit = (text: string) =>
  text.replace('- [ ] Scratchpad shared with agents', '- [x] Scratchpad shared with agents') +
  AGENT_APPEND

const AGENT_APPEND = `
## Open questions
- Should the panel remember the last view per session?
- Cap the scratchpad at ~8k characters so it stays cheap in context`

/** Storybook's own `custom.css` styles bare headings; put the app's back. */
function StorybookResets() {
  return (
    <style>{`
      [data-scratchpad-scene] :is(h1, h2, h3, h4) { margin: 0; padding-block: 0; border: 0; }
      [data-scratchpad-scene] :is(ul, ol, li, dl, dd):not(.md *) { margin: 0; padding: 0; }
      [data-scratchpad-scene] .md :is(h1, h2, h3, h4) { margin: 1.4em 0 0.5em; font-weight: 600; }
      [data-scratchpad-scene] .md > :first-child { margin-top: 0; }
      [data-scratchpad-scene] .md h1 { font-size: 16px; }
      [data-scratchpad-scene] .md h2 { font-size: 14px; }
      [data-scratchpad-scene] .md :is(h3, h4) { font-size: 13px; }
    `}</style>
  )
}

interface SceneArgs {
  theme: Theme
  panelWidth: number
  initialNotes: string
  /** An agent edit lands this many ms after load; null never. */
  agentEditAfterMs: number | null
  /** Start with an agent edit you have not seen. */
  startUnseen?: boolean
}

/** The side panel with the scratchpad in it, at the width the host gives it. */
function Scene({
  theme,
  panelWidth,
  initialNotes,
  agentEditAfterMs,
  startUnseen = false,
}: SceneArgs) {
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  // The scratchpad, as the environment would hold it.
  const [notes, setNotes] = useState(startUnseen ? agentEdit(initialNotes) : initialNotes)
  const [lastEdit, setLastEdit] = useState<ScratchpadEdit | null>(
    startUnseen
      ? { by: { kind: 'agent', name: 'Claude' }, at: minutesAgo(3) }
      : { by: { kind: 'you' }, at: minutesAgo(42) },
  )
  const [unseen, setUnseen] = useState<(ScratchpadEdit & { before: string }) | null>(
    startUnseen
      ? { by: { kind: 'agent', name: 'Claude' }, at: minutesAgo(3), before: initialNotes }
      : null,
  )
  const [share, setShare] = useState(true)
  const [saveState, setSaveState] = useState<'saved' | 'saving'>('saved')

  useEffect(() => {
    if (agentEditAfterMs == null) return
    const timer = setTimeout(() => {
      setNotes((before) => {
        const edit = {
          by: { kind: 'agent' as const, name: 'Claude' },
          at: new Date().toISOString(),
        }
        setUnseen((held) => held ?? { ...edit, before })
        setLastEdit(edit)
        return agentEdit(before)
      })
    }, agentEditAfterMs)
    return () => clearTimeout(timer)
  }, [agentEditAfterMs])

  const onNotesChange = useCallback((next: string) => {
    setNotes(next)
    setLastEdit({ by: { kind: 'you' }, at: new Date().toISOString() })
    setUnseen(null)
    setSaveState('saving')
  }, [])
  useEffect(() => {
    if (saveState !== 'saving') return
    const timer = setTimeout(() => setSaveState('saved'), 600)
    return () => clearTimeout(timer)
  }, [saveState, notes])

  return (
    <TooltipProvider>
      <StorybookResets />
      <div
        data-scratchpad-scene
        className="flex h-svh w-full justify-end overflow-hidden bg-background text-foreground"
      >
        <aside
          className="h-full shrink-0 border-l border-[var(--basis-border-muted)] pt-2"
          style={{ width: panelWidth }}
        >
          <PanelKeys active>
            <ScratchpadPanel
              projectName="openmanager"
              content={notes}
              onChange={onNotesChange}
              lastEdit={lastEdit}
              unseen={unseen}
              onMarkSeen={() => setUnseen(null)}
              shareWithAgents={share}
              onShareWithAgentsChange={setShare}
              saveState={saveState}
            />
          </PanelKeys>
        </aside>
      </div>
    </TooltipProvider>
  )
}

const meta = {
  title: 'App/Scratchpad',
  component: Scene,
  args: {
    theme: 'neutral',
    panelWidth: 400,
    initialNotes: NOTES,
    agentEditAfterMs: null,
  },
  argTypes: {
    theme: {
      control: 'select',
      options: ['neutral', 'neutral-light', 'paper', 'paper-light', 'dark', 'light'],
    },
    panelWidth: { control: { type: 'range', min: 320, max: 640, step: 10 } },
  },
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Scene>

export default meta
type Story = StoryObj<typeof meta>

/** The project's scratchpad, read. */
export const Read: Story = {}

/** An agent edited it since you looked: who, how much, and D to review. */
export const AgentEdited: Story = { args: { startUnseen: true } }

export const Empty: Story = { args: { initialNotes: '' } }

/** An agent edit lands four seconds in, while you watch. */
export const LiveAgentEdit: Story = { args: { agentEditAfterMs: 4000 } }

export const Light: Story = { args: { theme: 'paper-light', startUnseen: true } }
