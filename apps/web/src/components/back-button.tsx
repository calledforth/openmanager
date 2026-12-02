import { ArrowLeftIcon } from '@phosphor-icons/react'
import { useCanGoBack, useNavigate, useRouter } from '@tanstack/react-router'

/**
 * The way out of a page that is not a chat (Settings, Usage): back to
 * wherever the user came from, which is the chat they left, or to the
 * landing when the page was opened directly and there is nowhere to go back
 * to. Sits in the topbar where a chat's title trail would be.
 */
export function BackButton() {
  const router = useRouter()
  const navigate = useNavigate()
  const canGoBack = useCanGoBack()
  return (
    <button
      type="button"
      onClick={() => {
        if (canGoBack) router.history.back()
        else void navigate({ to: '/' })
      }}
      className="flex h-6 cursor-pointer items-center gap-1.5 rounded-md pr-2 pl-1.5 text-muted-foreground transition-colors duration-100 hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus-ring"
    >
      <ArrowLeftIcon aria-hidden className="size-3.5" />
      {/* On the span: the global `button { font: inherit }` beats a size utility here. */}
      <span className="text-[13px]">Back</span>
    </button>
  )
}
