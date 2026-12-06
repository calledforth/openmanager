import type { ArtifactSource } from '@openmanager/app-core/logic'

import { readAsDataUri } from './dataUri'
import { downloadImage, keepImage, keptImageUri, type ImageVariant } from './image-cache'

export type { ImageVariant } from './image-cache'

/*
 * Every image the transcript reads from the environment comes through here,
 * whoever asks: a tile on screen, the viewer, or the chat reading ahead. A
 * picture is fetched once however many ask for it, at most `MAX_READS` at a
 * time, the ones on screen first.
 *
 * Over a tunnel the link, not the phone, is what is slow, so what crosses it
 * is kept small and goes in the right order:
 * - Tiles read the image's preview (`artifact.preview`), scaled to fit the
 *   screen: a tenth of a full-size screenshot's bytes, often less. Only the
 *   viewer reads the original, and shows the preview until it is here.
 * - The phone's HTTP client writes the bytes straight to the kept file, so a
 *   picture never crosses into script as base64 and back.
 * - Reads ahead of the reader use at most `MAX_AHEAD` of the slots, so an
 *   image that comes on screen always has one, and they hold off while a
 *   video plays, which needs the whole link (`holdReadAhead`).
 */

export type FetchArtifact = (
  input: ArtifactSource,
  init?: { signal?: AbortSignal; preview?: boolean },
) => Promise<Blob>

/** How this loader reads from one environment's client. */
export type ImageReader = {
  /** The bytes through script: the fallback where there is no native download. */
  fetchArtifact?: FetchArtifact
  /** Where a native download reads them, and whether that is the preview. */
  request?: (
    input: ArtifactSource,
    options: { preview: boolean },
  ) => { url: string; headers: Record<string, string>; preview: boolean }
}

/** The reader for an environment client, or undefined when it cannot give images. */
export function imageReader(client: {
  fetchArtifact?: FetchArtifact
  artifactRequest?: ImageReader['request']
}): ImageReader | undefined {
  if (!client.fetchArtifact && !client.artifactRequest) return undefined
  return {
    fetchArtifact: client.fetchArtifact
      ? (input, init) => client.fetchArtifact!(input, init)
      : undefined,
    request: client.artifactRequest
      ? (input, options) => client.artifactRequest!(input, options)
      : undefined,
  }
}

/** At once, all told. Android's HTTP client takes five per host; one stays free for the rest. */
const MAX_READS = 4
/** Of those, what reads ahead of the reader may take: the rest wait for images on screen. */
const MAX_AHEAD = 2
/** A read ahead that failed is not tried again for this long; one on screen always is. */
const RETRY_AFTER_MS = 30_000

/*
 * What the native image view is handed, by artifact and variant: the kept
 * file's URI (`image-cache.ts`), or the data URI when it could not be kept,
 * up to a budget of characters, oldest out first. A failed read is not kept.
 */
const SHOWN_BUDGET = 48 * 1024 * 1024
const shown = new Map<string, string>()
let shownSize = 0

export const artifactKey = (artifact: ArtifactSource) =>
  `${artifact.draftId !== undefined ? `draft:${artifact.draftId}` : `session:${artifact.sessionId}`}:${artifact.artifactId}`

const variantKey = (artifact: ArtifactSource, variant: ImageVariant) =>
  variant === 'preview' ? `${artifactKey(artifact)}#preview` : artifactKey(artifact)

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

function shownVariant(
  environmentId: string | undefined,
  artifact: ArtifactSource,
  variant: ImageVariant,
): string | undefined {
  const key = variantKey(artifact, variant)
  const known = shown.get(key)
  if (known !== undefined) return known
  if (!environmentId) return undefined
  const kept = keptImageUri(environmentId, artifact.artifactId, variant)
  if (kept) remember(key, kept)
  return kept
}

/**
 * What can be shown now without asking the environment: read this run, or
 * kept on disk. A preview is answered by the original as well, which is
 * sharper and already here. Synchronous.
 */
export function shownImage(
  environmentId: string | undefined,
  artifact: ArtifactSource,
  variant: ImageVariant = 'original',
): string | undefined {
  const original = shownVariant(environmentId, artifact, 'original')
  if (original !== undefined || variant === 'original') return original
  return shownVariant(environmentId, artifact, 'preview')
}

type Read = {
  key: string
  priority: 'now' | 'soon'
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
let runningAhead = 0
/** What holds reads ahead back, such as a video playing; see `holdReadAhead`. */
const holds = new Set<symbol>()

function pump() {
  for (let at = 0; at < waiting.length && running < MAX_READS; ) {
    const read = waiting[at]!
    const ahead = read.priority === 'soon'
    if (ahead && (runningAhead >= MAX_AHEAD || holds.size > 0)) {
      at += 1
      continue
    }
    waiting.splice(at, 1)
    running += 1
    if (ahead) runningAhead += 1
    read
      .run()
      .then(read.resolve, read.reject)
      .finally(() => {
        running -= 1
        if (ahead) runningAhead -= 1
        pump()
      })
  }
}

/**
 * Hold reads ahead of the reader until the answer is called: images on
 * screen still load. A playing video takes the link this way, so what it
 * needs next is not shared with pictures nobody is looking at yet.
 */
export function holdReadAhead(): () => void {
  const hold = Symbol('hold')
  holds.add(hold)
  return () => {
    if (holds.delete(hold)) pump()
  }
}

async function read(
  reader: ImageReader,
  environmentId: string | undefined,
  artifact: ArtifactSource,
  variant: ImageVariant,
): Promise<string> {
  const preview = variant === 'preview'
  if (environmentId && reader.request) {
    const request = reader.request(artifact, { preview })
    // An environment without previews answers with the original: kept as one.
    const got: ImageVariant = request.preview ? 'preview' : 'original'
    const uri = await downloadImage(
      environmentId,
      artifact.artifactId,
      got,
      request.url,
      request.headers,
    )
    if (uri) {
      remember(variantKey(artifact, got), uri)
      return uri
    }
  }
  if (!reader.fetchArtifact) throw new Error('The environment cannot give images.')
  const dataUri = await readAsDataUri(await reader.fetchArtifact(artifact, { preview }))
  const uri =
    (environmentId && keepImage(environmentId, artifact.artifactId, dataUri, variant)) || dataUri
  remember(variantKey(artifact, variant), uri)
  return uri
}

/**
 * The image's URI once it is on the phone. `now` is for an image on screen:
 * it goes ahead of every read that is only ahead of the reader. A tile asks
 * for the `preview`; the viewer for the `original`.
 */
export function loadImage(
  reader: ImageReader | undefined,
  environmentId: string | undefined,
  artifact: ArtifactSource,
  priority: 'now' | 'soon',
  variant: ImageVariant = 'preview',
): Promise<string> {
  const key = variantKey(artifact, variant)
  const known = shownImage(environmentId, artifact, variant)
  if (known !== undefined) return Promise.resolve(known)
  const asked = reads.get(key)
  if (asked) {
    if (priority === 'now') {
      // Still waiting behind reads ahead: it moves to the front, as one on screen.
      const at = waiting.findIndex((entry) => entry.key === key)
      if (at >= 0) {
        const [entry] = waiting.splice(at, 1)
        entry!.priority = 'now'
        waiting.unshift(entry!)
        pump()
      }
    }
    return asked
  }
  if (!reader) return Promise.reject(new Error('The environment cannot give images.'))
  const pending = new Promise<string>((resolve, reject) => {
    const entry: Read = {
      key,
      priority,
      resolve,
      reject,
      run: () => read(reader, environmentId, artifact, variant),
    }
    if (priority === 'now') waiting.unshift(entry)
    else waiting.push(entry)
  })
  reads.set(key, pending)
  pending.then(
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
  return pending
}

/**
 * Read these images' previews ahead of the reader, in the order given
 * (newest first reads best: a chat opens at its end). Ones already here are
 * skipped, and so is one that failed lately; failures are the tile's to show.
 */
export function prefetchImages(
  reader: ImageReader | undefined,
  environmentId: string | undefined,
  artifacts: readonly ArtifactSource[],
) {
  if (!reader || !environmentId) return
  const now = Date.now()
  for (const artifact of artifacts) {
    const key = variantKey(artifact, 'preview')
    if (reads.has(key)) continue
    const failed = failedAt.get(key)
    if (failed !== undefined && now - failed < RETRY_AFTER_MS) continue
    if (shownImage(environmentId, artifact, 'preview') !== undefined) continue
    loadImage(reader, environmentId, artifact, 'soon', 'preview').catch(() => undefined)
  }
}

/** For tests: forget every read and everything shown. */
export function resetImageLoader() {
  shown.clear()
  shownSize = 0
  waiting.length = 0
  reads.clear()
  failedAt.clear()
  holds.clear()
  running = 0
  runningAhead = 0
}
