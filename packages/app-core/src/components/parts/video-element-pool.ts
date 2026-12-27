import type { EnvironmentClient } from '@openmanager/environment-client'

/*
 * Client-scoped LRU pool of detached HTMLVideoElements for virtualized chat scrolls.
 *
 * The transcript virtualizer unmounts rows that scroll past its overscan window
 * and mounts them again on the way back. Destroying the `<video>` element on
 * unmount drops all buffered byte ranges, decoded frames, and playback state —
 * and because `/media/<grant>` intentionally sends `Cache-Control: no-store` so
 * revoked credentials never linger in browser disk cache, remounting forces the
 * browser to re-download the entire video over the tunnel from byte 0.
 *
 * Parking up to MAX_POOLED_VIDEOS detached `<video>` elements per
 * EnvironmentClient keeps their media buffers and decoded frames alive in memory
 * across scrolls (0 tunnel bytes on scroll-back), while never evicting any
 * `<video>` currently attached in the DOM. WeakMap scoping ensures elements are
 * never shared across clients and are disposed on eviction or idle.
 */

/** Maximum detached warm `<video>` elements retained per EnvironmentClient. */
export const MAX_POOLED_VIDEOS = 4
/** Grace period before pausing a detached video so turn-settle remounts do not blip. */
const DETACH_PAUSE_DELAY_MS = 150
/** Release a detached idle video after this long to bound memory in long-lived tabs. */
const IDLE_RELEASE_MS = 3 * 60_000

type PooledEntry = {
  key: string
  video: HTMLVideoElement
  attached: boolean
  pauseTimer?: ReturnType<typeof setTimeout>
  idleTimer?: ReturnType<typeof setTimeout>
}

const pools = new WeakMap<EnvironmentClient, Map<string, PooledEntry>>()

function poolFor(client: EnvironmentClient): Map<string, PooledEntry> {
  let pool = pools.get(client)
  if (!pool) {
    pool = new Map()
    pools.set(client, pool)
  }
  return pool
}

function disposeEntry(entry: PooledEntry) {
  clearTimeout(entry.pauseTimer)
  clearTimeout(entry.idleTimer)
  entry.video.pause()
  entry.video.removeAttribute('src')
  entry.video.removeAttribute('poster')
  // Reset media pipeline so the browser frees its decoder & buffered bytes immediately.
  try {
    entry.video.load()
  } catch {
    // jsdom does not implement HTMLMediaElement.prototype.load.
  }
}

/**
 * Cap only detached warm entries so live DOM `<video>` elements are never
 * blanked or interrupted mid-playback when 5+ videos are mounted simultaneously.
 */
function evictDetachedOverflow(pool: Map<string, PooledEntry>) {
  let detachedCount = 0
  for (const entry of pool.values()) {
    if (!entry.attached) detachedCount += 1
  }
  if (detachedCount <= MAX_POOLED_VIDEOS) return
  for (const [key, entry] of [...pool]) {
    if (detachedCount <= MAX_POOLED_VIDEOS) break
    if (entry.attached) continue
    pool.delete(key)
    disposeEntry(entry)
    detachedCount -= 1
  }
}

export const videoElementPool = {
  /** Whether a warm pooled `<video>` already exists for this client + key. */
  has(client: EnvironmentClient | null | undefined, key: string | undefined): boolean {
    if (!client || !key) return false
    return pools.get(client)?.has(key) ?? false
  },

  /** Acquire (or create) a pooled `<video>` element and mark it attached & MRU. */
  acquire(
    client: EnvironmentClient,
    key: string,
  ): { video: HTMLVideoElement; reused: boolean } {
    const pool = poolFor(client)
    const existing = pool.get(key)
    if (existing) {
      clearTimeout(existing.pauseTimer)
      clearTimeout(existing.idleTimer)
      existing.pauseTimer = undefined
      existing.idleTimer = undefined
      existing.attached = true
      // Touch for LRU ordering.
      pool.delete(key)
      pool.set(key, existing)
      return { video: existing.video, reused: true }
    }
    const video = document.createElement('video')
    const entry: PooledEntry = { key, video, attached: true }
    pool.set(key, entry)
    evictDetachedOverflow(pool)
    return { video, reused: false }
  },

  /** Pause all other pooled videos for this client so only one streams/plays at a time. */
  pauseOthers(client: EnvironmentClient | null | undefined, activeKey: string) {
    if (!client) return
    const pool = pools.get(client)
    if (!pool) return
    for (const entry of pool.values()) {
      if (entry.key !== activeKey && !entry.video.paused) {
        entry.video.pause()
      }
    }
  },

  /**
   * Park an unmounted `<video>` element in the pool, preserving its buffer.
   * Pauses after a brief grace window so a quick remount (turn settle) does not stutter.
   */
  detach(client: EnvironmentClient, key: string) {
    const pool = pools.get(client)
    const entry = pool?.get(key)
    if (!entry) return
    entry.attached = false
    // Move to MRU end of detached entries before enforcing the detached cap.
    pool!.delete(key)
    pool!.set(key, entry)
    clearTimeout(entry.pauseTimer)
    clearTimeout(entry.idleTimer)
    entry.pauseTimer = setTimeout(() => {
      entry.pauseTimer = undefined
      if (!entry.attached && !entry.video.paused) {
        entry.video.pause()
      }
    }, DETACH_PAUSE_DELAY_MS)
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined
      if (!entry.attached && pool?.get(key) === entry) {
        pool.delete(key)
        disposeEntry(entry)
      }
    }, IDLE_RELEASE_MS)
    evictDetachedOverflow(pool!)
  },

  /** Explicitly drop and dispose a failed or discarded video from the pool. */
  release(client: EnvironmentClient | null | undefined, key: string | undefined) {
    if (!client || !key) return
    const pool = pools.get(client)
    const entry = pool?.get(key)
    if (!entry) return
    pool!.delete(key)
    disposeEntry(entry)
  },
}
