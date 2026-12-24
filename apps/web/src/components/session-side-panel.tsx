import type { ReactNode } from 'react'
import { NotebookIcon } from '@phosphor-icons/react'
import type { EnvironmentState } from '@openmanager/environment-client'
import { useEnvironmentState } from '@openmanager/app-core/providers/environment-client'
import { SidePanel, useSidePanel } from '@openmanager/app-core/components/side-panel/SidePanel'
import { PanelKeys } from '@openmanager/app-core/components/side-panel/PanelKeys'
import { ScratchpadPanel } from '@openmanager/app-core/components/scratchpad/ScratchpadPanel'
import { Tooltip } from '@openmanager/app-core/components/ui/Tooltip'
import { scratchpadShows, useScratchpad } from '@openmanager/app-core/lib/scratchpad'
import { SCRATCHPAD_PATH } from '@openmanager/protocol'

/** The project the open session runs in, when it is a real one ("No project" has no scratchpad). */
const selectProject = (state: EnvironmentState) => {
  const workspaceId = state.activeSessionId
    ? state.sessions[state.activeSessionId]?.workspaceId
    : undefined
  const workspace = workspaceId ? state.workspaces[workspaceId] : undefined
  return workspace && workspace.kind !== 'scratch' ? workspace : null
}

const selectScratchpadSupported = (state: EnvironmentState) =>
  state.connection.capabilities.includes('scratchpad.get')

/**
 * The session view's right-hand panel: the scratchpad of the session's
 * project, where it is a real one and the environment keeps scratchpads. `]`
 * and the title bar's icon open it.
 */
export function SessionSidePanel() {
  const project = useEnvironmentState(selectProject)
  const supported = useEnvironmentState(selectScratchpadSupported)
  if (!supported || !project) return null
  return (
    <SidePanel available title="Scratchpad" pill={<Toggle />}>
      <Scratchpad key={project.workspaceId} project={project} />
    </SidePanel>
  )
}

function Toggle() {
  const { open, setOpen, shortcut } = useSidePanel()
  return (
    <Tooltip content="Scratchpad" shortcut={shortcut ?? undefined} side="bottom">
      <button
        type="button"
        aria-label="Scratchpad"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="grid size-7 cursor-pointer place-items-center rounded-md text-[var(--basis-text-muted)] outline-none hover:bg-hover hover:text-[var(--basis-text)] focus-visible:outline-2 focus-visible:outline-ring aria-expanded:text-[var(--basis-text)]"
      >
        <NotebookIcon size={15} aria-hidden />
      </button>
    </Tooltip>
  )
}

function Scratchpad({ project }: { project: { workspaceId: string; name: string } }) {
  // The collapsed rail stays mounted on desktop: only an open panel takes keys.
  const { open } = useSidePanel()
  const scratchpad = useScratchpad(project.workspaceId)
  // The hook's handlers are stable per project; the panel takes them as they are.
  const { onChange, onMarkSeen, onDiscard, onShareWithAgentsChange } = scratchpad
  if (!scratchpad.supported) return null
  const shows = scratchpadShows(scratchpad)
  // Read on every connection; nothing to show until the first answer.
  if (shows === 'loading') return <div className="h-full" aria-busy />
  if (shows === 'too_large') {
    return (
      <ScratchpadNotice>
        <code>{SCRATCHPAD_PATH}</code> is too large to edit here. Open it in an editor.
      </ScratchpadNotice>
    )
  }
  if (shows === 'unreadable') return <ScratchpadNotice>{scratchpad.error}</ScratchpadNotice>
  return (
    <PanelKeys active={open}>
      <div className="flex h-full min-h-0 flex-col">
        {/* Why text is not being saved (the file outgrew the panel), above the text kept. */}
        {scratchpad.error ? (
          <div
            role="alert"
            className="mx-2 mb-1 flex shrink-0 items-start gap-2 rounded-lg bg-hover py-1.5 pr-1.5 pl-2.5"
          >
            <p className="min-w-0 flex-1 text-12-regular leading-[1.5] text-[var(--basis-status-error)]">
              {scratchpad.error}
            </p>
            {scratchpad.saveState === 'error' ? (
              <button
                type="button"
                onClick={onDiscard}
                className="h-6 shrink-0 cursor-pointer rounded-md px-2 text-11-medium text-[var(--basis-text-muted)] transition-colors hover:bg-hover hover:text-[var(--basis-text-strong)] focus-visible:outline-2 focus-visible:outline-ring"
              >
                Discard mine
              </button>
            ) : null}
          </div>
        ) : null}
        <ScratchpadPanel
          projectName={project.name}
          content={scratchpad.content}
          onChange={onChange}
          lastEdit={scratchpad.lastEdit}
          unseen={scratchpad.unseen}
          onMarkSeen={onMarkSeen}
          shareWithAgents={scratchpad.shareWithAgents}
          onShareWithAgentsChange={onShareWithAgentsChange}
          saveState={scratchpad.saveState}
          className="min-h-0 flex-1"
        />
      </div>
    </PanelKeys>
  )
}

function ScratchpadNotice({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center px-8 text-center">
      <p className="text-12-regular leading-[1.5] text-[var(--basis-text-muted)]">{children}</p>
    </div>
  )
}
