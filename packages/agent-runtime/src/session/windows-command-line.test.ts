// The cmd.exe + MSVCRT model is the PR #364 review's (reused, not imported).
import { describe, expect, it } from 'vitest'
import { windowsCommandLine, windowsShellArg } from './ChildProcessConnection.js'

const ENV: Record<string, string> = { PATH: 'C:\\Windows', USERNAME: 'jane', TEMP: 'C:\\T' }

/** cmd phase 1: %VAR% expansion. Applies inside quotes too. In /c mode an
 * undefined variable is left as written. */
function percent(line: string): string {
  return line.replace(/%([^%\s]+)%/g, (whole, name: string) => {
    const key = Object.keys(ENV).find((k) => k.toUpperCase() === name.toUpperCase())
    return key ? ENV[key] : whole
  })
}

/** cmd phase 2: quotes toggle on every `"`; outside quotes `^` escapes the
 * next char (and is removed) and `& | < >` end the command. Returns the
 * first command's text and the rest (an injection) if any. */
function special(line: string): { first: string; rest?: string } {
  let quoted = false
  let result = ''
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '"') {
      quoted = !quoted
      result += c
      continue
    }
    if (!quoted && c === '^') {
      i++
      if (i < line.length) result += line[i]
      continue
    }
    if (!quoted && '&|<>'.includes(c)) return { first: result, rest: line.slice(i) }
    result += c
  }
  return { first: result }
}

/** MSVCRT (2008+) / CommandLineToArgvW argument parsing. argv[0] is read
 * the simpler way: up to whitespace, quotes toggling, no backslash rules. */
function argv(line: string): string[] {
  const args: string[] = []
  let i = 0
  const n = line.length
  // argv[0]
  while (i < n && /\s/.test(line[i])) i++
  let a0 = ''
  let q = false
  while (i < n && (q || !/\s/.test(line[i]))) {
    if (line[i] === '"') q = !q
    else a0 += line[i]
    i++
  }
  args.push(a0)
  for (;;) {
    while (i < n && /[ \t]/.test(line[i])) i++
    if (i >= n) break
    let arg = ''
    let inQuotes = false
    while (i < n) {
      const c = line[i]
      if (c === '\\') {
        let count = 0
        while (i < n && line[i] === '\\') {
          count++
          i++
        }
        if (line[i] === '"') {
          arg += '\\'.repeat(Math.floor(count / 2))
          if (count % 2 === 1) {
            arg += '"'
            i++
          }
        } else arg += '\\'.repeat(count)
        continue
      }
      if (c === '"') {
        if (inQuotes && line[i + 1] === '"') {
          arg += '"'
          i += 2
          continue
        }
        inQuotes = !inQuotes
        i++
        continue
      }
      if (!inQuotes && /[ \t]/.test(c)) break
      arg += c
      i++
    }
    args.push(arg)
  }
  return args
}

/** Node win32 shell spawn: `cmd.exe /d /s /c "<line>"`; /s strips the outer
 * quotes. For a `.cmd` shim, cmd re-parses `%*` once more (phase 2 only)
 * inside the batch line `"node.exe" "cli.js" %*`. */
function simulate(line: string, shim: boolean) {
  const pass1 = special(percent(line))
  if (pass1.rest) return { injected: pass1.rest, argv: argv(pass1.first) }
  const parsed = argv(pass1.first)
  if (!shim) return { argv: parsed }
  // Raw tail after the program token, as %* hands it on.
  const m = /^\s*("[^"]*"|\S+)\s*(.*)$/s.exec(pass1.first)
  const tail = m ? m[2] : ''
  const batch = special(`"node.exe" "cli.js" ${tail}`)
  const nodeArgv = argv(batch.first).slice(2)
  return { argv: [parsed[0], ...nodeArgv], ...(batch.rest ? { injected: batch.rest } : {}) }
}

const joined = (command: string, args: readonly string[]) => [command, ...args].join(' ')

describe('windowsCommandLine', () => {
  it('leaves the command lines the existing providers spawn byte-for-byte as they were', () => {
    for (const [command, args] of [
      ['agent', ['acp']],
      ['opencode', ['acp']],
      ['opencode', ['acp', '--hostname', '127.0.0.1', '--port', '49152']],
      ['node C:\\dev\\cli.js', ['acp']],
      ['"C:\\Program Files\\Cursor\\agent.cmd"', ['acp']],
      ['C:\\Program Files\\nodejs\\opencode', ['acp']],
    ] as const) {
      expect(windowsCommandLine(command, args, () => false)).toBe(joined(command, args))
    }
  })

  it.each([
    { label: 'space', args: ['acp', 'C:\\Users\\Jane Doe\\p'] },
    { label: '&', args: ['acp', 'a&b'] },
    { label: '^', args: ['acp', 'a^b'] },
    { label: 'defined %VAR%', args: ['acp', '%USERNAME%'] },
    { label: 'undefined %VAR%', args: ['acp', '100%x%'] },
    { label: 'lone %', args: ['acp', '50%'] },
    { label: 'trailing backslash', args: ['acp', 'C:\\dir\\', 'next'] },
    { label: 'trailing backslash with space', args: ['acp', 'C:\\Jane Doe\\dir\\', 'next'] },
    { label: 'backslash then % then space', args: ['acp', 'C:\\a\\%b c\\', 'next'] },
    { label: 'empty', args: ['acp', '', 'next'] },
    { label: 'parens', args: ['acp', 'f(x)'] },
    { label: '!', args: ['acp', 'hi!'] },
    {
      label: 'profile under an odd user name',
      args: ['acp', '--gemini-dir', 'C:\\Users\\R&D %USERNAME% (x)\\.gemini'],
    },
  ])('reaches the program as given, through an .exe or a .cmd shim: $label', ({ args }) => {
    const line = windowsCommandLine('agent', args, () => false)
    for (const shim of [false, true]) {
      const result = simulate(line, shim)
      expect(result.injected).toBeUndefined()
      expect(result.argv).toEqual(['agent', ...args])
    }
  })

  it('quotes a command that is a file, whatever it holds', () => {
    for (const command of [
      'C:\\Program Files\\Cursor\\agent.cmd',
      'C:\\R&D\\agent.cmd',
      'C:\\R & D\\agent.cmd',
      'C:\\a^b\\agent.cmd',
    ]) {
      const line = windowsCommandLine(command, ['acp'], (path) => path === command)
      for (const shim of [false, true]) {
        const result = simulate(line, shim)
        expect(result.injected).toBeUndefined()
        expect(result.argv).toEqual([command, 'acp'])
      }
    }
  })

  it('refuses an argument no quoting carries safely', () => {
    for (const arg of ['say "hi"', 'x" & echo PWNED & "', 'a\\"b c', 'a\nb']) {
      expect(() => windowsShellArg(arg)).toThrow(/quote or line break/)
    }
  })
})
