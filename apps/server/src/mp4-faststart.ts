import { open, rename, rm } from 'node:fs/promises'

/*
 * An MP4 (or MOV) keeps its index, the `moov` box, either before the media
 * (`mdat`) or after it; most recorders, ffmpeg's default among them, write it
 * last. A player streaming the file must have the index before it can show a
 * frame, so for one at the end it reads the start, jumps to the end, then
 * jumps back: each jump a new request, and over a tunnel each request is a
 * round trip of a second or more before anything plays. `faststart` moves the
 * index to the front, as `ffmpeg -movflags +faststart` would, without
 * touching the media: the file keeps its size and every byte of every frame.
 */

/** A box at the top level of the file. */
export type Box = { type: string; start: number; size: number; header: number }

/** An index larger than this is left where it is rather than read into memory. */
const MAX_MOOV_BYTES = 64 * 1024 * 1024
/** Boxes that hold only other boxes, down to the chunk offset tables. */
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'mvex'])
const COPY_CHUNK = 1024 * 1024

/** The top-level boxes, or undefined when the bytes are not a well-formed MP4. */
async function topLevelBoxes(
  read: (position: number, length: number) => Promise<Buffer>,
  fileSize: number,
): Promise<Box[] | undefined> {
  const boxes: Box[] = []
  let at = 0
  while (at < fileSize) {
    if (fileSize - at < 8) return undefined
    const head = await read(at, 16)
    let size = head.readUInt32BE(0)
    const type = head.toString('latin1', 4, 8)
    let header = 8
    if (size === 1) {
      if (head.length < 16) return undefined
      size = Number(head.readBigUInt64BE(8))
      header = 16
    } else if (size === 0) {
      size = fileSize - at
    }
    if (size < header || at + size > fileSize) return undefined
    boxes.push({ type, start: at, size, header })
    at += size
  }
  return boxes
}

/**
 * Add `delta` to every chunk offset in `moov` that falls in [`from`, `to`):
 * the media the index points into moves by the index's own size.
 * False when an offset would no longer fit its 32-bit table.
 */
export function shiftChunkOffsets(moov: Buffer, delta: number, from: number, to: number): boolean {
  const walk = (start: number, end: number): boolean => {
    let at = start
    while (at + 8 <= end) {
      let size = moov.readUInt32BE(at)
      const type = moov.toString('latin1', at + 4, at + 8)
      let header = 8
      if (size === 1) {
        size = Number(moov.readBigUInt64BE(at + 8))
        header = 16
      } else if (size === 0) {
        size = end - at
      }
      if (size < header || at + size > end) return false
      const body = at + header
      if (CONTAINERS.has(type)) {
        if (!walk(body, at + size)) return false
      } else if (type === 'stco' || type === 'co64') {
        const count = moov.readUInt32BE(body + 4)
        const width = type === 'stco' ? 4 : 8
        if (body + 8 + count * width > at + size) return false
        for (let entry = 0; entry < count; entry += 1) {
          const offset = body + 8 + entry * width
          const value =
            type === 'stco' ? moov.readUInt32BE(offset) : Number(moov.readBigUInt64BE(offset))
          if (value < from || value >= to) continue
          const moved = value + delta
          if (type === 'stco') {
            if (moved > 0xffffffff) return false
            moov.writeUInt32BE(moved, offset)
          } else {
            moov.writeBigUInt64BE(BigInt(moved), offset)
          }
        }
      }
      at += size
    }
    return true
  }
  return walk(0, moov.length)
}

/**
 * Rewrite the MP4 at `path` with its index first, in place (through a file
 * beside it, renamed over it). Answers whether it changed anything: a file
 * whose index is already first, a fragmented one, one with a compressed or
 * oversized index, or anything that does not parse is left exactly as it was.
 */
export async function faststart(path: string): Promise<boolean> {
  const source = await open(path, 'r')
  let boxes: Box[] | undefined
  let moov: Buffer
  let firstMedia: Box
  let index: Box
  let proceed = false
  try {
    const { size: fileSize } = await source.stat()
    const read = async (position: number, length: number) => {
      const buffer = Buffer.alloc(Math.min(length, fileSize - position))
      const { bytesRead } = await source.read(buffer, 0, buffer.length, position)
      return buffer.subarray(0, bytesRead)
    }
    boxes = await topLevelBoxes(read, fileSize)
    if (!boxes || boxes[0]?.type !== 'ftyp') return false
    if (boxes.some((box) => box.type === 'moof')) return false
    const moovs = boxes.filter((box) => box.type === 'moov')
    const media = boxes.findIndex((box) => box.type === 'mdat')
    if (moovs.length !== 1 || media === -1) return false
    index = moovs[0]!
    firstMedia = boxes[media]!
    if (index.start < firstMedia.start || index.size > MAX_MOOV_BYTES) return false
    moov = await read(index.start, index.size)
    if (moov.length !== index.size || moov.includes('cmov', 0, 'latin1')) return false
    // A last box may give its size as 0, "to the end of the file". Moved in
    // front of the media it would swallow it, so it says its own size now.
    if (index.header === 8 && moov.readUInt32BE(0) === 0) moov.writeUInt32BE(index.size, 0)
    // Everything from the first media box up to the index moves down by the index's size.
    if (!shiftChunkOffsets(moov, index.size, firstMedia.start, index.start)) return false
    proceed = true
  } finally {
    if (!proceed) await source.close()
  }

  const target = `${path}.faststart`
  const out = await open(target, 'wx')
  try {
    const copy = async (start: number, end: number) => {
      const buffer = Buffer.alloc(COPY_CHUNK)
      for (let at = start; at < end; ) {
        const { bytesRead } = await source.read(buffer, 0, Math.min(COPY_CHUNK, end - at), at)
        if (bytesRead === 0) throw new Error('The file shrank while it was rewritten.')
        await out.write(buffer, 0, bytesRead)
        at += bytesRead
      }
    }
    // What came before the media, then the index, then the rest without it.
    await copy(0, firstMedia.start)
    await out.write(moov)
    await copy(firstMedia.start, index.start)
    await copy(
      index.start + index.size,
      boxes[boxes.length - 1]!.start + boxes[boxes.length - 1]!.size,
    )
    await out.sync()
  } catch (error) {
    await out.close()
    await source.close()
    await rm(target, { force: true })
    throw error
  }
  await out.close()
  await source.close()
  await rename(target, path)
  return true
}
