import { useContext, useEffect, useMemo } from 'react'
import {
  ActiveThreadStoresContext,
  useEnvironmentClientOptional,
  type ArtifactSource,
  type MessageContentStore,
  type MessagePart,
  type StreamingMessageSource,
  type UIMessage,
} from '@openmanager/app-core/logic'

import { prefetchImages } from '../lib/image-loader'

type ThreadStores = {
  streamingStore: StreamingMessageSource
  messageContentStore: MessageContentStore
}

/** The stored images a message's parts show, by parts: parts read once are not read again. */
const byParts = new WeakMap<readonly MessagePart[], readonly ArtifactSource[]>()
const NONE: readonly ArtifactSource[] = []
/**
 * How many of the newest images a chat reads ahead: a session of a few
 * hundred screenshots would otherwise pull them all over a phone's data.
 * Older ones are read as the reader scrolls to them.
 */
export const PREFETCH_IMAGES = 24

function imagesOf(parts: readonly MessagePart[] | undefined): readonly ArtifactSource[] {
  if (!parts || parts.length === 0) return NONE
  const known = byParts.get(parts)
  if (known) return known
  let found: ArtifactSource[] | undefined
  for (const part of parts) {
    if (part.type !== 'image' || typeof part.url === 'string') continue
    const artifact = part.artifact as ArtifactSource | undefined
    if (!artifact?.artifactId) continue
    ;(found ??= []).push(artifact)
  }
  const images = found ?? NONE
  byParts.set(parts, images)
  return images
}

/** Every stored image of a transcript, newest first: the order a chat that opens at its end needs them. */
export function transcriptImages(
  stores: ThreadStores,
  messages: readonly UIMessage[],
): ArtifactSource[] {
  const images: ArtifactSource[] = []
  for (let at = messages.length - 1; at >= 0; at -= 1) {
    const id = messages[at]!.externalId
    const own = imagesOf(
      stores.messageContentStore.get(id)?.parts ?? stores.streamingStore.get(id)?.parts,
    )
    for (let each = own.length - 1; each >= 0; each -= 1) images.push(own[each]!)
  }
  return images
}

/**
 * Reads the transcript's images onto the phone as soon as they are
 * known, not when their rows scroll into view: the rows above the tail are not
 * even drawn until the reader nears them, and over the tunnel each image
 * takes about a second. Run again only when the set of images changes, not
 * on every streamed token.
 */
export function usePrefetchImages(messages: readonly UIMessage[]) {
  const client = useEnvironmentClientOptional()
  const stores = useContext(ActiveThreadStoresContext)
  const environmentId = client?.getState().environment?.environmentId
  const images = stores ? transcriptImages(stores, messages).slice(0, PREFETCH_IMAGES) : []
  const signature = images.map((image) => image.artifactId).join(',')
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the signature names the images
  const wanted = useMemo(() => images, [signature])
  useEffect(() => {
    if (!client?.fetchArtifact || wanted.length === 0) return
    prefetchImages((input) => client.fetchArtifact!(input), environmentId, wanted)
  }, [client, environmentId, wanted])
}
