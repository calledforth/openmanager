import { describe, expect, it } from 'vitest'
import {
  COMMAND_ACCESS,
  WORKSPACE_CLONE_CAPABILITY,
  WORKSPACE_CREATE_CAPABILITY,
  NewProjectCommandSchemas,
  looksLikeGitHubUrl,
  parseGitHubRepository,
} from '@openmanager/protocol'

describe('parseGitHubRepository', () => {
  it.each([
    ['https://github.com/acme/widgets', 'https'],
    ['https://github.com/acme/widgets.git', 'https'],
    ['https://github.com/acme/widgets/', 'https'],
    ['https://www.github.com/acme/widgets', 'https'],
    ['http://github.com/acme/widgets', 'https'],
    ['github.com/acme/widgets', 'https'],
    ['https://github.com/acme/widgets/tree/main/src', 'https'],
    ['https://github.com/acme/widgets/pull/12', 'https'],
    ['https://github.com/acme/widgets?tab=readme', 'https'],
    ['https://github.com/acme/widgets#readme', 'https'],
    ['  acme/widgets  ', 'https'],
    ['git@github.com:acme/widgets.git', 'ssh'],
    ['git@github.com:acme/widgets', 'ssh'],
    ['ssh://git@github.com/acme/widgets.git', 'ssh'],
  ])('reads %s', (input, kind) => {
    expect(parseGitHubRepository(input)).toEqual({
      owner: 'acme',
      repo: 'widgets',
      cloneUrl:
        kind === 'ssh' ? 'git@github.com:acme/widgets.git' : 'https://github.com/acme/widgets.git',
    })
  })

  it('keeps the dots, dashes and underscores a repository name may have', () => {
    expect(parseGitHubRepository('https://github.com/my-org/my_repo.js')?.repo).toBe('my_repo.js')
  })

  it.each([
    '',
    'https://gitlab.com/acme/widgets',
    'https://github.com/acme',
    'https://github.com/',
    '~/code/widgets',
    '/home/you/code',
    'C:\\Users\\you',
    'acme/widgets/extra',
    'https://github.com/-acme/widgets',
    'https://github.com/acme/..',
    'https://github.com/acme/wid gets',
    'https://github.com/orgs/acme/repositories',
    'https://github.com/settings/profile',
  ])('refuses %j', (input) => {
    expect(parseGitHubRepository(input)).toBeNull()
  })
})

describe('looksLikeGitHubUrl', () => {
  it('tells a pasted GitHub URL from a folder path', () => {
    expect(looksLikeGitHubUrl('https://github.com/acme/widgets')).toBe(true)
    expect(looksLikeGitHubUrl('github.com/acme')).toBe(true)
    expect(looksLikeGitHubUrl('git@github.com:acme/widgets.git')).toBe(true)
    expect(looksLikeGitHubUrl('acme/widgets')).toBe(false)
    expect(looksLikeGitHubUrl('~/code/github.com/acme')).toBe(false)
    expect(looksLikeGitHubUrl('/home/you/github.com')).toBe(false)
  })
})

describe('workspace.clone on the wire', () => {
  it('needs operate to make an empty folder, and agent to clone into one', () => {
    expect(COMMAND_ACCESS[WORKSPACE_CREATE_CAPABILITY]).toBe('operate')
    // A clone writes someone else's files wherever it is pointed.
    expect(COMMAND_ACCESS[WORKSPACE_CLONE_CAPABILITY]).toBe('agent')
  })

  it('takes a URL and, optionally, the folder to clone inside', () => {
    const schema = NewProjectCommandSchemas[WORKSPACE_CLONE_CAPABILITY]
    const base = { type: 'command', requestId: 'r1', name: WORKSPACE_CLONE_CAPABILITY }
    expect(schema.safeParse({ ...base, payload: { url: 'acme/widgets' } }).success).toBe(true)
    expect(
      schema.safeParse({ ...base, payload: { url: 'acme/widgets', parentPath: '~/code' } }).success,
    ).toBe(true)
    expect(schema.safeParse({ ...base, payload: { url: '   ' } }).success).toBe(false)
  })
})
