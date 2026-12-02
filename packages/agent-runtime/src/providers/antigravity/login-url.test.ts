import { describe, expect, it } from 'vitest'
import { ProviderAuthStateSchema } from '@openmanager/protocol'
import {
  ANTIGRAVITY_ACP_AUTH_PREFIX,
  AntigravityLineSplitter,
  MAX_SCANNED_LINE_LENGTH,
  antigravityLoginResponse,
  findAntigravityUrlCandidate,
  parseAntigravityAuthorizationUrl,
  validateAntigravityUrlCandidate,
} from './login-url.js'
import {
  INVALID_GRANT_OUTPUT,
  NO_CODE_OUTPUT,
  PROMPT_OUTPUT,
  RECORDED_AUTHORIZATION_URL,
  RECORDED_STATE,
} from './login.fixtures.js'

const loopbackUrl =
  'https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A46353%2F&state=test-opaque-state'

function linesOf(text: string, chunkSize = text.length): string[] {
  const lines: string[] = []
  const splitter = new AntigravityLineSplitter((line) => lines.push(line))
  for (let index = 0; index < text.length; index += chunkSize) {
    splitter.push(text.slice(index, index + chunkSize))
  }
  splitter.end()
  return lines
}

function linksIn(text: string, stream: 'stdout' | 'stderr', chunkSize?: number) {
  return linesOf(text, chunkSize).flatMap((line) => {
    const candidate = findAntigravityUrlCandidate(line, stream)
    const request = candidate && validateAntigravityUrlCandidate(candidate)
    return request ? [request] : []
  })
}

describe('the recorded 1.5.21 --login prompt', () => {
  it('yields exactly one validated code-flow link, however stdout is chunked', () => {
    for (const chunkSize of [PROMPT_OUTPUT.length, 1, 7, 64, 333]) {
      const links = linksIn(PROMPT_OUTPUT, 'stdout', chunkSize)
      expect(links).toEqual([
        {
          authorizationUrl: RECORDED_AUTHORIZATION_URL,
          redirectUri: 'https://antigravity.google/oauth-callback',
          state: RECORDED_STATE,
          kind: 'code',
        },
      ])
    }
  })

  it('finds no link in the failure and cancellation output', () => {
    expect(linksIn(INVALID_GRANT_OUTPUT, 'stdout')).toEqual([])
    expect(linksIn(NO_CODE_OUTPUT, 'stdout')).toEqual([])
  })

  it('does not take a bare Google line from stderr, where logs go', () => {
    expect(linksIn(PROMPT_OUTPUT, 'stderr')).toEqual([])
  })

  it('handles CRLF line endings', () => {
    expect(linksIn(PROMPT_OUTPUT.replaceAll('\n', '\r\n'), 'stdout')).toHaveLength(1)
  })
})

describe('parseAntigravityAuthorizationUrl', () => {
  it('rejects anything that is not exactly the code-flow link', () => {
    const url = RECORDED_AUTHORIZATION_URL
    const invalid = [
      url.replace('https:', 'http:'),
      url.replace('accounts.google.com', 'accounts.google.com.example.invalid'),
      url.replace('accounts.google.com', 'secret@accounts.google.com'),
      url.replace('accounts.google.com/', 'accounts.google.com:8443/'),
      url.replace('/o/oauth2/auth', '/o/oauth2/v2/auth'),
      url.replace('/o/oauth2/auth', '/another-path'),
      `${url}#fragment`,
      `${url}&state=another-state`,
      `${url}&redirect_uri=https%3A%2F%2Fevil.example%2F`,
      `${url}&response_type=code`,
      url.replace(`state=${RECORDED_STATE}`, 'state='),
      url.replace(`&state=${RECORDED_STATE}`, ''),
      url.replace(RECORDED_STATE, 'opaque%0astate'),
      url.replace(RECORDED_STATE, 'x'.repeat(513)),
      url.replace('antigravity.google', 'antigravity.google.example.invalid'),
      url.replace('oauth-callback', 'oauth-callback%2Fother'),
      url.replace('response_type=code', 'response_type=token'),
      `${url} trailing`,
      `${url}&pad=${'x'.repeat(20_000)}`,
      'not a URL',
      '',
    ]
    for (const candidate of invalid) {
      expect(parseAntigravityAuthorizationUrl(candidate, 'code'), candidate).toBeUndefined()
    }
  })

  it('hands on the normalized link, which the protocol takes as it is', () => {
    for (const spelling of [
      RECORDED_AUTHORIZATION_URL.replace('accounts.google.com', 'ACCOUNTS.Google.COM'),
      RECORDED_AUTHORIZATION_URL.replace('accounts.google.com/', 'accounts.google.com:443/'),
      RECORDED_AUTHORIZATION_URL.replace('https:', 'HTTPS:'),
    ]) {
      const request = parseAntigravityAuthorizationUrl(spelling, 'code')
      expect(request?.authorizationUrl, spelling).toBe(RECORDED_AUTHORIZATION_URL)
      expect(
        ProviderAuthStateSchema.safeParse({
          providerId: 'antigravity',
          flowId: 'f',
          phase: 'waiting_for_code',
          authorizationUrl: request!.authorizationUrl,
          redirectKind: 'code',
          message: null,
          detail: null,
          deadline: null,
          ownedByYou: true,
          signedIn: false,
        }).success,
      ).toBe(true)
    }
  })

  it('accepts the loopback link only as a loopback link, on an unprivileged port', () => {
    expect(parseAntigravityAuthorizationUrl(loopbackUrl, 'loopback')).toMatchObject({
      redirectUri: 'http://127.0.0.1:46353/',
      state: 'test-opaque-state',
      kind: 'loopback',
    })
    expect(parseAntigravityAuthorizationUrl(loopbackUrl, 'code')).toBeUndefined()
    expect(parseAntigravityAuthorizationUrl(RECORDED_AUTHORIZATION_URL, 'loopback')).toBeUndefined()
    for (const candidate of [
      loopbackUrl.replace('127.0.0.1', 'localhost'),
      loopbackUrl.replace('127.0.0.1', '169.254.169.254'),
      loopbackUrl.replace('46353', '80'),
      loopbackUrl.replace('46353', '1023'),
      loopbackUrl.replace('46353', '70000'),
      loopbackUrl.replace('46353%2F', '46353%2Fother'),
      loopbackUrl.replace('http%3A', 'https%3A'),
    ]) {
      expect(parseAntigravityAuthorizationUrl(candidate, 'loopback'), candidate).toBeUndefined()
    }
  })
})

describe('antigravityLoginResponse', () => {
  const pending = {
    redirectUri: 'https://antigravity.google/oauth-callback',
    state: RECORDED_STATE,
  }
  const page = `https://antigravity.google/oauth-callback?state=${RECORDED_STATE}&code=4%2F0Ab-c`

  it('accepts a trimmed bare code or this sign-in page URL', () => {
    expect(antigravityLoginResponse(pending, ' 4/0Ab-code_1.x~ \n')).toBe('4/0Ab-code_1.x~')
    expect(antigravityLoginResponse(pending, page)).toBe(page)
    expect(antigravityLoginResponse(pending, `  ${page}\r\n`)).toBe(page)
  })

  it('rejects anything that could reach the CLI as something else', () => {
    for (const invalid of [
      '',
      '   ',
      '4/0Ab code',
      '4/0Ab\nsecond line',
      '4/0Ab\rsecond',
      'x'.repeat(2_049),
      page.replace(RECORDED_STATE, 'other-state'),
      page.replace('antigravity.google', 'evil.example'),
      page.replace('https://', 'https://user:pass@'),
      page.replace('&code=4%2F0Ab-c', ''),
      page.replace('code=4%2F0Ab-c', 'code='),
      `${page}&code=again`,
      `${page}&state=${RECORDED_STATE}`,
      `${page} ${page}`,
    ]) {
      expect(antigravityLoginResponse(pending, invalid), JSON.stringify(invalid)).toBeUndefined()
    }
  })

  it('matches a loopback redirect URL against its own redirect', () => {
    const loopback = { redirectUri: 'http://127.0.0.1:46353/', state: 'test-opaque-state' }
    const callback = 'http://127.0.0.1:46353/?state=test-opaque-state&code=4%2F0Ab'
    expect(antigravityLoginResponse(loopback, callback)).toBe(callback)
    expect(antigravityLoginResponse(loopback, callback.replace('46353', '46354'))).toBeUndefined()
  })
})

describe('findAntigravityUrlCandidate', () => {
  it('reads the ACP prefix from either stream, for either redirect kind', () => {
    for (const stream of ['stdout', 'stderr'] as const) {
      const line = `${ANTIGRAVITY_ACP_AUTH_PREFIX}${loopbackUrl}`
      const candidate = findAntigravityUrlCandidate(line, stream)
      expect(candidate).toEqual({ url: loopbackUrl, kind: undefined })
      expect(validateAntigravityUrlCandidate(candidate!)?.kind).toBe('loopback')
    }
  })

  it('ignores look-alike prefix lines', () => {
    const lookalike = findAntigravityUrlCandidate(
      `${ANTIGRAVITY_ACP_AUTH_PREFIX}https://evil.example/o/oauth2/auth?state=x`,
      'stdout',
    )
    expect(validateAntigravityUrlCandidate(lookalike!)).toBeUndefined()
    expect(
      findAntigravityUrlCandidate(`x${ANTIGRAVITY_ACP_AUTH_PREFIX}${loopbackUrl}`, 'stdout'),
    ).toBe(undefined)
  })
})

describe('AntigravityLineSplitter', () => {
  it('drops an over-long line without buffering it and keeps the next one', () => {
    const lines: string[] = []
    const splitter = new AntigravityLineSplitter((line) => lines.push(line))
    const huge = 'y'.repeat(MAX_SCANNED_LINE_LENGTH + 10)
    splitter.push(huge.slice(0, 5_000))
    splitter.push(huge.slice(5_000))
    splitter.push('more of the same line')
    splitter.push('\nnext line\npartial')
    splitter.end()
    expect(lines).toEqual(['next line', 'partial'])
  })

  it('drops a long line that arrives complete in one chunk', () => {
    const lines = linesOf(`${'z'.repeat(MAX_SCANNED_LINE_LENGTH + 1)}\nkept\n`)
    expect(lines).toEqual(['kept'])
  })
})
