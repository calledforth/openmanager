import { createVideoPlayer, type VideoPlayer, type VideoSource } from 'expo-video'
import { AppState, Platform } from 'react-native'
import { playbackMemory } from '@openmanager/app-core/logic'

/*
 * Bounded LRU pool of native `VideoPlayer` instances (ExoPlayer on Android,
 * AVPlayer on iOS) that outlives `FlatList` row unmounts.
 *
 * Why this exists:
 * `SessionThread`'s `FlatList` unmounts rows when they scroll outside its
 * render window. Using `useVideoPlayer` calls `player.release()` on every
 * unmount, wiping out all buffered video segments, the decoded frame surface,
 * and the hardware codec — so scrolling away and back forced a full re-buffer
 * from byte 0 over the tunnel.
 *
 * Keeping up to `MAX_POOLED_PLAYERS` (3) warm players in an LRU pool preserves
 * 100% of buffered frames and playback state across scrolls (0 tunnel bytes on
 * scroll-back), stays safely below Android's 4–8 hardware MediaCodec limit,
 * enforces single active playback so videos never split tunnel bandwidth,
 * notifies any evicted mounted card so it cleanly reverts to a poster card
 * before releasing its native player, and tracks play intent so a slower
 * earlier clip never hijacks a newer clip the user tapped.
 */

/** Strictly below Android's 4–8 simultaneous hardware MediaCodec limit. */
export const MAX_POOLED_PLAYERS = 3
/**
 * Grace window before pausing a detached player: a turn settling remounts
 * `VideoPart` within a frame and keeps playing without a blip, while scrolling
 * offscreen cleanly pauses 150 ms later.
 */
export const DETACH_PAUSE_DELAY_MS = 150
/** Detached players release after this long idle to bound RAM and decoder usage. */
export const IDLE_RELEASE_MS = 2 * 60_000

/**
 * Android ExoPlayer buffer tuning for high-latency tunnel links:
 * - `minBufferForPlayback: 2.5s` avoids repeated start-stop micro-stalls while
 *   still starting noticeably quicker than a 4s gate.
 * - `preferredForwardBufferDuration: 30s` builds a deep buffer while the ONE
 *   active video plays, riding out transient tunnel jitter.
 */
export const ANDROID_BUFFER_OPTIONS = {
  minBufferForPlayback: 2.5,
  preferredForwardBufferDuration: 30,
} as const

/**
 * iOS AVPlayer buffer tuning. Note: `useCaching: true` is intentionally NOT
 * enabled on iOS because `expo-video`'s `ResourceLoaderDelegate` hardcodes a
 * 5-second `requestTimeoutInterval` that aborts and drops range downloads over
 * slow tunnels. Keeping the live `AVPlayer` warm in this pool preserves its
 * buffered ranges across scrolls without that proxy timeout risk.
 */
export const IOS_BUFFER_OPTIONS = {
  preferredForwardBufferDuration: 15,
  waitsToMinimizeStalling: true,
} as const

/** Keyframe-snapped seek tolerance for snappier scrubbing over slow links. */
export const SEEK_TOLERANCE = {
  toleranceBefore: 0.5,
  toleranceAfter: 0.5,
} as const

/** Build the platform-optimal `expo-video` source for a streaming or file URL. */
export function buildVideoSource(uri: string, os: string = Platform.OS): VideoSource {
  // Android ExoPlayer SimpleCache (1 GB LRU) caches streamed byte ranges to
  // disk with zero duplicate downloads, surviving pool eviction within a grant.
  // iOS omits `useCaching` due to expo-video's 5s ResourceLoaderDelegate timeout.
  if (os === 'android' && uri.startsWith('http')) {
    return { uri, useCaching: true }
  }
  return { uri }
}

/** Configure a newly created native player for smooth tunnel playback. */
export function configureVideoPlayer(player: VideoPlayer, os: string = Platform.OS) {
  player.loop = false
  player.timeUpdateEventInterval = 0.5
  player.bufferOptions = os === 'android' ? ANDROID_BUFFER_OPTIONS : IOS_BUFFER_OPTIONS
  player.seekTolerance = SEEK_TOLERANCE
}

export type PoolArtifactTarget = {
  environmentId?: string
  sessionId: string
  artifactId: string
}

export const videoPoolKey = ({ environmentId, sessionId, artifactId }: PoolArtifactTarget) =>
  `${environmentId ?? 'default'}:${sessionId}:${artifactId}`

export interface PooledVideoEntry {
  readonly key: string
  readonly environmentId: string | undefined
  readonly sessionId: string
  readonly artifactId: string
  readonly player: VideoPlayer
  url: string
  attached: boolean
  hasRenderedFirstFrame: boolean
  lastTime: number
  lastPlaying: boolean
  lastPlayingAt: number
  ended: boolean
  ratio?: number
  onEvict?: () => void
  pauseTimer?: ReturnType<typeof setTimeout>
  idleTimer?: ReturnType<typeof setTimeout>
}

export interface AcquireOptions {
  /** Called if this attached entry must be evicted to stay within `maxPlayers`. */
  onEvict?: () => void
  /** Called if an in-place `replaceAsync` grant renewal rejects. */
  onReplaceError?: () => void
}

export interface VideoPlayerPoolDeps {
  createPlayer?: (source: VideoSource) => VideoPlayer
  configure?: (player: VideoPlayer) => void
  buildSource?: (uri: string) => VideoSource
  maxPlayers?: number
  detachPauseDelayMs?: number
  idleReleaseMs?: number
}

export function createVideoPlayerPool(deps: VideoPlayerPoolDeps = {}) {
  const createPlayer = deps.createPlayer ?? ((source: VideoSource) => createVideoPlayer(source))
  const configure = deps.configure ?? ((player: VideoPlayer) => configureVideoPlayer(player))
  const buildSource = deps.buildSource ?? ((uri: string) => buildVideoSource(uri))
  const maxPlayers = deps.maxPlayers ?? MAX_POOLED_PLAYERS
  const detachPauseDelayMs = deps.detachPauseDelayMs ?? DETACH_PAUSE_DELAY_MS
  const idleReleaseMs = deps.idleReleaseMs ?? IDLE_RELEASE_MS

  const entries = new Map<string, PooledVideoEntry>()
  /** Most recent key the user asked to play; prevents delayed loads from hijacking playback. */
  let latestPlayIntentKey: string | null = null

  const releaseNative = (player: VideoPlayer) => {
    try {
      player.pause()
    } catch {
      // Ignore if already released natively.
    }
    try {
      player.release()
    } catch {
      // Ignore double-release.
    }
  }

  const dispose = (entry: PooledVideoEntry) => {
    clearTimeout(entry.pauseTimer)
    clearTimeout(entry.idleTimer)
    entry.pauseTimer = undefined
    entry.idleTimer = undefined
    const wasAttached = entry.attached
    const notifyEvict = entry.onEvict
    entry.attached = false
    entry.onEvict = undefined

    let time = entry.lastTime
    try {
      const live = entry.player.currentTime
      if (Number.isFinite(live) && live > 0) time = live
    } catch {
      // Fall back to cached lastTime.
    }
    if (time > 0 && !entry.ended) {
      playbackMemory.save(
        { sessionId: entry.sessionId, artifactId: entry.artifactId },
        { time, playing: false },
      )
    }

    if (wasAttached && notifyEvict) {
      // Pause and ask the mounted VideoPart to unmount its VideoView first, then
      // release the SharedObject on the next tick so VideoView never touches a released player.
      try {
        entry.player.pause()
      } catch {
        // Ignore native state errors.
      }
      notifyEvict()
      setTimeout(() => releaseNative(entry.player), 0)
      return
    }
    releaseNative(entry.player)
  }

  const evictIfNeeded = (keepKey: string) => {
    while (entries.size > maxPlayers) {
      let victim: PooledVideoEntry | undefined
      for (const entry of entries.values()) {
        if (entry.key === keepKey) continue
        if (!entry.attached) {
          victim = entry
          break
        }
        victim ??= entry
      }
      if (!victim) break
      entries.delete(victim.key)
      dispose(victim)
    }
  }

  const pool = {
    /** Whether a warm player already exists in the pool for this artifact. */
    has(key: string | undefined): boolean {
      return key !== undefined && entries.has(key)
    },

    /** Inspect a warm entry without altering LRU order. */
    peek(key: string | undefined): PooledVideoEntry | undefined {
      return key !== undefined ? entries.get(key) : undefined
    },

    /** Number of live native players currently held in the pool. */
    get size(): number {
      return entries.size
    },

    /** Record which video the user most recently tapped to play. */
    markPlayIntent(key: string) {
      latestPlayIntentKey = key
    },

    /** Whether `key` is still the video the user most recently asked to play. */
    isLatestPlayIntent(key: string): boolean {
      return latestPlayIntentKey === key
    },

    /**
     * Acquire (or create) a warm `VideoPlayer` for `target` at `url`.
     * Reuses the existing player without resetting buffers when `url` matches;
     * uses `replaceAsync` in place when a grant was renewed.
     */
    acquire(
      target: PoolArtifactTarget,
      url: string,
      options: AcquireOptions = {},
    ): { entry: PooledVideoEntry; reused: boolean; replaced: boolean } {
      const key = videoPoolKey(target)
      const existing = entries.get(key)
      if (existing) {
        clearTimeout(existing.pauseTimer)
        clearTimeout(existing.idleTimer)
        existing.pauseTimer = undefined
        existing.idleTimer = undefined
        existing.attached = true
        existing.onEvict = options.onEvict
        // Touch for LRU ordering.
        entries.delete(key)
        entries.set(key, existing)
        if (existing.url !== url) {
          existing.url = url
          // Reset tracked position so `sourceLoad` always seeks to the saved renewal timestamp.
          existing.lastTime = 0
          existing.hasRenderedFirstFrame = false
          void existing.player.replaceAsync(buildSource(url)).catch(() => {
            options.onReplaceError?.()
          })
          return { entry: existing, reused: true, replaced: true }
        }
        return { entry: existing, reused: true, replaced: false }
      }

      const player = createPlayer(buildSource(url))
      configure(player)
      const entry: PooledVideoEntry = {
        key,
        environmentId: target.environmentId,
        sessionId: target.sessionId,
        artifactId: target.artifactId,
        player,
        url,
        attached: true,
        hasRenderedFirstFrame: false,
        lastTime: 0,
        lastPlaying: false,
        lastPlayingAt: 0,
        ended: false,
        onEvict: options.onEvict,
      }
      entries.set(key, entry)
      evictIfNeeded(key)
      return { entry, reused: false, replaced: false }
    },

    /** Pause all other pooled players so only one video streams & plays at once. */
    pauseOthers(activeKey: string) {
      for (const entry of entries.values()) {
        if (entry.key !== activeKey && (entry.lastPlaying || entry.player.playing)) {
          try {
            entry.player.pause()
          } catch {
            // Ignore native state errors.
          }
          entry.lastPlaying = false
        }
      }
    },

    /** Pause every playing video (e.g. when the app enters the background). */
    pauseAll() {
      for (const entry of entries.values()) {
        if (entry.lastPlaying || entry.player.playing) {
          try {
            entry.player.pause()
          } catch {
            // Ignore native state errors.
          }
          entry.lastPlaying = false
        }
      }
    },

    /**
     * Park an unmounted row's player in the pool so buffered frames survive
     * scrolling. Pauses after a brief grace window and releases after idle TTL.
     */
    detach(key: string) {
      const entry = entries.get(key)
      if (!entry) return
      entry.attached = false
      entry.onEvict = undefined
      clearTimeout(entry.pauseTimer)
      clearTimeout(entry.idleTimer)
      entry.pauseTimer = setTimeout(() => {
        entry.pauseTimer = undefined
        if (!entry.attached) {
          try {
            entry.player.pause()
          } catch {
            // Ignore native state errors.
          }
          entry.lastPlaying = false
        }
      }, detachPauseDelayMs)
      entry.idleTimer = setTimeout(() => {
        entry.idleTimer = undefined
        if (!entry.attached && entries.get(key) === entry) {
          entries.delete(key)
          dispose(entry)
        }
      }, idleReleaseMs)
    },

    /** Explicitly release a single video (e.g. unplayable error). */
    release(key: string | undefined) {
      if (!key) return
      const entry = entries.get(key)
      if (!entry) return
      entries.delete(key)
      dispose(entry)
    },

    /** Release all players belonging to a forgotten environment. */
    releaseEnvironment(environmentId: string) {
      for (const [key, entry] of [...entries]) {
        if (entry.environmentId === environmentId) {
          entries.delete(key)
          dispose(entry)
        }
      }
    },

    /** Release all pooled players. */
    releaseAll() {
      for (const [key, entry] of [...entries]) {
        entries.delete(key)
        dispose(entry)
      }
    },
  }

  return pool
}

export type VideoPlayerPool = ReturnType<typeof createVideoPlayerPool>

/** App-wide bounded LRU pool of native video players. */
export const videoPlayerPool = createVideoPlayerPool()

// Pause active playback when the phone backgrounds the app.
if (typeof AppState?.addEventListener === 'function') {
  AppState.addEventListener('change', (nextState) => {
    if (nextState === 'background') {
      videoPlayerPool.pauseAll()
    }
  })
}
