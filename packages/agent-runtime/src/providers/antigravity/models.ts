import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelListing, ModelOption } from '@agentpack/contract'
import { catalogConfigOptions } from '../catalog-options.js'
import type { ProbeResult } from '../../session/ProbeRuntime.js'
import type { ProviderCliDeps } from '../index.js'
import { findOnPath } from '../acp-launch.js'
import { execCli } from '../opencode-models.js'
import { windowsCommandLine } from '../../session/ChildProcessConnection.js'
import { AuthRequiredError } from '../../core/errors.js'
import {
  antigravityLoginInstruction,
  antigravityProfilePaths,
  antigravityTokenPath,
} from './profile.js'
import { rememberAntigravityVersion } from '../../session/antigravity/antigravity-usage-read.js'
import { readAntigravityUsageMemory } from './usage.js'

/**
 * The model that stands for "whatever Antigravity opens on" until a session
 * has listed the real ones. The CLI lists models only to a signed-in session,
 * and opening a session leaves a conversation behind in its history, so
 * nothing is asked outside one: a composer offers this until then.
 */
export const ANTIGRAVITY_DEFAULT_MODEL = 'antigravity-default'

const PLACEHOLDER: ModelListing = {
  availableModels: [
    {
      id: ANTIGRAVITY_DEFAULT_MODEL,
      displayName: 'Default',
      description:
        "Antigravity's own default model. The full list appears after the first session.",
    },
  ],
}

const CATALOG_FILE = 'openmanager-models.json'

/** Where the catalog a session last listed is kept: beside the profile, in
 * the directory only OpenManager writes to. */
export function antigravityCatalogPath(stateDir: string): string {
  return join(antigravityProfilePaths(stateDir).root, CATALOG_FILE)
}

/** Keep the catalog a session listed, for the next process that has to say
 * what Antigravity offers without starting it. Written whole, then renamed,
 * so a reader never sees half of one. */
export function rememberAntigravityCatalog(
  listing: ModelListing,
  deps: { stateDir: string },
): void {
  const file = antigravityCatalogPath(deps.stateDir)
  const models = (listing.availableModels ?? []).filter(
    (model) => model.id !== ANTIGRAVITY_DEFAULT_MODEL,
  )
  if (models.length === 0) return
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(
      temporary,
      JSON.stringify({
        version: 1,
        availableModels: models,
        currentModelId: listing.currentModelId,
      }),
      { mode: 0o600 },
    )
    renameSync(temporary, file)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

/** The remembered catalog, read defensively: anything malformed costs only
 * itself, and nothing remembered (or nothing readable) answers the
 * placeholder. */
export function readAntigravityCatalog(stateDir: string): ModelListing {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(antigravityCatalogPath(stateDir), 'utf8'))
  } catch {
    return PLACEHOLDER
  }
  const record = (parsed ?? {}) as { availableModels?: unknown; currentModelId?: unknown }
  if (!Array.isArray(record.availableModels)) return PLACEHOLDER
  const seen = new Set<string>()
  const availableModels = record.availableModels.flatMap((raw): ModelOption[] => {
    const model = (raw ?? {}) as Record<string, unknown>
    const id = typeof model.id === 'string' ? model.id.trim() : ''
    if (!id || seen.has(id) || id.length > 256) return []
    seen.add(id)
    const displayName =
      typeof model.displayName === 'string' && model.displayName ? model.displayName : id
    const description = typeof model.description === 'string' ? model.description : undefined
    const configOptions = Array.isArray(model.configOptions)
      ? catalogConfigOptions(model.configOptions)
      : undefined
    return [
      {
        id,
        displayName,
        ...(description ? { description } : {}),
        ...(configOptions ? { configOptions } : {}),
      },
    ]
  })
  if (availableModels.length === 0) return PLACEHOLDER
  const current = typeof record.currentModelId === 'string' ? record.currentModelId : undefined
  return {
    availableModels,
    ...(current && seen.has(current) ? { currentModelId: current } : {}),
  }
}

/** The catalog route: the profile's remembered catalog, no process started. */
export async function listAntigravityModels(deps: ProviderCliDeps): Promise<ModelListing> {
  if (!deps.stateDir) return PLACEHOLDER
  return readAntigravityCatalog(deps.stateDir)
}

/** How long `agy --version` may take. It answers in well under a second; a
 * cold disk or an antivirus scan of a 280 MB binary can stretch that. */
const VERSION_TIMEOUT_MS = 20_000

/**
 * The health check: `agy --version`, which answers from the binary alone, in
 * place of starting the ACP server (spawn, handshake, sign-in) every few
 * minutes. Sign-in is read from disk: no sign-in file is certainly not signed
 * in, said with the command that signs it in; a sign-in file is taken as
 * signed in, which a session that finds it expired or revoked corrects (its
 * `AuthRequiredError` marks the provider unauthenticated until the next
 * check). Reporting "unknown" instead would leave the provider unavailable to
 * every composer after each restart.
 */
export async function checkAntigravityVersion(
  deps: ProviderCliDeps,
  exists: (path: string) => boolean = existsSync,
  platform: NodeJS.Platform = process.platform,
): Promise<ProbeResult> {
  const execFile = deps.execFile ?? execCli
  const [file, args, verbatim] = versionCommand(deps.command, platform)
  const { stdout } = await execFile(file, args, {
    windowsHide: true,
    maxBuffer: 64 * 1024,
    timeout: VERSION_TIMEOUT_MS,
    ...(verbatim ? { windowsVerbatimArguments: true } : {}),
    ...(deps.cwd ? { cwd: deps.cwd } : {}),
    ...(deps.signal ? { signal: deps.signal } : {}),
  })
  const version = /\b(\d+\.\d+\.\d+)\b/.exec(stdout)?.[1]
  // The usage read gates on the version; it asks no second process for it.
  rememberAntigravityVersion(deps.command, stdout)
  if (deps.stateDir) {
    const { geminiDir } = antigravityProfilePaths(deps.stateDir)
    if (!exists(antigravityTokenPath(geminiDir)))
      throw new AuthRequiredError(
        'antigravity',
        'Antigravity is not signed in for OpenManager.',
        antigravityLoginInstruction({
          command: deps.command,
          geminiDir,
          platform,
        }),
      )
  }
  // The plan a session last named is the account, as `authenticate` gave
  // it: said here too, so each check does not drop the name a session set.
  const plan = deps.stateDir ? readAntigravityUsageMemory(deps.stateDir).plan : undefined
  return {
    agentInfo: { name: 'Antigravity CLI', ...(version ? { version } : {}) },
    authMethods: [],
    authenticated: true,
    ...(plan ? { accountLabel: plan } : {}),
    sessionListAdvertised: false,
    loadSessionAdvertised: true,
  }
}

/**
 * How `<command> --version` is run. Elsewhere, and for an `.exe` on Windows,
 * directly. A Windows `.cmd`/`.bat` shim cannot be run without a shell, so it
 * goes through `cmd.exe` the way sessions spawn it (`windowsCommandLine`),
 * with the arguments passed as written.
 */
export function versionCommand(
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  /** Another short-lived CLI run (the usage read's `-p "/usage" ...`). */
  args: readonly string[] = ['--version'],
): [file: string, args: string[], verbatim: boolean] {
  if (platform !== 'win32') return [command, [...args], false]
  const resolved = findOnPath(command, env, platform) ?? command
  if (!/\.(cmd|bat)$/i.test(resolved)) return [resolved, [...args], false]
  const shell = env.ComSpec ?? env.COMSPEC ?? 'cmd.exe'
  const line = windowsCommandLine(resolved, args, () => true)
  return [shell, ['/d', '/s', '/c', `"${line}"`], true]
}

/**
 * A model the session does not list. agy 1.4 put the thinking level in the
 * model id (`gemini-3.8-flash-high`) where 1.5 lists the family
 * (`gemini-3.8-flash`) and a separate thinking option; the CLI still takes the
 * old ids, so one that extends a listed id is sent as it is. Anything else
 * is not on this account, which is said plainly rather than as a failed
 * config write.
 */
export function antigravityUnlistedModel(
  modelId: string,
  listed: readonly string[],
): { send: true } | { refuse: string } {
  if (listed.some((family) => modelId.startsWith(`${family}-`))) return { send: true }
  return {
    refuse: `Antigravity model '${modelId}' is unavailable for this Google account. Select an available model.`,
  }
}
