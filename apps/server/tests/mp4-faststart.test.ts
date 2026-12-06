import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { faststart } from '../src/mp4-faststart.ts'

const box = (type: string, ...body: Buffer[]) => {
  const content = Buffer.concat(body)
  const head = Buffer.alloc(8)
  head.writeUInt32BE(8 + content.length, 0)
  head.write(type, 4, 'latin1')
  return Buffer.concat([head, content])
}

const stco = (offsets: number[]) => {
  const body = Buffer.alloc(8 + offsets.length * 4)
  body.writeUInt32BE(offsets.length, 4)
  offsets.forEach((offset, at) => body.writeUInt32BE(offset, 8 + at * 4))
  return box('stco', body)
}

const co64 = (offsets: number[]) => {
  const body = Buffer.alloc(8 + offsets.length * 8)
  body.writeUInt32BE(offsets.length, 4)
  offsets.forEach((offset, at) => body.writeBigUInt64BE(BigInt(offset), 8 + at * 8))
  return box('co64', body)
}

/** The chunk offsets the file's index names, in order (its tracks come before `udta`). */
function chunkOffsets(file: Buffer): number[] {
  const found: number[] = []
  const end = file.indexOf('udta', 0, 'latin1')
  for (const type of ['stco', 'co64']) {
    let at = file.indexOf(type, 0, 'latin1')
    while (at !== -1 && at < end) {
      const body = at + 4
      const count = file.readUInt32BE(body + 4)
      for (let entry = 0; entry < count; entry += 1) {
        found.push(
          type === 'stco'
            ? file.readUInt32BE(body + 8 + entry * 4)
            : Number(file.readBigUInt64BE(body + 8 + entry * 8)),
        )
      }
      at = file.indexOf(type, at + 4, 'latin1')
    }
  }
  return found
}

/** ftyp, free, mdat holding two tracks' chunks, then the index pointing at them. */
function lateIndexMp4() {
  const ftyp = box('ftyp', Buffer.from('isom\0\0\x02\0isomiso2', 'latin1'))
  const free = box('free')
  const chunks = [Buffer.from('VIDEO-ONE'), Buffer.from('AUDIO-ONE'), Buffer.from('VIDEO-TWO')]
  const mdatStart = ftyp.length + free.length
  const offsets: number[] = []
  let at = mdatStart + 8
  for (const chunk of chunks) {
    offsets.push(at)
    at += chunk.length
  }
  const mdat = box('mdat', ...chunks)
  const track = (table: Buffer) =>
    box('trak', box('tkhd', Buffer.alloc(12)), box('mdia', box('minf', box('stbl', table))))
  const moov = box(
    'moov',
    box('mvhd', Buffer.alloc(20)),
    track(stco([offsets[0]!, offsets[2]!])),
    track(co64([offsets[1]!])),
    box('udta', Buffer.from('stco-looking text that is not a table')),
  )
  return { file: Buffer.concat([ftyp, free, mdat, moov]), chunks, moovSize: moov.length }
}

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

const fileWith = (bytes: Buffer) => {
  const dir = mkdtempSync(join(tmpdir(), 'om-faststart-'))
  dirs.push(dir)
  const path = join(dir, 'video.mp4')
  writeFileSync(path, bytes)
  return path
}

describe('faststart', () => {
  it('puts the index first and keeps every chunk where it points', async () => {
    const { file, chunks } = lateIndexMp4()
    const path = fileWith(file)
    expect(await faststart(path)).toBe(true)
    const fixed = readFileSync(path)
    expect(fixed.length).toBe(file.length)
    expect(fixed.indexOf('moov', 0, 'latin1')).toBeLessThan(fixed.indexOf('mdat', 0, 'latin1'))
    const [videoOne, videoTwo, audioOne] = chunkOffsets(fixed)
    const at = (offset: number, chunk: Buffer) =>
      fixed.subarray(offset, offset + chunk.length).toString()
    expect(at(videoOne!, chunks[0]!)).toBe('VIDEO-ONE')
    expect(at(audioOne!, chunks[1]!)).toBe('AUDIO-ONE')
    expect(at(videoTwo!, chunks[2]!)).toBe('VIDEO-TWO')
  })

  it('gives an index sized "to the end of the file" its own size once it is first', async () => {
    const { file, chunks, moovSize } = lateIndexMp4()
    const sizedToEnd = Buffer.from(file)
    sizedToEnd.writeUInt32BE(0, file.length - moovSize)
    const path = fileWith(sizedToEnd)
    expect(await faststart(path)).toBe(true)
    const fixed = readFileSync(path)
    const moovAt = fixed.indexOf('moov', 0, 'latin1') - 4
    expect(fixed.readUInt32BE(moovAt)).toBe(moovSize)
    // The media follows the index as a box of its own.
    expect(fixed.toString('latin1', moovAt + moovSize + 4, moovAt + moovSize + 8)).toBe('mdat')
    const [videoOne] = chunkOffsets(fixed)
    expect(fixed.subarray(videoOne!, videoOne! + chunks[0]!.length).toString()).toBe('VIDEO-ONE')
  })

  it('leaves a file whose index is already first, or that is not an MP4, as it was', async () => {
    const { file } = lateIndexMp4()
    const path = fileWith(file)
    await faststart(path)
    const once = readFileSync(path)
    expect(await faststart(path)).toBe(false)
    expect(readFileSync(path)).toEqual(once)

    const webm = fileWith(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6, 7, 8]))
    expect(await faststart(webm)).toBe(false)
    const cut = fileWith(file.subarray(0, file.length - 5))
    expect(await faststart(cut)).toBe(false)
    expect(readFileSync(cut)).toEqual(file.subarray(0, file.length - 5))
  })
})
