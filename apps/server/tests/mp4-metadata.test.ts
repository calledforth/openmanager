import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseMoovMetadata, readMp4Metadata } from '../src/mp4-metadata.js'
import { createVideoPosters } from '../src/video-poster.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function box(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(8 + body.length)
  out.writeUInt32BE(out.length, 0)
  out.write(type, 4, 4, 'latin1')
  body.copy(out, 8)
  return out
}

function mvhdV0(timescale: number, duration: number): Buffer {
  const body = Buffer.alloc(24)
  body[0] = 0 // version 0
  body.writeUInt32BE(timescale, 12)
  body.writeUInt32BE(duration, 16)
  return box('mvhd', body)
}

function mvhdV1(timescale: number, duration: bigint): Buffer {
  const body = Buffer.alloc(36)
  body[0] = 1 // version 1
  body.writeUInt32BE(timescale, 20)
  body.writeBigUInt64BE(duration, 24)
  return box('mvhd', body)
}

function hdlr(handler: string): Buffer {
  const body = Buffer.alloc(16)
  body.write(handler, 8, 4, 'latin1')
  return box('hdlr', body)
}

function tkhdV0(width: number, height: number, rotation: 0 | 90 | 270 = 0): Buffer {
  const body = Buffer.alloc(84)
  body[0] = 0 // version 0
  const matrixOffset = 40
  if (rotation === 0) {
    body.writeInt32BE(0x00010000, matrixOffset) // a = 1
    body.writeInt32BE(0x00010000, matrixOffset + 16) // d = 1
  } else if (rotation === 90) {
    body.writeInt32BE(0x00010000, matrixOffset + 4) // b = 1
    body.writeInt32BE(-0x00010000, matrixOffset + 12) // c = -1
  } else {
    body.writeInt32BE(-0x00010000, matrixOffset + 4) // b = -1
    body.writeInt32BE(0x00010000, matrixOffset + 12) // c = 1
  }
  body.writeInt32BE(0x40000000, matrixOffset + 32) // w = 1 (2.30)
  body.writeUInt32BE(width * 65536, matrixOffset + 36)
  body.writeUInt32BE(height * 65536, matrixOffset + 40)
  return box('tkhd', body)
}

function trak(handler: string, tkhd: Buffer): Buffer {
  return box('trak', Buffer.concat([tkhd, box('mdia', hdlr(handler))]))
}

describe('parseMoovMetadata', () => {
  it('reads dimensions and v0 duration from the video track while ignoring audio tracks', () => {
    const moov = Buffer.concat([
      mvhdV0(1000, 14_500),
      trak('soun', tkhdV0(0, 0)),
      trak('vide', tkhdV0(1920, 1080)),
    ])
    expect(parseMoovMetadata(moov)).toEqual({
      width: 1920,
      height: 1080,
      durationSeconds: 14.5,
    })
  })

  it('swaps width and height for 90° and 270° rotated portrait recordings', () => {
    const moov90 = Buffer.concat([mvhdV1(600, 3600n), trak('vide', tkhdV0(1920, 1080, 90))])
    expect(parseMoovMetadata(moov90)).toEqual({
      width: 1080,
      height: 1920,
      durationSeconds: 6,
    })

    const moov270 = Buffer.concat([mvhdV0(1000, 5000), trak('vide', tkhdV0(1280, 720, 270))])
    expect(parseMoovMetadata(moov270)).toEqual({
      width: 720,
      height: 1280,
      durationSeconds: 5,
    })
  })

  it('returns undefined when moov holds neither dimensions nor duration or has sentinel/sub-ms duration', () => {
    expect(parseMoovMetadata(Buffer.alloc(0))).toBeUndefined()
    expect(parseMoovMetadata(box('free', Buffer.alloc(16)))).toBeUndefined()
    // Sub-millisecond duration rounds to 0 and must be omitted rather than returning 0.
    expect(parseMoovMetadata(mvhdV0(90_000, 1))).toBeUndefined()
    // ISO 14496-12 v1 unspecified duration sentinel must be ignored.
    expect(parseMoovMetadata(mvhdV1(1000, 0xffffffffffffffffn))).toBeUndefined()
  })

  it('returns undefined cleanly when file cannot be opened', async () => {
    expect(await readMp4Metadata('/nonexistent/path/video.mp4')).toBeUndefined()
  })
})

function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

describe('readMp4Metadata & createVideoPosters', () => {
  it('gracefully skips posters when ffmpeg is unavailable while still reading container metadata', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'om-video-meta-'))
    tempDirs.push(dir)
    const videoPath = join(dir, 'sample.mp4')
    const ftyp = box('ftyp', Buffer.from('isom\0\0\0\0isomiso2', 'latin1'))
    const mdat = box('mdat', Buffer.alloc(128))
    const moov = box(
      'moov',
      Buffer.concat([mvhdV0(1000, 8250), trak('vide', tkhdV0(1440, 900))]),
    )
    await writeFile(videoPath, Buffer.concat([ftyp, mdat, moov]))

    const meta = await readMp4Metadata(videoPath)
    expect(meta).toEqual({ width: 1440, height: 900, durationSeconds: 8.25 })

    const posters = createVideoPosters({ directory: dir, ffmpegBinary: 'nonexistent-ffmpeg-bin' })
    const artifactId = '11111111-1111-4111-8111-111111111111'
    expect(await posters.available(artifactId, 'video/mp4')).toBe(false)
    expect(
      await posters.get(artifactId, { path: videoPath, mimeType: 'video/mp4' }),
    ).toBeUndefined()
    expect(await posters.metadata(artifactId, { path: videoPath, mimeType: 'video/mp4' })).toEqual({
      width: 1440,
      height: 900,
      durationSeconds: 8.25,
    })
  })

  it.skipIf(!hasFfmpeg())('extracts a compact JPEG poster and metadata from a real MP4', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'om-video-poster-'))
    tempDirs.push(dir)
    const videoPath = join(dir, 'clip.mp4')
    execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=2:size=1280x720:rate=24',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        videoPath,
      ],
      { stdio: 'ignore' },
    )

    const posters = createVideoPosters({ directory: dir })
    const artifactId = '22222222-2222-4222-8222-222222222222'
    const meta = await posters.metadata(artifactId, { path: videoPath, mimeType: 'video/mp4' })
    expect(meta?.width).toBe(1280)
    expect(meta?.height).toBe(720)
    expect(meta?.durationSeconds).toBeGreaterThanOrEqual(1.9)
    expect(meta?.durationSeconds).toBeLessThanOrEqual(2.1)

    expect(await posters.available(artifactId, 'video/mp4')).toBe(true)
    const [first, second] = await Promise.all([
      posters.get(artifactId, { path: videoPath, mimeType: 'video/mp4' }),
      posters.get(artifactId, { path: videoPath, mimeType: 'video/mp4' }),
    ])
    expect(first).toBeDefined()
    expect(second).toEqual(first)
    expect(first!.mimeType).toBe('image/jpeg')
    expect(first!.sizeBytes).toBeGreaterThan(500)
    expect(first!.sizeBytes).toBeLessThan(100_000)

    // Sweep removes dead posters, keeps live ones.
    posters.sweep((id) => id === artifactId)
    expect(await posters.get(artifactId, { path: videoPath, mimeType: 'video/mp4' })).toEqual(first)
    posters.remove(artifactId)
    posters.sweep(() => false)
  })
})
