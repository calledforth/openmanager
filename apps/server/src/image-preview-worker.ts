import { readFileSync } from 'node:fs'
import { parentPort } from 'node:worker_threads'
import { renderPreview } from './image-preview.ts'

/*
 * Makes previews off the server's event loop (`image-preview.ts`). Decoding
 * a photo in script holds its thread for a second or more; here that is this
 * thread's, not the one every client's connection runs on. One image at a
 * time: it reads the stored file, and answers the preview's bytes, or none
 * when the original should be sent.
 */

export type PreviewJob = { id: number; path: string; mimeType: string }
export type PreviewAnswer =
  | { id: number; bytes: Uint8Array; mimeType: 'image/jpeg' | 'image/png' }
  | { id: number; bytes?: undefined }
  | { id: number; error: string }

parentPort?.on('message', (job: PreviewJob) => {
  let answer: PreviewAnswer
  try {
    const preview = renderPreview(readFileSync(job.path), job.mimeType)
    answer = preview
      ? { id: job.id, bytes: preview.bytes, mimeType: preview.mimeType }
      : { id: job.id }
  } catch (error) {
    answer = { id: job.id, error: error instanceof Error ? error.message : 'unknown' }
  }
  // Handed over rather than copied, unless the bytes share their memory (Node's small-buffer pool).
  const bytes = 'bytes' in answer ? answer.bytes : undefined
  const transfer =
    bytes && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? [bytes.buffer as ArrayBuffer]
      : []
  parentPort!.postMessage(answer, transfer)
})
