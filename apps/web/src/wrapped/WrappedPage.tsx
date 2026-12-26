import { type ReactNode, useEffect, useEffectEvent, useState } from 'react'
import { createPortal } from 'react-dom'
import { useRouter } from '@tanstack/react-router'
import { useTheme } from '@openmanager/app-core/providers/theme-provider'
import type { WrappedYear } from './combine'
import { WRAPPED_MIN_PROMPTS } from './report'
import { ENDING } from './slides'
import { cssVars } from './stage'
import { WRAPPED_CSS } from './styles'
import { Button, MARK } from './ui'
import { type MachineStatus, useWrapped } from './useWrapped'
import { WrappedStory } from './WrappedStory'

const START_CSS = `
.wr-mark{animation:wrMark 720ms cubic-bezier(.22,1,.36,1) both}
.wr-mirror{animation:wrMirror 720ms cubic-bezier(.22,1,.36,1) both}
@keyframes wrMark{from{transform:translate3d(0,100%,0)}to{transform:translate3d(0,0,0)}}
@keyframes wrMirror{from{transform:translate3d(0,-100%,0) scaleY(-1)}to{transform:translate3d(0,0,0) scaleY(-1)}}
@media (prefers-reduced-motion:reduce){.wr-mark,.wr-mirror{animation-duration:1ms}}
`

function Mark({ className }: { readonly className: string }) {
  return (
    <svg
      viewBox={`${MARK.x} ${MARK.y} ${MARK.width} ${MARK.height}`}
      preserveAspectRatio="xMinYMax meet"
      aria-hidden="true"
      className={`block h-[clamp(120px,29vh,380px)] w-auto max-w-full fill-current ${className}`}
    >
      <path d={MARK.path} fillRule="evenodd" />
    </svg>
  )
}

/** The first slide: a sentence, the mark on its own reflection, and what to do next. */
function StartSlide({
  title,
  machines,
  actions,
}: {
  readonly title: ReactNode
  readonly machines: ReactNode
  readonly actions: ReactNode
}) {
  return (
    <div
      className="hz-root px-[clamp(24px,4.4vw,88px)]"
      style={{
        background: ENDING.bg,
        color: ENDING.ink,
        ...cssVars({
          '--hg-bg': ENDING.bg,
          '--hg-ink': ENDING.ink,
          '--hg-accent': ENDING.accent,
        }),
      }}
    >
      <style>{WRAPPED_CSS + START_CSS}</style>
      <h1 className="-ml-[0.03em] max-w-[11em] pt-[clamp(34px,7vh,80px)] text-[clamp(40px,min(8.2vw,15vh),150px)] leading-none font-bold tracking-[-0.05em] text-balance">
        {title}
      </h1>
      <div className="absolute inset-x-0 bottom-[32vh] flex items-end justify-between gap-8 overflow-hidden px-[inherit]">
        <Mark className="wr-mark text-[#3B1A9E]" />
        <div className="hidden max-h-[36vh] overflow-y-auto pb-5 text-right sm:block">
          {machines}
        </div>
      </div>
      <div className="absolute inset-x-0 top-[68vh] bottom-0 overflow-hidden border-t-[3px] border-[#3B1A9E] bg-[#C6B1FA] px-[inherit]">
        <div className="mask-[linear-gradient(rgb(0_0_0/0.42),transparent_44%)] sm:mask-[linear-gradient(rgb(0_0_0/0.42),transparent_72%)]">
          <Mark className="wr-mirror text-[#3B1A9E]" />
        </div>
      </div>
      <div className="absolute inset-x-0 bottom-0 flex flex-col gap-4 px-[inherit] pb-[clamp(20px,4vh,44px)]">
        <div className="max-h-[24vh] overflow-y-auto sm:hidden">{machines}</div>
        {actions}
      </div>
    </div>
  )
}

const NOTES: Readonly<Record<MachineStatus, string | null>> = {
  ready: null,
  loading: 'reading…',
  offline: 'offline',
  outdated: 'update its server',
  denied: 'no access to its history',
  failed: 'could not be read',
}

/** OpenManager Wrapped 2026, over the whole window. */
export function WrappedPage() {
  const router = useRouter()
  const { scheme } = useTheme()
  const live = useWrapped()
  // The story keeps the year it started with, however late a machine still answers.
  const [playing, setPlaying] = useState<WrappedYear | null>(null)
  const close = () => void router.navigate({ to: '/' })

  const isTooFew = live.year !== null && live.year.report.prompts < WRAPPED_MIN_PROMPTS
  const canStart = live.year !== null && !isTooFew
  const isOutdated = live.machines.some(({ status }) => status === 'outdated')
  const canRetry = live.machines.some(({ status }) => status !== 'ready' && status !== 'loading')
  const start = () => setPlaying(live.year)

  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (playing || event.metaKey || event.ctrlKey || event.altKey) return
    const target = event.target as Element
    if (target.closest?.('[role="dialog"]')) return
    if (event.key === 'Escape') close()
    else if (event.key === 'Enter' && canStart && !live.isLoading && !target.closest?.('button')) {
      start()
    }
  })
  useEffect(() => {
    const listen = (event: KeyboardEvent) => onKey(event)
    window.addEventListener('keydown', listen)
    return () => window.removeEventListener('keydown', listen)
  }, [])

  // The shell stays mounted underneath. Without this, keys still reach what is covered.
  useEffect(() => {
    const shell = document.getElementById('root')
    if (!shell) return
    shell.inert = true
    return () => {
      shell.inert = false
    }
  }, [])

  return createPortal(
    playing ? (
      <WrappedStory
        report={playing.report}
        extras={playing.extras}
        threadTitles={playing.titles}
        appearance={scheme}
        onClose={close}
      />
    ) : (
      <StartSlide
        title={isTooFew && !live.isLoading ? 'Not enough prompts.' : 'Your year in OpenManager.'}
        machines={live.machines.map(({ id, label, status }) => (
          <p
            key={id}
            className={`leading-snug font-semibold ${NOTES[status] === null ? '' : 'opacity-65'}`}
          >
            {label}
            {NOTES[status] === null ? null : ` · ${NOTES[status]}`}
          </p>
        ))}
        actions={
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end">
            <div className="flex justify-between gap-2 max-sm:-mx-3.5">
              <Button variant="ghost" onClick={close}>
                Back
              </Button>
              {canRetry ? (
                <Button variant="ghost" onClick={live.retry}>
                  Try again
                </Button>
              ) : null}
              {isOutdated ? (
                <Button variant="ghost" onClick={() => void router.navigate({ to: '/settings' })}>
                  Update servers
                </Button>
              ) : null}
            </div>
            {canStart && live.isLoading ? (
              <Button variant="ghost" onClick={start}>
                Start anyway
              </Button>
            ) : null}
            {canStart || live.isLoading ? (
              <Button disabled={!canStart || live.isLoading} onClick={start}>
                {live.isLoading ? 'Reading your year…' : 'Start'}
              </Button>
            ) : null}
          </div>
        }
      />
    ),
    document.body,
  )
}
