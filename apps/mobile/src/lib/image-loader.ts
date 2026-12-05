import type { ArtifactSource } from '@openmanager/app-core/logic'

import { readAsDataUri } from './dataUri'
import { keepImage, keptImageUri } from './image-cache'

/*
 * Every image the transcript reads from the environment comes through here,
 * whoever asks: a tile on screen, the viewer, or the chat reading ahead. A
 * picture is fetched once however many ask for it, at most `MAX_READS` at a
 * time, the ones on screen first. Over the tunnel each read costs about a
 * second, so a chat reads all of its images as soon as it opens (`prefetch`)
 * and scrolling to one finds it already on the phone.
 */

export type FetchArtifact = (
  input: ArtifactSource,
  init?: { signal?: AbortSignal },
) => Promise<Blob>

/** At once, all told. Android's HTTP client takes five per host; one stays free for the rest. */
const MAX_READS = 4
/** A read ahead that failed is not tried again for this long; one on screen always is. */
const RETRY_AFTER_MS = 30_000

/*
 * What the native image view is handed, by artifact: the kept file's URI
 * (`image-cache.ts`), or the data URI when it could not be kept, up to a
 * budget of characters, oldest out first. A failed read is not kept.
 */
const SHOWN_BUDGET = 48 * 1024 * 1024
const shown = new Map<string, string>()
let shownSize = 0

export const artifactKey = (artifact: ArtifactSource) =>
  `${artifact.draftId !== undefined ? `draft:${artifact.draftId}` : `session:${artifact.sessionId}`}:${artifact.artifactId}`

function remember(key: string, uri: string) {
  if (shown.has(key)) return
  shown.set(key, uri)
  shownSize += uri.length
  for (const [oldest, value] of shown) {
    if (shownSize <= SHOWN_BUDGET || shown.size <= 1) break
    shown.delete(oldest)
    shownSize -= value.length
  }
}

/** What can be shown now without asking the environment: read this run, or kept on disk. Synchronous. */
export function shownImage(
  environmentId: string | undefined,
  artifact: ArtifactSource,
): string | undefined {
  const key = artifactKey(artifact)
  const known = shown.get(key)
  if (known !== undefined) return known
  if (!environmentId) return undefined
  const kept = keptImageUri(environmentId, artifact.artifactId)
  if (kept) remember(key, kept)
  return kept
}

type Read = {
  key: string
  run: () => Promise<string>
  resolve: (uri: string) => void
  reject: (error: unknown) => void
}

/** Reads not yet started, the next first. */
const waiting: Read[] = []
/** Every read asked for and not settled, started or waiting. */
const reads = new Map<string, Promise<string>>()
const failedAt = new Map<string, number>()
let running = 0

function pump() {
  while (running < MAX_READS && waiting.length > 0) {
    const read = waiting.shift()!
    running += 1
    read
      .run()
      .then(read.resolve, read.reject)
      .finally(() => {
        running -= 1
        pump()
      })
  }
}

/**
 * The image's URI once it is on the phone. `now` is for an image on screen:
 * it goes ahead of every read that is only ahead of the reader.
 */
export function loadImage(
  fetchArtifact: FetchArtifact | undefined,
  environmentId: string | undefined,
  artifact: ArtifactSource,
  priority: 'now' | 'soon',
): Promise<string> {
  const key = artifactKey(artifact)
  const known = shownImage(environmentId, artifact)
  if (known !== undefined) return Promise.resolve(known)
  const asked = reads.get(key)
  if (asked) {
    if (priority === 'now') {
      // Still waiting behind reads ahead: it moves to the front.
      const at = waiting.findIndex((read) => read.key === key)
      if (at > 0) waiting.unshift(...waiting.splice(at, 1))
    }
    return asked
  }
  if (!fetchArtifact) return Promise.reject(new Error('The environment cannot give images.'))
  const read = new Promise<string>((resolve, reject) => {
    const entry: Read = {
      key,
      resolve,
      reject,
      run: async () => {
        const dataUri = await readAsDataUri(await fetchArtifact(artifact))
        const uri =
          (environmentId && keepImage(environmentId, artifact.artifactId, dataUri)) || dataUri
        remember(key, uri)
        return uri
      },
    }
    if (priority === 'now') waiting.unshift(entry)
    else waiting.push(entry)
  })
  reads.set(key, read)
  read.then(
    () => {
      reads.delete(key)
      failedAt.delete(key)
    },
    () => {
      reads.delete(key)
      failedAt.set(key, Date.now())
    },
  )
  pump()
  return read
}

/**
 * Read these images ahead of the reader, in the order given (newest first
 * reads best: a chat opens at its end). Ones already here are skipped, and
 * so is one that failed lately; failures are the tile's to show.
 */
export function prefetchImages(
  fetchArtifact: FetchArtifact | undefined,
  environmentId: string | undefined,
  artifacts: readonly ArtifactSource[],
) {
  if (!fetchArtifact || !environmentId) return
  const now = Date.now()
  for (const artifact of artifacts) {
    const key = artifactKey(artifact)
    if (reads.has(key)) continue
    const failed = failedAt.get(key)
    if (failed !== undefined && now - failed < RETRY_AFTER_MS) continue
    if (shownImage(environmentId, artifact) !== undefined) continue
    loadImage(fetchArtifact, environmentId, artifact, 'soon').catch(() => undefined)
  }
}

/** For tests: forget every read and everything shown. */
export function resetImageLoader() {
  shown.clear()
  shownSize = 0
  waiting.length = 0
  reads.clear()
  failedAt.clear()
  running = 0
}
