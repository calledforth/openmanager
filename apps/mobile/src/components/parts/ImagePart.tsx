import { ImageBrokenIcon } from 'phosphor-react-native'
import { useEffect, useState } from 'react'
import { Image, type ImageLoadEventData, type NativeSyntheticEvent } from 'react-native'
import { useEnvironmentClientOptional, type ArtifactSource } from '@openmanager/app-core/logic'

import {
  artifactKey,
  imageReader,
  loadImage,
  shownImage,
  type ImageVariant,
} from '../../lib/image-loader'
import { usePhoneTheme } from '../../theme/ThemeProvider'
import { tap } from '../../ui/haptics'
import { Press } from '../../ui/Press'

/** An image of the transcript: a URL the part carries, or stored bytes to read through the environment. */
export interface GalleryImage {
  id: string
  url?: string
  artifact?: ArtifactSource
  name?: string
}

/** The key a transcript tile keeps across an echo and the message that confirms it (web's). */
export const imageKey = (image: GalleryImage) =>
  image.artifact ? `artifact:${image.artifact.artifactId}` : image.id

export const imageName = (image: GalleryImage) => image.name?.trim() || 'Image'

export interface ImageSource {
  /** Something the native image view can show; undefined while on its way or when it cannot be read. */
  uri: string | undefined
  /** The environment could not give the bytes. */
  failed: boolean
}

const WAITING: ImageSource = { uri: undefined, failed: false }
const UNREADABLE: ImageSource = { uri: undefined, failed: true }

/**
 * What an image shows: its own URL, or its stored bytes, from the phone when
 * they are here (`image-loader.ts`) and else read through the environment
 * ahead of any image only read ahead of the reader. A tile shows the
 * `preview`, scaled to the screen; the viewer the `original`, with the
 * preview in its place until the original is here.
 */
export function useImageSource(
  image: Pick<GalleryImage, 'url' | 'artifact'>,
  variant: ImageVariant = 'preview',
): ImageSource {
  const client = useEnvironmentClientOptional()
  const environmentId = client?.getState().environment?.environmentId
  const artifact = image.url ? undefined : image.artifact
  const key = artifact ? `${artifactKey(artifact)}#${variant}` : null
  const sessionId = artifact?.sessionId
  const draftId = artifact?.draftId
  const artifactId = artifact?.artifactId
  const [fetched, setFetched] = useState<{ key: string; uri: string | null } | null>(null)
  // Read before, in this run or an earlier one: shown at once.
  const here = artifact ? shownImage(environmentId, artifact, variant) : undefined
  // While the original is on its way, the viewer shows the preview it has.
  const standIn =
    artifact && variant === 'original' && here === undefined
      ? shownImage(environmentId, artifact, 'preview')
      : undefined
  useEffect(() => {
    if (!key || !artifactId || here !== undefined) return
    const target: ArtifactSource =
      draftId !== undefined ? { draftId, artifactId } : { sessionId: sessionId!, artifactId }
    // Not called off when the tile goes: the read lands on the phone for next time.
    let live = true
    loadImage(client ? imageReader(client) : undefined, environmentId, target, 'now', variant).then(
      (uri) => {
        if (live) setFetched({ key, uri })
      },
      () => {
        if (live) setFetched({ key, uri: null })
      },
    )
    return () => {
      live = false
    }
  }, [artifactId, client, draftId, environmentId, here, key, sessionId, variant])

  if (image.url) return { uri: image.url, failed: false }
  if (!key) return UNREADABLE
  if (here !== undefined) return { uri: here, failed: false }
  if (fetched?.key === key && fetched.uri !== null) return { uri: fetched.uri, failed: false }
  if (standIn !== undefined) return { uri: standIn, failed: false }
  if (fetched?.key === key) return UNREADABLE
  return WAITING
}

/**
 * One image of a gallery, `width` by `height`: the picture once it is here,
 * a fill while it is on its way, a broken-image glyph when it cannot be
 * read. A tap hands it to the gallery's viewer.
 */
export function ImageTile({
  image,
  width,
  height,
  radius = 10,
  onPress,
  onNaturalSize,
}: {
  image: GalleryImage
  width: number
  height: number
  radius?: number
  onPress: () => void
  /** The picture's own size, once it has loaded. */
  onNaturalSize?: (width: number, height: number) => void
}) {
  const theme = usePhoneTheme()
  const { uri, failed } = useImageSource(image)
  const name = imageName(image)
  return (
    <Press
      accessibilityRole="imagebutton"
      accessibilityLabel={uri ? name : failed ? `${name} is unavailable` : `Loading ${name}`}
      accessibilityHint={uri ? 'Opens the image full size' : undefined}
      accessibilityState={{ disabled: !uri }}
      disabled={!uri}
      onPress={() => {
        tap()
        onPress()
      }}
      style={({ pressed }) => ({
        width,
        height,
        borderRadius: radius,
        overflow: 'hidden',
        backgroundColor: theme.hover,
        alignItems: 'center',
        justifyContent: 'center',
        opacity: pressed ? 0.85 : 1,
      })}
    >
      {uri ? (
        <Image
          source={{ uri }}
          resizeMode="cover"
          style={{ width, height }}
          accessibilityIgnoresInvertColors
          onLoad={
            onNaturalSize
              ? (event: NativeSyntheticEvent<ImageLoadEventData>) =>
                  onNaturalSize(event.nativeEvent.source.width, event.nativeEvent.source.height)
              : undefined
          }
        />
      ) : failed ? (
        <ImageBrokenIcon size={20} color={theme.faint} />
      ) : null}
    </Press>
  )
}
