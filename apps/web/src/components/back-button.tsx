import { ArrowLeftIcon } from '@phosphor-icons/react'
import { useRouter } from '@tanstack/react-router'

/** The chat (or draft, or landing) the user was last on, as a path. */
let lastChatHref = '/'

/** Called by the shell whenever a chat page is shown, so Back knows where to return. */
export function rememberChatLocation(href: string) {
  lastChatHref = href
}

/**
 * The way out of a page that is not a chat (Settings, Usage): back to the
 * chat the user was last on, however many of these pages they visited since,
 * or to the landing when the app was opened on one of them. Sits in the
 * topbar where a chat's title trail would be.
 */
export function BackButton() {
  const router = useRouter()
  return (
    <button
      type="button"
      onClick={() => router.history.push(lastChatHref)}
      className="flex h-6 cursor-pointer items-center gap-1.5 rounded-md pr-2 pl-1.5 text-muted-foreground transition-colors duration-100 hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus-ring"
    >
      <ArrowLeftIcon aria-hidden className="size-3.5" />
      {/* On the span: the global `button { font: inherit }` beats a size utility here. */}
      <span className="text-[13px]">Back</span>
    </button>
  )
}
