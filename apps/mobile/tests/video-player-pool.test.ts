import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VideoPlayer, VideoSource } from 'expo-video'
import { playbackMemory } from '@openmanager/app-core/logic'

vi.mock('expo-video', () => ({
  createVideoPlayer: vi.fn(),
}))

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: { addEventListener: vi.fn() },
}))

import {
  ANDROID_BUFFER_OPTIONS,
  buildVideoSource,
  configureVideoPlayer,
  createVideoPlayerPool,
  DETACH_PAUSE_DELAY_MS,
  IDLE_RELEASE_MS,
  IOS_BUFFER_OPTIONS,
  MAX_POOLED_PLAYERS,
  SEEK_TOLERANCE,
} from '../src/lib/video-player-pool'

type FakePlayer = VideoPlayer & {
  _play: ReturnType<typeof vi.fn>
  _pause: ReturnType<typeof vi.fn>
  _release: ReturnType<typeof vi.fn>
  _replaceAsync: ReturnType<typeof vi.fn>
  _playing: boolean
  _source: VideoSource
}

function makeFakePlayer(source: VideoSource): FakePlayer {
  const _play = vi.fn()
  const _pause = vi.fn()
  const _release = vi.fn()
  const _replaceAsync = vi.fn(async (_next: VideoSource) => undefined)
  const player = {
    _play,
    _pause,
    _release,
    _replaceAsync,
    _playing: false,
    _source: source,
    get playing() {
      return this._playing
    },
    loop: false,
    timeUpdateEventInterval: 0,
    bufferOptions: {},
    seekTolerance: {},
    currentTime: 0,
    play() {
      this._playing = true
      _play()
    },
    pause() {
      this._playing = false
      _pause()
    },
    release() {
      _release()
    },
    replaceAsync(next: VideoSource) {
      this._source = next
      return _replaceAsync(next)
    },
  }
  return player as unknown as FakePlayer
}

afterEach(() => {
  vi.useRealTimers()
})

describe('buildVideoSource & configureVideoPlayer', () => {
  it('enables SimpleCache on Android HTTP streams and avoids iOS caching-proxy 5s timeout', () => {
    expect(buildVideoSource('https://tunnel.example/media/t1', 'android')).toEqual({
      uri: 'https://tunnel.example/media/t1',
      useCaching: true,
    })
    expect(buildVideoSource('file:///cache/v1.mp4', 'android')).toEqual({
      uri: 'file:///cache/v1.mp4',
    })
    expect(buildVideoSource('https://tunnel.example/media/t1', 'ios')).toEqual({
      uri: 'https://tunnel.example/media/t1',
    })
  })

  it('applies platform-tuned buffer options and keyframe seek tolerance', () => {
    const androidPlayer = makeFakePlayer('https://example/a.mp4')
    configureVideoPlayer(androidPlayer, 'android')
    expect(androidPlayer.loop).toBe(false)
    expect(androidPlayer.timeUpdateEventInterval).toBe(0.5)
    expect(androidPlayer.bufferOptions).toEqual(ANDROID_BUFFER_OPTIONS)
    expect(androidPlayer.seekTolerance).toEqual(SEEK_TOLERANCE)

    const iosPlayer = makeFakePlayer('https://example/b.mp4')
    configureVideoPlayer(iosPlayer, 'ios')
    expect(iosPlayer.bufferOptions).toEqual(IOS_BUFFER_OPTIONS)
  })
})

describe('createVideoPlayerPool', () => {
  it('reuses the exact warm player across scroll unmount and remount without re-creating it', () => {
    vi.useFakeTimers()
    const created: FakePlayer[] = []
    const pool = createVideoPlayerPool({
      createPlayer: (src) => {
        const p = makeFakePlayer(src)
        created.push(p)
        return p
      },
      configure: () => undefined,
      buildSource: (uri) => ({ uri, useCaching: true }),
    })

    const target = { environmentId: 'env-1', sessionId: 's-1', artifactId: 'a-1' }
    const first = pool.acquire(target, 'https://env/media/g1')
    expect(first.reused).toBe(false)
    expect(created).toHaveLength(1)
    first.entry.hasRenderedFirstFrame = true
    first.entry.lastTime = 18.4
    first.entry.lastPlaying = true
    first.entry.player.play()

    // Detach (scroll offscreen) -> pauses after grace window, but does NOT release.
    pool.detach(first.entry.key)
    vi.advanceTimersByTime(DETACH_PAUSE_DELAY_MS + 10)
    expect(created[0]!._pause).toHaveBeenCalledTimes(1)
    expect(created[0]!._release).not.toHaveBeenCalled()
    expect(pool.has(first.entry.key)).toBe(true)

    // Scroll back -> instant reuse of the exact same warm player & first-frame flag.
    const second = pool.acquire(target, 'https://env/media/g1')
    expect(second.reused).toBe(true)
    expect(second.entry.player).toBe(first.entry.player)
    expect(second.entry.hasRenderedFirstFrame).toBe(true)
    expect(second.entry.lastTime).toBe(18.4)
    expect(created).toHaveLength(1)
  })

  it('does not pause across a rapid turn-settle remount within the grace window', () => {
    vi.useFakeTimers()
    const created: FakePlayer[] = []
    const pool = createVideoPlayerPool({
      createPlayer: (src) => {
        const p = makeFakePlayer(src)
        created.push(p)
        return p
      },
      configure: () => undefined,
    })

    const target = { environmentId: 'env-1', sessionId: 's-1', artifactId: 'a-quick' }
    const { entry } = pool.acquire(target, 'https://env/media/g1')
    entry.player.play()
    pool.detach(entry.key)
    vi.advanceTimersByTime(DETACH_PAUSE_DELAY_MS / 2)
    pool.acquire(target, 'https://env/media/g1')
    vi.advanceTimersByTime(DETACH_PAUSE_DELAY_MS * 2)
    expect(created[0]!._pause).not.toHaveBeenCalled()
  })

  it('caps native players at MAX_POOLED_PLAYERS and saves evicted position to playbackMemory', () => {
    const created: FakePlayer[] = []
    const pool = createVideoPlayerPool({
      createPlayer: (src) => {
        const p = makeFakePlayer(src)
        created.push(p)
        return p
      },
      configure: () => undefined,
    })

    const keys: string[] = []
    for (let i = 0; i < MAX_POOLED_PLAYERS + 1; i += 1) {
      const target = { environmentId: 'env-1', sessionId: 's-evict', artifactId: `a-${i}` }
      const { entry } = pool.acquire(target, `https://env/media/g${i}`)
      entry.lastTime = (i + 1) * 10
      keys.push(entry.key)
      if (i < MAX_POOLED_PLAYERS) pool.detach(entry.key)
    }

    expect(pool.size).toBe(MAX_POOLED_PLAYERS)
    expect(pool.has(keys[0])).toBe(false)
    expect(created[0]!._release).toHaveBeenCalledTimes(1)
    expect(playbackMemory.take({ sessionId: 's-evict', artifactId: 'a-0' })).toEqual({
      time: 10,
      playing: false,
    })
  })

  it('renews an expired grant in place via replaceAsync without creating a new player', () => {
    const created: FakePlayer[] = []
    const pool = createVideoPlayerPool({
      createPlayer: (src) => {
        const p = makeFakePlayer(src)
        created.push(p)
        return p
      },
      configure: () => undefined,
      buildSource: (uri) => ({ uri, useCaching: true }),
    })

    const target = { environmentId: 'env-1', sessionId: 's-1', artifactId: 'a-renew' }
    const first = pool.acquire(target, 'https://env/media/old')
    first.entry.hasRenderedFirstFrame = true
    first.entry.lastTime = 14
    const second = pool.acquire(target, 'https://env/media/new')
    expect(second.reused).toBe(true)
    expect(second.replaced).toBe(true)
    expect(second.entry.lastTime).toBe(0)
    expect(created).toHaveLength(1)
    expect(created[0]!._replaceAsync).toHaveBeenCalledWith({
      uri: 'https://env/media/new',
      useCaching: true,
    })
    expect(second.entry.hasRenderedFirstFrame).toBe(false)
  })

  it('notifies an attached card before releasing its player on 4th-card eviction and tracks play intent', () => {
    vi.useFakeTimers()
    const created: FakePlayer[] = []
    const pool = createVideoPlayerPool({
      createPlayer: (src) => {
        const p = makeFakePlayer(src)
        created.push(p)
        return p
      },
      configure: () => undefined,
    })

    const onEvictFirst = vi.fn()
    const first = pool.acquire(
      { environmentId: 'env-1', sessionId: 's-live', artifactId: 'a-0' },
      'https://env/media/0',
      { onEvict: onEvictFirst },
    )
    pool.markPlayIntent(first.entry.key)
    expect(pool.isLatestPlayIntent(first.entry.key)).toBe(true)

    for (let i = 1; i <= MAX_POOLED_PLAYERS; i += 1) {
      const next = pool.acquire(
        { environmentId: 'env-1', sessionId: 's-live', artifactId: `a-${i}` },
        `https://env/media/${i}`,
      )
      pool.markPlayIntent(next.entry.key)
    }

    // 1st attached card was notified immediately and native release deferred off-stack.
    expect(onEvictFirst).toHaveBeenCalledTimes(1)
    expect(created[0]!._release).not.toHaveBeenCalled()
    expect(pool.isLatestPlayIntent(first.entry.key)).toBe(false)
    vi.advanceTimersByTime(1)
    expect(created[0]!._release).toHaveBeenCalledTimes(1)
  })

  it('pauses other videos when one plays, releases after idle TTL, and clears per environment', () => {
    vi.useFakeTimers()
    const created: FakePlayer[] = []
    const pool = createVideoPlayerPool({
      createPlayer: (src) => {
        const p = makeFakePlayer(src)
        created.push(p)
        return p
      },
      configure: () => undefined,
    })

    const a = pool.acquire(
      { environmentId: 'env-1', sessionId: 's-1', artifactId: 'a' },
      'https://env/media/a',
    )
    const b = pool.acquire(
      { environmentId: 'env-2', sessionId: 's-1', artifactId: 'b' },
      'https://env/media/b',
    )
    a.entry.player.play()
    a.entry.lastPlaying = true
    pool.pauseOthers(b.entry.key)
    expect(created[0]!._pause).toHaveBeenCalledTimes(1)

    pool.releaseEnvironment('env-1')
    expect(pool.has(a.entry.key)).toBe(false)
    expect(pool.has(b.entry.key)).toBe(true)
    expect(created[0]!._release).toHaveBeenCalledTimes(1)

    // Idle release after detach.
    pool.detach(b.entry.key)
    vi.advanceTimersByTime(IDLE_RELEASE_MS + 10)
    expect(pool.has(b.entry.key)).toBe(false)
    expect(created[1]!._release).toHaveBeenCalledTimes(1)
  })
})
