import { requireOptionalNativeModule } from 'expo'

/** An image pasted into a text field, copied to a file of the app's own. */
export interface PastedImage {
  uri: string
  name: string
  mimeType: string
}

export interface PastedImages {
  /** The native tag of the text field they were pasted into. */
  field: number
  images: PastedImage[]
}

/**
 * Images pasted into a text field (Android only; see
 * `android/.../PasteImagesModule.kt`): React Native's own takes text alone.
 * Null where the module is not built in: the web export, tests, iOS.
 */
export interface PasteImagesNative {
  addListener(event: 'onPasteImages', listener: (pasted: PastedImages) => void): { remove(): void }
  /** From now on, images pasted into this text field arrive as `onPasteImages`. */
  watch(field: number): Promise<void>
}

export const PasteImages = requireOptionalNativeModule<PasteImagesNative>('PasteImages')
