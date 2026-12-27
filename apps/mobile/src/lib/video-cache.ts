import { Directory, File, Paths } from 'expo-file-system'

/*
 * Disk-backed cache for video poster frames and compact container metadata
 * (`width`, `height`, `durationSeconds`), keyed by `(environmentId, artifactId)`.
 *
 * Keeping posters (~15–40 KB JPEG) on disk lets a scrolling chat render video
 * cards at their exact aspect ratio with a crisp preview frame at 0 ms and
 * zero tunnel requests on subsequent visits — without ever creating a native
 * ExoPlayer/AVPlayer until the user taps Play.
 *
 * Posters are downloaded natively via `File.downloadFileAsync` (never base64
 * through JS) with strict bounded concurrency, and automatically pause while a
 * video is actively playing so poster fetches never compete for tunnel bandwidth.
 */

/** Total disk budget for cached video posters across all environments. */
export const VIDEO_POSTER_CACHE_BUDGET_BYTES = 40 * 1024 * 1024
/** At most this many poster downloads run at once. */
export const MAX_CONCURRENT_POSTERS = 2
const TRIM_DEBOUNCE_MS = 5_000

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/

export type CachedVideoMeta = {
  width?: number
  height?: number
  durationSeconds?: number
}

const root = () => new Directory(Paths.cache, 'video-posters')
const folderOf = (environmentId: string) => new Directory(root(), environmentId)

function posterFileOf(environmentId: string, artifactId: string): File | undefined {
  if (!SAFE_ID.test(environmentId) || !SAFE_ID.test(artifactId)) return undefined
  return new File(folderOf(environmentId), `${artifactId}.jpg`)
}

function metaFileOf(environmentId: string, artifactId: string): File | undefined {
  if (!SAFE_ID.test(environmentId) || !SAFE_ID.test(artifactId)) return undefined
  return new File(folderOf(environmentId), `${artifactId}.json`)
}

const cacheKey = (environmentId: string, artifactId: string) => `${environmentId}:${artifactId}`

// In-memory lookup maps avoid repeated synchronous stat/read calls during FlatList scroll.
const posterUriMem = new Map<string, string | null>()
const metaMem = new Map<string, CachedVideoMeta | null>()
const inFlight = new Map<string, Promise<string | undefined>>()
/** Active `.part` filenames (`<envId>/<artifactId>.jpg.part`) protected from cache trimming. */
const inFlightParts = new Set<string>()

let trimTimer: ReturnType<typeof setTimeout> | undefined
let activeDownloads = 0
let heldByVideoCount = 0
const waitingDownloads: Array<() => void> = []

function scheduleTrim() {
  if (trimTimer !== undefined) return
  trimTimer = setTimeout(() => {
    trimTimer = undefined
    trimKeptVideoPosters()
  }, TRIM_DEBOUNCE_MS)
}

/**
 * Reserve a download slot synchronously at handoff so waking queued downloads
 * can never exceed `MAX_CONCURRENT_POSTERS` or start while playback holds the link.
 */
function acquireDownloadSlot(): Promise<void> {
  if (heldByVideoCount === 0 && activeDownloads < MAX_CONCURRENT_POSTERS) {
    activeDownloads += 1
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => waitingDownloads.push(resolve))
}

function drainPosterQueue() {
  while (
    heldByVideoCount === 0 &&
    activeDownloads < MAX_CONCURRENT_POSTERS &&
    waitingDownloads.length > 0
  ) {
    activeDownloads += 1
    const next = waitingDownloads.shift()!
    next()
  }
}

function releaseDownloadSlot() {
  activeDownloads = Math.max(0, activeDownloads - 1)
  drainPosterQueue()
}

/**
 * Pause queued poster downloads while a video is actively playing so the
 * tunnel link belongs exclusively to the video stream. Returns a release hook.
 */
export function holdVideoPosterDownloads(): () => void {
  heldByVideoCount += 1
  let released = false
  return () => {
    if (released) return
    released = true
    heldByVideoCount = Math.max(0, heldByVideoCount - 1)
    drainPosterQueue()
  }
}

/** The kept poster's `file://` URI, or undefined when not cached yet. Synchronous. */
export function keptVideoPosterUri(environmentId: string, artifactId: string): string | undefined {
  const key = cacheKey(environmentId, artifactId)
  const mem = posterUriMem.get(key)
  if (mem !== undefined) return mem ?? undefined
  try {
    const file = posterFileOf(environmentId, artifactId)
    if (file?.exists && file.size > 0) {
      posterUriMem.set(key, file.uri)
      return file.uri
    }
    posterUriMem.set(key, null)
    return undefined
  } catch {
    return undefined
  }
}

/** Cached container metadata (`width`, `height`, `durationSeconds`), if previously stored. */
export function keptVideoMeta(
  environmentId: string,
  artifactId: string,
): CachedVideoMeta | undefined {
  const key = cacheKey(environmentId, artifactId)
  const mem = metaMem.get(key)
  if (mem !== undefined) return mem ?? undefined
  try {
    const file = metaFileOf(environmentId, artifactId)
    if (!file?.exists || file.size === 0) {
      metaMem.set(key, null)
      return undefined
    }
    const raw = JSON.parse(file.textSync()) as CachedVideoMeta
    const parsed: CachedVideoMeta = {
      ...(typeof raw.width === 'number' && raw.width > 0 ? { width: raw.width } : {}),
      ...(typeof raw.height === 'number' && raw.height > 0 ? { height: raw.height } : {}),
      ...(typeof raw.durationSeconds === 'number' && raw.durationSeconds > 0
        ? { durationSeconds: raw.durationSeconds }
        : {}),
    }
    metaMem.set(key, parsed)
    return parsed
  } catch {
    metaMem.set(key, null)
    return undefined
  }
}

/** Persist container metadata beside the poster so future opens size cards at 0 ms. */
export function keepVideoMeta(
  environmentId: string,
  artifactId: string,
  meta: CachedVideoMeta,
): void {
  const hasAny =
    (meta.width !== undefined && meta.width > 0) ||
    (meta.height !== undefined && meta.height > 0) ||
    (meta.durationSeconds !== undefined && meta.durationSeconds > 0)
  if (!hasAny) return
  const key = cacheKey(environmentId, artifactId)
  const prev = metaMem.get(key)
  const merged: CachedVideoMeta = { ...prev, ...meta }
  if (
    prev &&
    prev.width === merged.width &&
    prev.height === merged.height &&
    prev.durationSeconds === merged.durationSeconds
  ) {
    return
  }
  metaMem.set(key, merged)
  try {
    const file = metaFileOf(environmentId, artifactId)
    if (!file) return
    folderOf(environmentId).create({ intermediates: true, idempotent: true })
    file.write(JSON.stringify(merged))
  } catch {
    // Metadata sidecar failure is non-fatal; in-memory copy still serves this session.
  }
}

/**
 * Download a video's JPEG poster directly to disk (native HTTP, atomic rename),
 * deduplicated across concurrent mounts and paused while a video plays.
 */
export function keepVideoPoster(
  environmentId: string,
  artifactId: string,
  posterUrl: string,
): Promise<string | undefined> {
  const existing = keptVideoPosterUri(environmentId, artifactId)
  if (existing) return Promise.resolve(existing)
  const key = cacheKey(environmentId, artifactId)
  const pending = inFlight.get(key)
  if (pending) return pending

  const work = (async (): Promise<string | undefined> => {
    await acquireDownloadSlot()
    const partName = `${artifactId}.jpg.part`
    const partKey = `${environmentId}/${partName}`
    inFlightParts.add(partKey)
    try {
      const already = keptVideoPosterUri(environmentId, artifactId)
      if (already) return already
      const file = posterFileOf(environmentId, artifactId)
      if (!file) return undefined
      const folder = folderOf(environmentId)
      folder.create({ intermediates: true, idempotent: true })
      const partial = new File(folder, partName)
      try {
        if (partial.exists) partial.delete()
      } catch {
        // Ignore stale partial cleanup failure.
      }
      await File.downloadFileAsync(posterUrl, partial, { idempotent: true })
      if (!partial.exists || partial.size === 0) {
        try {
          if (partial.exists) partial.delete()
        } catch {
          // Ignore cleanup failure.
        }
        return undefined
      }
      if (file.exists) file.delete()
      partial.move(file)
      posterUriMem.set(key, file.uri)
      scheduleTrim()
      return file.uri
    } catch {
      return undefined
    } finally {
      inFlightParts.delete(partKey)
      releaseDownloadSlot()
    }
  })().finally(() => {
    inFlight.delete(key)
  })

  inFlight.set(key, work)
  return work
}

/**
 * Drop the oldest cached video posters until total disk usage fits `budget`.
 * Skips any `.part` file currently being downloaded and evicts deleted entries
 * from the in-memory lookup maps so remounted cards never read a deleted URI.
 */
export function trimKeptVideoPosters(budget: number = VIDEO_POSTER_CACHE_BUDGET_BYTES) {
  try {
    const top = root()
    if (!top.exists) return
    const files: Array<{
      envId: string
      name: string
      file: File
      size: number
      at: number
    }> = []
    for (const folder of top.list()) {
      if (!(folder instanceof Directory)) continue
      const envId = folder.name
      for (const entry of folder.list()) {
        if (!(entry instanceof File)) continue
        if (inFlightParts.has(`${envId}/${entry.name}`)) continue
        const at = entry.name.endsWith('.part') ? 0 : (entry.lastModified ?? 0)
        files.push({ envId, name: entry.name, file: entry, size: entry.size, at })
      }
    }
    let total = files.reduce((sum, { size }) => sum + size, 0)
    files.sort((a, b) => a.at - b.at)
    for (const { envId, name, file, size, at } of files) {
      if (total <= budget && at !== 0) break
      file.delete()
      total -= size
      if (name.endsWith('.jpg')) {
        posterUriMem.delete(cacheKey(envId, name.slice(0, -4)))
      } else if (name.endsWith('.json')) {
        metaMem.delete(cacheKey(envId, name.slice(0, -5)))
      }
    }
  } catch {
    // Non-fatal: will retry on the next trim.
  }
}

/** Clear all cached video posters and metadata for a forgotten environment. */
export function forgetEnvironmentVideoPosters(environmentId: string) {
  if (!SAFE_ID.test(environmentId)) return
  const prefix = `${environmentId}:`
  for (const key of [...posterUriMem.keys()]) {
    if (key.startsWith(prefix)) posterUriMem.delete(key)
  }
  for (const key of [...metaMem.keys()]) {
    if (key.startsWith(prefix)) metaMem.delete(key)
  }
  try {
    const folder = folderOf(environmentId)
    if (folder.exists) folder.delete()
  } catch {
    // Left for OS cache clearing.
  }
}
