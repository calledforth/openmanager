import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactSource, UIMessage } from '@openmanager/app-core/logic'

const downloadImage = vi.fn(
  async (_environmentId: string, artifactId: string, variant: string) =>
    `file:///downloaded/${artifactId}.${variant}`,
)
vi.mock('../src/lib/image-cache', () => ({
  keepImage: (_environmentId: string, artifactId: string) => `file:///kept/${artifactId}`,
  keptImageUri: () => undefined,
  downloadImage: (...args: Parameters<typeof downloadImage>) => downloadImage(...args),
}))
vi.mock('../src/lib/dataUri', () => ({
  readAsDataUri: async () => 'data:image/png;base64,AA==',
}))

const { holdReadAhead, loadImage, prefetchImages, resetImageLoader, shownImage } =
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
  return { asked, fetchArtifact, reader: { fetchArtifact }, gates }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => resetImageLoader())

describe('image loader', () => {
  it('reads one image once however many ask, and shows it from then on', async () => {
    const { fetchArtifact, reader, gates } = gatedFetch()
    const first = loadImage(reader, 'env', art('a'), 'soon')
    const second = loadImage(reader, 'env', art('a'), 'now')
    await settle()
    gates.get('a')!.resolve()
    await expect(first).resolves.toBe('file:///kept/a')
    await expect(second).resolves.toBe('file:///kept/a')
    expect(fetchArtifact).toHaveBeenCalledTimes(1)
    expect(fetchArtifact).toHaveBeenCalledWith(art('a'), { preview: true })
    expect(shownImage('env', art('a'), 'preview')).toBe('file:///kept/a')
  })

  it('reads ahead two at a time, leaving room for images on screen', async () => {
    const { asked, reader, gates } = gatedFetch()
    prefetchImages(reader, 'env', ['a', 'b', 'c', 'd', 'e', 'f'].map(art))
    await settle()
    expect(asked).toEqual(['a', 'b'])
    // On screen: starts at once, in a slot reads ahead may not take.
    void loadImage(reader, 'env', art('x'), 'now')
    // Asked ahead and now on screen: goes too.
    void loadImage(reader, 'env', art('f'), 'now')
    await settle()
    expect(asked).toEqual(['a', 'b', 'x', 'f'])
    gates.get('a')!.resolve()
    await settle()
    await settle()
    expect(asked).toEqual(['a', 'b', 'x', 'f', 'c'])
  })

  it('holds reads ahead while a video plays, not images on screen', async () => {
    const { asked, reader } = gatedFetch()
    const release = holdReadAhead()
    prefetchImages(reader, 'env', ['a', 'b'].map(art))
    void loadImage(reader, 'env', art('x'), 'now')
    await settle()
    expect(asked).toEqual(['x'])
    release()
    await settle()
    expect(asked).toEqual(['x', 'a', 'b'])
  })

  it('downloads natively when the client gives a URL, kept as what it got', async () => {
    const request = vi.fn((_input: ArtifactSource, options: { preview: boolean }) => ({
      url: 'https://env/artifacts/s1/a/preview',
      headers: { authorization: 'Bearer t' },
      preview: options.preview,
    }))
    const uri = await loadImage({ request }, 'env', art('a'), 'now')
    expect(uri).toBe('file:///downloaded/a.preview')
    expect(downloadImage).toHaveBeenCalledWith(
      'env',
      'a',
      'preview',
      'https://env/artifacts/s1/a/preview',
      { authorization: 'Bearer t' },
    )
    // The viewer still reads the original; its preview stands in meanwhile.
    expect(shownImage('env', art('a'), 'original')).toBeUndefined()
    // An environment without previews hands back the original: kept as one.
    const original = await loadImage(
      { request: () => ({ url: 'https://env/artifacts/s1/b', headers: {}, preview: false }) },
      'env',
      art('b'),
      'now',
    )
    expect(original).toBe('file:///downloaded/b.original')
    expect(shownImage('env', art('b'), 'original')).toBe(original)
    expect(shownImage('env', art('b'), 'preview')).toBe(original)
  })

  it('does not keep a failed read: a tile asks again, a read ahead waits a while', async () => {
    const { fetchArtifact, reader, gates } = gatedFetch()
    const failed = loadImage(reader, 'env', art('a'), 'now')
    await settle()
    gates.get('a')!.reject()
    await expect(failed).rejects.toThrow()
    expect(shownImage('env', art('a'), 'preview')).toBeUndefined()
    prefetchImages(reader, 'env', [art('a')])
    expect(fetchArtifact).toHaveBeenCalledTimes(1)
    void loadImage(reader, 'env', art('a'), 'now')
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
