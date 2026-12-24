import { createContext, useContext, useSyncExternalStore } from 'react'

/**
 * Words for a chat's composer from somewhere that chat is not open. They
 * wait here until its composer is on screen, which adds them to what is
 * already written there and never sends them.
 */
export interface PendingAsk {
  /** The chat they are for; null for the new agent just opened. */
  sessionId: string | null
  /** Empty when only the composer was asked for. */
  text: string
}

let pending: PendingAsk | null = null
const listeners = new Set<() => void>()
const set = (next: PendingAsk | null) => {
  pending = next
  for (const listener of listeners) listener()
}

export const leaveAsk = (ask: PendingAsk) => set(ask)
/** Takes what waits for this chat, if anything does. */
export function takeAsk(sessionId: string | null): PendingAsk | null {
  if (!pending || pending.sessionId !== sessionId) return null
  const taken = pending
  set(null)
  return taken
}
export const usePendingAsk = () =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    () => pending,
    () => null,
  )

/** What is written, then the new words under it; once is enough. */
export function appendAsk(written: string, text: string): string {
  if (!text || written.includes(text)) return written
  return written.trim() ? `${written.trimEnd()}\n\n${text}` : text
}

/** Puts words in the agent's composer and opens it. The page's host provides it. */
export const AskAgentContext = createContext<((text?: string) => void) | null>(null)
export const useAskAgent = () => useContext(AskAgentContext)
