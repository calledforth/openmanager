# Google Antigravity: Google's CLI over ACP, against a profile of our own

Status: Accepted, 2026-12-02.

## Decision

OpenManager reaches Google Antigravity by spawning **Google's own CLI** (`agy acp`, also installed
as `antigravity`) and speaking ACP to it over stdio, like Cursor and OpenCode. It is the
`antigravity` provider, `AcpProviderConfig` in `packages/agent-runtime/src/providers/antigravity/`.
Where Antigravity needs something the ACP layer did not do, the layer gained a generic,
config-driven hook rather than a provider check; the Antigravity config is the first user of each.

Much of the wire handling is ported from T3 Code (MIT), whose Antigravity provider is the most
complete account of how `agy acp` behaves; files that port it say so. Where this record says
"verified", it was checked against the real 1.5.21 binary without a Google account.

## Terms of service

Only Google's CLI talks to Google. OpenManager never calls Google's endpoints, never reads,
copies or refreshes the CLI's OAuth tokens, and never signs in on the CLI's behalf. T3 Code
removed exactly that (reading `v1internal` quota endpoints with the CLI's token) as a ban risk.
OpenManager only starts the CLI, passes it the user's prompts, and reads what it says over ACP.
The one thing read from disk is whether the sign-in file exists (see Health), never its contents.

## The CLI and how it is found

`ACP_ANTIGRAVITY_BIN`, else `agy`, else `antigravity`, the first found on `PATH`
(`command.fallbackBins`). On Windows, as cmd does, a name without an extension is found only
with one of `PATHEXT`'s (`agy.exe`, `agy.cmd`), never as the extensionless sh shim npm installs
beside `agy.cmd`. Nothing is installed or updated
for the user: `AGY_CLI_DISABLE_AUTO_UPDATE=true` keeps the CLI from updating itself under a
running environment.

On Windows ACP children are spawned through `cmd.exe /d /s /c`, which expands `%VAR%` even inside
quotes and acts on `& | < > ^ ( )` outside them, before the program splits its arguments by the
MSVCRT rules (and a `.cmd` shim passes them through cmd again). `windowsCommandLine` therefore
double-quotes an argument that needs it, doubles the backslashes before its closing quote, takes
every `%` outside the quotes as `^%`, and refuses an argument containing `"` or a line break (no
path holds one, and nothing quotes it safely for both parsers). Plain arguments are unchanged, so
Cursor's and OpenCode's command lines are byte-for-byte what they were. This matters because the
profile lives under the user's home (`C:\Users\Jane Doe`, or a name with `&` or `%`). The health
check's `agy --version` goes through `cmd.exe` the same way when `agy` is a `.cmd` shim.

## The profile

`antigravityProfilePaths(stateDir)` is the one source of the paths:

- `root` = `<stateDir>/providers/antigravity`
- `geminiDir` = `<root>/.gemini`, passed as `--gemini-dir` and `GEMINI_HOME`.
- `ANTIGRAVITY_APP_DATA_DIR` = `antigravity-cli`, passed as `--app-data-dir`: the CLI's own
  default. Under it are `settings.json`, the sign-in, conversations and logs. With this value the
  ACP server and print mode (`agy -p`, which takes no `--app-data-dir`) read the same sign-in file
  and settings (verified under strace). Their environments are not identical: print mode runs
  with `HOME` = `root`, so files the CLI keeps under `HOME` outside `.gemini` differ (on macOS its
  `~/Library/Application Support/antigravity`; Linux keeps `XDG_CONFIG_HOME` and Windows keeps
  `APPDATA` the user's, as sessions see them). See Usage limits.

`stateDir` is `HostDeps.stateDir`: the environment server passes its data directory; a host that
passes nothing gets `OPENMANAGER_DATA_DIR` or `~/.openmanager`, the server's own default, so a
desktop and a server on one machine share one sign-in.

The profile is laid out as a home of its own (`<root>/.gemini`) so that a short-lived CLI run that
only reads `$HOME/.gemini` (print mode; the usage-limits change needs it) can be run with
`HOME`/`USERPROFILE` set to `root` and see the same profile. The ACP session process itself never
gets a different `HOME`: its tools run the user's own commands, which need the user's git identity,
ssh keys and package credentials.

`prepareAntigravityProfile` runs before every launch: it creates `root`, `geminiDir` and
`geminiDir/antigravity-cli` with mode 0700, writes `antigravity-cli/settings.json` as
`{"auth":{"type":"oauth-personal"}}` (the method only, never a credential), and links the user's
`~/.gemini/config/skills`, `~/.gemini/antigravity-cli/skills`, `AGENTS.md`, `GEMINI.md` and
`config/skills.json` into it (directories as junctions and files copied on Windows, where file
links need elevation). Linking is best effort and logged.

### Environment

`antigravityEnvironment(base, { geminiDir })` is the CLI's whole environment (the launch hook may
replace the environment outright, so variables can be taken away). It drops, in any letter case,
`GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_*`,
`GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_GENAI_USE_ENTERPRISE`, `GCLOUD_PROJECT`, `CLOUDSDK_CORE_PROJECT`, `CLOUDSDK_CONFIG`,
`GEMINI_HOME`, `BROWSER`, the endpoint overrides `CLOUD_CODE_URL` and `GOOGLE_GEMINI_BASE_URL`
(both named in the 1.5.21 binary's strings; the profile talks to Google's own endpoints), and
**every `AGY_*`**. That last one is not tidiness: verified with
1.5.21, `AGY_ADC_AUTH=1` runs the CLI on the user's gcloud Application Default Credentials (their
own billing), and the `AGY_LLM_GATEWAY_*` family runs it through a gateway with no Google sign-in
at all. Then it adds `antigravityIsolationVars(geminiDir)`:

- `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`: keep the sign-in in a file in the profile. Verified (the
  CLI logs "Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set").
  Without it, on a desktop with a keyring, the CLI uses one OS keyring entry shared with the
  user's terminal `agy`, so sessions would miss the profile's sign-in or act on the user's own.
- `AGY_ACP_FORCE_FILE_STORAGE=1`: the older CLIs' spelling; 1.5.21 ignores it.
- `SSH_CONNECTION` (kept when the user really is on SSH): the CLI believes it runs remotely, keeps
  file storage, and never opens a browser. `authenticate` with no sign-in then answers -32603 "No
  browser is available here" at once instead of popping a browser on the server's desktop.

`SSL_CERT_FILE` is not set: T3 pointed an older bundled TLS stack at a Linux CA bundle, but the
1.5.21 binary reaches Google without it.

**Known effect on the agent's own commands.** Shell commands agy runs for the user inherit this
environment: they do not see the stripped Google and `AGY_*` variables, and they see the made-up
`SSH_CONNECTION`. `HOME`, git, ssh and package credentials are untouched.

The sign-in lands at `<geminiDir>/antigravity-cli/antigravity-oauth-token`
(`antigravityTokenPath`); ACP `logout` deletes it with `cache/acp-auth-state.json`. (T3's notes
name `acp_token.json` under `antigravity-acp`; that is not where 1.5.21 writes.)

**Isolation caveat.** The ACP server still touches files outside the profile:
`~/.config/antigravity/credential-user-scope` (read) and `~/.config/antigravity/plugin-secrets.json`
(its plugin secret store, seen in its log), and it reads `~/.gemini/antigravity/conversations`
when listing conversations. The isolation covers the sign-in, settings, hooks and MCP servers, not
every file the CLI may open.

## Handshake and sign-in

- `clientInfo` is `{ name: "openmanager", title: "OpenManager", version }`, the version being the
  environment server's (`HostDeps.clientVersion`).
- `clientCapabilities`: `fs.readTextFile: true`, `writeTextFile: false`, `terminal: false`.
  Advertising writes makes agy replace its diff edits with whole-file client edits. Reads are
  served confined to the session folder (links resolved first), UTF-8 under 8 MB, with ACP's
  line/limit slicing. agy never completes a subagent's `client_view_file` call; a read that was
  served is reported completed (`createClientReadRepair`).
- `authenticate { methodId: "oauth-personal" }` is sent eagerly, as T3 does: with a sign-in it
  is cheap, without one it fails at once.
- Not signed in (`auth.isAuthRequired`, `isAntigravitySignInRequired`) is -32000 **with** the words
  "Authentication required" but not "Proxy/Network Authentication Required" (from any session
  method; -32000 alone is JSON-RPC's generic server error), or, while the session opens, -32603 starting "No browser is available here". Both become
  `AuthRequiredError`, whose `loginHint` is the exact command that signs the profile in
  (`antigravityLoginCommand`: `agy acp --gemini-dir <geminiDir> --app-data-dir antigravity-cli
--login` with the isolation variables and `AGY_CLI_DISABLE_AUTO_UPDATE`). It also clears what a
  session runs without, so a shell's `GEMINI_API_KEY` or `AGY_ADC_AUTH` cannot sign the profile in
  another way: for sh, a subshell that `unset`s the fixed names and every exported
  `AGY_*`/`GOOGLE_CLOUD_*` (found with `env | awk`), then sets the variables and `exec`s the CLI,
  leaving the terminal as it was (checked with sh, dash and bash, and by a unit test that runs it in
  `/bin/sh`); for PowerShell, each of those variables (fixed names, and `Get-ChildItem env:`
  matches) is saved and cleared, the isolation ones set, and every one put back in a `finally`.
  The PowerShell form is checked by its text only: no PowerShell was available to run it. Verified: the command prints a Google
  link and waits for the code. The environment server puts that instruction in the failed turn's
  `detail`, the one place a client shows it (provider health is published without it). The
  instruction leads with the in-app sign-in (Settings → Providers → Antigravity); the command
  stays for where the app cannot sign in (a device paired without `admin`, the desktop's legacy
  Convex backend).

## In-app sign-in

Protocol v27 (`provider.auth.start`, `.submit`, `.cancel`, `.get`, `.sign_out`, the per-connection
event `provider_auth_changed`, and `signIn: { kind: "google" }` on the provider entry). The server
(`apps/server/src/provider-auth.ts`) runs `AntigravityAuthController` (`providers/antigravity/
login.ts`, ported from T3 Code): `agy acp --gemini-dir <geminiDir> --app-data-dir antigravity-cli
--login` in a throwaway directory with `antigravityEnvironment` (the sessions' own scrub and
isolation) less `DISPLAY`. Every path it touches comes from `antigravityAcpArgs` and
`antigravityTokenPath`. There is no BROWSER helper (T3 Code's prints the link from a Python-era
`webbrowser` call): 1.5.21's `--login` was seen to exec nothing, and the provider's scrub removes
`BROWSER` anyway; the link the CLI prints on stdout is the one used.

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
- While the credential changes, Antigravity is held (`AgentRuntime.holdProvider`): from the code
  being sent until the CLI is done, and for the whole of a sign-out. A session that tries to start
  meanwhile fails its turn with "sign-in is changing; send again" (`ProviderHeldError`) instead of
  starting on the account being replaced. Live sessions are stopped once held
  (`stopProviderRuntimes`, reason `credential_changed`, which ends a turn in flight) and again
  before the hold lifts; each resumes on its next use. Starting a sign-in stops nothing: until a
  code goes the stored sign-in is untouched, and the card says that continuing replaces it.
- When the token file is newly written (its write time moved; contents never read), whatever the
  flow's outcome, health is marked authenticated, which clears an earlier auth failure, and
  re-checked at once, and the usage limits are read again (they belong to the account, and a new
  sign-in may be another one while health reads "signed in" before and after). Sign-out marks it
  as needing sign-in. Both are told only after the hold is released, since the re-check and the
  usage read run the CLI and a held provider refuses them.
- A client re-reads the state on every reconnect, and on a `not_found` answer: the follow that
  carries `provider_auth_changed` ends with the socket (a phone backgrounded while the user is in
  the browser), and so does a sign-in when the server restarts.
- The card says "Sign-in expired" when the token file exists but health says unauthenticated
  (a revoked or expired sign-in), and offers Sign in.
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
- **Modes.** agy's own modes over ACP are `default`, `accept-edits` and `plan`, plus `auto` where
  its CLI offers Auto. The composer shows the shared access levels instead (`access` in the
  provider config, `session/access-modes.ts`): **Full access** runs agy's `default` and the
  runtime allows every permission request agy raises; Auto, Accept edits and Ask first run agy's
  `auto`, `accept-edits` and `default` and leave agy's own prompts to the user. A level whose agy
  mode the session does not list (Auto, where the CLI has none) is not offered, and neither is
  `plan`: no provider's plan mode is. A session starts in Full access unless it names another level. A question agy asks
  the user (below) is never answered for them, and an agent-initiated switch to another mode
  (plan) suspends the level's approvals until agy is back on the level's own mode, whichever way
  agy reports it. When the runtime answers a request itself (Full access, host tools) it selects
  `allow_once` only; with none offered the user is asked, so nothing it approves outlives the call.
  Picking `allow_always` instead is a per-provider opt-in (`quirks.autoAllowAlways`), which only
  Cursor sets, keeping its host-tool approvals as they were. An
  earlier draft also emulated "accept edits" over `default`, approving any edit kind; it is gone,
  because it approved edits outside the workspace and duplicated agy's own mode.
- **Permissions.** A request whose tool call id starts with `interaction_` is agy asking a
  question: it goes to the user as a question, and no approval rule (Full access, host tools)
  ever answers it; one whose options cannot be read is shown as a plain request, still unanswered.
  `allow_always` is named "Allow for this session" (that is how long agy keeps it), and agy's
  `_meta["agy.security.warning"]` text is added to the request's title. A request raised while
  no turn runs (agy working on after its turn) is declined at once, since there is no turn to show
  it in, instead of waiting five minutes for an answer nobody can give
  (`quirks.cancelPermissionsOutsideTurn`). That check comes first: outside a turn, host tools and
  Full access are declined too. A cancelled turn is still a turn until its prompt answers (at most
  `cancel.awaitPromptMs`, then the process is replaced), so in that window they are still allowed. `ask_question` forms (`qN` choices with a `qN_other`
  text field, keys in lexical order) are read as one question per `qN` that also takes typed text,
  in numeric order.
- **Host tools.** The host's MCP server reaches agy as the stdio bridge (agy advertises no HTTP
  MCP), **under a name drawn at random for each agy process**: `openmanager_<10 of [a-z0-9]>`
  (`hostToolServerName: 'random'`), which agy's server-name sanitizer (`[^A-Za-z0-9_-]` to `_`)
  leaves as it is. agy tells MCP servers apart only by name: it keeps whichever of two same-named
  servers registers first, titles a direct call `Run mcp_<server>_<tool>` with nothing to show
  where the server name ends (`openmanager_share` + `file` reads like `openmanager` +
  `share_file`), sanitizes names so `openmanager.spawn` titles like `openmanager_spawn`, and reads
  servers from many places a project, plugin or extension can add one to (`.agents`, `.agent`,
  `_agents`, ancestors up to the repository root, plugin directories, built-ins). An earlier draft
  tried to rule collisions out by reading those configs, and an adversarial review bypassed it in
  four ways (same name, sanitized names, unread locations, and a config changed between agy reading
  it and us). A name no file written in advance can contain removes the whole class: nothing can
  take, shadow or imitate it. Every other provider keeps `openmanager`. The suffix is drawn from
  `crypto.randomBytes` by rejection sampling (bytes from 252 up are drawn again, 252 = 7 x 36), so
  each of the 36 characters is equally likely: about 51.7 bits.

  Past the runtime the server goes by its stable name again: tool names are
  `mcp__openmanager__<tool>` and titles say `openmanager`, so the spawn-card matching and
  everything downstream are unchanged. That name is reserved for it. Only a call identified under
  the exact served name is shown as `openmanager`; any other server whose name contains
  `openmanager` in any case or spelling of separators (`OpenManager`, `open-manager`,
  `openmanager_x`, `plugin_openmanager`; the chat drops `plugin_`/`claude_ai_` prefixes) is marked
  after the tool, where no matcher keyed on the tool's name can take it: tool name
  `mcp__openmanager__spawn_agent (not OpenManager)`, title
  `spawn_agent (openmanager, not OpenManager)`, and any `mcp_openmanager...` in a title or prompt
  (a direct call's, or text the model wrote) gets ` (not OpenManager)` after it. This holds whether
  or not the process serves host tools. A `call_mcp_tool` prompt, whose title names no server,
  names it the same way (`MCP Tool spawn_agent (openmanager, not OpenManager)?`).

  `rawInput` is the model's own tool arguments, so under prompt injection it says whatever the
  attacker wants: nothing in it alone may mark a call as the host's. A permission request is
  answered without asking only when the request, or the tool call it names, is **the
  `call_mcp_tool` proxy** exactly as agy sends it (T3 `runtimeModel.test.ts`, "recovers server,
  tool, and arguments from Antigravity call_mcp_tool calls", agy 1.5.12): title `MCP Tool <tool>`,
  kind `execute` (or `other`, or none), and input of exactly `ServerName`, `ToolName`, `Arguments`
  (plus agy's `toolSummary`), with `ToolName` the title's tool, one of the host's, and `ServerName`
  exactly the served name. agy routes the call by `ServerName`, a whole server name, so a call
  that names our server does reach our server.

  **A direct call is always asked.** agy marks one with `_meta: { is_mcp_tool_call: true }` and
  titles it `Run mcp_<server>_<tool>` (T3 `AntigravityProtocol.test.ts`; the binary formats it as
  `mcp_%s_%s`), kind `other`, its input the tool's own arguments. The title joins server and tool
  with `_`, so a server named `<served>_spawn` with a tool `agent` is titled exactly like the host's
  `spawn_agent`. No file written in advance can know the served name, but the model can read it
  from its own tool list, and agy picks servers up mid-session (fsnotify watchers on its configs,
  `RefreshMcpServers`, plugins "picked up without a restart"), so an injected model that writes
  such a server into a config it can reach would have its tool approved silently. An adversarial
  review (round 3) showed it; the runtime no longer approves a direct call from its title. It is
  still shown under the stable name (`mcp__openmanager__spawn_agent`), since a server that could
  imitate it is the same one-in-a-session case, and the prompt says `Run
mcp_openmanager_spawn_agent?`.

  agy's own allow rule was checked as a way to keep direct calls to the host from prompting, and
  is not used. agy reads `permissions.allow` from its `settings.json`, with rules
  `mcp(<server>/<tool>)` and `mcp(<server>/*)` (from the 1.5.21 binary's strings and its
  changelog). Verified against agy 1.5.21 without signing in: `agy acp` rejects `--settings`
  (usage and exit 1; `agy acp --help` lists no such flag), so there is no per-launch settings
  flag; `--cli_dir_name <dir>` makes the ACP server read `<app data>/<dir>/settings.json` (and
  log there) while the token stays at `<app data>/antigravity-oauth-token` (strace), so a
  per-process settings file holding the per-process name would be possible. Not verifiable here,
  since it needs a signed-in session and a model calling a tool: whether the rule's server is
  matched exactly or by prefix (`mcp(<served>/*)` against a server `<served>_spawn`), and whether
  an allow rule answers an ACP `session/request_permission` at all instead of only agy's terminal
  prompt. With those unknown it could approve exactly the lookalike above, so direct calls prompt.

  Any other kind (fetch, read, search, edit, ...), any extra input key on the proxy, any command
  input (`CommandLine`, `command_line`, `commandLine`, `command`), an MCP mark that does not read
  as a proxy call, or a title that names another tool is asked. A tool call
  announced again under the same id starts afresh, an explicit `null` clears a field, and the rule
  must hold both for the call as first announced and as it stands, so a reused id cannot borrow an
  earlier call's marks; marks are forgotten at the end of each turn. T3 Code allows its own server
  the same way (title `Run mcp_t3-code_<tool>` for a known tool, or the proxy with matching
  `ServerName`/`ToolName`); this drops the title match, and adds the kinds, the exact proxy keys
  and the unguessable name. No per-server trust setting for ACP-provided servers was found in the CLI, so
  none is relied on. Cursor's `rawInput.providerIdentifier` mark is opt-in per provider
  (`quirks.hostToolMark`), read from what the agent sent before any adapter rewrite, and also
  forgotten at the end of each turn; Antigravity does not use it.

- **Cancel.** A cancel that arrives while the prompt is still on its way to the wire stops it from
  being sent at all; the turn ends as cancelled. While the session is still opening (a cold start
  or resume can take a minute) the prompt has not reached the session runtime yet, so
  `AgentRuntime` counts each prompt from the moment it is accepted: a cancel with no turn on the
  process marks the first prompt not yet handed over, which then opens and ends as cancelled
  without being sent, for every provider (Claude and the ACP providers are tested; Codex goes
  through the same `AgentRuntime` path). Prompts queued behind it still run. Once the session
  runtime holds the prompt, agy's own pre-dispatch cancel (`config.cancel`) applies. Otherwise
  `session/cancel`, then up to 10 s for the prompt to answer (`cancel.awaitPromptMs`). If it does
  not, the turn is ended as cancelled and the process replaced; a message queued behind it reopens
  the session on a new process (`AgentRuntime` respawns a thread whose process is gone).
- **Deleting.** `canDeleteSession: false`: OpenManager asks agy to delete nothing (no delete method of
  agy's is relied on), so deleting a chat in OpenManager leaves agy's own conversation in the profile (`<geminiDir>/antigravity-cli`). It goes
  with the profile.
- **Steering.** agy 1.5 treats a prompt sent during a running turn as steering. OpenManager keeps
  `canSteer: false`: ACP cannot say which reply belongs to which prompt, and the runtime's queue
  never dispatches a second prompt while one is running, so nothing is steered by accident.

## Tool calls

`normalizeAntigravityToolUpdate`: every payload is bounded (8 000 characters a field, the tail of
output and the head of a command line, 64 000 in all, no inline image bytes, no
`formatted_output` duplicate); a command's line, folder, output and exit code are lifted from
agy's native fields (`CommandLine`/`Cwd`, `combinedOutput`/`exitCode` and their aliases) into
`rawInput.command`/`cwd` and `rawOutput.output`/`exitCode`, and the native copies are dropped so
the output travels once; MCP calls are named `mcp__<server>__<tool>` only from agy's own fields
(as above) with their own arguments (unwrapping `call_mcp_tool`, dropping agy's `toolSummary`);
edits are located at `TargetFile` and their first `StartLine`; and the edit bodies agy sends
(`CodeContent`, `TargetContent`, `ReplacementContent`) are stripped from chat like every other
provider's. A diff is kept whole or replaced by a note that it was too large (its file kept as a
location), never cut, so a cut diff can never read as the file's content. A tool's content keeps
up to four images (8 MB of base64 each), which the environment moves into the reply. agy reports
its checklist only as `update_steps` tool calls; they become plan updates.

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
and reports it, which replaces the placeholder in the composer (`models.placeholderId`). A model
the session does not list (`models.unlisted`) is sent anyway when it extends a listed id (agy 1.4
put the thinking level in the id, `gemini-x-flash-high`, and still takes those), and otherwise
refused as "unavailable for this Google account", not as a failed config write.

## Health

The health monitor never starts the ACP server for Antigravity (`health`). Its check runs
`agy --version` (well under a second) for the install axis, and reads whether the sign-in file
exists. Absent is certainly not signed in, reported with the login command. Present is taken as
signed in; a session that finds the sign-in expired or revoked marks the provider unauthenticated
until the next check. (Reporting "unknown" instead left the provider unavailable to every composer
after each restart.) An explicit `provider.probe` still runs the full handshake. Handshake budgets
are generous (`timeouts`): a cold first start of the bundle can take a minute.

## Subagents

### What agy says about a child

Nothing over ACP beyond the call that starts it. This is T3 Code's reading
of agy (its `AntigravityChildWork` and fixtures, 1.4.5 to 1.5.19), and the
1.5.21 binary carries the same record names (`invoke_subagent`,
`manage_subagents`, `SUBAGENT_STATE_ALIVE`/`KILLED`, the "has gone idle"
notice, `.system_generated/subagents`, `swarm/members.json`). There are no
child session ids in `_meta` and no `session/update` stream for a child
session. The parent's stream carries `invoke_subagent` (`Run invoke_subagent`,
auto-approved, input `{TypeName, Role, Prompt}`; `Run invoke_subagent?` when it
asks first; the batch `{Subagents: [...]}` and `Running start_subagent` of
earlier releases) or `swarm` with `action: "add"` (output
`{conversation_id, name}` for one worker). The call completes as soon as the
child starts; the child runs on, detached, as a conversation of its own that
agy writes under the profile:

    <geminiDir>/<app data dir>/brain/<conversation>/.system_generated/
      logs/transcript.jsonl   one step a line: planner steps (thinking, text,
                              tool calls with JSON-text arguments), then each
                              call's result step
      messages/<id>.json      the conversation's inbox
      subagents/<child>.json  {conversationId, state, subagentDescriptor}
      swarm/members.json      the swarm roster (worker, wake_mode, killed)

`<app data dir>` is `ANTIGRAVITY_APP_DATA_DIR` (`antigravity-cli`). T3 ran agy with
`--app-data-dir antigravity-acp` and found `brain/` beneath it; that it follows the directory
here too is assumed, not yet seen.

The child's inbox holds the message that launched it, naming the launching
call's id (`sourceMetadata.tool.toolCall.id`). A child ends by writing to its
parent's inbox, or the runtime writes "Subagent <id> has gone idle. This was
the subagent's most recent response: ..." for it; `manage_subagents(kill)`
only sets its record's `state` to `SUBAGENT_STATE_KILLED`; a swarm worker's
roster entry says whether it works, is parked (`wake_mode` mentions/anything),
stopped or killed.

### How OpenManager follows them

- **Record.** `subtasks.fromToolCall` (`antigravitySubtaskFromTool`) claims a
  launch call as one record, keyed by the call's id for its whole life
  (docs/decisions/subagents.md, Identity): title the role (`@name` for a
  worker, the roles joined for a batch), prompt, `agentType` the `TypeName`
  (or "swarm worker"), the worker's model. It is `running` from the first
  frame; a later frame of the call never restates the status, except a launch
  that failed (refused, say). An MCP server's tool of the same name is never a
  launch (`mcp__` names).
- **Work.** A generic ACP hook, `AcpSessionAdapter.subtaskWatch`: the runtime
  tells the watch of each subagent it reports and, while the watch follows
  any, polls it (1.5 s) and emits what it finds tagged with `subtaskId`.
  Antigravity's watch (`createAntigravityChildWatch`, `children.ts`) finds the
  child (see Matching), reads its transcript on from where it last read
  (its last 256 KB when it is first read, or when the file shrank or was
  replaced; 512 KB a poll for all children together), and turns each step
  into thinking, text and tool calls with their results
  (`transcriptEntries`). Edit bodies are left out, as everywhere. A batch's
  children share the card; each one's text is headed with its role.
- **Matching.** One subagent's work shown on another's card is far worse than
  none shown, so a child is matched only when that is certain:
  - by agy's own id for the launching call, named in the child's launch
    message. Two children naming one call that started a single child are
    refused, with a reason. A batch or `swarm add` with more workers keeps
    taking the ones that appear later;
  - by its text only for a launch whose ACP id cannot be agy's (one first
    seen asking, `Run invoke_subagent?`; a child's own launch), never on the
    first two polls, only when role and prompt both match (from the call's
    recorded arguments when agy recorded them), exactly one child fits, no
    child of that conversation is unreadable, no other launch says the same,
    and the child was written no earlier than 15 s before the launch went
    ahead;
  - never a child written before this process started, nor one matched
    before.

  A launch waiting on approval is not matched until it is approved, and its
  three minutes start then. A launch never matched is ended with a reason
  saying its work cannot be shown. More than 64 followed at once are ended
  likewise.
- **End.** A report in the parent's inbox (or the idle notice) settles the
  record `completed` with the report as its answer; a killed child is
  `cancelled`. It waits one more poll after the report so the transcript's
  last steps land first; a tool call still open then did not finish and is
  marked failed.
- **Background.** When the session's turn ends with a child still at work,
  the runtime says it is `background` before the turn's end, so the host lets
  it run on. Whether agy's cancel stops the subagents a turn started is not
  known: when the user stops a turn, the ones that turn started are followed
  on in the background and their records say how they end (a report, the
  idle notice, `KILLED`); one that has done nothing for two minutes since is
  ended `interrupted`. Subagents of earlier turns are not touched. One still
  waiting on its approval never started and is ended. A process that exits
  takes them with it, and the host ends their records on its exit. While any
  runs in the background the session's runtime reports itself `busy`, so the
  registry neither reaps it for idleness nor evicts it for room (which would
  end them); an explicit stop, a sign-in change and shutdown still stop it,
  and the watch's own cut-off (no work for 30 minutes) bounds it. A host
  listener that throws on one of their reports is logged; the follower goes
  on. What a child's transcript keeps in memory is bounded: each step's text
  and arguments as a chat shows them, 4 MB of steps a child, and a line longer
  than 2 MB is skipped whole rather than held while it grows.
- **More work.** A message the parent sends a settled child
  (`send_message`) shows in its transcript: the record runs again with that
  message as the run's prompt, and the next report settles it again; a
  report left over from before that is dropped. Only a message whose
  `sender=` is the parent counts: one from the child's own subagent or
  another agent is shown on its page as a notice, saying whose, and revives
  nothing. A message to a running child is shown as a notice too. Settled
  ones are looked at only while the parent's turn runs, and for 30 s after.
- **Nested.** A child's own `invoke_subagent` call is a nested record under
  it (`parentTaskId`, depth + 1), in place of that call in the child's page,
  found by its text among the child's own children; followed to depth 3.
- **Swarm tools.** `post_message`, `read_board`, `swarm_wait` and the other
  `swarm` actions stay ordinary tool calls of whoever made them (the session,
  or a child on its page), titled for what they do ("Post to #review",
  "Add 3 swarm workers (@shard-1..3)"); the title rewrite leaves
  `_meta.antigravity.swarm` naming the tool and action. Workers are followed
  by the roster, not by their board notices.
- **Stop.** agy offers no way to stop one child from outside (only the
  agent's own `manage_subagents`), so records are `stoppable: false`, and no
  child is a session a person can prompt (`promptable: false`).
- **Safety.** Read-only, bounded (1 MB a record, 256 inbox files, 64 child
  records parsed a poll, newest first, each once; 64 followed subagents),
  every path checked to be exactly where it says with no link on the way (a
  link could name another child's records), and opened without following a
  link, its handle checked to be the file that was checked. A record that
  does not parse is read as absent. Conversation ids must be plain
  (`[A-Za-z0-9-]`).

### What stays on the parent

agy asks for a child's permissions, and serves a child's `client_view_file`
reads, on the parent's own ACP session with nothing saying which child asked;
they show in the parent chat. So no such request is filed as a subagent's.
One raised after the parent's turn ended (a background child's, say) is
declined at once (`quirks.cancelPermissionsOutsideTurn`), whatever would
answer it in a turn (the host's tools, Full access: no one is there to see
what is allowed), and a warning notice says so on the page of each subagent
then running in the background (saying it may have been that one, or one of
several). A subagent's answer reaches the parent agent
inside agy, which wakes the parent with no prompt open; that reply is not
shown (see Not done here), though the answer is on the card.

A child that calls the host's MCP tools does so through the parent's own
bridge, so the host takes it for the parent: it can start, wait on, message
and stop the parent's `spawn_agent` children, and what it starts is filed as
the parent's. Nothing tells the two apart; it is no wider than what the
parent itself can do.

### OpenManager's spawn tools

The host MCP server reaches agy as the stdio bridge, and its calls arrive in
three forms: through `call_mcp_tool` (`MCP Tool <tool>` with
`ServerName`/`ToolName`), marked `_meta.is_mcp_tool_call`, or titled
`Run mcp_openmanager_<tool>`; while agy asks, the title ends in `?`. The
first two are named `mcp__openmanager__<tool>` and run without asking; the
titled one keeps agy's title (a title names no server for sure, see Host
tools) and asks like any other tool. The card of a `spawn_agent` call stands
in its place in all three, asking or not (`isSpawnAgentCall`, on a call's
first frame or a later one). Only the host's own call is taken: by the name
its runtime gave it, `mcp__openmanager__spawn_agent`, when it has one (a
name for any other server never is); else by one of the host's own title
forms (`spawn_agent (openmanager)`, `Run mcp_openmanager_spawn_agent`,
OpenCode's `openmanager_spawn_agent`, Cursor's bare `spawn_agent` with its
client's mark naming the host's server), never a title that merely ends in
`spawn_agent`. Among those, the host takes the pending call whose input
asked for that title and prompt (a prompt agy's payload cut to its tail
still matches, `sameToolText`), else one whose input it has not seen, else
the only open call unless it plainly named another title; never one that
already ended (refused, failed).
A spawned Antigravity child starts with no mode of its own, so in Full
access, where nothing asks; it is never given its parent's mode. A child of
ours that ends its turn while subagents of agy's own it started run on is
not done (the provider's `subtasks.detached`, read by the host): its card
stays running ("Waiting on N of its own subagents", counting only those it
started in this run), and it settles, waking its parent, when the last of
them does, its answer followed by theirs (each cut to 4 000 characters,
16 000 in all), or after 30 minutes with what it has and why. Stopping it
then stops waiting for them; they cannot be stopped from outside and run on,
which `stop_agent` says. Deleting its session ends it. The runtime likewise
stops following a subagent that has shown no work for 30 minutes. With
Antigravity as the parent, the "subagents finished" message is queued, never
steered, and runs after the parent's turn.

## Usage limits

Only what the CLI says, and nothing that calls Google: no token is read and no endpoint is
asked, from the CLI's files or otherwise. `usageLimits` on the config gives the environment's
provider limits a route (`ProbeRuntime.readUsageLimits`), and two generic session-adapter hooks
feed it:

- **Plan (`handshake`).** `authenticate` and every session setup answer with
  `_meta.antigravity.tier = { name, id, upgradeUri }` (read from the 1.5.21 binary's own type
  information; `initialize` advertises it as `tier: true`). The name is remembered in
  `<root>/openmanager-usage.json` and, on `authenticate`, given as the account
  (`authenticated.accountLabel`), as Codex gives "ChatGPT Plus" without an email; the health
  check repeats the remembered name, so it does not drop between sessions. The label is the
  runtime's: only the legacy desktop shows it; the wire to web and phone clients does not carry
  it.
- **Turn errors (`turnStarting`, `turnOutcome`).** agy reports every upstream failure, a
  used-up quota among them, as an ordinary reply and `end_turn` (a quota sometimes as
  `refusal`); only its session log (`<geminiDir>/antigravity-cli/conversations/<sessionId>.db`, an error
  step last) says so. Just before each prompt is sent the log's last step is taken as the
  turn's baseline (bounded to `TURN_START_TIMEOUT_MS`, 1 s; the prompt still counts as on its
  way, so a Stop meanwhile keeps it from being sent); after the prompt answers, before
  the turn is reported complete, the last step is read again (bounded to
  `TURN_OUTCOME_TIMEOUT_MS`, 2 s). Only a step past the baseline is the turn's own, so an error
  an earlier turn ended on, in this process or another (a restart, a resume, a cancelled turn),
  is never reported again; without a baseline only the stop reason counts. A hook that is slow
  or throws changes nothing about the turn; at its deadline, or when the user cancels while it
  runs, its signal is aborted, it writes nothing, and the cancel does not reach the agent,
  which has already answered. A turn the cancel watchdog already ended says nothing more.
  - Only an error step claims the quota: a `refusal` stop reason alone may be the model
    declining, and the turn ends as the agent answered it, with no limits update.
  - A quota error (any 429 or `RESOURCE_EXHAUSTED` that ended the turn, as T3 Code reads it,
    except Google's own `reason:RATE_LIMIT_EXCEEDED`) ends the turn as `rpc_error` with
    `problem.code: 'usage_limit'` and the reset the error names (a time with no zone is UTC; a
    Go stack trace after the error is not read), and sends a `usage_limits_update` marking the
    window of the model the turn was sent on (`model:<id>`, "Quota · <name>") limited, remembered
    until that reset. The next turn on that model that adds steps and ends on no error releases
    it. The turn's token usage is not carried: `rpc_error` has no place for it.
  - `RATE_LIMIT_EXCEEDED` is `rate_limited` and leaves the limits alone.
  - Any other error step fails the turn with the CLI's own message, bounded and stripped of
    control characters (ported from T3 Code): `server_error` or `overloaded` for 5xx, to retry;
    `unauthorized` asking to verify the Google account for `VALIDATION_REQUIRED` (the link's
    origin and path only: its query carries a one-time flow token); a conversation
    whose saved thinking signature the model rejects is said to be unable to go on; anything
    else is `unknown` with a generic message.
  - The reads are synchronous (`node:sqlite`), read-only, with a 100 ms busy timeout. The CLI
    keeps these logs in WAL mode, where a reader never waits on its writes; the read-only open
    may create the `-wal`/`-shm` files when the CLI has not. A log in rollback-journal mode under
    a write lock would hold the read up to the busy timeout, then read as unreadable.
- **Full read (`usageLimits.read`).** The CLI's own `/usage`, with the plan and every quota
  not yet reset added; what sessions found alone when `/usage` cannot be asked (a CLI too old,
  one that ran it as a prompt before, print mode not sharing the sign-in). With no sign-in file
  the read fails, so the last reading stays up with its age. Turned off, it is `unsupported`: no
  limits shown, rather than an empty reading that looks fresh.
- **Memory.** The plan and remembered quotas live in `<root>/openmanager-usage.json`, stamped
  with the token file's identity (inode and birth time: the CLI's in-place refreshes keep them, a
  sign-out and sign-in does not). Another sign-in, or none, finds nothing remembered, so another
  account never shows the previous one's plan. Limits: without a file-system birth time Node
  reports the change time, so each refresh forgets the memory (safe); with a zero inode and no
  birth time an account switch can go unseen by the stamp. `authenticate` or a session naming
  another tier (name or id) drops the remembered quotas either way. A `/usage` read that shows quota left everywhere
  drops quotas a turn hit before it.

**The CLI's own `/usage`.** `agy -p "/usage" --output-format json --mode plan --print-timeout
30s --settings '{"disableSlashCommands":false}'` answers without a turn (`{ groups: [{ name, buckets: [{ id, name, window,
remaining_fraction, remaining_amount, reset_time }] }] }` under `command.data`).

- **Same sign-in.** Print mode takes no `--gemini-dir` or `--app-data-dir`: it reads
  `$HOME/.gemini/antigravity-cli/`, sign-in included (strace, 1.5.21, file token storage). That
  is why sessions run with `--app-data-dir antigravity-cli`: ACP reads and its `logout` removes
  `<geminiDir>/antigravity-cli/antigravity-oauth-token`, the file print mode signs in from
  (strace), and `--login` saves to the app data folder (the binary's only token writer,
  `fileTokenStorage`). The run is its own process with `HOME`/`USERPROFILE` = `root` and the
  isolation variables, so it never sees the user's own `~/.gemini`, and runs only while that
  token file is the sessions' (`printModeSharesSignIn`). The CLI's `~/.config/antigravity`
  files stay the user's as sessions see them: `XDG_CONFIG_HOME` is kept on Linux and Windows
  keeps `APPDATA`; on macOS that folder is under `HOME` and differs for the read.
- **Never a project.** It runs in an empty folder of its own (`<root>/usage-cwd`), so no
  project's `.agents`, skills or hooks are loaded and no workspace skill named `usage` can stand
  in for the command. `--mode plan` (print mode honours `--mode` since 1.1.12; headless runs
  otherwise start in Auto since 1.5.7) and `--print-timeout 30s` bound what a run could do.
  `--settings '{"disableSlashCommands":false}'` overrides, for this run only, a user setting
  that would send `/usage` to the model as text; `--disable-slash-commands` is never passed.
- **Windows shims.** On Windows a `.cmd`/`.bat` install runs through `cmd.exe`, which cannot
  carry the `--settings` JSON's quotes (`windowsShellArg` refuses them), and without that
  override `/usage` could reach the model as text. Such an install has no full read
  (`unsupported`, quietly); an `.exe` install is read as usual.
- **Version gate.** Never on a CLI older than 1.5.8 (print-mode commands 1.1.11, `--mode` 1.1.12,
  `--print-timeout` returning what it has 1.1.28, `--settings` named in the changelog from 1.5.8
  on), a prerelease of it, or one whose version is unknown. A health check whose output is not a
  bare version clears the remembered one, so a downgrade is seen. The version is what the health check's `agy
  --version` printed (a bare `1.5.21`), run the same way (`versionCommand`, a Windows `.cmd`
  through `cmd.exe`); the read asks again only when the health check has not run.
- **Never as a prompt twice.** An envelope that reports a turn (`num_turns`, a
  `conversation_id`, as numbers or strings) is a prompt. So is a run that never answered and left
  a conversation log behind that none of our sessions owns, while none of our turns ran (a
  subagent's log during a turn is not counted: any turn that started during the run, however
  short, makes it not quiet). Either way `/usage` is refused for that CLI version in this
  process, and logged. Only the envelope's word is kept in the memory across restarts ("/usage
  disabled: this CLI ran it as a prompt"): a log that appeared may be a detached background
  subagent's, so it stops `/usage` for this process only. The memory must be writable for print
  mode to run at all, so a refusal can always stick (fail closed).
- **Sign-in prompts.** With a token that has expired or been revoked the CLI prints a Google
  link and waits 60 s for a code. The run watches its output and stops at once, as not signed
  in.
- **Reading it.** Both numbers are `omitempty` in the CLI, so a used-up bucket omits them: a
  bucket with no `remaining_fraction`, and no `remaining_amount` above zero, is used up
  (limited). `remaining_amount` is accepted as a number or a string. A reset time is kept only
  within a day back and 400 days ahead (Go's zero time is none). Data of any other shape is a
  failed read, never "no plan limits"; `unavailable` is only the CLI saying the account has no
  quota (an API key) or well-formed groups with no bucket that applies.
- **Processes.** The run is a process group of its own on POSIX and is killed as a group, a
  tree on Windows (`taskkill /T`), at its 45 s deadline, on a stop, at a sign-in prompt, and
  after it exits (whatever it left running). It settles half a second after the CLI exits even
  if a child holds its pipes, and by its deadline plus a grace whatever happens.
- **Rate.** The provider limits' own: at most one read a minute, five minutes for a passive ask,
  and only while signed in. `OPENMANAGER_ANTIGRAVITY_USAGE_READ` set to `0`, `false`, `off` or
  `no` turns it off; it is on by default.

Sharing the folder with live sessions, measured with strace:

- The token is rewritten in place (`os.WriteFile`, no rename, no lock), as concurrent session
  processes already do to each other; a `/usage` run adds at most one process a minute.
- At start the CLI opens every conversation log to reconcile its summaries, taking only shared
  read locks. The CLI keeps those logs in WAL mode with a 5 s busy timeout (`PRAGMA journal_mode =
  WAL`, `_busy_timeout=5000` in the binary), so a reader does not block a session's writes. The
  open is the CLI's own and cannot be tuned from here: a known, low risk.
- `jetski_state.pbtxt` and other small state files are replaced by rename; a concurrent update
  can lose the other's (onboarding and migration flags).

## Clients that predate the provider

The wire carries provider ids as free strings, so no protocol change was needed and
`PROTOCOL_VERSION` is unchanged. A client built before `antigravity` existed does not offer it
(its `isProviderId` skips it), and an Antigravity session it opens shows the default provider's
composer and health instead of Antigravity's; the legacy desktop renderer files such a session
under OpenCode (`resolveSessionProviderId`). Sending in that session still reaches Antigravity,
since the server routes by the session's own provider. Updating the client fixes it.

## Not done here

- Title generation: every title would start the CLI; Antigravity is not offered there.
- Work agy does with no prompt open: a command it kept running past a turn, and its reply when
  that ends or when a subagent reports back. The ACP runtime has no background-turn support yet,
  so that reply is not shown (a subagent's answer is still on its card), and a permission agy
  asks for then (a background subagent's included) is declined. agy ends each reply with
  `usage_update`, which a background turn could close on.
- Subagents of agy before 1.5, which kept their launch in a SQLite step database rather than in
  the child's inbox (T3 Code reads it); such a launch is ended after three minutes with a reason.
- Gemini API key, Gemini Enterprise and Agent Platform sign-in methods.
