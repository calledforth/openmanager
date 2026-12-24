import { describe, expect, it } from 'vitest'
import { addressOf } from '../providers/address-environment'
import { isPullRequestListPath, pullRequestAt, pullRequestOf } from './pull-request-paths'

describe('pull request addresses', () => {
  it('reads the list, one opened from it, and one of a chat', () => {
    expect(pullRequestAt('/pull-requests')).toEqual({
      page: 'list',
      target: null,
      sessionId: null,
    })
    expect(pullRequestAt('/pull-requests/acme/web.app/12')).toEqual({
      page: 'pull-request',
      target: { repository: 'acme/web.app', number: 12 },
      sessionId: null,
    })
    expect(pullRequestAt('/sessions/s%201/pull-requests/acme/app/7')).toEqual({
      page: 'pull-request',
      target: { repository: 'acme/app', number: 7 },
      sessionId: 's 1',
    })
  })

  it('takes nothing else for one', () => {
    for (const path of [
      '/',
      '/sessions/s1',
      '/pull-requests/acme/app',
      '/pull-requests/acme/app/0',
      '/pull-requests/acme/app/x',
      '/pull-requests/%E0%A4%A/app/1',
    ]) {
      expect(pullRequestAt(path)).toBeNull()
    }
    expect(isPullRequestListPath('/sessions/s1/pull-requests/acme/app/7')).toBe(false)
  })

  it('reads the same from a route’s parameters', () => {
    expect(pullRequestOf({ owner: 'acme', repo: 'app', number: '7' })).toEqual({
      repository: 'acme/app',
      number: 7,
    })
    for (const number of ['0', 'x', '7a', undefined]) {
      expect(pullRequestOf({ owner: 'acme', repo: 'app', number })).toBeNull()
    }
    expect(pullRequestOf({})).toBeNull()
  })

  it('still names the chat it belongs to', () => {
    expect(addressOf('/sessions/s1/pull-requests/acme/app/7')).toEqual({
      kind: 'session',
      id: 's1',
    })
    expect(addressOf('/sessions/s1/else')).toBeNull()
    expect(addressOf('/pull-requests/acme/app/7')).toBeNull()
  })
})
