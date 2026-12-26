import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type FakeNode = {
  kind: 'file' | 'dir'
  size: number
  lastModified: number
  content: string
}

const fsStore = new Map<string, FakeNode>()
let activeFetches = 0
let peakFetches = 0
const pendingFetches: Array<{ resolve: () => void; dest: string }> = []

function norm(parts: Array<string | { uri: string }>): string {
  const joined = parts
    .map((p) => (typeof p === 'string' ? p : p.uri.replace(/^file:\/\//, '')))
    .join('/')
    .replace(/\/+/g, '/')
  return joined.startsWith('/') ? joined : `/${joined}`
}

vi.mock('expo-file-system', () => {
  class FakeFile {
    uri: string
    name: string
    constructor(...parts: Array<string | { uri: string }>) {
      const path = norm(parts)
      this.uri = `file://${path}`
      this.name = path.split('/').pop() ?? ''
    }
    get path() {
      return this.uri.replace(/^file:\/\//, '')
    }
    get exists() {
      return fsStore.get(this.path)?.kind === 'file'
    }
    get size() {
      return fsStore.get(this.path)?.size ?? 0
    }
    get lastModified() {
      return fsStore.get(this.path)?.lastModified ?? 0
    }
    write(content: string) {
      fsStore.set(this.path, { kind: 'file', size: content.length, lastModified: Date.now(), content })
    }
    textSync() {
      return fsStore.get(this.path)?.content ?? ''
    }
    delete() {
      fsStore.delete(this.path)
    }
    move(dest: FakeFile) {
      const node = fsStore.get(this.path)
      if (!node) throw new Error('missing source')
      fsStore.delete(this.path)
      fsStore.set(dest.path, node)
    }
    static downloadFileAsync = vi.fn(async (_url: string, dest: FakeFile) => {
      activeFetches += 1
      peakFetches = Math.max(peakFetches, activeFetches)
      // Simulate an in-flight `.part` file on disk while downloading.
      fsStore.set(dest.path, { kind: 'file', size: 100, lastModified: Date.now(), content: 'jpg' })
      await new Promise<void>((resolve) => pendingFetches.push({ resolve, dest: dest.path }))
      activeFetches -= 1
      return dest
    })
  }

  class FakeDirectory {
    uri: string
    name: string
    constructor(...parts: Array<string | { uri: string }>) {
      const path = norm(parts)
      this.uri = `file://${path}`
      this.name = path.split('/').pop() ?? ''
    }
    get path() {
      return this.uri.replace(/^file:\/\//, '')
    }
    get exists() {
      return fsStore.get(this.path)?.kind === 'dir'
    }
    create() {
      const parts = this.path.split('/').filter(Boolean)
      let cur = ''
      for (const part of parts) {
        cur += `/${part}`
        if (!fsStore.has(cur)) {
          fsStore.set(cur, { kind: 'dir', size: 0, lastModified: Date.now(), content: '' })
        }
      }
    }
    list() {
      const prefix = `${this.path}/`
      const seen = new Set<string>()
      const out: Array<FakeDirectory | FakeFile> = []
      for (const [key, node] of fsStore) {
        if (!key.startsWith(prefix)) continue
        const rest = key.slice(prefix.length)
        if (!rest || rest.includes('/')) continue
        if (seen.has(key)) continue
        seen.add(key)
        out.push(node.kind === 'dir' ? new FakeDirectory(key) : new FakeFile(key))
      }
      return out
    }
    delete() {
      const prefix = `${this.path}/`
      for (const key of [...fsStore.keys()]) {
        if (key === this.path || key.startsWith(prefix)) fsStore.delete(key)
      }
    }
  }

  return {
    Directory: FakeDirectory,
    File: FakeFile,
    Paths: { cache: new FakeDirectory('/cache') },
  }
})

import {
  forgetEnvironmentVideoPosters,
  holdVideoPosterDownloads,
  keptVideoPosterUri,
  keepVideoPoster,
  MAX_CONCURRENT_POSTERS,
  trimKeptVideoPosters,
} from '../src/lib/video-cache'

beforeEach(() => {
  fsStore.clear()
  activeFetches = 0
  peakFetches = 0
  pendingFetches.length = 0
  forgetEnvironmentVideoPosters('env-1')
})

afterEach(() => {
  vi.useRealTimers()
})

describe('video-cache', () => {
  it('strictly bounds concurrent poster downloads even when waking many queued waiters', async () => {
    const releaseHold = holdVideoPosterDownloads()
    const jobs = Array.from({ length: 6 }, (_, i) =>
      keepVideoPoster('env-1', `art-${i}`, `https://env/media/p${i}/poster`),
    )
    await Promise.resolve()
    // Held while video plays: zero downloads started.
    expect(activeFetches).toBe(0)

    releaseHold()
    await Promise.resolve()
    expect(activeFetches).toBe(MAX_CONCURRENT_POSTERS)
    expect(peakFetches).toBe(MAX_CONCURRENT_POSTERS)

    // Drain all 6 downloads one by one and confirm peak concurrency never exceeds cap.
    while (pendingFetches.length > 0) {
      const next = pendingFetches.shift()!
      next.resolve()
      await Promise.resolve()
      await Promise.resolve()
    }
    const uris = await Promise.all(jobs)
    expect(uris.every((u) => typeof u === 'string' && u.endsWith('.jpg'))).toBe(true)
    expect(peakFetches).toBe(MAX_CONCURRENT_POSTERS)
  })

  it('protects active .part downloads during trim and invalidates memory cache for deleted posters', async () => {
    const job1 = keepVideoPoster('env-1', 'art-a', 'https://env/media/a/poster')
    await Promise.resolve()
    pendingFetches.shift()!.resolve()
    const uriA = await job1
    expect(uriA).toBeDefined()
    expect(keptVideoPosterUri('env-1', 'art-a')).toBe(uriA)

    // Start a second download that is still in-flight (`.part` file on disk).
    const job2 = keepVideoPoster('env-1', 'art-b', 'https://env/media/b/poster')
    await Promise.resolve()

    // Trim to budget=0: deletes art-a.jpg AND evicts its in-memory URI, but keeps active art-b.jpg.part.
    trimKeptVideoPosters(0)
    expect(keptVideoPosterUri('env-1', 'art-a')).toBeUndefined()
    expect(fsStore.has('/cache/video-posters/env-1/art-b.jpg.part')).toBe(true)

    pendingFetches.shift()!.resolve()
    const uriB = await job2
    expect(uriB).toBe('file:///cache/video-posters/env-1/art-b.jpg')
    expect(keptVideoPosterUri('env-1', 'art-b')).toBe(uriB)
  })
})
