import { useCallback, useEffect, useState } from 'react'
import { isEnvironmentClientError, type EnvironmentClient } from '@openmanager/environment-client'
import { useEnvironmentClientOptional } from '../providers/environment-client'

export type ArtifactStream = {
  /** A URL a media player streams from; absent while it is asked for. */
  url?: string
  /** Optional compact JPEG poster frame URL, served under the same media grant. */
  posterUrl?: string
  /** Upright display width in pixels, when reported by the environment. */
  width?: number
  /** Upright display height in pixels, when reported by the environment. */
  height?: number
  /** Duration in seconds, when reported by the environment. */
  durationSeconds?: number
  /** It cannot be streamed: the artifact is gone, or asking kept failing. */
  failed: boolean
  /**
   * This client has no way to ask for a stream at all (an older or a
   * desktop client), as opposed to one that asked and was refused.
   */
  unsupported: boolean
  /** Ask for a new URL, as a player whose URL expired mid-video does. */
  retry: () => void
}

type Target = { sessionId: string; artifactId: string }
type Grant = {
  url: string
  expiresAt: number
  posterUrl?: string
  width?: number
  height?: number
  durationSeconds?: number
}

/** A grant this close to expiring is not handed to a new player. */
const GRANT_MARGIN_MS = 5 * 60_000
/**
 * Waits before asking again after a failure that may pass (the socket is
 * reconnecting, a request dropped). After the last, the stream has failed.
 */
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000]

/**
 * Grants by client, then by artifact. A transcript re-lays a turn out when it
 * settles, and the player is mounted anew: it gets the URL it already had, so
 * it carries on rather than asking the environment again. Grants belong to
 * the credential that asked, so they are never shared across clients.
 */
const grants = new WeakMap<EnvironmentClient, Map<string, Grant>>()
/** In-flight grant requests deduplicated per client + artifact so rapid scroll remounts share one round trip. */
const inflightGrants = new WeakMap<EnvironmentClient, Map<string, Promise<Grant>>>()

const keyOf = (target: Target) => `${target.sessionId}/${target.artifactId}`

function heldGrant(client: EnvironmentClient, key: string): Grant | undefined {
  const grant = grants.get(client)?.get(key)
  return grant && grant.expiresAt - Date.now() > GRANT_MARGIN_MS ? grant : undefined
}

function storeGrant(client: EnvironmentClient, target: Target, grant: Grant) {
  const key = keyOf(target)
  const byKey = grants.get(client) ?? new Map<string, Grant>()
  grants.set(client, byKey)
  byKey.set(key, grant)
  if (grant.width && grant.height) {
    videoFrames.set(target, { width: grant.width, height: grant.height })
  }
  if (grant.durationSeconds && grant.durationSeconds > 0) {
    videoDurations.set(target, grant.durationSeconds)
  }
}

function requestGrant(
  client: EnvironmentClient,
  target: Target,
  fresh: boolean,
): Promise<Grant> {
  const key = keyOf(target)
  let byKey = inflightGrants.get(client)
  if (!fresh) {
    const existing = byKey?.get(key)
    if (existing) return existing
  }
  const promise = client.artifactStreamUrl!(target).then((grant) => {
    storeGrant(client, target, grant)
    return grant
  })
  if (!fresh) {
    if (!byKey) {
      byKey = new Map<string, Promise<Grant>>()
      inflightGrants.set(client, byKey)
    }
    byKey.set(key, promise)
    const clear = () => {
      if (byKey?.get(key) === promise) byKey.delete(key)
    }
    promise.then(clear, clear)
  }
  return promise
}

/** Whether asking again could get a different answer. */
const mayPass = (error: unknown) =>
  !isEnvironmentClientError(error) || error.code === 'unavailable' || error.code === 'internal'

type State = {
  key?: string
  url?: string
  posterUrl?: string
  width?: number
  height?: number
  durationSeconds?: number
  failed: boolean
  unsupported: boolean
}
const WAITING: State = { failed: false, unsupported: false }

function stateFromGrant(key: string, grant: Grant): State {
  return {
    key,
    url: grant.url,
    posterUrl: grant.posterUrl,
    width: grant.width,
    height: grant.height,
    durationSeconds: grant.durationSeconds,
    failed: false,
    unsupported: false,
  }
}

/**
 * A streaming URL for a session's artifact (`artifactStreamUrl`), for a
 * player that reads it in ranges as it plays, rather than the whole file up
 * front. Asked for while the view is on screen (unless `enabled` is false, in
 * which case any already-held grant is still returned synchronously); a
 * failure that may pass is asked again, with growing waits, before the stream
 * counts as failed.
 */
export function useArtifactStream(
  artifact: Target | undefined,
  options?: { enabled?: boolean },
): ArtifactStream {
  const enabled = options?.enabled ?? true
  const client = useEnvironmentClientOptional()
  const sessionId = artifact?.sessionId
  const artifactId = artifact?.artifactId
  const key = sessionId && artifactId ? keyOf({ sessionId, artifactId }) : undefined
  // `fresh` skips a held grant: the player said the one it had stopped working.
  const [request, setRequest] = useState({ count: 0, fresh: false, failures: 0 })
  const [state, setState] = useState<State>(() => {
    const held = client && key ? heldGrant(client, key) : undefined
    return held ? stateFromGrant(key!, held) : WAITING
  })

  useEffect(() => {
    if (!sessionId || !artifactId) return
    const current = keyOf({ sessionId, artifactId })
    const held = request.fresh ? undefined : client ? heldGrant(client, current) : undefined
    if (held) {
      setState((previous) =>
        previous.key === current &&
        previous.url === held.url &&
        previous.posterUrl === held.posterUrl
          ? previous
          : stateFromGrant(current, held),
      )
      return
    }
    if (!enabled) return
    if (!client?.artifactStreamUrl) {
      setState({ key: current, failed: true, unsupported: true })
      return
    }
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    requestGrant(client, { sessionId, artifactId }, request.fresh).then(
      (grant) => {
        if (!cancelled) {
          setState(stateFromGrant(current, grant))
          if (request.fresh) {
            setRequest((previous) =>
              previous.fresh ? { ...previous, fresh: false, failures: 0 } : previous,
            )
          }
        }
      },
      (error: unknown) => {
        if (cancelled) return
        const wait = mayPass(error) ? BACKOFF_MS[request.failures] : undefined
        if (wait === undefined) {
          setState({ key: current, failed: true, unsupported: false })
          return
        }
        timer = setTimeout(
          () =>
            setRequest((previous) => ({
              count: previous.count + 1,
              fresh: previous.fresh,
              failures: previous.failures + 1,
            })),
          wait,
        )
      },
    )
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [artifactId, client, enabled, request, sessionId])

  // A client that comes back (a new socket) or a different artifact starts the request state over.
  useEffect(() => {
    setRequest((previous) =>
      previous.failures === 0 && !previous.fresh
        ? previous
        : { ...previous, fresh: false, failures: 0 },
    )
  }, [client, key])

  const retry = useCallback(
    () => setRequest((previous) => ({ count: previous.count + 1, fresh: true, failures: 0 })),
    [],
  )
  // A view reused for another artifact must not play the previous one.
  return state.key === key ? { ...state, retry } : { ...WAITING, retry }
}

export type VideoFrame = { width: number; height: number }

/**
 * Each shared video's frame size, by artifact, once a player or stream grant
 * has reported it. The transcript unmounts rows that scroll out of view and
 * mounts them anew on the way back; a player that already knows its shape lays
 * out at its final size at once, rather than as a default box that grows when
 * the video loads (which moves everything below it under a reader scrolling past).
 */
const frames = new Map<string, VideoFrame>()
const FRAMES_KEPT = 200

export const videoFrames = {
  get(artifact: Target): VideoFrame | undefined {
    return frames.get(keyOf(artifact))
  },
  set(artifact: Target, frame: VideoFrame) {
    if (!(frame.width > 0 && frame.height > 0)) return
    const key = keyOf(artifact)
    frames.delete(key)
    frames.set(key, frame)
    if (frames.size > FRAMES_KEPT) frames.delete(frames.keys().next().value!)
  },
}

/** Remembered duration in seconds per video artifact, so cards show length immediately. */
const durations = new Map<string, number>()
const DURATIONS_KEPT = 200

export const videoDurations = {
  get(artifact: Target): number | undefined {
    return durations.get(keyOf(artifact))
  },
  set(artifact: Target, seconds: number) {
    if (!(seconds > 0 && Number.isFinite(seconds))) return
    const key = keyOf(artifact)
    durations.delete(key)
    durations.set(key, seconds)
    if (durations.size > DURATIONS_KEPT) durations.delete(durations.keys().next().value!)
  },
}

export type PlaybackPosition = { time: number; playing: boolean }

/**
 * Where each shared video was when its player went away, by artifact. A turn
 * that settles re-lays its parts out and mounts the player anew; the new one
 * picks up here, so a video the reader started keeps playing.
 */
const positions = new Map<string, PlaybackPosition & { at: number }>()
const POSITIONS_KEPT = 50
/**
 * A player mounted this soon after the last went away is the same one moved:
 * it plays on. Later (the reader left the session and came back) it waits,
 * where it was, to be played.
 */
const MOVED_WITHIN_MS = 2_000

export const playbackMemory = {
  save(artifact: Target, position: PlaybackPosition) {
    const key = keyOf(artifact)
    positions.delete(key)
    positions.set(key, { ...position, at: Date.now() })
    if (positions.size > POSITIONS_KEPT) positions.delete(positions.keys().next().value!)
  },
  /** Read the remembered position without deleting it (call `clear` once applied). */
  peek(artifact: Target): PlaybackPosition | undefined {
    const position = positions.get(keyOf(artifact))
    if (!position) return undefined
    return {
      time: position.time,
      playing: position.playing && Date.now() - position.at < MOVED_WITHIN_MS,
    }
  },
  /** Remove a remembered position once it has been restored or the video ended. */
  clear(artifact: Target) {
    positions.delete(keyOf(artifact))
  },
  /** The position to resume from, once: a later mount starts from the top. */
  take(artifact: Target): PlaybackPosition | undefined {
    const result = this.peek(artifact)
    positions.delete(keyOf(artifact))
    return result
  },
}
