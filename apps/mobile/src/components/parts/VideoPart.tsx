import { VideoView } from 'expo-video'
import { FilmStripIcon, PlayIcon, WarningCircleIcon } from 'phosphor-react-native'
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Image, Platform, View } from 'react-native'
import {
  playbackMemory,
  useArtifactStream,
  useEnvironmentClientOptional,
  videoDurations,
  videoFrames,
} from '@openmanager/app-core/logic'

import {
  holdVideoPosterDownloads,
  keptVideoMeta,
  keptVideoPosterUri,
  keepVideoMeta,
  keepVideoPoster,
} from '../../lib/video-cache'
import {
  videoPlayerPool,
  videoPoolKey,
  type PooledVideoEntry,
} from '../../lib/video-player-pool'
import { usePhoneTheme } from '../../theme/ThemeProvider'
import { tap } from '../../ui/haptics'
import { Press } from '../../ui/Press'
import { AppText } from '../ui/AppText'

export interface TranscriptVideo {
  id: string
  /** The stored video, in the session the agent shared it in. */
  artifact?: { sessionId: string; artifactId: string }
  name?: string
  /** Byte size of the video, shown subtly on the card when known. */
  sizeBytes?: number
}

/** Grants a mounted player renews before it counts the video as broken. */
const MAX_RETRIES = 3
/** If playback was active within this window before an error, resume playing on renewal. */
const RECENTLY_PLAYING_MS = 2_000

/** A card is no wider than this, as an image card is not. */
const CARD_MAX_WIDTH = 360
/** Until the video says its own shape. */
const DEFAULT_RATIO = 16 / 9
/** Portrait recordings (a phone's screen) stay this tall at most. */
const CARD_MAX_HEIGHT = 420

/** Format duration in seconds as `m:ss` or `h:mm:ss`. */
export function formatVideoDuration(seconds: number | undefined): string | undefined {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return undefined
  const rounded = Math.round(seconds)
  const hrs = Math.floor(rounded / 3600)
  const mins = Math.floor((rounded % 3600) / 60)
  const secs = rounded % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`
}

/** Compact byte-size label (`1.4 MB`, `820 KB`) for the video card caption. */
export function formatVideoSize(bytes: number | undefined): string | undefined {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return undefined
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

/**
 * A video the agent shared (`share_file`).
 *
 * Performance architecture for tunnel links and scrolling transcripts:
 * 1. **Lazy player activation**: Unplayed cards render a lightweight, disk-cached
 *    poster frame with exact aspect ratio and duration — zero `ExoPlayer`/`AVPlayer`
 *    instances and zero video range streams while scrolling past.
 * 2. **Bounded LRU player pool**: Once tapped, the native `VideoPlayer` lives in
 *    `videoPlayerPool` across `FlatList` unmounts so scrolling away and scrolling
 *    back re-attaches the warm player with all buffered frames and exact playback
 *    position intact (0 tunnel requests on scroll-back).
 * 3. **Platform-tuned rendering**: Android uses `surfaceType="textureView"` (no
 *    `SurfaceView` scroll flicker/clipping inside `FlatList`), `useCaching: true`
 *    (ExoPlayer `SimpleCache`), and tunnel-tuned `bufferOptions`; iOS streams
 *    natively without `expo-video`'s 5s caching-proxy timeout.
 */
export const VideoPart = memo(
  function VideoPart({ video, width }: { video: TranscriptVideo; width: number }) {
    const theme = usePhoneTheme()
    const client = useEnvironmentClientOptional()
    const environmentId = client?.getState().environment?.environmentId
    const sessionId = video.artifact?.sessionId
    const artifactId = video.artifact?.artifactId
    const poolKey =
      sessionId && artifactId ? videoPoolKey({ environmentId, sessionId, artifactId }) : undefined

    // Read synchronously cached poster, dimensions, and duration before first paint
    // so remounted or previously visited cards lay out at their exact final height at 0 ms.
    const cachedPosterOnDisk =
      environmentId && artifactId ? keptVideoPosterUri(environmentId, artifactId) : undefined
    const cachedMetaOnDisk =
      environmentId && artifactId ? keptVideoMeta(environmentId, artifactId) : undefined
    const warmEntry = videoPlayerPool.peek(poolKey)

    const [activated, setActivated] = useState(() => warmEntry !== undefined)
    const [posterUri, setPosterUri] = useState<string | undefined>(cachedPosterOnDisk)
    const [ratio, setRatio] = useState<number>(() => {
      if (warmEntry?.ratio) return warmEntry.ratio
      if (sessionId && artifactId) {
        const frame = videoFrames.get({ sessionId, artifactId })
        if (frame) return frame.width / frame.height
      }
      if (cachedMetaOnDisk?.width && cachedMetaOnDisk.height) {
        return cachedMetaOnDisk.width / cachedMetaOnDisk.height
      }
      return DEFAULT_RATIO
    })
    const [durationSeconds, setDurationSeconds] = useState<number | undefined>(() => {
      if (sessionId && artifactId) {
        const remembered = videoDurations.get({ sessionId, artifactId })
        if (remembered) return remembered
      }
      return cachedMetaOnDisk?.durationSeconds
    })

    // Only request a stream grant on mount if we still need the poster/metadata
    // OR the user has activated playback without an already-warm player.
    // Previously visited cards with poster + metadata on disk make ZERO network
    // calls until Play is tapped; warm players keep their working URL across reconnects
    // until an actual error triggers `retry()`.
    const [renewalCount, setRenewalCount] = useState(0)
    const needsGrant =
      (activated && (warmEntry === undefined || renewalCount > 0)) ||
      !posterUri ||
      (cachedMetaOnDisk?.width === undefined && ratio === DEFAULT_RATIO)
    const stream = useArtifactStream(video.artifact, { enabled: needsGrant })
    const { retry } = stream

    // Adopt server-reported aspect ratio & duration as soon as the stream grant arrives.
    useEffect(() => {
      const nextWidth = stream.width
      const nextHeight = stream.height
      const nextDuration = stream.durationSeconds
      if (nextWidth && nextHeight) {
        setRatio(nextWidth / nextHeight)
        if (sessionId && artifactId) {
          videoFrames.set({ sessionId, artifactId }, { width: nextWidth, height: nextHeight })
        }
      }
      if (nextDuration && nextDuration > 0) {
        setDurationSeconds(nextDuration)
        if (sessionId && artifactId) {
          videoDurations.set({ sessionId, artifactId }, nextDuration)
        }
      }
      if (environmentId && artifactId && (nextWidth || nextHeight || nextDuration)) {
        keepVideoMeta(environmentId, artifactId, {
          ...(nextWidth ? { width: nextWidth } : {}),
          ...(nextHeight ? { height: nextHeight } : {}),
          ...(nextDuration ? { durationSeconds: nextDuration } : {}),
        })
      }
    }, [artifactId, environmentId, sessionId, stream.durationSeconds, stream.height, stream.width])

    // Download compact poster JPEG straight to disk once, then reuse from file://.
    useEffect(() => {
      if (!stream.posterUrl) return
      if (posterUri) return
      let cancelled = false
      if (environmentId && artifactId) {
        keepVideoPoster(environmentId, artifactId, stream.posterUrl).then((uri) => {
          if (!cancelled && uri) setPosterUri(uri)
        })
      } else {
        setPosterUri(stream.posterUrl)
      }
      return () => {
        cancelled = true
      }
    }, [artifactId, environmentId, posterUri, stream.posterUrl])

    const [entry, setEntry] = useState<PooledVideoEntry | null>(() => warmEntry ?? null)
    const [firstFrameRendered, setFirstFrameRendered] = useState(
      () => warmEntry?.hasRenderedFirstFrame ?? false,
    )
    const [buffering, setBuffering] = useState(false)
    const [unplayable, setUnplayable] = useState(false)

    // Auto-play only when the user explicitly tapped Play on an idle card.
    const autoPlayRequested = useRef(false)
    const resumeAt = useRef<{ time: number; play: boolean } | null>(null)
    const retrying = useRef(false)
    const retries = useRef(0)

    const onPressPlay = useCallback(() => {
      tap()
      if (poolKey) videoPlayerPool.markPlayIntent(poolKey)
      autoPlayRequested.current = true
      setActivated(true)
    }, [poolKey])

    // Keep an already-warm player's URL across reconnects unless a renewal was explicitly requested.
    const currentWarm = videoPlayerPool.peek(poolKey)
    const effectiveUrl =
      renewalCount > 0 || !currentWarm ? (stream.url ?? currentWarm?.url) : currentWarm.url

    // Acquire or re-attach a pooled native player once activated and a stream URL is ready.
    useEffect(() => {
      if (!activated || !effectiveUrl || !sessionId || !artifactId || unplayable) return

      let disposed = false
      const handleError = (acquired: PooledVideoEntry) => {
        if (disposed) return
        if (retrying.current || retries.current >= MAX_RETRIES) {
          videoPlayerPool.release(acquired.key)
          setEntry(null)
          setUnplayable(true)
          return
        }
        retrying.current = true
        retries.current += 1
        let time = acquired.lastTime
        try {
          const live = acquired.player.currentTime
          if (Number.isFinite(live) && live > 0) time = live
        } catch {
          // Fall back to cached lastTime.
        }
        const wasPlaying =
          acquired.lastPlaying ||
          acquired.player.playing ||
          autoPlayRequested.current ||
          Date.now() - acquired.lastPlayingAt < RECENTLY_PLAYING_MS
        resumeAt.current = { time, play: wasPlaying }
        setRenewalCount((count) => count + 1)
        retry()
      }

      const {
        entry: acquired,
        reused,
        replaced,
      } = videoPlayerPool.acquire({ environmentId, sessionId, artifactId }, effectiveUrl, {
        onEvict: () => {
          if (disposed) return
          autoPlayRequested.current = false
          setEntry(null)
          setActivated(false)
        },
        onReplaceError: () => {
          const live = videoPlayerPool.peek(poolKey)
          if (live) handleError(live)
        },
      })
      setEntry(acquired)
      setFirstFrameRendered(acquired.hasRenderedFirstFrame)

      const player = acquired.player
      let releasePosterHold: (() => void) | undefined

      const applyResume = () => {
        const pendingResume = resumeAt.current
        const remembered = playbackMemory.peek({ sessionId, artifactId })
        const time = pendingResume?.time ?? remembered?.time ?? null
        const wantsPlay =
          pendingResume?.play ?? (autoPlayRequested.current || Boolean(remembered?.playing))
        const shouldPlay = wantsPlay && videoPlayerPool.isLatestPlayIntent(acquired.key)
        resumeAt.current = null
        autoPlayRequested.current = false
        if (remembered) playbackMemory.clear({ sessionId, artifactId })

        if (time !== null && time > 0) {
          // Always seek on grant renewal (new source starts at 0) or when offset differs.
          let current = 0
          try {
            current = Number.isFinite(player.currentTime) ? player.currentTime : 0
          } catch {
            current = 0
          }
          if (pendingResume !== null || Math.abs(current - time) > 0.25) {
            player.currentTime = time
            acquired.lastTime = time
          }
        }
        if (shouldPlay) {
          videoPlayerPool.pauseOthers(acquired.key)
          player.play()
        }
      }

      // Kick off immediate playback on cold tap or warm-resume tap (never while `replaceAsync`
      // is mid-flight, where `sourceLoad` -> `applyResume` handles seeking & resuming).
      if (!replaced && autoPlayRequested.current && videoPlayerPool.isLatestPlayIntent(acquired.key)) {
        videoPlayerPool.pauseOthers(acquired.key)
        player.play()
        if (reused) autoPlayRequested.current = false
      }

      const loaded = player.addListener('sourceLoad', (event) => {
        const size = event.availableVideoTracks[0]?.size
        if (size && size.width > 0 && size.height > 0) {
          const nextRatio = size.width / size.height
          acquired.ratio = nextRatio
          setRatio(nextRatio)
          videoFrames.set({ sessionId, artifactId }, { width: size.width, height: size.height })
          if (environmentId) {
            keepVideoMeta(environmentId, artifactId, { width: size.width, height: size.height })
          }
        }
        if (event.duration > 0 && Number.isFinite(event.duration)) {
          setDurationSeconds(event.duration)
          videoDurations.set({ sessionId, artifactId }, event.duration)
          if (environmentId) {
            keepVideoMeta(environmentId, artifactId, { durationSeconds: event.duration })
          }
        }
        applyResume()
      })

      const timed = player.addListener('timeUpdate', (event) => {
        acquired.lastTime = event.currentTime
      })

      const playing = player.addListener('playingChange', (event) => {
        acquired.lastPlaying = event.isPlaying
        if (event.isPlaying) {
          acquired.lastPlayingAt = Date.now()
          acquired.ended = false
          // Fallback in case `onFirstFrameRender` does not re-emit after `replaceAsync` on iOS.
          acquired.hasRenderedFirstFrame = true
          setFirstFrameRendered(true)
          videoPlayerPool.markPlayIntent(acquired.key)
          videoPlayerPool.pauseOthers(acquired.key)
          releasePosterHold ??= holdVideoPosterDownloads()
        } else {
          releasePosterHold?.()
          releasePosterHold = undefined
        }
      })

      const ended = player.addListener('playToEnd', () => {
        acquired.ended = true
        acquired.lastTime = 0
        playbackMemory.clear({ sessionId, artifactId })
      })

      const status = player.addListener('statusChange', (event) => {
        setBuffering(event.status === 'loading')
        if (event.status === 'readyToPlay') {
          retrying.current = false
          setBuffering(false)
          if (replaced) {
            acquired.hasRenderedFirstFrame = true
            setFirstFrameRendered(true)
          }
        }
        if (event.status !== 'error') return
        handleError(acquired)
      })

      // Recover if a warm player transitioned to `error` while detached from the list.
      if (reused && !replaced && player.status === 'error') {
        handleError(acquired)
      }

      return () => {
        disposed = true
        releasePosterHold?.()
        loaded.remove()
        timed.remove()
        playing.remove()
        ended.remove()
        status.remove()
        let time = acquired.lastTime
        try {
          const live = player.currentTime
          if (Number.isFinite(live) && live > 0) time = live
        } catch {
          // Fall back to cached lastTime.
        }
        acquired.lastTime = time
        if (time > 0 && !acquired.ended) {
          playbackMemory.save(
            { sessionId, artifactId },
            { time, playing: acquired.lastPlaying },
          )
        }
        videoPlayerPool.detach(acquired.key)
      }
    }, [activated, artifactId, effectiveUrl, environmentId, poolKey, retry, sessionId, unplayable])

    const handleFirstFrame = useCallback(() => {
      if (entry) entry.hasRenderedFirstFrame = true
      setFirstFrameRendered(true)
      setBuffering(false)
    }, [entry])

    const name = video.name?.trim() || 'Video'
    const cardWidth = Math.min(width, CARD_MAX_WIDTH)
    const height = Math.min(Math.round(cardWidth / ratio), CARD_MAX_HEIGHT)
    const durationLabel = formatVideoDuration(durationSeconds)
    const sizeLabel = formatVideoSize(video.sizeBytes)
    const caption = unplayable
      ? `${name} cannot be played here`
      : stream.failed
        ? `${name} is unavailable`
        : sizeLabel
          ? `${name} · ${sizeLabel}`
          : name

    const failed = stream.failed || unplayable

    return (
      <View style={{ marginVertical: 6, width: cardWidth }}>
        <View
          style={{
            width: cardWidth,
            height,
            borderRadius: 12,
            overflow: 'hidden',
            backgroundColor: failed ? theme.hover : '#000',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {failed ? (
            <WarningCircleIcon size={20} color={theme.faint} />
          ) : activated && entry ? (
            <>
              <VideoView
                player={entry.player}
                style={{ width: cardWidth, height }}
                nativeControls
                contentFit="contain"
                surfaceType={Platform.OS === 'android' ? 'textureView' : 'surfaceView'}
                onFirstFrameRender={handleFirstFrame}
                accessibilityLabel={name}
              />
              {/* Keep the poster visible until the first decoded video frame paints, avoiding a black flash. */}
              {!firstFrameRendered ? (
                <View
                  pointerEvents="none"
                  style={{
                    position: 'absolute',
                    top: 0,
                    right: 0,
                    bottom: 0,
                    left: 0,
                    alignItems: 'center',
                    justifyContent: 'center',
                    backgroundColor: '#000',
                  }}
                >
                  {posterUri ? (
                    <Image
                      source={{ uri: posterUri }}
                      resizeMode="contain"
                      style={{ position: 'absolute', width: cardWidth, height }}
                    />
                  ) : null}
                  <View
                    style={{
                      width: 44,
                      height: 44,
                      borderRadius: 22,
                      backgroundColor: 'rgba(0,0,0,0.55)',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <ActivityIndicator color="#fff" />
                  </View>
                </View>
              ) : buffering ? (
                <View
                  pointerEvents="none"
                  style={{
                    position: 'absolute',
                    top: 0,
                    right: 0,
                    bottom: 0,
                    left: 0,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <ActivityIndicator color="#fff" />
                </View>
              ) : null}
            </>
          ) : activated ? (
            <View
              style={{
                width: cardWidth,
                height,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              {posterUri ? (
                <Image
                  source={{ uri: posterUri }}
                  resizeMode="contain"
                  style={{ position: 'absolute', width: cardWidth, height }}
                />
              ) : null}
              <ActivityIndicator color="#fff" />
            </View>
          ) : (
            <Press
              accessibilityRole="button"
              accessibilityLabel={`Play ${name}`}
              onPress={onPressPlay}
              style={({ pressed }) => ({
                width: cardWidth,
                height,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: pressed ? 0.85 : 1,
              })}
            >
              {posterUri ? (
                <Image
                  source={{ uri: posterUri }}
                  resizeMode="contain"
                  style={{ position: 'absolute', width: cardWidth, height }}
                />
              ) : null}
              <View
                style={{
                  width: 52,
                  height: 52,
                  borderRadius: 26,
                  backgroundColor: 'rgba(0,0,0,0.6)',
                  borderWidth: 1,
                  borderColor: 'rgba(255,255,255,0.2)',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <PlayIcon size={22} color="#fff" weight="fill" style={{ marginLeft: 2 }} />
              </View>
              {durationLabel ? (
                <View
                  style={{
                    position: 'absolute',
                    right: 8,
                    bottom: 8,
                    paddingHorizontal: 6,
                    paddingVertical: 2,
                    borderRadius: 6,
                    backgroundColor: 'rgba(0,0,0,0.68)',
                  }}
                >
                  <AppText variant="text-11-regular" style={{ color: '#fff' }}>
                    {durationLabel}
                  </AppText>
                </View>
              ) : null}
            </Press>
          )}
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 6 }}>
          <FilmStripIcon size={14} color={theme.faint} />
          <AppText
            variant="text-11-regular"
            numberOfLines={1}
            style={{ color: theme.faint, flexShrink: 1 }}
          >
            {caption}
          </AppText>
        </View>
      </View>
    )
  },
  (previous, next) =>
    previous.width === next.width &&
    previous.video.id === next.video.id &&
    previous.video.name === next.video.name &&
    previous.video.sizeBytes === next.video.sizeBytes &&
    previous.video.artifact?.sessionId === next.video.artifact?.sessionId &&
    previous.video.artifact?.artifactId === next.video.artifact?.artifactId,
)
