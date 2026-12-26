import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { FilmStripIcon, WarningCircleIcon } from '@phosphor-icons/react'
import { cn } from '../../lib/utils'
import { useArtifactPreview } from '../../lib/artifact-preview'
import {
  playbackMemory,
  useArtifactStream,
  videoFrames,
  type VideoFrame,
} from '../../lib/artifact-stream'
import { useEnvironmentClientOptional } from '../../providers/environment-client'
import { videoElementPool } from './video-element-pool'

export type GeneratedVideo = {
  id: string
  /** The stored video, in the session the agent shared it in. */
  artifact?: { sessionId: string; artifactId: string }
  name?: string
  /** Its size, so a client that cannot stream knows whether to read it whole. */
  sizeBytes?: number
}

/**
 * The most a client that cannot stream reads whole into memory to play it. A
 * longer recording waits for a client that streams.
 */
export const WHOLE_VIDEO_MAX_BYTES = 100 * 1024 * 1024

/** Grants a mounted player renews before it counts the video as broken. */
const MAX_RETRIES = 3

/** The tallest the player gets; a wide video is as wide as the column allows. */
const PLAYER_MAX_HEIGHT_PX = 440
/** The shape assumed for a video no player has read yet: a screen recording's. */
const DEFAULT_ASPECT = { width: 16, height: 9 }

/**
 * The player's box for a video of this frame size (or of unknown size): its
 * own width at most, and no taller than the cap. The column narrows it further
 * (`max-width`), keeping the shape.
 */
function playerBox(frame: VideoFrame | undefined) {
  const { width, height } = frame ?? DEFAULT_ASPECT
  const capped = (PLAYER_MAX_HEIGHT_PX * width) / height
  return {
    width: `${Math.round(frame ? Math.min(frame.width, capped) : capped)}px`,
    aspectRatio: `${width} / ${height}`,
  }
}

const videoName = (part: GeneratedVideo) => part.name?.trim() || 'Video'

/**
 * Where the video plays from: a streaming URL the environment grants, read in
 * ranges as it plays and seeks. Only a client with no way to stream at all
 * reads it whole instead, and only a short one; a stream refused or failing
 * says so rather than pulling a whole recording into memory.
 */
function useVideoSource(part: GeneratedVideo) {
  const stream = useArtifactStream(part.artifact)
  const readWhole =
    stream.unsupported && part.sizeBytes !== undefined && part.sizeBytes <= WHOLE_VIDEO_MAX_BYTES
  const whole = useArtifactPreview(readWhole ? part.artifact : undefined)
  if (!stream.failed) {
    return {
      url: stream.url,
      posterUrl: stream.posterUrl,
      width: stream.width,
      height: stream.height,
      failed: false,
      retry: stream.retry,
    }
  }
  if (!readWhole) {
    return {
      url: undefined,
      posterUrl: undefined,
      width: undefined,
      height: undefined,
      failed: true,
      retry: undefined,
    }
  }
  return {
    url: whole.url,
    posterUrl: undefined,
    width: undefined,
    height: undefined,
    failed: whole.failed,
    retry: undefined,
  }
}

/**
 * A video the agent shared (`share_file`): a player in the reply, under its
 * file name.
 *
 * When the environment provides a poster frame, `<video>` uses `preload="none"`
 * so scrolling past unplayed videos downloads only the compact JPEG poster over
 * the tunnel instead of opening range streams. Once mounted, the underlying
 * `<video>` element is parked in a client-scoped LRU pool across virtualizer
 * unmounts, preserving buffered ranges, decoded frames, and playback position
 * with zero network requests on scroll-back.
 */
export function GeneratedVideoPart({ part }: { part: GeneratedVideo }) {
  const client = useEnvironmentClientOptional()
  const { url, posterUrl, width: grantWidth, height: grantHeight, failed, retry } =
    useVideoSource(part)
  const name = videoName(part)
  const resumeAt = useRef<{ time: number; play: boolean } | null>(null)
  // Set by a retry, cleared once the video can play: a second error in
  // between is the file, not the grant. A player renews a few times at most.
  const retrying = useRef(false)
  const retries = useRef(0)
  const [unplayable, setUnplayable] = useState(false)
  const slotRef = useRef<HTMLDivElement | null>(null)
  const artifact = part.artifact
  const sessionId = artifact?.sessionId
  const artifactId = artifact?.artifactId
  const poolKey = sessionId && artifactId ? `${sessionId}/${artifactId}` : undefined
  // The player's box is sized from the video's shape before a byte loads, so
  // a row mounted again as the reader scrolls back to it is already as tall
  // as it will be. Server-reported dimensions also size it on first mount.
  const [frame, setFrame] = useState<VideoFrame | undefined>(() => {
    if (sessionId && artifactId) {
      const remembered = videoFrames.get({ sessionId, artifactId })
      if (remembered) return remembered
    }
    return grantWidth && grantHeight ? { width: grantWidth, height: grantHeight } : undefined
  })

  useEffect(() => {
    if (grantWidth && grantHeight) {
      setFrame((current) =>
        current?.width === grantWidth && current.height === grantHeight
          ? current
          : { width: grantWidth, height: grantHeight },
      )
    }
  }, [grantHeight, grantWidth])

  const box = playerBox(frame)

  // Mount or re-attach the pooled `<video>` element so virtualizer scroll-outs
  // keep buffered ranges and decoded frames alive without re-fetching over the tunnel.
  useLayoutEffect(() => {
    const slot = slotRef.current
    if (!slot || !url || failed || unplayable) return

    const pooled = client && poolKey ? videoElementPool.acquire(client, poolKey) : null
    const video = pooled ? pooled.video : document.createElement('video')

    video.controls = true
    video.playsInline = true
    video.setAttribute('playsinline', '')
    video.setAttribute('aria-label', name)
    video.className = 'block h-full w-full object-contain'

    if (posterUrl) {
      if (video.getAttribute('poster') !== posterUrl) video.setAttribute('poster', posterUrl)
    } else if (video.hasAttribute('poster')) {
      video.removeAttribute('poster')
    }

    // With a poster available and nothing buffered yet (and not actively renewing a grant),
    // avoid eager metadata/media range requests until the user plays; during retry or once
    // buffered, use `metadata` so `loadedmetadata` and `canplay` fire normally.
    const desiredPreload =
      posterUrl && video.readyState === 0 && !retrying.current && !resumeAt.current
        ? 'none'
        : 'metadata'
    if (video.preload !== desiredPreload) video.preload = desiredPreload

    const srcChanged = video.getAttribute('src') !== url
    if (srcChanged) {
      video.setAttribute('src', url)
      // Reload when renewing an expired grant on an existing element.
      if (pooled?.reused) {
        try {
          video.load()
        } catch {
          // jsdom does not implement load().
        }
      }
    }

    if (video.parentElement !== slot) {
      slot.replaceChildren(video)
    }

    const onLoadedMetadata = () => {
      const { videoWidth: width, videoHeight: height } = video
      if (width > 0 && height > 0) {
        if (sessionId && artifactId) videoFrames.set({ sessionId, artifactId }, { width, height })
        setFrame((current) =>
          current?.width === width && current.height === height ? current : { width, height },
        )
      }
      const remembered =
        sessionId && artifactId ? playbackMemory.peek({ sessionId, artifactId }) : undefined
      const resume =
        resumeAt.current ??
        (remembered ? { time: remembered.time, play: remembered.playing } : null)
      if (!resume) return
      resumeAt.current = null
      if (sessionId && artifactId) playbackMemory.clear({ sessionId, artifactId })
      if (Math.abs(video.currentTime - resume.time) > 0.25) {
        video.currentTime = resume.time
      }
      if (resume.play) void video.play().catch(() => undefined)
    }

    const onCanPlay = () => {
      retrying.current = false
    }

    const onPlay = () => {
      if (video.preload === 'none') video.preload = 'metadata'
      if (client && poolKey) videoElementPool.pauseOthers(client, poolKey)
    }

    const onEnded = () => {
      if (sessionId && artifactId) playbackMemory.clear({ sessionId, artifactId })
    }

    const onError = () => {
      if (!retry || retrying.current || retries.current >= MAX_RETRIES) {
        if (client && poolKey) videoElementPool.release(client, poolKey)
        setUnplayable(true)
        return
      }
      retrying.current = true
      retries.current += 1
      resumeAt.current = { time: video.currentTime, play: !video.paused }
      retry()
    }

    video.addEventListener('loadedmetadata', onLoadedMetadata)
    video.addEventListener('canplay', onCanPlay)
    video.addEventListener('play', onPlay)
    video.addEventListener('ended', onEnded)
    video.addEventListener('error', onError)

    // A reused element already holds its own position and frame; clear any stale
    // playbackMemory snapshot and sync its known dimensions immediately.
    if (pooled?.reused && !srcChanged && video.readyState > 0) {
      if (sessionId && artifactId) playbackMemory.clear({ sessionId, artifactId })
    }
    if (pooled?.reused && video.videoWidth > 0 && video.videoHeight > 0) {
      const width = video.videoWidth
      const height = video.videoHeight
      if (sessionId && artifactId) videoFrames.set({ sessionId, artifactId }, { width, height })
      setFrame((current) =>
        current?.width === width && current.height === height ? current : { width, height },
      )
    }

    return () => {
      video.removeEventListener('loadedmetadata', onLoadedMetadata)
      video.removeEventListener('canplay', onCanPlay)
      video.removeEventListener('play', onPlay)
      video.removeEventListener('ended', onEnded)
      video.removeEventListener('error', onError)
      if (sessionId && artifactId) {
        if (video.currentTime > 0 && !video.ended) {
          playbackMemory.save(
            { sessionId, artifactId },
            { time: video.currentTime, playing: !video.paused },
          )
        } else {
          playbackMemory.clear({ sessionId, artifactId })
        }
      }
      if (video.parentElement === slot) {
        slot.removeChild(video)
      }
      if (client && poolKey) {
        videoElementPool.detach(client, poolKey)
      } else {
        video.pause()
      }
    }
  }, [artifactId, client, failed, name, poolKey, posterUrl, retry, sessionId, unplayable, url])

  if (failed || unplayable) {
    return (
      <div className="my-2 flex w-fit items-center gap-2 rounded-xl border border-[var(--basis-border-muted)] bg-[var(--basis-surface)] px-3 py-2 text-[11px] text-[var(--basis-text-faint)]">
        <WarningCircleIcon className="h-3.5 w-3.5" />
        {unplayable ? `${name} cannot be played in this browser` : `${name} is unavailable`}
      </div>
    )
  }

  return (
    <figure className="my-2 max-w-full" style={{ width: box.width }}>
      <div
        className={cn(
          'overflow-hidden rounded-xl border border-[var(--basis-border-muted)] bg-black shadow-sm',
          !url && 'animate-pulse bg-[var(--basis-surface)]',
        )}
        style={{ aspectRatio: box.aspectRatio }}
      >
        {url && <div ref={slotRef} className="h-full w-full" />}
      </div>
      <figcaption className="mt-1.5 flex items-center gap-1.5 text-[11px] text-[var(--basis-text-faint)]">
        <FilmStripIcon className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">{name}</span>
      </figcaption>
    </figure>
  )
}
