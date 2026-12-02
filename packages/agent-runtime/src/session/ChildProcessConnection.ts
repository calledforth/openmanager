import { spawn, type SpawnOptionsWithoutStdio } from 'node:child_process'
import { existsSync } from 'node:fs'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import type { HostDeps } from '../host.js'
import type { AcpConnection, AcpConnectionFactory, AcpConnectionSpec } from './AcpConnection.js'
import {
  ChildProcessLifecycle,
  spawned,
  treeKiller,
  type TerminableChild,
} from './ChildProcessLifecycle.js'
import type { ProcessExit, TerminationRequest } from './lifecycle.js'

// Moved to `ChildProcessLifecycle`; re-exported for existing importers.
export { treeKiller, type TerminableChild }

/** One spawned CLI plus its ACP connection. Owns nothing above the transport:
 * no sessions, no config state, no event fan-out.
 *
 * `exited` resolves from the child's own `exit` event, not from an RPC
 * failing, so a dead process is noticed immediately instead of on the next
 * user turn. How the child dies is `ChildProcessLifecycle`'s, shared with the
 * Codex transport. */
export class ChildProcessConnection implements AcpConnection {
  readonly connection: acp.ClientSideConnection
  readonly exited: Promise<ProcessExit>
  private readonly lifecycle: ChildProcessLifecycle

  constructor(
    child: TerminableChild,
    spec: AcpConnectionSpec,
    log: HostDeps['log'],
    /** See `ChildProcessLifecycleOptions.killTree`. */
    killTree?: (pid: number) => Promise<boolean>,
  ) {
    this.lifecycle = new ChildProcessLifecycle(child, {
      graceMs: spec.terminateGraceMs,
      log,
      scope: 'acp',
      label: 'ACP',
      ...(killTree ? { killTree } : {}),
    })
    this.exited = this.lifecycle.exited
    this.connection = new acp.ClientSideConnection(
      () => spec.client,
      acp.ndJsonStream(
        Writable.toWeb(child.stdin),
        // The SDK's web-stream adapter is typed against the DOM ReadableStream;
        // Node's is structurally compatible at runtime.
        Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
      ),
    )
    child.stderr.on('data', (data) =>
      log({
        scope: 'acp',
        level: 'warn',
        message: 'ACP stderr output',
        data: { providerId: spec.providerId, text: String(data) },
      }),
    )
  }

  get pid(): number | undefined {
    return this.lifecycle.pid
  }

  /** See `ChildProcessLifecycle.terminate`. */
  terminate(request: TerminationRequest): Promise<ProcessExit> {
    return this.lifecycle.terminate(request)
  }
}

export class ChildProcessConnectionFactory implements AcpConnectionFactory {
  constructor(private readonly log: HostDeps['log']) {}

  async connect(spec: AcpConnectionSpec): Promise<AcpConnection> {
    // `shell: true` is what makes a `.cmd` shim launchable at all on Windows,
    // and it is why `child.kill()` reaches anything there. It is also why the
    // process that matters is a grandchild — see `killTree`.
    const shell = process.platform === 'win32'
    // `windowsHide`: a host without a console of its own (the Windows service)
    // would otherwise give the shell a new console, and Windows 11 shows that
    // as an empty terminal window; closing it kills the agent.
    const options: SpawnOptionsWithoutStdio = {
      cwd: spec.cwd,
      env: { ...spec.env },
      windowsHide: true,
    }
    const child = shell
      ? // Through a shell Node joins the arguments onto the command itself,
        // unescaped, and warns on stderr that it did (DEP0190). Handing it
        // the same line already joined runs the same command without the
        // warning, which would otherwise greet every host that probes its
        // providers at boot.
        spawn(windowsCommandLine(spec.command, spec.args), { ...options, shell: true })
      : spawn(spec.command, [...spec.args], options)
    await spawned(child, { label: spec.providerId, spawnTimeoutMs: spec.spawnTimeoutMs })
    return new ChildProcessConnection(
      child,
      spec,
      this.log,
      process.platform === 'win32' ? treeKiller(spec.terminateGraceMs) : undefined,
    )
  }
}

/** The one line `cmd.exe` runs for a spawn through the shell.
 *
 * Node runs it as `cmd.exe /d /s /c "<line>"`; cmd expands `%VAR%` (inside
 * quotes too) and acts on `& | < > ^ ( )` outside quotes, then the program
 * splits what is left by the MSVCRT rules, and a `.cmd` shim hands its
 * arguments through cmd once more. Joined unescaped, an argument with a
 * space in it (a profile under `C:\Users\Jane Doe`) splits in two, and one
 * with `&` runs whatever follows.
 *
 * So an argument that needs it is double-quoted, with the backslashes before
 * its closing quote doubled; every `%` is taken outside the quotes and
 * caret-escaped, so it never names a variable. An argument holding a `"` or
 * a line break is refused outright: no path holds one, and there is no
 * quoting of it that both cmd and MSVCRT read back the same. Plain arguments
 * (`acp`, `--port`, `49152`) are left exactly as they were.
 *
 * The command is encoded the same way only when it is a path to a file that
 * exists: an override may deliberately be a command line of its own
 * (`node cli.js`), which is passed through as written. */
export function windowsCommandLine(
  command: string,
  args: readonly string[],
  exists: (path: string) => boolean = existsSync,
): string {
  const head = !command.startsWith('"') && exists(command) ? windowsShellArg(command) : command
  return [head, ...args.map(windowsShellArg)].join(' ')
}

/** Characters cmd acts on outside quotes, plus the separators. */
const CMD_SPECIAL = /[\s&|<>^(),;=!]/

/** One argument, for `cmd.exe /s /c` and then an MSVCRT parser. */
export function windowsShellArg(arg: string): string {
  if (/["\r\n\0]/.test(arg))
    throw new Error(
      `Cannot pass an argument containing a quote or line break through cmd.exe: ${arg}`,
    )
  if (arg === '') return '""'
  return arg
    .split('%')
    .map((segment) => {
      if (segment === '' || !CMD_SPECIAL.test(segment)) return segment
      // MSVCRT reads backslashes before a quote as escapes: double the run
      // before the closing one so it stays the argument's own.
      const trailing = /\\*$/.exec(segment)?.[0] ?? ''
      return `"${segment}${trailing}"`
    })
    .join('^%')
}
