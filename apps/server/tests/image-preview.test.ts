import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decode as decodeJpeg, encode as encodeJpeg } from 'jpeg-js'
import { PNG } from 'pngjs'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createImagePreviews,
  imageDimensions,
  orientRgba,
  PREVIEW_MAX_WIDTH,
  previewDimensions,
  renderPreview,
  resizeRgba,
} from '../src/image-preview.ts'

/** A screenshot-like picture: flat panels, lines of "text", some noise so it does not compress to nothing. */
function screenshot(width: number, height: number, alpha = 255) {
  const data = Buffer.alloc(width * height * 4)
  let seed = 7
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      const at = (y * width + x) * 4
      const text = y % 24 < 12 && (x * 7 + y * 3) % 11 < 5
      const shade = text ? 30 : x < width / 4 ? 240 : 250
      data[at] = (shade + (seed % 24)) & 255
      data[at + 1] = (shade + ((seed >> 5) % 24)) & 255
      data[at + 2] = (shade + ((seed >> 10) % 24)) & 255
      data[at + 3] = alpha
    }
  }
  return data
}

function png(width: number, height: number, alpha = 255) {
  return PNG.sync.write(
    Object.assign(new PNG({ width, height }), { data: screenshot(width, height, alpha) }),
  )
}

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

describe('image previews', () => {
  it('reads a PNG and a JPEG size from the header', () => {
    expect(imageDimensions(png(40, 30))).toEqual({ width: 40, height: 30 })
    const jpeg = encodeJpeg({ data: screenshot(64, 48), width: 64, height: 48 }, 80).data
    expect(imageDimensions(jpeg)).toEqual({ width: 64, height: 48 })
    expect(imageDimensions(Buffer.from('GIF89a........'))).toBeUndefined()
  })

  it('fits a preview in the box and keeps the shape', () => {
    expect(previewDimensions(2560, 1600)).toEqual({ width: 1280, height: 800 })
    expect(previewDimensions(1080, 2400)).toEqual({ width: 864, height: 1920 })
    expect(previewDimensions(800, 600)).toEqual({ width: 800, height: 600 })
  })

  it('averages the area each pixel covers', () => {
    // Two by two: black, white / white, black, to one grey pixel.
    const source = Uint8Array.from([
      0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255,
    ])
    const { data, opaque } = resizeRgba(source, 2, 2, 1, 1)
    expect(Array.from(data)).toEqual([128, 128, 128, 255])
    expect(opaque).toBe(true)
  })

  it('turns a picture upright by its EXIF orientation', () => {
    // 2 by 1: red, blue. Orientation 6 (rotate 90° clockwise) gives 1 by 2: red over blue.
    const source = Uint8Array.from([255, 0, 0, 255, 0, 0, 255, 255])
    const turned = orientRgba(source, 2, 1, 6)
    expect(turned.width).toBe(1)
    expect(turned.height).toBe(2)
    expect(Array.from(turned.data)).toEqual([255, 0, 0, 255, 0, 0, 255, 255])
  })

  it('makes a large opaque screenshot a JPEG a fraction of its size, quickly', () => {
    const original = png(2560, 1600)
    expect(original.length).toBeGreaterThan(1024 * 1024)
    const started = performance.now()
    const preview = renderPreview(original, 'image/png')
    const took = performance.now() - started
    expect(preview?.mimeType).toBe('image/jpeg')
    const decoded = decodeJpeg(preview!.bytes, { useTArray: true })
    expect(decoded.width).toBe(PREVIEW_MAX_WIDTH)
    expect(decoded.height).toBe(800)
    expect(preview!.bytes.length).toBeLessThan(original.length / 4)
    // A loose bound for slow CI; it is a few hundred ms on a laptop.
    expect(took).toBeLessThan(5000)
  })

  it('keeps transparency as PNG', () => {
    const preview = renderPreview(png(2400, 1600, 128), 'image/png')
    expect(preview?.mimeType).toBe('image/png')
    const decoded = PNG.sync.read(preview!.bytes)
    expect(decoded.width).toBe(1280)
    expect(decoded.data[3]).toBe(128)
  })

  it('sends small pictures and unreadable formats as they are', () => {
    expect(renderPreview(png(100, 100), 'image/png')).toBeUndefined()
    expect(renderPreview(Buffer.alloc(400 * 1024), 'image/webp')).toBeUndefined()
    expect(renderPreview(Buffer.alloc(400 * 1024), 'image/png')).toBeUndefined()
  })

  it('keeps a preview on disk, makes it once, and removes it with the image', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'om-preview-'))
    dirs.push(directory)
    const artifactId = '0b7c9b0e-1f5e-4a2b-9c7d-0123456789ab'
    const source = join(directory, artifactId)
    writeFileSync(source, png(2560, 1600))
    const previews = createImagePreviews({ directory })
    const [first, second] = await Promise.all([
      previews.get(artifactId, { path: source, mimeType: 'image/png' }),
      previews.get(artifactId, { path: source, mimeType: 'image/png' }),
    ])
    expect(first).toEqual(second)
    expect(first?.mimeType).toBe('image/jpeg')
    expect(readdirSync(join(directory, 'previews'))).toEqual([`${artifactId}.jpg`])
    // A fresh instance finds it kept.
    const again = await createImagePreviews({ directory }).get(artifactId, {
      path: '/nowhere',
      mimeType: 'image/png',
    })
    expect(again?.sizeBytes).toBe(first?.sizeBytes)
    previews.remove(artifactId)
    expect(readdirSync(join(directory, 'previews'))).toEqual([])
  })

  it('remembers an image that has no preview, and sweeps ones whose image went', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'om-preview-'))
    dirs.push(directory)
    const artifactId = '1b7c9b0e-1f5e-4a2b-9c7d-0123456789ab'
    const source = join(directory, artifactId)
    writeFileSync(source, png(64, 64))
    const previews = createImagePreviews({ directory })
    expect(await previews.get(artifactId, { path: source, mimeType: 'image/png' })).toBeUndefined()
    expect(readdirSync(join(directory, 'previews'))).toEqual([`${artifactId}.none`])
    previews.sweep(() => false)
    expect(readdirSync(join(directory, 'previews'))).toEqual([])
  })
})
