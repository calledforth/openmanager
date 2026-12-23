import { useCallback, useEffect, useRef } from 'react'
import type { FocusEvent } from 'react-native'

import { PasteImages, type PasteImagesNative } from '../../modules/paste-images'
import type { CapturedPhoto } from './model'

/**
 * Images pasted into the message field, each attached as a photo is. The
 * field is watched from its focus, which nothing can be pasted without and
 * which says which native field it is; the result goes to its `onFocus`.
 */
export function usePastedImages(
  onPhoto: (photo: CapturedPhoto) => void,
  native: PasteImagesNative | null = PasteImages,
): (event: FocusEvent) => void {
  const field = useRef<number | null>(null)
  const attach = useRef(onPhoto)
  useEffect(() => {
    attach.current = onPhoto
  }, [onPhoto])
  useEffect(() => {
    const listening = native?.addListener('onPasteImages', (pasted) => {
      // Another page's field is that page's to answer for.
      if (pasted.field !== field.current) return
      for (const image of pasted.images) {
        const copied = native.copied(image.uri)
        attach.current({
          ...image,
          ready: async () => {
            const failure = await copied
            if (failure) throw new Error(failure)
          },
        })
      }
    })
    return () => listening?.remove()
  }, [native])
  return useCallback(
    (event) => {
      field.current = event.nativeEvent.target
      // Not watched, the field still takes text.
      native?.watch(field.current).catch(() => {})
    },
    [native],
  )
}
