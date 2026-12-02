import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelListing, ModelOption } from '@agentpack/contract'
import { catalogConfigOptions } from '../catalog-options.js'
import type { ProbeResult } from '../../session/ProbeRuntime.js'
import type { ProviderCliDeps } from '../index.js'
import { execCli } from '../opencode-models.js'
import { AuthRequiredError } from '../../core/errors.js'
import {
  antigravityLoginInstruction,
  antigravityProfilePaths,
  antigravityTokenPath,
} from './profile.js'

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
  writeFileSync(
    temporary,
    JSON.stringify({ version: 1, availableModels: models, currentModelId: listing.currentModelId }),
    { mode: 0o600 },
  )
  renameSync(temporary, file)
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
 * minutes. It proves the CLI is installed and says which version; whether
 * the user is signed in is found out by the sessions and full probes that
 * start the server anyway, with one exception read from disk: a profile with
 * no sign-in file is certainly not signed in, which is said with the command
 * that signs it in.
 */
export async function checkAntigravityVersion(
  deps: ProviderCliDeps,
  exists: (path: string) => boolean = existsSync,
): Promise<ProbeResult> {
  const execFile = deps.execFile ?? execCli
  const { stdout } = await execFile(deps.command, ['--version'], {
    windowsHide: true,
    maxBuffer: 64 * 1024,
    timeout: VERSION_TIMEOUT_MS,
    ...(deps.cwd ? { cwd: deps.cwd } : {}),
    ...(deps.signal ? { signal: deps.signal } : {}),
  })
  const version = /\b(\d+\.\d+\.\d+)\b/.exec(stdout)?.[1]
  if (deps.stateDir) {
    const { geminiDir } = antigravityProfilePaths(deps.stateDir)
    if (!exists(antigravityTokenPath(geminiDir)))
      throw new AuthRequiredError(
        'antigravity',
        'Antigravity is not signed in for OpenManager.',
        antigravityLoginInstruction({
          command: deps.command,
          geminiDir,
          platform: process.platform,
        }),
      )
  }
  return {
    agentInfo: { name: 'Antigravity CLI', ...(version ? { version } : {}) },
    authMethods: [],
    authenticated: false,
    authUnchecked: true,
    sessionListAdvertised: false,
    loadSessionAdvertised: true,
  }
}
