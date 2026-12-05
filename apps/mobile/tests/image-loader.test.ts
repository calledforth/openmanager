import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactSource, UIMessage } from '@openmanager/app-core/logic'

vi.mock('../src/lib/image-cache', () => ({
  keepImage: (_environmentId: string, artifactId: string) => `file:///kept/${artifactId}`,
  keptImageUri: () => undefined,
}))
vi.mock('../src/lib/dataUri', () => ({
  readAsDataUri: async () => 'data:image/png;base64,AA==',
}))

const { loadImage, prefetchImages, resetImageLoader, shownImage } =
  await import('../src/lib/image-loader')
const { transcriptImages } = await import('../src/session/prefetch-images')

const art = (artifactId: string): ArtifactSource => ({ sessionId: 's1', artifactId })

/** A fetch whose reads the test settles one by one, in the order asked. */
function gatedFetch() {
  const asked: string[] = []
  const gates = new Map<string, { resolve: () => void; reject: () => void }>()
  const fetchArtifact = vi.fn(
    (input: ArtifactSource) =>
      new Promise<Blob>((resolve, reject) => {
        asked.push(input.artifactId)
        gates.set(input.artifactId, {
          resolve: () => resolve(new Blob(['x'], { type: 'image/png' })),
          reject: () => reject(new Error('unreachable')),
        })
      }),
  )
  return { asked, fetchArtifact, gates }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => resetImageLoader())

describe('image loader', () => {
  it('reads one image once however many ask, and shows it from then on', async () => {
    const { fetchArtifact, gates } = gatedFetch()
    const first = loadImage(fetchArtifact, 'env', art('a'), 'soon')
    const second = loadImage(fetchArtifact, 'env', art('a'), 'now')
    await settle()
    gates.get('a')!.resolve()
    await expect(first).resolves.toBe('file:///kept/a')
    await expect(second).resolves.toBe('file:///kept/a')
    expect(fetchArtifact).toHaveBeenCalledTimes(1)
    expect(shownImage('env', art('a'))).toBe('file:///kept/a')
  })

  it('reads four at a time, and an image on screen goes ahead of reads ahead', async () => {
    const { asked, fetchArtifact, gates } = gatedFetch()
    prefetchImages(fetchArtifact, 'env', ['a', 'b', 'c', 'd', 'e', 'f'].map(art))
    await settle()
    expect(asked).toEqual(['a', 'b', 'c', 'd'])
    void loadImage(fetchArtifact, 'env', art('f'), 'now')
    gates.get('a')!.resolve()
    await settle()
    await settle()
    expect(asked).toEqual(['a', 'b', 'c', 'd', 'f'])
  })

  it('does not keep a failed read: a tile asks again, a read ahead waits a while', async () => {
    const { fetchArtifact, gates } = gatedFetch()
    const failed = loadImage(fetchArtifact, 'env', art('a'), 'now')
    await settle()
    gates.get('a')!.reject()
    await expect(failed).rejects.toThrow()
    expect(shownImage('env', art('a'))).toBeUndefined()
    prefetchImages(fetchArtifact, 'env', [art('a')])
    expect(fetchArtifact).toHaveBeenCalledTimes(1)
    void loadImage(fetchArtifact, 'env', art('a'), 'now')
    await settle()
    expect(fetchArtifact).toHaveBeenCalledTimes(2)
  })
})

describe('transcript images', () => {
  it('lists stored images newest first and skips ones with their own URL', () => {
    const parts: Record<string, unknown[]> = {
      m1: [
        { type: 'image', id: 'p1', artifact: art('one') },
        { type: 'text', text: 'hi' },
        { type: 'image', id: 'p2', artifact: art('two') },
      ],
      m2: [{ type: 'image', id: 'p3', url: 'https://x/y.png', artifact: art('url') }],
    }
    const streaming: Record<string, unknown[]> = {
      m3: [{ type: 'image', id: 'p4', artifact: art('three') }],
    }
    const stores = {
      messageContentStore: { get: (id: string) => (parts[id] ? { parts: parts[id] } : undefined) },
      streamingStore: {
        get: (id: string) => (streaming[id] ? { parts: streaming[id] } : undefined),
      },
    } as unknown as Parameters<typeof transcriptImages>[0]
    const messages = ['m1', 'm2', 'm3'].map(
      (externalId, sequenceNum) => ({ externalId, sequenceNum, role: 'user' }) as UIMessage,
    )
    expect(transcriptImages(stores, messages).map((image) => image.artifactId)).toEqual([
      'three',
      'two',
      'one',
    ])
  })
})
