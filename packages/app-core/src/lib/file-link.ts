/**
 * Links to files on the agent's machine. Agents cite code as markdown links
 * whose target is a path, not a web page: Gemini writes
 * `[sessions.ts](file:///home/me/app/lib/sessions.ts#L242-L247)`, Codex
 * `[sessions.ts:242](/home/me/app/lib/sessions.ts:242)`. Nothing here can open
 * such a path (a browser drops `file:` hrefs, and a bare path would be a route
 * of this app), so the transcript draws them as a file reference: the name, the
 * lines, the full path on hover. Pure, shared by web's markdown and the phone's.
 */

export interface FileLink {
  /** The path as the agent gave it, decoded, without lines: `/home/me/app/lib/sessions.ts`. */
  path: string
  /** Its last part: `sessions.ts`. */
  name: string
  /** The lines it points at, `242` or `242-247`; null when it names the whole file. */
  lines: string | null
}

/** A URL scheme (`https:`, `mailto:`); a drive letter is checked before this. */
const SCHEME = /^[a-z][a-z\d+.-]*:/i
/** `C:\…` or `C:/…`. */
const DRIVE = /^[a-z]:[\\/]/i
/** `#L242`, `#L242-L247`, `#L242C3-L247C9` (GitHub's and VS Code's fragments). */
const FRAGMENT_LINES = /^L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i
/** `:242`, `:242:7`, `:242-247` after the path (editors' and compilers' form). */
const SUFFIX_LINES = /:(\d+)(?::\d+)?(?:-(\d+))?$/

function decode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

const range = (start: string, end: string | undefined) =>
  end && end !== start ? `${start}-${end}` : start

/**
 * The file a link's href names, or null for anything else: a web or mail
 * link, an anchor in the page (`#heading`), a protocol-relative URL.
 */
export function fileLink(href: unknown): FileLink | null {
  if (typeof href !== 'string') return null
  let rest = href.trim()
  if (!rest || rest.startsWith('#') || rest.startsWith('?') || rest.startsWith('//')) return null

  if (/^file:/i.test(rest)) {
    // `file:///abs`, `file://localhost/abs`, `file:/abs`; `file:///C:/x` is `C:/x`.
    rest = rest.replace(/^file:(?:\/\/[^/]*)?/i, '')
    if (/^\/[a-z]:[\\/]/i.test(rest)) rest = rest.slice(1)
  } else if (!DRIVE.test(rest) && SCHEME.test(rest)) {
    return null
  }

  let lines: string | null = null
  const hash = rest.indexOf('#')
  if (hash !== -1) {
    const match = FRAGMENT_LINES.exec(rest.slice(hash + 1))
    if (match) lines = range(match[1]!, match[2])
    rest = rest.slice(0, hash)
  }
  const query = rest.indexOf('?')
  if (query !== -1) rest = rest.slice(0, query)

  let path = decode(rest)
  const suffix = SUFFIX_LINES.exec(path)
  if (suffix) {
    lines ??= range(suffix[1]!, suffix[2])
    path = path.slice(0, suffix.index)
  }
  if (!path) return null

  const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path
  return { path, name, lines }
}

/**
 * How a file link reads, given the words it was written with (null when they
 * are more than plain text, such as inline code): `name` replaces words that
 * only repeat the href or path, `lines` is what to add after them unless they
 * already say it. Both null mean the words stand as written.
 */
export function fileLinkReads(
  link: FileLink,
  href: string,
  text: string | null,
): { name: string | null; lines: string | null } {
  const words = text?.trim() ?? null
  const bare =
    words !== null &&
    (words === '' ||
      words === href.trim() ||
      decode(words) === link.path ||
      fileLink(words)?.path === link.path)
  if (bare) return { name: link.name, lines: link.lines }
  if (!link.lines) return { name: null, lines: null }
  const start = link.lines.split('-')[0]!
  const said =
    words !== null && new RegExp(`(?:[:#]L?|\\bL|\\blines?\\s*)${start}\\b`, 'i').test(words)
  return { name: null, lines: said ? null : link.lines }
}

/** The full reference, for a tooltip or a copy: `/home/me/app/lib/sessions.ts:242-247`. */
export function fileLinkTitle(link: FileLink): string {
  return link.lines ? `${link.path}:${link.lines}` : link.path
}
