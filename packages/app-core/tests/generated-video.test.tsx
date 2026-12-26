// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  EnvironmentClientError,
  createMockEnvironmentClient,
  type EnvironmentClient,
} from '@openmanager/environment-client'
import { EnvironmentClientProvider } from '../src/providers/environment-client'
import { GeneratedVideoPart } from '../src/components/parts/GeneratedVideoPart'

let container: HTMLDivElement
let root: Root
let artifactId = 0

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  URL.createObjectURL = vi.fn(() => 'blob:whole')
  URL.revokeObjectURL = vi.fn()
  HTMLMediaElement.prototype.load = vi.fn()
  HTMLMediaElement.prototype.pause = vi.fn()
  artifactId += 1
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
})

const settle = () => act(async () => void (await Promise.resolve()))

/** A fresh artifact per test: grants are kept per artifact across mounts. */
const part = (sizeBytes = 1024) => ({
  id: 'a1:artifact',
  artifact: { sessionId: 'session-1', artifactId: `video-${artifactId}` },
  name: 'flow.mp4',
  sizeBytes,
})

function render(client: EnvironmentClient, props = part()) {
  act(() =>
    root.render(
      <EnvironmentClientProvider client={client}>
        <GeneratedVideoPart part={props} />
      </EnvironmentClientProvider>,
    ),
  )
}

const video = () => container.querySelector('video')

describe('a shared video', () => {
  it('plays from a stream grant, never reading the bytes whole', async () => {
    const fetchArtifact = vi.fn()
    const client: EnvironmentClient = {
      ...createMockEnvironmentClient(),
      fetchArtifact,
      artifactStreamUrl: vi.fn(async () => ({
        url: 'http://env/media/g1',
        expiresAt: Date.now() + 3_600_000,
      })),
    }
    render(client)
    await settle()
    expect(video()?.getAttribute('src')).toBe('http://env/media/g1')
    expect(container.textContent).toContain('flow.mp4')
    expect(fetchArtifact).not.toHaveBeenCalled()
  })

  it('asks again after a failure that may pass, rather than reading it whole', async () => {
    vi.useFakeTimers()
    const fetchArtifact = vi.fn()
    let calls = 0
    const client: EnvironmentClient = {
      ...createMockEnvironmentClient(),
      fetchArtifact,
      artifactStreamUrl: vi.fn(async () => {
        calls += 1
        if (calls === 1) throw new EnvironmentClientError('unavailable', 'Not connected.')
        return { url: 'http://env/media/g2', expiresAt: Date.now() + 3_600_000 }
      }),
    }
    render(client)
    await settle()
    expect(video()).toBeNull()
    expect(container.textContent).not.toContain('unavailable')
    await act(async () => void vi.advanceTimersByTime(1_000))
    await settle()
    expect(video()?.getAttribute('src')).toBe('http://env/media/g2')
    expect(fetchArtifact).not.toHaveBeenCalled()
  })

  it('says it is unavailable when the environment no longer has it', async () => {
    const client: EnvironmentClient = {
      ...createMockEnvironmentClient(),
      artifactStreamUrl: vi.fn(async () => {
        throw new EnvironmentClientError('not_found', 'Artifact not found.')
      }),
    }
    render(client)
    await settle()
    expect(container.textContent).toContain('flow.mp4 is unavailable')
  })

  it('gives up after one renewal that fails the same way, instead of looping', async () => {
    let minted = 0
    const client: EnvironmentClient = {
      ...createMockEnvironmentClient(),
      artifactStreamUrl: vi.fn(async () => {
        minted += 1
        return { url: `http://env/media/g${minted}`, expiresAt: Date.now() + 3_600_000 }
      }),
    }
    render(client)
    await settle()
    act(() => void video()!.dispatchEvent(new Event('error')))
    await settle()
    expect(video()?.getAttribute('src')).toBe('http://env/media/g2')
    act(() => void video()!.dispatchEvent(new Event('error')))
    await settle()
    expect(container.textContent).toContain('cannot be played in this browser')
    expect(minted).toBe(2)
  })

  it('reads a short one whole on a client that cannot stream, and not a long one', async () => {
    const fetchArtifact = vi.fn(async () => new Blob(['bytes']))
    const client: EnvironmentClient = {
      ...createMockEnvironmentClient(),
      fetchArtifact,
      artifactStreamUrl: undefined,
    }
    render(client)
    await settle()
    await settle()
    expect(video()?.getAttribute('src')).toBe('blob:whole')

    artifactId += 1
    render(client, part(500 * 1024 * 1024))
    await settle()
    expect(fetchArtifact).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('is unavailable')
  })

  it('mounts again at the size it loaded at, so the transcript does not shift', async () => {
    const client: EnvironmentClient = {
      ...createMockEnvironmentClient(),
      artifactStreamUrl: vi.fn(async () => ({
        url: 'http://env/media/g1',
        expiresAt: Date.now() + 3_600_000,
      })),
    }
    const box = () => container.querySelector('figure')!
    render(client)
    await settle()
    // Not read yet: a 16:9 box as tall as the cap, before any byte arrives.
    expect(box().style.width).toBe('782px')
    expect((box().firstElementChild as HTMLElement).style.aspectRatio).toBe('16 / 9')

    const loaded = video()!
    Object.defineProperty(loaded, 'videoWidth', { value: 1440 })
    Object.defineProperty(loaded, 'videoHeight', { value: 900 })
    act(() => void loaded.dispatchEvent(new Event('loadedmetadata')))
    expect(box().style.width).toBe('704px')
    expect((box().firstElementChild as HTMLElement).style.aspectRatio).toBe('1440 / 900')

    // Scrolled out of the virtualized list and back: a new player, its shape known.
    act(() => root.render(<div />))
    render(client)
    expect(box().style.width).toBe('704px')
    expect((box().firstElementChild as HTMLElement).style.aspectRatio).toBe('1440 / 900')
  })

  it('does not blow a small video up past its own size', async () => {
    const client: EnvironmentClient = {
      ...createMockEnvironmentClient(),
      artifactStreamUrl: vi.fn(async () => ({
        url: 'http://env/media/g1',
        expiresAt: Date.now() + 3_600_000,
      })),
    }
    render(client)
    await settle()
    const loaded = video()!
    Object.defineProperty(loaded, 'videoWidth', { value: 320 })
    Object.defineProperty(loaded, 'videoHeight', { value: 240 })
    act(() => void loaded.dispatchEvent(new Event('loadedmetadata')))
    expect(container.querySelector('figure')!.style.width).toBe('320px')
  })

  it('reuses the exact pooled video element across scroll unmount and remount', async () => {
    const client: EnvironmentClient = {
      ...createMockEnvironmentClient(),
      artifactStreamUrl: vi.fn(async () => ({
        url: 'http://env/media/g-pool',
        expiresAt: Date.now() + 3_600_000,
      })),
    }
    const props = part()
    render(client, props)
    await settle()
    const first = video()!
    expect(first.getAttribute('src')).toBe('http://env/media/g-pool')

    // Simulate virtualizer scrolling the row out of view, then back in.
    act(() => root.render(<div />))
    expect(video()).toBeNull()
    render(client, props)
    await settle()
    const second = video()!
    expect(second).toBe(first)
    expect(client.artifactStreamUrl).toHaveBeenCalledTimes(1)
  })

  it('uses server poster with preload="none" and sizes the card before metadata loads', async () => {
    const client: EnvironmentClient = {
      ...createMockEnvironmentClient(),
      artifactStreamUrl: vi.fn(async () => ({
        url: 'http://env/media/g-poster',
        posterUrl: 'http://env/media/g-poster/poster',
        width: 1080,
        height: 1920,
        durationSeconds: 12.5,
        expiresAt: Date.now() + 3_600_000,
      })),
    }
    render(client)
    await settle()
    const el = video()!
    expect(el.getAttribute('poster')).toBe('http://env/media/g-poster/poster')
    expect(el.preload).toBe('none')
    const box = container.querySelector('figure')!
    expect((box.firstElementChild as HTMLElement).style.aspectRatio).toBe('1080 / 1920')
    expect(box.style.width).toBe('248px')
  })

  it('keeps simultaneously mounted videos intact, pauses other playing videos, and evicts oldest detached', async () => {
    const client: EnvironmentClient = {
      ...createMockEnvironmentClient(),
      artifactStreamUrl: vi.fn(async ({ artifactId: id }) => ({
        url: `http://env/media/${id}`,
        expiresAt: Date.now() + 3_600_000,
      })),
    }
    const items = Array.from({ length: 5 }, (_, index) => ({
      id: `v-${index}`,
      artifact: { sessionId: 'session-1', artifactId: `pool-evict-${artifactId}-${index}` },
      name: `clip-${index}.mp4`,
      sizeBytes: 1024,
    }))

    // Mounting all 5 simultaneously must NOT evict or blank the 1st live `<video>`.
    act(() =>
      root.render(
        <EnvironmentClientProvider client={client}>
          <div>
            {items.map((item) => (
              <GeneratedVideoPart key={item.id} part={item} />
            ))}
          </div>
        </EnvironmentClientProvider>,
      ),
    )
    await settle()
    const mounted = [...container.querySelectorAll('video')]
    expect(mounted).toHaveLength(5)
    expect(mounted[0]!.getAttribute('src')).toBe(`http://env/media/${items[0]!.artifact.artifactId}`)

    // Playing video 1 pauses video 0.
    Object.defineProperty(mounted[0]!, 'paused', { value: false, configurable: true })
    const pauseSpy = vi.spyOn(mounted[0]!, 'pause')
    act(() => void mounted[1]!.dispatchEvent(new Event('play')))
    expect(pauseSpy).toHaveBeenCalledTimes(1)

    // Unmounting all 5 parks them as detached; pool cap (4) evicts the oldest detached one.
    act(() => root.render(<div />))
    expect(mounted[0]!.getAttribute('src')).toBeNull()
    expect(mounted[4]!.getAttribute('src')).toBe(`http://env/media/${items[4]!.artifact.artifactId}`)
  })

  it('switches preload from none to metadata on grant renewal so retry loads cleanly', async () => {
    let minted = 0
    const client: EnvironmentClient = {
      ...createMockEnvironmentClient(),
      artifactStreamUrl: vi.fn(async () => {
        minted += 1
        return {
          url: `http://env/media/retry-${minted}`,
          posterUrl: `http://env/media/retry-${minted}/poster`,
          expiresAt: Date.now() + 3_600_000,
        }
      }),
    }
    render(client)
    await settle()
    expect(video()?.preload).toBe('none')
    act(() => void video()!.dispatchEvent(new Event('error')))
    await settle()
    expect(video()?.getAttribute('src')).toBe('http://env/media/retry-2')
    expect(video()?.preload).toBe('metadata')
  })
})
