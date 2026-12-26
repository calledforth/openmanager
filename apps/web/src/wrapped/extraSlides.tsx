import { useLocale } from './gt'
import * as format from './format'
import { Count, Key, Label, Passed, Slide, SWEEP_DELAY } from './slides'
import { clamp, d, type Vp } from './stage'
import type { WrappedExtras } from './types'

/* Two slides T3 Code does not have, about things only OpenManager keeps. */

const MOST_REPOSITORIES = 5
const FILL = 1700

const nameColumn = (vp: Vp) => clamp(176, vp.w * 0.2, 320)

/** A block for every pull request, in the repository it went to. */
export function PullRequestsSlide({
  pullRequests,
  vp,
}: {
  readonly pullRequests: NonNullable<WrappedExtras['pullRequests']>
  readonly vp: Vp
}) {
  const locale = useLocale()
  const { total, merged, repositories } = pullRequests
  const most = vp.h < 620 ? 4 : MOST_REPOSITORIES
  const shown = repositories.length > most ? repositories.slice(0, most - 1) : repositories
  const others = repositories.slice(shown.length).flatMap(({ states }) => states)
  const rows = others.length > 0 ? [...shown, { name: 'Others', states: others }] : shown
  const gap = vp.portrait ? 4 : 6
  const between = vp.portrait ? 16 : clamp(14, vp.h * 0.026, 28)
  const width = vp.w - vp.m * 2 - (vp.portrait ? 0 : nameColumn(vp) + 20)
  const room = vp.h * (vp.portrait ? 0.46 : 0.44) - between * (rows.length - 1)
  // The largest block with which every row still fits.
  let size = vp.portrait ? 44 : 72
  const tall = (block: number) =>
    rows.reduce((sum, { states }) => {
      const columns = Math.max(1, Math.floor((width + gap) / (block + gap)))
      return sum + Math.ceil(states.length / columns) * (block + gap) + (vp.portrait ? 24 : 0)
    }, 0)
  while (size > 6 && tall(size) > room) size -= 1
  // Blocks fill in one after another across all rows.
  const startOf = rows.map((_, index) =>
    rows.slice(0, index).reduce((sum, { states }) => sum + states.length, 0),
  )
  return (
    <Slide
      vp={vp}
      title={
        <>
          <Key>
            <Passed
              marks={Array.from({ length: total }, (_, index) => index / total)}
              delay={SWEEP_DELAY}
              duration={FILL}
              zeros
            />{' '}
            pull requests
          </Key>{' '}
          came out of your chats.
        </>
      }
      line={
        merged === total ? (
          <>All of them are merged.</>
        ) : (
          <>
            <b>{format.count(merged, locale)}</b> of them {merged === 1 ? 'is' : 'are'} merged.
          </>
        )
      }
    >
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          gap: between,
        }}
      >
        {rows.map(({ name, states }, row) => (
          <div
            key={name}
            style={{
              display: 'flex',
              flexDirection: vp.portrait ? 'column' : 'row',
              alignItems: vp.portrait ? 'stretch' : 'center',
              gap: vp.portrait ? 6 : 20,
            }}
          >
            <div
              style={{
                flex: 'none',
                display: 'flex',
                justifyContent: 'space-between',
                gap: 12,
                width: vp.portrait ? undefined : nameColumn(vp),
              }}
            >
              <Label vp={vp} strong style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {name.split('/').at(-1)}
              </Label>
              <Label vp={vp}>{format.count(states.length, locale)}</Label>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap, minWidth: 0 }}>
              {states.map((state, index) => (
                <span
                  key={index}
                  className="hz-lit"
                  style={{
                    boxSizing: 'border-box',
                    width: size,
                    height: size,
                    borderRadius: Math.max(2, size * 0.18),
                    ...(state === 'merged'
                      ? { background: 'var(--hg-accent)' }
                      : state === 'closed'
                        ? { background: 'color-mix(in srgb,var(--hg-ink) 22%,transparent)' }
                        : { border: '2px solid var(--hg-accent)' }),
                    ...d(SWEEP_DELAY + Math.round(((startOf[row]! + index) / total) * FILL)),
                  }}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
      <div style={{ flex: 'none', paddingTop: 12 }}>
        <Label vp={vp} style={{ whiteSpace: 'normal' }}>
          {merged === total
            ? 'Each block is one pull request.'
            : 'Filled is merged, outlined is open, grey was closed.'}
        </Label>
      </div>
    </Slide>
  )
}

const TOOL_NAMES: Readonly<Record<string, string>> = {
  execute: 'Commands run',
  read: 'Files read',
  edit: 'Edits made',
  search: 'Searches',
  fetch: 'Web lookups',
  other: 'Everything else',
}

export function ToolsSlide({
  tools,
  vp,
}: {
  readonly tools: NonNullable<WrappedExtras['tools']>
  readonly vp: Vp
}) {
  const locale = useLocale()
  const largest = Math.max(...tools.kinds.map(({ calls }) => calls))
  const size = vp.portrait ? 15 : clamp(16, vp.w * 0.0155, 24)
  const count = (calls: number) => (
    <Count to={calls} ms={300} dur={1500} fmt={(n) => format.count(Math.round(n), locale)} />
  )
  return (
    <Slide
      vp={vp}
      title={
        <>
          Your agents used tools{' '}
          <Key>
            <span style={{ fontVariantNumeric: 'tabular-nums' }}>{count(tools.total)}</span> times
          </Key>
          .
        </>
      }
    >
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: vp.portrait ? 12 : clamp(8, vp.h * 0.016, 18),
        }}
      >
        {tools.kinds.map(({ kind, calls }, index) => (
          <div
            key={kind}
            style={{
              flex: 1,
              minHeight: 0,
              maxHeight: 110,
              display: 'flex',
              flexDirection: vp.portrait ? 'column' : 'row',
              alignItems: vp.portrait ? 'stretch' : 'center',
              gap: vp.portrait ? 5 : 20,
            }}
          >
            <div
              style={{
                flex: 'none',
                display: 'flex',
                justifyContent: 'space-between',
                gap: 12,
                width: vp.portrait ? undefined : clamp(230, vp.w * 0.24, 380),
              }}
            >
              <Label vp={vp} strong style={{ fontSize: size }}>
                {TOOL_NAMES[kind] ?? kind}
              </Label>
              <Label vp={vp} style={{ fontSize: size, fontVariantNumeric: 'tabular-nums' }}>
                {count(calls)}
              </Label>
            </div>
            <div style={{ flex: 1, minHeight: 0, alignSelf: 'stretch' }}>
              <div
                className="wr-run"
                style={{
                  height: '100%',
                  width: `max(6px, ${(calls / largest) * 100}%)`,
                  borderRadius: 8,
                  background: index === 0 ? 'var(--hg-accent)' : 'var(--hg-ink)',
                  ...d(260 + index * 90),
                }}
              />
            </div>
          </div>
        ))}
      </div>
    </Slide>
  )
}
