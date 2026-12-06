import { mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { decode as decodeJpeg, encode as encodeJpeg } from 'jpeg-js'
import { PNG } from 'pngjs'
import type { PreviewAnswer, PreviewJob } from './image-preview-worker.ts'
import type { Logger } from './logger.ts'

/*
 * A smaller copy of a stored image, for the chat's tiles. Over a tunnel a
 * device reads an image at the link's pace, and a full-size screenshot is
 * megabytes of PNG that a tile a few hundred points wide shows a fraction of.
 * A preview is the picture scaled to fit a phone's screen and kept as JPEG
 * (PNG when it has transparency), usually a tenth of the bytes or less. The
 * original is still what the viewer and a download read.
 *
 * Compressing the response would not help: PNG and JPEG already are.
 */

/** A preview fits in this box, at a phone's full screen width. */
export const PREVIEW_MAX_WIDTH = 1280
export const PREVIEW_MAX_HEIGHT = 1920
/** An image this small is sent as it is: its preview would save little. */
export const PREVIEW_MIN_SOURCE_BYTES = 160 * 1024
/** Larger pictures are not decoded here; they are sent whole. */
const MAX_SOURCE_PIXELS = 40_000_000
const JPEG_QUALITY = 80
/** A preview must be at most this share of the original to be worth keeping. */
const WORTH_KEEPING = 0.75

export type PreviewImage = { bytes: Buffer; mimeType: 'image/jpeg' | 'image/png' }
export type PreviewFile = { path: string; sizeBytes: number; mimeType: 'image/jpeg' | 'image/png' }

/** A picture's size from its header, without decoding it: PNG and baseline or progressive JPEG. */
export function imageDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  // PNG: the signature, then IHDR's width and height.
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return { width: view.getUint32(16), height: view.getUint32(20) }
  }
  // JPEG: walk the markers to the first start of frame.
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined
  let at = 2
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return undefined
    const marker = bytes[at + 1]!
    if (marker === 0xff) {
      at += 1
      continue
    }
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!
    const isFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isFrame) {
      return {
        height: (bytes[at + 5]! << 8) | bytes[at + 6]!,
        width: (bytes[at + 7]! << 8) | bytes[at + 8]!,
      }
    }
    at += 2 + length
  }
  return undefined
}

/** The EXIF orientation of a JPEG (1 to 8), 1 when it names none. */
export function jpegOrientation(bytes: Uint8Array): number {
  let at = 2
  while (at + 4 < bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!
    if (marker === 0xda) break
    // APP1 "Exif\0\0", then a TIFF header.
    if (
      marker === 0xe1 &&
      bytes[at + 4] === 0x45 &&
      bytes[at + 5] === 0x78 &&
      bytes[at + 6] === 0x69 &&
      bytes[at + 7] === 0x66
    ) {
      const tiff = at + 10
      if (tiff + 8 > bytes.length) return 1
      const little = bytes[tiff] === 0x49
      const u16 = (offset: number) =>
        little
          ? bytes[offset]! | (bytes[offset + 1]! << 8)
          : (bytes[offset]! << 8) | bytes[offset + 1]!
      const u32 = (offset: number) =>
        little
          ? (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)) +
            bytes[offset + 3]! * 0x1000000
          : bytes[offset]! * 0x1000000 +
            ((bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!)
      const ifd = tiff + u32(tiff + 4)
      if (ifd + 2 > bytes.length) return 1
      const entries = u16(ifd)
      for (let entry = 0; entry < entries; entry += 1) {
        const offset = ifd + 2 + entry * 12
        if (offset + 12 > bytes.length) return 1
        if (u16(offset) === 0x0112) {
          const value = u16(offset + 8)
          return value >= 1 && value <= 8 ? value : 1
        }
      }
      return 1
    }
    at += 2 + length
  }
  return 1
}

/** The size a preview of a `width` by `height` picture is drawn at; its own when it already fits. */
export function previewDimensions(width: number, height: number) {
  const scale = Math.min(1, PREVIEW_MAX_WIDTH / width, PREVIEW_MAX_HEIGHT / height)
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

/** For each output index, the source indices it covers and how much of each. */
function coverage(source: number, target: number) {
  const scale = source / target
  const start = new Int32Array(target)
  const count = new Int32Array(target)
  const weights: number[] = []
  const offset = new Int32Array(target)
  for (let at = 0; at < target; at += 1) {
    const from = at * scale
    const to = Math.min(source, (at + 1) * scale)
    const first = Math.floor(from)
    const last = Math.min(source - 1, Math.ceil(to) - 1)
    start[at] = first
    count[at] = last - first + 1
    offset[at] = weights.length
    for (let index = first; index <= last; index += 1) {
      weights.push(Math.min(to, index + 1) - Math.max(from, index))
    }
  }
  return { start, count, offset, weights: Float64Array.from(weights), scale }
}

/**
 * Scale an RGBA picture down by area: every output pixel is the average of
 * the source it covers, weighted by alpha, which keeps text legible where
 * nearest-neighbour would drop strokes. One output row is built at a time.
 */
export function resizeRgba(
  source: Uint8Array,
  sourceWidth: number,
  sourceHeight: number,
  width: number,
  height: number,
): { data: Uint8Array; opaque: boolean } {
  const across = coverage(sourceWidth, width)
  const down = coverage(sourceHeight, height)
  const area = across.scale * down.scale
  const out = new Uint8Array(width * height * 4)
  const sums = new Float64Array(width * 4)
  let opaque = true
  for (let y = 0; y < height; y += 1) {
    sums.fill(0)
    const rowStart = down.start[y]!
    for (let row = 0; row < down.count[y]!; row += 1) {
      const rowWeight = down.weights[down.offset[y]! + row]!
      const base = (rowStart + row) * sourceWidth * 4
      for (let x = 0; x < width; x += 1) {
        const columnStart = across.start[x]!
        const columns = across.count[x]!
        const weightAt = across.offset[x]!
        let r = 0
        let g = 0
        let b = 0
        let a = 0
        for (let column = 0; column < columns; column += 1) {
          const weight = across.weights[weightAt + column]!
          const pixel = base + (columnStart + column) * 4
          const alpha = source[pixel + 3]! * weight
          r += source[pixel]! * alpha
          g += source[pixel + 1]! * alpha
          b += source[pixel + 2]! * alpha
          a += alpha
        }
        const at = x * 4
        sums[at] += r * rowWeight
        sums[at + 1] += g * rowWeight
        sums[at + 2] += b * rowWeight
        sums[at + 3] += a * rowWeight
      }
    }
    const outRow = y * width * 4
    for (let x = 0; x < width; x += 1) {
      const at = x * 4
      const alphaSum = sums[at + 3]!
      const alpha = Math.round(alphaSum / area)
      if (alpha < 255) opaque = false
      if (alphaSum > 0) {
        out[outRow + at] = Math.round(sums[at]! / alphaSum)
        out[outRow + at + 1] = Math.round(sums[at + 1]! / alphaSum)
        out[outRow + at + 2] = Math.round(sums[at + 2]! / alphaSum)
      }
      out[outRow + at + 3] = Math.min(255, alpha)
    }
  }
  return { data: out, opaque }
}

/** Turn an RGBA picture upright as EXIF orientation `orientation` says it was taken. */
export function orientRgba(
  data: Uint8Array,
  width: number,
  height: number,
  orientation: number,
): { data: Uint8Array; width: number; height: number } {
  if (orientation <= 1 || orientation > 8) return { data, width, height }
  const swap = orientation >= 5
  const outWidth = swap ? height : width
  const outHeight = swap ? width : height
  const out = new Uint8Array(data.length)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let tx: number
      let ty: number
      switch (orientation) {
        case 2:
          tx = width - 1 - x
          ty = y
          break
        case 3:
          tx = width - 1 - x
          ty = height - 1 - y
          break
        case 4:
          tx = x
          ty = height - 1 - y
          break
        case 5:
          tx = y
          ty = x
          break
        case 6:
          tx = height - 1 - y
          ty = x
          break
        case 7:
          tx = height - 1 - y
          ty = width - 1 - x
          break
        default:
          tx = y
          ty = width - 1 - x
          break
      }
      const from = (y * width + x) * 4
      const to = (ty * outWidth + tx) * 4
      out[to] = data[from]!
      out[to + 1] = data[from + 1]!
      out[to + 2] = data[from + 2]!
      out[to + 3] = data[from + 3]!
    }
  }
  return { data: out, width: outWidth, height: outHeight }
}

type Decoded = { rgba: Uint8Array; width: number; height: number }

/** The picture, when it is one a preview is made of. */
function decodeSource(bytes: Buffer, type: string): Decoded | undefined {
  if (bytes.length < PREVIEW_MIN_SOURCE_BYTES) return undefined
  if (type !== 'image/png' && type !== 'image/jpeg') return undefined
  const size = imageDimensions(bytes)
  if (!size || size.width <= 0 || size.height <= 0) return undefined
  if (size.width * size.height > MAX_SOURCE_PIXELS) return undefined
  if (type === 'image/png') {
    const png = PNG.sync.read(bytes)
    return { rgba: png.data, width: png.width, height: png.height }
  }
  const jpeg = decodeJpeg(bytes, {
    useTArray: true,
    formatAsRGBA: true,
    maxResolutionInMP: MAX_SOURCE_PIXELS / 1_000_000,
    maxMemoryUsageInMB: 512,
  })
  return { rgba: jpeg.data, width: jpeg.width, height: jpeg.height }
}

type Shrunk = { data: Uint8Array; width: number; height: number; opaque: boolean; resized: boolean }

function shrink(source: Decoded, bytes: Buffer, type: string): Shrunk {
  const target = previewDimensions(source.width, source.height)
  const resized = target.width !== source.width || target.height !== source.height
  const picture = resized
    ? resizeRgba(source.rgba, source.width, source.height, target.width, target.height)
    : { data: source.rgba, opaque: isOpaque(source.rgba) }
  if (type !== 'image/jpeg') return { ...picture, ...target, resized }
  const upright = orientRgba(picture.data, target.width, target.height, jpegOrientation(bytes))
  return { ...upright, opaque: true, resized }
}

function encode(picture: Shrunk, originalBytes: number): PreviewImage | undefined {
  // A transparent picture already at its size has nothing a preview could save.
  if (!picture.opaque && !picture.resized) return undefined
  const { data, width, height } = picture
  const out: PreviewImage = picture.opaque
    ? { bytes: encodeJpeg({ data, width, height }, JPEG_QUALITY).data, mimeType: 'image/jpeg' }
    : {
        bytes: PNG.sync.write(
          Object.assign(new PNG({ width, height }), { data: Buffer.from(data) }),
          { colorType: 6 },
        ),
        mimeType: 'image/png',
      }
  return out.bytes.length <= originalBytes * WORTH_KEEPING ? out : undefined
}

/**
 * The preview of an image's bytes, or undefined when the original should be
 * sent: a format this cannot read (WebP, GIF), a picture too large to decode
 * here, or one whose preview would not be much smaller. Synchronous and
 * CPU-bound; `createImagePreviews` runs it on a worker thread, one image at a time.
 */
export function renderPreview(bytes: Buffer, mimeType: string): PreviewImage | undefined {
  const type = mimeType.toLowerCase()
  const decoded = decodeSource(bytes, type)
  return decoded ? encode(shrink(decoded, bytes, type), bytes.length) : undefined
}

/**
 * Where previews are made: a worker thread, so decoding a photo (a second or
 * more of script) never holds the event loop every client's connection runs
 * on. Started on the first image and stopped after a quiet spell, which hands
 * back the memory a large picture took. One image at a time.
 */
const WORKER_IDLE_MS = 30_000

/** The worker could not make it: not the image's fault, so nothing is kept for it. */
class WorkerUnavailable extends Error {}

/**
 * The worker's code. The standalone build bundles it in as a string (one
 * file, no worker script beside it); otherwise it is the module beside this
 * one, `.ts` when run from source and `.js` when built.
 */
declare const __IMAGE_PREVIEW_WORKER__: string | undefined

function spawnPreviewWorker(): Worker {
  if (typeof __IMAGE_PREVIEW_WORKER__ === 'string') {
    return new Worker(__IMAGE_PREVIEW_WORKER__, { eval: true })
  }
  const extension = import.meta.url.endsWith('.ts') ? '.ts' : '.js'
  return new Worker(new URL(`./image-preview-worker${extension}`, import.meta.url))
}

function createPreviewWorker() {
  let worker: Worker | undefined
  let idle: NodeJS.Timeout | undefined
  let nextId = 0
  const pending = new Map<
    number,
    { resolve: (answer: PreviewAnswer) => void; reject: (error: Error) => void }
  >()

  const failAll = (error: Error) => {
    for (const job of pending.values()) job.reject(error)
    pending.clear()
  }
  const start = () => {
    const started = spawnPreviewWorker()
    started.unref()
    started.on('message', (answer: PreviewAnswer) => {
      const job = pending.get(answer.id)
      pending.delete(answer.id)
      job?.resolve(answer)
    })
    started.on('error', (error) => {
      failAll(new WorkerUnavailable(error.message))
    })
    started.on('exit', () => {
      if (worker === started) worker = undefined
      failAll(new WorkerUnavailable('The preview worker stopped.'))
    })
    return started
  }

  return {
    render(path: string, mimeType: string): Promise<PreviewAnswer> {
      clearTimeout(idle)
      worker ??= start()
      const id = (nextId += 1)
      const answered = new Promise<PreviewAnswer>((resolve, reject) => {
        pending.set(id, { resolve, reject })
      })
      worker.postMessage({ id, path, mimeType } satisfies PreviewJob)
      const settle = () => {
        if (pending.size > 0 || !worker) return
        const stopping = worker
        idle = setTimeout(() => {
          if (worker === stopping && pending.size === 0) {
            worker = undefined
            void stopping.terminate()
          }
        }, WORKER_IDLE_MS)
        idle.unref()
      }
      answered.then(settle, settle)
      return answered
    },
  }
}

const previewWorker = createPreviewWorker()

/** `renderPreview` of a stored file, run on the worker. */
async function renderPreviewOffThread(path: string, mimeType: string) {
  const answer = await previewWorker.render(path, mimeType)
  if ('error' in answer) throw new Error(answer.error)
  if (!answer.bytes) return undefined
  const bytes = Buffer.from(answer.bytes.buffer, answer.bytes.byteOffset, answer.bytes.byteLength)
  return { bytes, mimeType: answer.mimeType } satisfies PreviewImage
}

function isOpaque(rgba: Uint8Array) {
  for (let at = 3; at < rgba.length; at += 4) if (rgba[at] !== 255) return false
  return true
}

const EXTENSIONS = { 'image/jpeg': 'jpg', 'image/png': 'png' } as const
/** Kept for an image that has no preview, so it is not decoded again. */
const NONE = 'none'

/**
 * Previews kept beside the store's bytes, in `<directory>/previews`, made the
 * first time one is asked for (or ahead, `warm`) and never again: an
 * artifact's bytes never change. One is made at a time, on a worker thread,
 * so a burst of tiles never holds the event loop.
 */
export function createImagePreviews(options: { directory: string; log?: Logger }) {
  const folder = join(options.directory, 'previews')
  mkdirSync(folder, { recursive: true })
  const making = new Map<string, Promise<PreviewFile | undefined>>()
  /** Images the worker could not make a preview of in this run. */
  const unavailable = new Set<string>()
  let queue: Promise<unknown> = Promise.resolve()

  const kept = (artifactId: string): PreviewFile | undefined | null => {
    for (const [mimeType, extension] of Object.entries(EXTENSIONS)) {
      const path = join(folder, `${artifactId}.${extension}`)
      try {
        const found = statSync(path)
        if (found.isFile() && found.size > 0) {
          return { path, sizeBytes: found.size, mimeType: mimeType as PreviewFile['mimeType'] }
        }
      } catch {
        // Not this one.
      }
    }
    try {
      statSync(join(folder, `${artifactId}.${NONE}`))
      return undefined
    } catch {
      return null
    }
  }

  const make = (
    artifactId: string,
    source: { path: string; mimeType: string },
  ): Promise<PreviewFile | undefined> => {
    const run = queue.then(async () => {
      let preview: PreviewImage | undefined
      try {
        preview = await renderPreviewOffThread(source.path, source.mimeType)
      } catch (error) {
        options.log?.('debug', 'image preview could not be made', {
          reason: error instanceof Error ? error.message : 'unknown',
        })
        // The worker went (a picture too large for its memory, or no worker
        // at all): the original is sent this time, and this run does not try
        // that image again.
        if (error instanceof WorkerUnavailable) {
          unavailable.add(artifactId)
          return undefined
        }
        preview = undefined
      }
      const name = preview
        ? `${artifactId}.${EXTENSIONS[preview.mimeType]}`
        : `${artifactId}.${NONE}`
      const partial = join(folder, `${name}.part`)
      try {
        writeFileSync(partial, preview?.bytes ?? '')
        renameSync(partial, join(folder, name))
      } catch {
        rmSync(partial, { force: true })
      }
      return preview
        ? {
            path: join(folder, name),
            sizeBytes: preview.bytes.length,
            mimeType: preview.mimeType,
          }
        : undefined
    })
    queue = run.catch(() => undefined)
    return run
  }

  /**
   * The preview of an artifact's image, or undefined when the original is
   * what to send. `source` is the stored file, as the store answers it.
   */
  const get = (
    artifactId: string,
    source: { path: string; mimeType: string },
  ): Promise<PreviewFile | undefined> => {
    if (!/^[0-9a-f-]{36}$/i.test(artifactId)) return Promise.resolve(undefined)
    const found = kept(artifactId)
    if (found !== null) return Promise.resolve(found)
    if (unavailable.has(artifactId)) return Promise.resolve(undefined)
    const pending = making.get(artifactId)
    if (pending) return pending
    const made = make(artifactId, source).finally(() => making.delete(artifactId))
    making.set(artifactId, made)
    return made
  }

  return {
    get,
    /** Make it now, so the first device to ask finds it ready. */
    warm(artifactId: string, source: { path: string; mimeType: string }) {
      if (!source.mimeType.startsWith('image/')) return
      void get(artifactId, source).catch(() => undefined)
    },
    /** The artifact's bytes went: its preview goes with them. */
    remove(artifactId: string) {
      if (!/^[0-9a-f-]{36}$/i.test(artifactId)) return
      for (const name of [...Object.values(EXTENSIONS), NONE]) {
        rmSync(join(folder, `${artifactId}.${name}`), { force: true })
      }
    },
    /** Drop previews whose artifact is gone, and partial files a crash left. */
    sweep(exists: (artifactId: string) => boolean) {
      for (const entry of readdirSync(folder)) {
        const artifactId = entry.split('.')[0] ?? ''
        if (entry.endsWith('.part') || !exists(artifactId)) {
          rmSync(join(folder, entry), { force: true })
        }
      }
    },
  }
}
export type ImagePreviews = ReturnType<typeof createImagePreviews>
