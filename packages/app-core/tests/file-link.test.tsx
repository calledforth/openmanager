import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { fileLink, fileLinkReads, fileLinkTitle } from '../src/lib/file-link'
import { Markdown } from '../src/components/markdown/Markdown'

describe('fileLink', () => {
  it('reads a file: URL with a GitHub-style line fragment (Gemini)', () => {
    expect(fileLink('file:///home/me/app/local/lib/sessions.ts#L242-L247')).toEqual({
      path: '/home/me/app/local/lib/sessions.ts',
      name: 'sessions.ts',
      lines: '242-247',
    })
    expect(fileLink('file:///home/me/a.ts#L9')?.lines).toBe('9')
    expect(fileLink('file:///home/me/a.ts#L9C2-L12C4')?.lines).toBe('9-12')
    expect(fileLink('file://localhost/home/me/a.ts')?.path).toBe('/home/me/a.ts')
    expect(fileLink('file:///C:/work/my%20app/a.ts')?.path).toBe('C:/work/my app/a.ts')
  })

  it('reads plain paths with editor-style line suffixes (Codex, Claude)', () => {
    expect(fileLink('/home/me/app/src/a.ts:42')).toEqual({
      path: '/home/me/app/src/a.ts',
      name: 'a.ts',
      lines: '42',
    })
    expect(fileLink('/home/me/a.ts:42:7')?.lines).toBe('42')
    expect(fileLink('src/a.ts:10-20')?.lines).toBe('10-20')
    expect(fileLink('./docs/README.md')).toEqual({
      path: './docs/README.md',
      name: 'README.md',
      lines: null,
    })
    expect(fileLink('C:\\work\\a.ts')?.name).toBe('a.ts')
    expect(fileLink('/home/me/app/')?.name).toBe('app')
  })

  it('leaves web links, mail and anchors alone', () => {
    expect(fileLink('https://github.com/a/b')).toBeNull()
    expect(fileLink('mailto:me@example.com')).toBeNull()
    expect(fileLink('#usage')).toBeNull()
    expect(fileLink('//cdn.example.com/x.js')).toBeNull()
    expect(fileLink('')).toBeNull()
    expect(fileLink(undefined)).toBeNull()
  })
})

describe('fileLinkReads', () => {
  const link = fileLink('file:///home/me/lib/sessions.ts#L242-L247')!

  it('keeps written words and adds the lines they do not say', () => {
    expect(fileLinkReads(link, 'x', 'sessions.ts')).toEqual({ name: null, lines: '242-247' })
    expect(fileLinkReads(link, 'x', 'sessions.ts:242')).toEqual({ name: null, lines: null })
    expect(fileLinkReads(link, 'x', 'lines 242-247')).toEqual({ name: null, lines: null })
    expect(fileLinkReads(link, 'x', null)).toEqual({ name: null, lines: '242-247' })
  })

  it('names a link whose words only repeat its target', () => {
    const href = 'file:///home/me/lib/sessions.ts#L242-L247'
    expect(fileLinkReads(link, href, href)).toEqual({ name: 'sessions.ts', lines: '242-247' })
    expect(fileLinkReads(link, href, '/home/me/lib/sessions.ts')).toEqual({
      name: 'sessions.ts',
      lines: '242-247',
    })
  })

  it('titles with the full path and lines', () => {
    expect(fileLinkTitle(link)).toBe('/home/me/lib/sessions.ts:242-247')
  })
})

describe('Markdown file links', () => {
  it('draws a file: link as a file reference, never an empty link', () => {
    const html = renderToStaticMarkup(
      <Markdown>
        {'In the harness ([sessions.ts](file:///home/me/lib/sessions.ts#L242-L247)), not prod.'}
      </Markdown>,
    )
    expect(html).not.toContain('<a')
    expect(html).toContain('title="/home/me/lib/sessions.ts:242-247"')
    expect(html).toContain('<span class="md-file-name">sessions.ts</span>')
    expect(html).toContain('<span class="md-file-lines">:242-247</span>')
  })

  it('does not turn a bare path into a route of the app', () => {
    const html = renderToStaticMarkup(<Markdown>{'See [a.ts:3](/home/me/a.ts:3).'}</Markdown>)
    expect(html).not.toContain('href=')
    expect(html).toContain('a.ts:3')
    expect(html).not.toContain('md-file-lines')
  })

  it('keeps web links and anchors as links', () => {
    const html = renderToStaticMarkup(
      <Markdown>{'[docs](https://example.com/docs) and [usage](#usage)'}</Markdown>,
    )
    expect(html).toContain('href="https://example.com/docs"')
    expect(html).toContain('href="#usage"')
    expect(html).not.toContain('md-file')
  })
})
