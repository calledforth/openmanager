import type { ReactNode } from 'react'

/** A page that is an environment's, with none open. */
export function NoEnvironment({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6">
      <p className="max-w-md text-center text-ui-sm leading-ui-normal text-[var(--basis-text-muted)]">
        {children}
      </p>
    </div>
  )
}
