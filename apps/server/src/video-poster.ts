import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Logger } from './logger.ts'
import { readMp4Metadata, type Mp4VideoMetadata } from './mp4-metadata.ts'

/*
 * Poster frames and container metadata for shared videos.
 *
 * Over a tunnel, mounting a live video player for every card in a scrolling
 * chat forces every unplayed video to open range streams and pre-buffer
 * megabytes before the user ever taps Play. Instead, the server extracts one
 * compact JPEG poster frame (~15–40 KB) via ffmpeg when available, and reads
 * upright width, height, and duration straight from the MP4/MOV `moov` box in
 * pure JS (<1 ms). Posters are cached under `uploads/previews/<id>.poster.jpg`
 * beside image previews (keeping the `uploads/` directory layout unchanged)
 * and cleaned up with their artifacts; hosts without ffmpeg still return
 * container metadata and cleanly skip posters.
 */

/** Longest edge of a generated poster JPEG, large enough for a sharp mobile/web card. */
export const POSTER_MAX_DIMENSION = 720
/** Hard cap on a single ffmpeg poster extraction so a corrupt file never wedges a slot. */
const POSTER_TIMEOUT_MS = 10_000
/** At most this many ffmpeg extractions run at once. */
const MAX_CONCURRENT_POSTERS = 2
/** Maximum cached container metadata entries held in memory. */
const METADATA_CACHE_LIMIT = 512
/** File suffix under `uploads/previews/` so posters never collide with image previews. */
const POSTER_SUFFIX = '.poster.jpg'

export type VideoPosterFile = { path: string; sizeBytes: number; mimeType: 'image/jpeg' }

export type VideoSourceInput = { path: string; mimeType: string }

const SAFE_ARTIFACT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function probeFfmpeg(binary: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(binary, ['-version'], {
        stdio: ['ignore', 'ignore', 'ignore'],
        windowsHide: true,
      })
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        resolve(false)
      }, 3_000)
      timer.unref()
      child.once('error', () => {
        clearTimeout(timer)
        resolve(false)
      })
      child.once('close', (code) => {
        clearTimeout(timer)
        resolve(code === 0)
      })
    } catch {
      resolve(false)
    }
  })
}

function runFfmpegPoster(
  binary: string,
  sourcePath: string,
  outputPath: string,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      // Scale down to POSTER_MAX_DIMENSION while keeping aspect ratio, and let
      // ffmpeg apply container rotation metadata automatically.
      const scaleFilter = `scale='min(${POSTER_MAX_DIMENSION},iw)':'min(${POSTER_MAX_DIMENSION},ih)':force_original_aspect_ratio=decrease`
      const child = spawn(
        binary,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-i',
          sourcePath,
          '-frames:v',
          '1',
          '-vf',
          scaleFilter,
          '-q:v',
          '5',
          '-f',
          'image2',
          '-vcodec',
          'mjpeg',
          outputPath,
        ],
        {
          stdio: ['ignore', 'ignore', 'ignore'],
          windowsHide: true,
        },
      )
      let settled = false
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(ok)
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish(false)
      }, timeoutMs)
      timer.unref()
      child.once('error', () => finish(false))
      child.once('close', (code) => finish(code === 0))
    } catch {
      resolve(false)
    }
  })
}

/** Disk-backed poster frames and cached container metadata for shared videos. */
export function createVideoPosters(options: {
  directory: string
  log?: Logger
  ffmpegBinary?: string
  timeoutMs?: number
}) {
  const posterDir = join(options.directory, 'previews')
  const ffmpegBinary = options.ffmpegBinary ?? 'ffmpeg'
  const timeoutMs = options.timeoutMs ?? POSTER_TIMEOUT_MS
  mkdirSync(posterDir, { recursive: true })

  let ffmpegCheck: Promise<boolean> | undefined
  const hasFfmpeg = () => {
    ffmpegCheck ??= probeFfmpeg(ffmpegBinary)
    return ffmpegCheck
  }

  /** Cached container metadata (or null when a file has none readable). */
  const metaCache = new Map<string, Mp4VideoMetadata | null>()
  const rememberMeta = (artifactId: string, meta: Mp4VideoMetadata | null) => {
    metaCache.delete(artifactId)
    metaCache.set(artifactId, meta)
    if (metaCache.size > METADATA_CACHE_LIMIT) {
      metaCache.delete(metaCache.keys().next().value!)
    }
  }

  /** Artifacts whose poster generation failed permanently (corrupt or audio-only). */
  const unextractable = new Set<string>()
  const inFlight = new Map<string, Promise<VideoPosterFile | undefined>>()
  /** Track removed artifact IDs so an in-flight extraction never writes an orphan poster. */
  const removedIds = new Set<string>()

  // Race-free concurrency limiter: hand off slots directly without decrementing
  // `running` while waiters exist, so callers can never bypass MAX_CONCURRENT_POSTERS.
  let running = 0
  const queue: Array<() => void> = []
  const acquireSlot = async () => {
    if (running < MAX_CONCURRENT_POSTERS) {
      running += 1
      return
    }
    await new Promise<void>((resolve) => queue.push(resolve))
  }
  const releaseSlot = () => {
    const next = queue.shift()
    if (next) {
      // Slot transfers directly to the woken waiter (`running` stays unchanged).
      next()
    } else {
      running -= 1
    }
  }
  const withSlot = async <T>(work: () => Promise<T>): Promise<T> => {
    await acquireSlot()
    try {
      return await work()
    } finally {
      releaseSlot()
    }
  }

  const posterPath = (artifactId: string) => {
    if (!SAFE_ARTIFACT_ID.test(artifactId)) throw new Error('Invalid artifact id')
    return join(posterDir, `${artifactId}${POSTER_SUFFIX}`)
  }

  const existing = (artifactId: string): VideoPosterFile | undefined => {
    try {
      const filePath = posterPath(artifactId)
      const stat = statSync(filePath)
      if (stat.isFile() && stat.size > 0) {
        return { path: filePath, sizeBytes: stat.size, mimeType: 'image/jpeg' }
      }
    } catch {
      // Not generated yet.
    }
    return undefined
  }

  const generate = async (
    artifactId: string,
    source: VideoSourceInput,
  ): Promise<VideoPosterFile | undefined> => {
    if (!source.mimeType.startsWith('video/')) return undefined
    const cached = existing(artifactId)
    if (cached) return cached
    if (unextractable.has(artifactId)) return undefined
    if (!(await hasFfmpeg())) return undefined

    return withSlot(async () => {
      if (removedIds.has(artifactId)) return undefined
      const again = existing(artifactId)
      if (again) return again
      const finalPath = posterPath(artifactId)
      const partialPath = `${finalPath}.part`
      rmSync(partialPath, { force: true })
      const ok = await runFfmpegPoster(ffmpegBinary, source.path, partialPath, timeoutMs)
      if (!ok || removedIds.has(artifactId) || !existsSync(source.path)) {
        rmSync(partialPath, { force: true })
        if (!ok) unextractable.add(artifactId)
        return undefined
      }
      try {
        const stat = statSync(partialPath)
        if (!stat.isFile() || stat.size === 0) {
          rmSync(partialPath, { force: true })
          unextractable.add(artifactId)
          return undefined
        }
        renameSync(partialPath, finalPath)
        return { path: finalPath, sizeBytes: stat.size, mimeType: 'image/jpeg' }
      } catch (error) {
        rmSync(partialPath, { force: true })
        options.log?.('warn', 'video poster could not be saved', {
          artifactId,
          reason: error instanceof Error ? error.message : String(error),
        })
        return undefined
      }
    })
  }

  const get = (artifactId: string, source: VideoSourceInput): Promise<VideoPosterFile | undefined> => {
    if (!source.mimeType.startsWith('video/')) return Promise.resolve(undefined)
    removedIds.delete(artifactId)
    const cached = existing(artifactId)
    if (cached) return Promise.resolve(cached)
    if (unextractable.has(artifactId)) return Promise.resolve(undefined)
    const pending = inFlight.get(artifactId)
    if (pending) return pending
    const work = generate(artifactId, source).finally(() => {
      inFlight.delete(artifactId)
    })
    inFlight.set(artifactId, work)
    return work
  }

  const metadata = async (
    artifactId: string,
    source: VideoSourceInput,
  ): Promise<Mp4VideoMetadata | undefined> => {
    if (!source.mimeType.startsWith('video/')) return undefined
    const cached = metaCache.get(artifactId)
    if (cached !== undefined) return cached ?? undefined
    if (source.mimeType !== 'video/mp4' && source.mimeType !== 'video/quicktime') {
      rememberMeta(artifactId, null)
      return undefined
    }
    const parsed = await readMp4Metadata(source.path)
    rememberMeta(artifactId, parsed ?? null)
    return parsed
  }

  return {
    get,
    metadata,
    /** Whether a poster is already on disk or this host can generate one. */
    async available(artifactId: string, mimeType: string): Promise<boolean> {
      if (!mimeType.startsWith('video/')) return false
      if (existing(artifactId)) return true
      if (unextractable.has(artifactId)) return false
      return hasFfmpeg()
    },
    /** Kick off poster + metadata preparation right after a video is shared. */
    warm(artifactId: string, source: VideoSourceInput) {
      if (!source.mimeType.startsWith('video/')) return
      void metadata(artifactId, source).catch(() => undefined)
      void get(artifactId, source).catch(() => undefined)
    },
    /** Drop cached poster & metadata when an artifact is removed. */
    remove(artifactId: string) {
      if (inFlight.has(artifactId)) removedIds.add(artifactId)
      metaCache.delete(artifactId)
      unextractable.delete(artifactId)
      try {
        const finalPath = posterPath(artifactId)
        rmSync(finalPath, { force: true })
        rmSync(`${finalPath}.part`, { force: true })
      } catch {
        // Invalid artifact id has no file.
      }
    },
    /** Remove leftover partial poster files and posters for artifacts that no longer exist. */
    sweep(isLive: (artifactId: string) => boolean) {
      try {
        for (const entry of readdirSync(posterDir, { withFileTypes: true })) {
          if (!entry.isFile()) continue
          if (entry.name.endsWith(`${POSTER_SUFFIX}.part`)) {
            rmSync(join(posterDir, entry.name), { force: true })
            continue
          }
          if (!entry.name.endsWith(POSTER_SUFFIX)) continue
          const id = entry.name.slice(0, -POSTER_SUFFIX.length)
          if (!id || !isLive(id)) {
            rmSync(join(posterDir, entry.name), { force: true })
          }
        }
      } catch {
        // Poster directory sweep failure is non-fatal.
      }
    },
  }
}

export type VideoPosterStore = ReturnType<typeof createVideoPosters>
