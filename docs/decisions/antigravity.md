# Google Antigravity: Google's CLI over ACP, against a profile of our own

Status: Accepted, 2026-12-02.

## Decision

OpenManager reaches Google Antigravity by spawning **Google's own CLI** (`agy acp`, also installed
as `antigravity`) and speaking ACP to it over stdio, like Cursor and OpenCode. It is the
`antigravity` provider, `AcpProviderConfig` in `packages/agent-runtime/src/providers/antigravity/`.
Where Antigravity needs something the ACP layer did not do, the layer gained a generic,
config-driven hook rather than a provider check; the Antigravity config is the first user of each.

Much of the wire handling is ported from T3 Code (MIT), whose Antigravity provider is the most
complete account of how `agy acp` behaves; files that port it say so.

## Terms of service

Only Google's CLI talks to Google. OpenManager never calls Google's endpoints, never reads,
copies or refreshes the CLI's OAuth tokens, and never signs in on the CLI's behalf. T3 Code
removed exactly that (reading `v1internal` quota endpoints with the CLI's token) as a ban risk.
OpenManager only starts the CLI, passes it the user's prompts, and reads what it says over ACP.
The one thing read from disk is whether the sign-in file exists (see Health), never its contents.

## The CLI and how it is found

`ACP_ANTIGRAVITY_BIN`, else `agy`, else `antigravity`, the first found on `PATH`
(`command.fallbackBins`; Windows tries each `PATHEXT` extension). Nothing is installed or updated
for the user: `AGY_CLI_DISABLE_AUTO_UPDATE=true` keeps the CLI from updating itself under a
running environment.

On Windows ACP children are spawned through `cmd.exe`; arguments containing spaces or shell
characters are now double-quoted (`windowsCommandLine`), which matters because the profile lives
under the user's home (`C:\Users\Jane Doe\...`).

## The profile

`antigravityProfilePaths(stateDir)` is the one source of the paths:

- `root` = `<stateDir>/providers/antigravity`
- `geminiDir` = `<root>/.gemini`, passed as `--gemini-dir` and `GEMINI_HOME`.

`stateDir` is `HostDeps.stateDir`: the environment server passes its data directory; a host that
passes nothing gets `OPENMANAGER_DATA_DIR` or `~/.openmanager`, the server's own default, so a
desktop and a server on one machine share one sign-in.

The profile is laid out as a home of its own (`<root>/.gemini`) so that a short-lived CLI run that
only reads `$HOME/.gemini` (print mode takes no `--gemini-dir`; the usage-limits change needs it)
can be run with `HOME`/`USERPROFILE` set to `root` and see the same profile. The ACP session
process itself never gets a different `HOME`: its tools run the user's own commands, which need
the user's git identity, ssh keys and package credentials.

`prepareAntigravityProfile` runs before every launch: it creates `root`, `geminiDir` and
`geminiDir/antigravity-acp` with mode 0700, writes `antigravity-acp/settings.json` as
`{"auth":{"type":"oauth-personal"}}` (the method only, never a credential), and links the user's
`~/.gemini/config/skills`, `~/.gemini/antigravity-cli/skills`, `AGENTS.md`, `GEMINI.md` and
`config/skills.json` into it (directories as junctions and files copied on Windows, where file
links need elevation). Linking is best effort and logged.

### Environment

`antigravityEnvironment(base, { geminiDir })` is the CLI's whole environment (the launch hook may
replace the environment outright, so variables can be taken away). It drops, in any letter case,
`GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_*`,
`GOOGLE_GENAI_USE_VERTEXAI`, `GCLOUD_PROJECT`, `CLOUDSDK_CORE_PROJECT`, `AGY_ACP_*`,
`GEMINI_HOME` and `BROWSER`, then adds `antigravityIsolationVars(geminiDir)`:

- `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`: keep the sign-in in a file in the profile. Verified with
  1.5.21 (it logs "Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is
  set"). Without it, on a desktop with a keyring, the CLI uses one OS keyring entry shared with
  the user's terminal `agy`, so sessions would miss the profile's sign-in or act on the user's own.
- `AGY_ACP_FORCE_FILE_STORAGE=1`: the older CLIs' spelling; 1.5.21 ignores it.
- `SSH_CONNECTION` (kept when the user really is on SSH): the CLI believes it runs remotely, keeps
  file storage, and never opens a browser. `authenticate` with no sign-in then answers -32603 "No
  browser is available here" at once instead of popping a browser on the server's desktop.

`SSL_CERT_FILE` is not set: T3 pointed an older bundled TLS stack at a Linux CA bundle, but the
1.5.21 binary reaches Google without it.

The sign-in lands at `<geminiDir>/antigravity-acp/antigravity-oauth-token`
(`antigravityTokenPath`); ACP `logout` deletes it with `cache/acp-auth-state.json`. (T3's notes
name `acp_token.json`; that is not where 1.5.21 writes.)

**Isolation caveat.** The ACP server still touches files outside the profile:
`~/.config/antigravity/credential-user-scope` (read) and `~/.config/antigravity/plugin-secrets.json`
(its plugin secret store, seen in its log), and it reads `~/.gemini/antigravity/conversations`
when listing conversations. The isolation covers the sign-in, settings, hooks and MCP servers, not
every file the CLI may open.

## Handshake and sign-in

- `clientInfo` is `{ name: "openmanager", title: "OpenManager", version }` (`client.info`).
- `clientCapabilities`: `fs.readTextFile: true`, `writeTextFile: false`, `terminal: false`.
  Advertising writes makes agy replace its diff edits with whole-file client edits. Reads are
  served confined to the session folder (links resolved first), UTF-8 under 8 MB, with ACP's
  line/limit slicing. agy never completes a subagent's `client_view_file` call; a read that was
  served is reported completed (`createClientReadRepair`).
- `authenticate { methodId: "oauth-personal" }` is sent eagerly, as T3 does: with a sign-in it
  is cheap, without one it fails at once.
- Not signed in is ACP -32000 ("Authentication required", from every session method) or -32603
  starting "No browser is available here" (`auth.isAuthRequired`, `isAntigravitySignInRequired`).
  Both become `AuthRequiredError`, whose `loginHint` is the exact command that signs the profile
  in (`antigravityLoginCommand`: `agy acp --gemini-dir <geminiDir> --app-data-dir antigravity-acp
  --login` with the isolation variables, quoted for sh or PowerShell). Verified against 1.5.21:
  that command prints a Google link and waits for the code. The hint leads with the in-app
  sign-in (Settings → Providers → Antigravity); the command stays for an older client.

## In-app sign-in

Protocol v27 (`provider.auth.start`, `.submit`, `.cancel`, `.get`, `.sign_out`, the per-connection
event `provider_auth_changed`, and `signIn: { kind: "google" }` on the provider entry). The server
(`apps/server/src/provider-auth.ts`) runs `AntigravityAuthController` (`providers/antigravity/
login.ts`, ported from T3 Code): `agy acp --gemini-dir <geminiDir> --app-data-dir antigravity-acp
--login` in a throwaway directory with `antigravityEnvironment`, no `DISPLAY`, and a BROWSER helper
that prints instead of opening.

- The link is relayed only after strict validation (`login-url.ts`): `accounts.google.com`,
  `/o/oauth2/auth`, the Antigravity code redirect, exactly one `state`. Anything else fails the
  sign-in; nothing unvalidated reaches a client.
- The pasted reply is the bare code, or the page URL with this sign-in's `state`. 1.5.21 does not
  check `state` itself, so this is the only check that a reply belongs to this sign-in.
- Success is exit 0 plus the token file existing; the file is never read. Recorded 1.5.21 output
  is in `login.fixtures.ts`.
- Sign-out runs the CLI's own ACP `logout` (advertised as `agentCapabilities.auth.logout`), then
  removes any token file left. Without a usable CLI it removes them directly; 1.5.21's logout was
  seen to remove exactly `antigravity-oauth-token` and `cache/acp-auth-state.json`.
- Changing a sign-in needs `admin`, as linking the environment's account does; reading it needs
  `read`. Only the client that started a sign-in gets its link and may answer it; any admin may
  cancel it. One sign-in or sign-out at a time.
- Live Antigravity sessions are stopped first (`AgentRuntime.stopProviderRuntimes`); each resumes
  on its next use. After a sign-in, health is marked authenticated and re-checked at once.
- The pasted code is never logged or audited (`authorizationCode` is a redacted key).

## Sessions

- **Instructions.** agy advertises `agentCapabilities._meta.antigravity.systemPrompt.append`. When
  it does, the session's instructions go as
  `_meta: { antigravity: { systemPrompt: { append } } }` on `session/new` and on every reopen
  (they are per process), instead of a block ahead of the first message (`instructionsMeta`).
- **Reopen: `session/resume`, not `session/load`.** agy advertises both. Load replays the
  transcript as notifications before answering; the environment keeps its own transcript and drops
  that replay anyway, so it is only time spent. Resume reopens silently. `reopen: 'resume'` is used
  only when `sessionCapabilities.resume` is advertised, else load. A resume answered "session not
  found" falls back to a new session exactly as load did.
- **Modes.** agy lists `yolo` and `auto_edit` but refuses them over ACP. They are
  `emulatedModes`: the agent runs `default`, the composer shows the chosen mode, and the runtime
  answers permission requests itself (everything for Full access; edit, delete and move for
  Accept edits). An agent-initiated switch to another mode (plan) ends the emulation.
- **Permissions.** A request whose tool call id starts with `interaction_` is agy asking a
  question: it goes to the user as a question, never through any approval rule. `allow_always`
  is named "Allow for this session" (that is how long agy keeps it), and agy's
  `_meta["agy.security.warning"]` text is added to the request's title. `ask_question` forms
  (`qN` choices with a `qN_other` text field, keys in lexical order) are read as one question per
  `qN` that also takes typed text, in numeric order.
- **Host tools.** The host's MCP server reaches agy as the stdio bridge (agy advertises no HTTP
  MCP). Its permission requests are answered without asking when agy's own title names the host
  server: `Run mcp_<server>_<tool>?`, or `MCP Tool <tool>?` with `ServerName`/`ToolName` (the
  `call_mcp_tool` proxy); never when the request carries a shell `CommandLine`.
- **Cancel.** `session/cancel`, then wait up to 10 s for the prompt to answer; if it does not, the
  process is replaced and the next use reopens the session (`cancel.awaitPromptMs`).
- **Steering.** agy 1.5 treats a prompt sent during a running turn as steering. OpenManager keeps
  `canSteer: false`: ACP cannot say which reply belongs to which prompt, and the runtime's queue
  never dispatches a second prompt while one is running, so nothing is steered by accident.

## Tool calls

`normalizeAntigravityToolUpdate`: every payload is bounded (8 000 characters a field, the tail of
output and the head of a command line, 64 000 in all, no inline image bytes, no
`formatted_output` duplicate); a command's line, folder, output and exit code are lifted from
agy's native fields (`CommandLine`/`Cwd`, `combinedOutput`/`exitCode` and their aliases) into
`rawInput.command`/`cwd` and `rawOutput.output`/`exitCode`; MCP calls are named
`mcp__<server>__<tool>` with their own arguments (unwrapping `call_mcp_tool`, dropping agy's
`toolSummary`); edits are located at `TargetFile` and their first `StartLine`; and the edit
bodies agy sends (`CodeContent`, `TargetContent`, `ReplacementContent`) are stripped from chat
like every other provider's. agy reports its checklist only as `update_steps` tool calls; they
become plan updates.

Usage: agy's `inputTokens` leaves cache reads out and its `outputTokens` already includes thought
tokens. The contract counts cache reads in input and thought within output, so input gains
`cachedReadTokens` and thought is clamped to output.

## Models and thinking

The model is the session's `model` config option; thinking is its `thought_level` option, shown
like any other setting. Outside a session nothing is asked: agy keeps every session it opens,
prompted or not, so `session/new` in a probe would leave conversations behind. Instead the catalog
the last session listed is remembered in `<root>/openmanager-models.json` (`models.remember`), with
the current model's settings, and read back by the catalog route. Before any session it is a
placeholder `antigravity-default` ("Default"); a session asked for it keeps the model it opened on
and reports it, which replaces the placeholder in the composer (`models.placeholderId`).

## Health

The health monitor never starts the ACP server for Antigravity (`health`). Its check runs
`agy --version` (well under a second) for the install axis, and reads whether the sign-in file
exists: absent is certainly not signed in, reported with the login command; present is left to
sessions to confirm (`ProbeResult.authUnchecked`). A sign-in a session found missing turns back to
unknown on the next check, so a sign-in made since is found by the next try rather than refused.
An explicit `provider.probe` (a client checking a provider it does not know works) still runs the
full handshake. Handshake budgets are generous (`timeouts`): a cold first start of the bundle can
take a minute.

## Clients that predate the provider

The wire carries provider ids as free strings, so no protocol change was needed and
`PROTOCOL_VERSION` is unchanged. A client built before `antigravity` existed does not offer it
(its `isProviderId` skips it), and an Antigravity session it opens shows the default provider's
composer and health instead of Antigravity's; the legacy desktop renderer files such a session
under OpenCode (`resolveSessionProviderId`). Sending in that session still reaches Antigravity,
since the server routes by the session's own provider. Updating the client fixes it.

## Not done here

- Antigravity's own subagents and swarm (a separate change; hook: `AcpProviderConfig.subtasks`,
  and `antigravitySessionAdapter` for any wire rewriting they need).
- Usage limits (a separate change; it can run print mode with `HOME` = `root`).
- Title generation: every title would start the CLI; Antigravity is not offered there.
- Commands agy keeps running after a turn, and its own reply when they end: the ACP runtime has
  no background-turn support yet, so that reply is not shown.
- Gemini API key, Gemini Enterprise and Agent Platform sign-in methods.
