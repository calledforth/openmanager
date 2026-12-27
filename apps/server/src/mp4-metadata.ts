import { open, type FileHandle } from 'node:fs/promises'

/*
 * Pure-JS container metadata reader for MP4 and QuickTime (`moov` box).
 *
 * Reads only top-level box headers (skipping `mdat` media bytes) until it
 * reaches `moov`, then extracts movie duration (`mvhd`) and the primary video
 * track's display dimensions (`trak` -> `tkhd`, honoring the 3x3 rotation
 * matrix so portrait phone recordings report their upright width and height).
 * Runs in under a millisecond with zero external dependencies, so a client can
 * size a video card and show its duration before streaming a single frame.
 */

export type Mp4VideoMetadata = {
  width?: number
  height?: number
  durationSeconds?: number
}

/** Avoid reading a malformed or giant `moov` into memory. */
const MAX_MOOV_BYTES = 16 * 1024 * 1024
/** Stop walking after this many top-level boxes in a degenerate file. */
const MAX_TOP_LEVEL_BOXES = 256
/** Read box header bytes (size + type + optional 64-bit extended size). */
const BOX_HEADER_BYTES = 16
/** ISO 14496-12 unspecified duration sentinel for version-1 `mvhd` boxes. */
const MVHD_V1_UNKNOWN_DURATION = 0xffffffffffffffffn

type BoxSlice = { type: string; start: number; body: number; end: number }

function iterBoxes(buffer: Buffer, start: number, end: number): BoxSlice[] {
  const boxes: BoxSlice[] = []
  let at = start
  while (at + 8 <= end) {
    let size = buffer.readUInt32BE(at)
    const type = buffer.toString('latin1', at + 4, at + 8)
    let header = 8
    if (size === 1) {
      if (at + 16 > end) break
      size = Number(buffer.readBigUInt64BE(at + 8))
      header = 16
    } else if (size === 0) {
      size = end - at
    }
    if (size < header || at + size > end) break
    boxes.push({ type, start: at, body: at + header, end: at + size })
    at += size
  }
  return boxes
}

/** Parse movie duration from an `mvhd` box body. Always strictly positive or undefined. */
function parseMvhdDuration(buffer: Buffer, body: number, end: number): number | undefined {
  if (body + 4 > end) return undefined
  const version = buffer[body]!
  if (version === 0) {
    if (body + 20 > end) return undefined
    const timescale = buffer.readUInt32BE(body + 12)
    const duration = buffer.readUInt32BE(body + 16)
    if (timescale > 0 && duration > 0 && duration !== 0xffffffff) {
      const rounded = Math.round((duration / timescale) * 1000) / 1000
      return rounded > 0 ? rounded : undefined
    }
    return undefined
  }
  if (version === 1) {
    if (body + 32 > end) return undefined
    const timescale = buffer.readUInt32BE(body + 20)
    const rawDuration = buffer.readBigUInt64BE(body + 24)
    if (timescale > 0 && rawDuration > 0n && rawDuration !== MVHD_V1_UNKNOWN_DURATION) {
      const duration = Number(rawDuration)
      if (Number.isFinite(duration)) {
        const rounded = Math.round((duration / timescale) * 1000) / 1000
        return rounded > 0 && Number.isFinite(rounded) ? rounded : undefined
      }
    }
  }
  return undefined
}

/**
 * Whether a `tkhd` 3x3 fixed-point matrix swaps axes (90° or 270° rotation,
 * standard on portrait phone recordings). Layout in `tkhd` is 9 big-endian
 * int32 values `[a, b, u, c, d, v, x, y, w]` where `a, b, c, d` are 16.16.
 */
function isQuarterTurn(buffer: Buffer, matrixOffset: number): boolean {
  const a = buffer.readInt32BE(matrixOffset)
  const b = buffer.readInt32BE(matrixOffset + 4)
  const c = buffer.readInt32BE(matrixOffset + 12)
  const d = buffer.readInt32BE(matrixOffset + 16)
  return a === 0 && d === 0 && b !== 0 && c !== 0
}

/** Parse upright display dimensions from a `tkhd` box body. */
function parseTkhdSize(
  buffer: Buffer,
  body: number,
  end: number,
): { width: number; height: number } | undefined {
  if (body + 4 > end) return undefined
  const version = buffer[body]!
  // Offset of the 36-byte transformation matrix from `body` (version/flags = 4 bytes):
  // v0: 4 + 4(ctime) + 4(mtime) + 4(trackId) + 4(res) + 4(dur) + 8(res) + 2(layer) + 2(alt) + 2(vol) + 2(res) = 40
  // v1: 4 + 8 + 8 + 4 + 4 + 8 + 8 + 2 + 2 + 2 + 2 = 52
  const matrixOffset = version === 1 ? body + 52 : version === 0 ? body + 40 : -1
  if (matrixOffset < 0 || matrixOffset + 44 > end) return undefined
  const rawWidth = Math.round(buffer.readUInt32BE(matrixOffset + 36) / 65536)
  const rawHeight = Math.round(buffer.readUInt32BE(matrixOffset + 40) / 65536)
  if (!(rawWidth > 0 && rawHeight > 0)) return undefined
  if (isQuarterTurn(buffer, matrixOffset)) {
    return { width: rawHeight, height: rawWidth }
  }
  return { width: rawWidth, height: rawHeight }
}

/** Whether a `trak` box's `mdia -> hdlr` declares a video track (`vide`). */
function isVideoTrack(buffer: Buffer, trak: BoxSlice): boolean {
  for (const child of iterBoxes(buffer, trak.body, trak.end)) {
    if (child.type !== 'mdia') continue
    for (const mdiaChild of iterBoxes(buffer, child.body, child.end)) {
      if (mdiaChild.type !== 'hdlr') continue
      // FullBox: 4 bytes version/flags + 4 bytes pre_defined + 4 bytes handler_type
      if (mdiaChild.body + 12 <= mdiaChild.end) {
        return buffer.toString('latin1', mdiaChild.body + 8, mdiaChild.body + 12) === 'vide'
      }
    }
  }
  return false
}

/** Parse video dimensions and duration from a `moov` box's body bytes. */
export function parseMoovMetadata(moovBody: Buffer): Mp4VideoMetadata | undefined {
  let durationSeconds: number | undefined
  let width: number | undefined
  let height: number | undefined

  for (const box of iterBoxes(moovBody, 0, moovBody.length)) {
    if (box.type === 'mvhd' && durationSeconds === undefined) {
      durationSeconds = parseMvhdDuration(moovBody, box.body, box.end)
    } else if (box.type === 'trak' && width === undefined) {
      if (!isVideoTrack(moovBody, box)) continue
      for (const child of iterBoxes(moovBody, box.body, box.end)) {
        if (child.type === 'tkhd') {
          const size = parseTkhdSize(moovBody, child.body, child.end)
          if (size) {
            width = size.width
            height = size.height
          }
          break
        }
      }
    }
  }

  if (width === undefined && height === undefined && durationSeconds === undefined) return undefined
  return {
    ...(width !== undefined && height !== undefined ? { width, height } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
  }
}

/**
 * Read display width, height, and duration from an MP4 or QuickTime file on disk
 * without decoding frames or reading `mdat`. Returns undefined when the file
 * is not an MP4/MOV, cannot be opened, or has no readable `moov` box.
 */
export async function readMp4Metadata(path: string): Promise<Mp4VideoMetadata | undefined> {
  let handle: FileHandle | undefined
  try {
    handle = await open(path, 'r')
    const { size: fileSize } = await handle.stat()
    if (fileSize < 16) return undefined
    const headerBuf = Buffer.alloc(BOX_HEADER_BYTES)
    let at = 0
    for (let seen = 0; at + 8 <= fileSize && seen < MAX_TOP_LEVEL_BOXES; seen += 1) {
      const { bytesRead } = await handle.read(
        headerBuf,
        0,
        Math.min(BOX_HEADER_BYTES, fileSize - at),
        at,
      )
      if (bytesRead < 8) return undefined
      let size = headerBuf.readUInt32BE(0)
      const type = headerBuf.toString('latin1', 4, 8)
      let header = 8
      if (size === 1) {
        if (bytesRead < 16) return undefined
        size = Number(headerBuf.readBigUInt64BE(8))
        header = 16
      } else if (size === 0) {
        size = fileSize - at
      }
      if (size < header || at + size > fileSize) return undefined
      if (type === 'moov') {
        const bodySize = size - header
        if (bodySize <= 0 || bodySize > MAX_MOOV_BYTES) return undefined
        const moovBody = Buffer.alloc(bodySize)
        const read = await handle.read(moovBody, 0, bodySize, at + header)
        if (read.bytesRead !== bodySize) return undefined
        return parseMoovMetadata(moovBody)
      }
      at += size
    }
    return undefined
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => undefined)
  }
}
