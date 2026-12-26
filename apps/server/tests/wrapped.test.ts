import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createRateLimiter } from '../src/rate-limit.js'
import { modelAt } from '../src/wrapped/models.js'
import { createWrappedService } from '../src/wrapped/service.js'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

it('answers only a client that may read', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'om-wrapped-'))
  const service = createWrappedService({
    dataDir,
    authenticate: (credential) =>
      credential === 'reader'
        ? { clientId: 'phone', capabilities: ['read'] }
        : credential === 'none'
          ? { clientId: 'other', capabilities: [] }
          : undefined,
    rateLimiter: createRateLimiter(),
    budgetKey: () => 'test',
    log: () => undefined,
  })
  const server = createServer((request, response) => {
    if (!service.handle(request, response)) response.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => {
    server.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const status = async (path: string, init: RequestInit = {}) =>
    (await fetch(base + path, init)).status

  expect(await status('/wrapped')).toBe(401)
  expect(await status('/wrapped', { headers: { authorization: 'Bearer wrong' } })).toBe(401)
  expect(await status('/wrapped', { headers: { authorization: 'Bearer none' } })).toBe(403)
  expect(await status('/wrapped', { method: 'OPTIONS' })).toBe(204)
  expect(await status('/other')).toBe(404)
})

it('reads an alias as the model it meant that day', () => {
  expect(modelAt('claude-opus-5-5', Date.now())).toBe('claude-opus-5-5')
  expect(modelAt('opus', Date.parse('2026-11-15'))).toMatch(/^claude-opus-/)
})
