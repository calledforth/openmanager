# Codex through `codex app-server`

Status: Accepted, 2026-11-20. Runtime recorded from [CAL-244](https://linear.app/calledforth/issue/CAL-244/decide-how-openmanager-runs-codex); product, in its own section at the end, from [CAL-245](https://linear.app/calledforth/issue/CAL-245/decide-how-codexs-controls-and-features-appear-in-openmanager).

Openmanager runs Codex through `codex app-server`, the protocol Codex's IDE extension and T3 Code use: JSON-RPC as newline-delimited JSON over stdio, with no `jsonrpc` member. This page records how. Every claim marked _probed_ was checked live against codex-cli 0.170.0 on Linux (WSL2) on 2026-11-20; the earlier research covered 0.158 and 0.160.

## Runtime

### One app-server per session, under a Codex budget

Each openmanager session gets its own `codex app-server` process, held by its `SessionRuntime` exactly as a Claude or ACP session is. The session's subagents are child threads on that same connection and stay inside the runtime that owns the parent ([CAL-257](https://linear.app/calledforth/issue/CAL-257/keep-codex-subagent-threads-out-of-the-parent-and-stop-them-with-it)).

Why per session, when threads multiplex:

- It is the shape `SessionRuntimeRegistry` already manages: one runtime, one process, one liveness, one termination ladder. A shared process would make every Codex runtime a view over a connection someone else owns.
- A crash, a hang or a wedged MCP server takes down one session, not all of them.
- T3 Code made the same choice.

What it costs (_probed_, process tree only, one sample, RSS):

| State | RSS |
| -- | -- |
| `app-server` idle, after `initialize` | ~100 MB |
| + first thread | ~200 MB |
| + another thread, same process, Apps connector off | ~200 MB |
| + another thread, same process, default config | ~222 MB |

So the expensive part is a process's _first_ thread (one-time warm-up), not each thread: 20 sessions are ~4 GB as 20 processes against ~0.6 GB as 20 threads in one. The research's "each thread adds about 100 MB" was measuring first threads. These numbers have no user MCP servers in them. A stdio MCP server is a child process of the thread that starts it, so its cost comes on top, per thread, whatever the process model.

The memory is bounded by a budget rather than by sharing:

- **Cap.** A soft cap of **8 live Codex runtimes**, separate from the registry-wide `MAX_SESSION_RUNTIMES`. That is ~1.6 GB before MCP servers, the "~2 GB ceiling is 8" line in `session/constants.ts`. Built as `MAX_CODEX_SESSION_RUNTIMES`, a per-provider limit in `SessionRuntimeRegistryImpl` next to the global one, which evicts only among that provider's runtimes.
- **At the cap.** The same rules as the global cap: evict the least recently used Codex runtime that has no turn in flight, is not starting and is not `busy` (background terminals, running children). If every one is busy, go over the cap and log it, since nothing can be stopped safely. An evicted session resumes on its next prompt (`thread/resume`), so eviction loses no history.
- **Idle.** The existing 30-minute reaper, unchanged.
- **Children count.** A runtime with a running child thread is `busy`, so its children are counted through their parent.

Kept open: the client is written against a connection, not a process, so a shared pool can replace it later if the cap proves too tight. The decision would be revisited with real numbers from users with MCP servers configured.

Rejected: `codex app-server daemon`. It is a managed, long-lived app-server for SSH and remote control that the user's own Codex also drives, and its `update` "may interrupt running work". Our sessions would live on a lifecycle we do not own.

### One service process for work outside sessions

Account state, login, usage limits, the model catalog, sandbox setup, MCP status, thread listing, skills and file search are all needed when no session exists, and device-code login must stay alive until `account/login/completed`. A throwaway probe per question cannot hold a login open.

So `AgentRuntime` owns **one Codex service process per environment**: started lazily on first need, reaped after idle, never holding a thread. It also answers the boot probe ([CAL-250](https://linear.app/calledforth/issue/CAL-250/discover-codexs-account-policies-and-models-at-boot)), so discovery does not spawn a second process. It does not count toward the session cap. Built in [CAL-249](https://linear.app/calledforth/issue/CAL-249/run-a-codex-service-process-for-work-outside-sessions).

As built (`CodexService`, reached through `AgentRuntime.codexService(providerId)`):

- It runs in the user's home directory: it serves the environment, and a question about a project names its directory (`permissionProfile/list` takes `cwd`).
- It is reaped after **2 minutes** with nothing in flight, shorter than the 5-minute health interval, so an unused environment holds no standing ~100 MB and each health refresh pays a ~0.3s start instead.
- A crash fails what was waiting on it; the next request starts a fresh process. Each request has a 10s budget, below the health probe's 30s, so the request (not the probe) is what times out on a hung process. A request that times out, or that its caller abandons after waiting 5s, is taken as a hung process, which is replaced the same way. The boot probe's optional reads (profiles, policy, flags) have a 5s budget and never replace the process, since other reads may be mid-answer on it. Shutdown waits for every process it is stopping, including one being reaped or replaced.
- `account/updated` that says Codex is signed in again (or as someone else) makes the service read the account again, so health shows who; a sign-out drops the account's limits.
- `account/updated` and `account/rateLimits/updated` carry no `threadId`. They are merged into one provider-level state (rate-limit updates are sparse: a `null` keeps the last value). A sign-out announced this way reaches provider health at once. A session's connection gets them too, and hands them to the same state without asking the service process anything, so no process is started or kept alive for them. Only the main `codex` bucket is the provider's limits: other buckets are kept by id and never shown, since taken as the main one they overwrite it (T3 Code hit this).
- Usage limits ([CAL-266](https://linear.app/calledforth/issue/CAL-266/feed-codex-usage-limits-into-provider-limits)) are read on request: `account/read`, then `account/rateLimits/read`, on the service process, which idles away afterwards as after any question. Only a ChatGPT login has plan limits; an API key, cloud credentials or a signed-out Codex read as having none, without asking, so the last login's numbers do not stay up. Another account (a new kind of login, plan or email) drops the limits the service knew, and the server reads again when health sees the account change. Windows are named by `windowDurationMins` (300 is `five_hour`, 10,080 is `seven_day`, as Claude's; a second window of the same length gets a `:secondary` id), with reset times (epoch seconds, _probed_), the plan and the credits. A used-up window is `limited` only when no credits pay for more turns (a live update then says `ok`, so an earlier `limited` clears). A Codex confirmed missing shows no limits. A Codex that needs no sign-in is named "No sign-in" in health, so signing in later reads as another account. Between reads, a session's update is merged into the last full read and its windows go to provider limits as `usage_limits_update`, with the exact percent. Spending a reset credit (`account/rateLimitResetCredit/consume`) is not offered yet.
- The runtime census reports it as `serviceProcesses`, beside the sessions and never among them.
- The boot probe reads `account/read`, then (signed in, or no sign-in needed) paginated `model/list`, `permissionProfile/list`, `configRequirements/read` and `experimentalFeature/list` (only `fast_mode` and `guardian_approval` are kept). `collaborationMode/list` is not read: there is no plan mode. Only the first two can fail the probe. While the service process is running, the probe costs no spawn, so the health monitor runs it beside its one-slot probe queue rather than behind other providers' CLIs. When it is not running (it is reaped between health ticks), the probe would start one, so it takes its turn in the queue like any other CLI. A probe announces `process_spawned` only when it started the process.

### Executable

Resolved in this order, by one helper shared with title generation (`apps/server/src/session-titles/generator.ts`), so `CODEX_BIN` means the same binary everywhere, as `acpCommandBin` does for ACP providers:

1. `CODEX_BIN`, already read by title generation.
2. `codex` on `PATH`. On Windows, an npm `.cmd` shim is resolved to the native `codex.exe` it wraps, so a session does not cost a `cmd` + `node` pair.
3. The standalone CLI the desktop app installs and keeps updated: `~/.codex/packages/standalone/current/bin/codex` (on Windows, reached through `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`). It follows desktop updates and was 0.144.6 on one machine in October, so its version is always read at runtime.

**Versions.** Read from `initialize.userAgent` (`OpenManager/0.170.0 (…)`, _probed_), so no extra `--version` spawn. **Minimum 0.160**, the last version the research covered end to end. **Recommended 0.170**, the version the vendored types are generated from. Below the minimum the provider reports unhealthy with "Update Codex to 0.160 or later", and no session starts. Between the two it runs, with a notice.

**Who may set the path.** Only the environment's trusted configuration (its env or config file). A path arriving over the wire would be remote code execution.

### Protocol types

Generated with `codex app-server generate-ts --experimental` into a vendored package, pinned to one CLI version (0.170.0: 187 client methods, 88 notifications, 11 server requests, _probed_), with a script that regenerates them and records the version. Hand-written types and T3's schema patches are not used.

Decoding is tolerant, because the surface moves weekly (four types changed between 0.158 and 0.160):

- An unknown notification, item type or server request is logged at debug, counted and ignored. It never fails the connection.
- An unknown server request is answered with `-32601` at once, never left pending.
- Enums that grow (`PlanType`, `ReasoningEffort`, item types, statuses) stay open strings at the decode boundary. Only the values we act on are matched.

### Experimental API

Opted in: `initialize` sends `experimentalApi: true`. Ordered approval choices (`availableDecisions`) and the `auto_review` reviewer depend on it, and so would plan mode (`collaborationMode`) and `turn/settings/update`, which are not used. `thread/backgroundTerminals/list` and `/terminate` need it too (_probed_: without it, `-32600 … requires experimentalApi capability`). Every experimental use has a fallback that keeps the session working when the field is missing or rejected: approval choices then come from the stable decision set, and a Codex that refuses the terminal list shows no background tasks.

### MCP extensions

`openai/form` is declared in `initialize` `capabilities.extensions` in the same change that answers `mcpServer/elicitation/request` ([CAL-259](https://linear.app/calledforth/issue/CAL-259/answer-codex-questions-and-elicitation-requests)), and never before it: declaring it without a handler invites forms nobody can answer. The legacy `mcpServerOpenaiFormElicitation` flag is not used. `requestAttestation` is `false`, and `attestation/generate` is declined.

### The user's Codex home

Openmanager shares `~/.codex` with the user's CLI and desktop app: one login, one config, the same skills and rules. `initialize` sends `clientInfo.name: "OpenManager"`, which becomes each thread's originator (_probed_: `userAgent` starts `OpenManager/0.170.0`). Our threads therefore appear in the user's Codex history, which is accepted.

What applies to our threads, by default:

| Setting | Default | Why |
| -- | -- | -- |
| MCP servers | Inherited | The user's tools should work the same in openmanager as in the CLI |
| Skills and rules | Inherited | Same |
| Hooks | Inherited | Same |
| Memories | Inherited | Same |
| Apps connector (`codex_apps`) | Inherited | Same. Costs ~20 MB per thread (_probed_) |
| `notify` program | **Off** | Openmanager sends its own notifications. The user's program would fire for every turn we run, doubling them |
| `update_plan` tool | **Forced on** | Off unless a client turns it on (_probed_: with the default config the model has no `update_plan` and no `turn/plan/updated` arrives). It is what keeps the todo checklist. The per-thread value overrides the user's own `tools.update_plan.enabled`, so a user who turned it off gets it back in openmanager's threads |
| OpenManager's own tools (`spawn_agent`, `link_pull_request`, ...) | **Added** | `HostDeps.agentTools`, the host MCP server every session gets. One Streamable HTTP server under the host's name, with this runtime's grant as its headers, so the host knows which thread calls. Pre-approved (`default_tools_approval_mode = "approve"`): Codex otherwise asks before any MCP tool not annotated read-only, and every ask is declined until approvals have a UI (CAL-258). Revoked when the process exits |

These are set per thread, by `config: { notify: [], "tools.update_plan.enabled": true, "mcp_servers.<name>": { url, http_headers, default_tools_approval_mode } }` on `thread/start` and `thread/resume` (and again when a thread is reopened), never by editing the user's `config.toml`. The `mcp_servers` entry is the `[mcp_servers.<name>]` table of `config.toml` (`RawMcpServerConfig` in codex-rs, which has `url`, `http_headers` and `default_tools_approval_mode` from 0.160 on); it is sent only when the host serves its tools out of process. Not probed against a live Codex. `tools.update_plan.enabled` is not in the generated types (`config` is an untyped map). _Probed_: 0.160 and 0.170 both know the key, and both start the thread with a key they do not know, so an older or newer CLI that dropped it would lose the checklist, not the thread. _Probed_: with `notify` set globally, a thread without the override ran its program once per turn, and a thread with `notify: []` ran it zero times. Per-thread `config` also starts extra MCP servers (_probed_), so the mechanism is sound for any later default.

### Spellings

The same setting is spelled differently in different places (_probed_ against the generated types):

| Where | Type | Values |
| -- | -- | -- |
| `thread/start.sandbox`, `thread/resume.sandbox` | `SandboxMode` | `read-only`, `workspace-write`, `danger-full-access` |
| `turn/start.sandboxPolicy`, `thread/settings/update.sandboxPolicy` | `SandboxPolicy` | tagged objects `readOnly {networkAccess}`, `workspaceWrite {writableRoots, networkAccess, excludeTmpdirEnvVar, excludeSlashTmp}`, `dangerFullAccess`, `externalSandbox {networkAccess}` |
| `approvalPolicy` everywhere | `AskForApproval` | `untrusted`, `on-request`, `never`, or `{granular: {…}}` |
| `approvalsReviewer` | `ApprovalsReviewer` | `user`, `auto_review`, `guardian_subagent` |
| `summary` | `ReasoningSummary` | `auto`, `concise`, `detailed`, `none` |

Named permission profiles (`permissions`) are new since 0.160 and cannot be combined with `sandbox`/`sandboxPolicy`. Openmanager does not use them: the access presets ([CAL-245](https://linear.app/calledforth/issue/CAL-245/decide-how-codexs-controls-and-features-appear-in-openmanager)) map to explicit sandbox and approval values.

### Settings flow

- **Every `turn/start`** sends the session's model, effort, `summary: "detailed"`, approval policy, sandbox policy and `approvalsReviewer`, all of them, every time. Turn overrides are sticky (_probed_: each `turn/start` with overrides emits `thread/settings/updated`), so a value left out is whatever the last turn set, not the default. T3 shipped a bug from a sticky reviewer. Sending the full set makes "what this turn ran with" a property of the turn, as `SessionRuntime.prompt` requires. Without `summary: "detailed"`, reasoning items arrive empty.
- **Between turns**, a change from the composer goes through `thread/settings/update`, and the state shown is read back from `thread/settings/updated` (_probed_), never assumed from what was sent. Built in [CAL-260](https://linear.app/calledforth/issue/CAL-260/codex-models-reasoning-speed-and-access-in-the-composer). What 0.170 does (_probed_): it answers the update first and reads the settings back after; an update that changes nothing reads nothing back, so the runtime only sends fields that differ from the last read-back; it accepts an effort the model does not offer (`"bogus"` read back as is), so the runtime checks every value against the catalog first; a `null` service tier reads back as `"default"` (standard speed). A read-back that differs from what was asked refuses the change with what Codex kept, so the session's selection is not updated. One that never comes is logged; the next `turn/start` sends the value again. Changes run one at a time, and each waits for its own read-back, not an earlier one's; one that does not match is taken as Codex's answer after a 250 ms grace, so a refusal does not hold later changes for the whole control budget. A prompt holds changes from when it starts preparing until its turn is open; a stop meanwhile starts no turn. A change made after that is queued: it goes with this turn's `turn/start` if made before that is sent (during the handover), else with the next turn. After `turn/start` answers, only the queued changes it carried leave the queue, so a read-back of the turn never undoes one made while it was out. A change Codex refuses, or whose request fails, leaves the selection as it was, so it never reaches a later turn. A Codex without the method (`-32601`) gets the change with the next `turn/start`, and so does a thread that is to be opened again. A turn names a service tier only when one other than standard is in play, counting a tier it sent that Codex never read back (standard is `null`, which Codex reads back as `default`), so a turn at standard speed sends what it always did; 0.160 takes all of it (_probed_). A value the host's desired config carries that is older than a change made in the composer since (a prompt sent while the change was out) does not undo it.
- **During a turn**, the model and effort are not changed. A change made while a turn runs is queued for the next `turn/start`, which carries every setting; the composer shows it as what the next turn runs with, and a read-back from the running turn does not undo it. `turn/settings/update` is experimental and is left unused for now.
- **Web search** (`disabled`, `cached`, `indexed`, `live`) is not a turn setting: it is the thread's `config.web_search`, given on `thread/start` and `thread/resume` beside `notify: []`, so it sticks per thread (per openmanager session). A resume of a thread that is still loaded keeps its old config (_probed_), so a change reopens the thread: `thread/unsubscribe` (Codex unloads a thread nobody is subscribed to) then `thread/resume` with the new `config`, at once when nothing runs, else before the next turn. A thread that has not run a turn has nothing on disk to resume (`no rollout found`, _probed_) and is started again; the new id is announced with `session_created`, which the host stamps. One that had turns and is gone takes the resume fallback's handover, and a handover still owed from an earlier fresh start is kept. A reopen that fails after letting the thread go marks it closed, so the next turn opens it again. The reopen is the one `reopenThread` (one at a time); a prompt, a settings change and an archive wait for it. Not chosen, the user's own `config.toml` applies (read with `config/read`, shown as `cached` when it says nothing).
- **Rerouted model.** `model/rerouted` (Codex moved a turn to another model, e.g. for `highRiskCyberActivity`) is a model switch notice in the turn (see Notices). The composer also says it beside the model picker ("Ran on …", with the reason on hover) while that turn is the session's newest; the selection stays as chosen, and the next turn starts on it again.

### History

Openmanager's SQLite stays the transcript of record, as for every provider. For each Codex session we persist the native thread id (as `sessions.provider_session_id`), and the turn and item ids carried on the events we store, which revert, fork, dedupe and reconciliation need. Turn ids repeat across forks (`thread/fork` reuses the source's ids), so a turn id is always scoped by its thread id. New threads use `historyMode: "paginated"`, and history is read with `thread/turns/list` / `thread/items/list` instead of full-history `thread/read`, which the protocol now marks deprecated for paginated threads.

### Resume fallback

- **Missing thread.** `thread/resume` answers `-32600` with `no rollout found for thread id …` (_probed_). The runtime starts a fresh thread, and the server durably re-stamps `provider_session_id` before the first prompt runs: from the start result when the session is opened, from `session_created` when the thread is replaced mid-life. The server also points its in-memory record at the new id, so a later respawn resumes the replacement instead of missing the old thread again and losing a second history. Built in [CAL-254](https://linear.app/calledforth/issue/CAL-254/keep-codex-sessions-consistent-across-restarts-outside-changes-and-errors).
- **Handing the context over.** At the next turn, before `turn/start`, the runtime reads the conversation openmanager stored (`HostDeps.sessionHistory`: the thread's newest 200 messages, attachments named) and gives it to the fresh thread with `thread/inject_items`, as Responses API `message` items (user `input_text`, assistant `output_text`). The prompt about to run is left out by its message id. Each message is cut at 8,000 characters, and the newest are kept within 60,000. The turn then shows a note: the conversation continues in a new Codex thread, with the earlier messages passed on, or without them when Codex refused the items or the host keeps no history. When the stored conversation holds nothing before this prompt, nothing was lost and no note is shown. The fresh thread's token counts start from zero. Tool calls and reasoning are not handed over. Not probed against a live Codex.
- **Archived thread.** Unarchived, then resumed again once.
- **Malformed id.** Also `-32600` (`invalid session id: …`, _probed_), and treated as missing.
- Matching is on the message text as well as the code, because `-32600` is the generic invalid-request code. The matcher lives in one place with a test per known message.

### Subagents

A subagent is a child thread on its parent's connection ([CAL-257](https://linear.app/calledforth/issue/CAL-257/keep-codex-subagent-threads-out-of-the-parent-and-stop-them-with-it)), tracked by `CodexSubagents` (`session/codex/codex-subagents.ts`). What 0.170 does (_probed_, recorded in the `subagent` and `interrupt-with-child` fixtures): the child's whole stream (status, turns, items, deltas, usage, MCP startup) arrives on the parent's connection under the child's `threadId`; the child gets **no** `thread/started` and is known only from the parent's `subAgentActivity` item; interrupting the parent's turn does **not** stop a running child; ephemeral threads cannot spawn subagents.

- **Dispatch.** Every notification goes to exactly one place. One that names a thread goes to that thread: ours, a known child, or nobody. Without a thread id, only an allowlist (account, skills, apps, MCP, Windows, config warnings, standalone `command/exec`) is global; any other is dropped. A thread-scoped notification never falls through to the parent.
- **Registration.** A child is registered from `subAgentActivity` (`started`), from an older Codex's `collabAgentToolCall` `spawnAgent`, and from a `thread/started` naming a known parent. An activity or collab call that reaches a child we have not seen (one spawned before a restart) makes it known without a card or a place in `busy`, since Codex may have no such agent: it gets both once it runs a turn or a collab call reports it running, and a `notFound` state forgets it. A child's `turn/started` that arrives before it is registered is buffered, and a turn that started and ended before then is remembered, so the child registers settled (at most 32 threads each). A child's own subagents are children one level down. A closed child (`closeAgent`, `thread/closed`, a `shutdown` state) has its running card cancelled and is forgotten.
- **What the parent shows.** Until child pages exist ([CAL-279](https://linear.app/calledforth/issue/CAL-279)), each child is a subagent card (`subtask_update`, `taskId` = the child's thread id, anchored on the item that started it): running while its turn runs, then completed, interrupted or failed with its last answer, token total and tool-call count. The parent's other collab calls (`wait`, send, resume, close, interrupt, list) are tool rows, so its waiting shows. A child running on after the parent's turn ended (completed or failed), or one that starts while the parent has no turn, is reported `background`. Nothing of the child's own stream reaches the parent's turn, messages or usage.
- **Stop.** Cancel interrupts the parent's turn and every child turn, and resolves once the parent's turn has ended and those interrupts are sent: the host holds the session busy until then. Detached from it, the stop keeps looking (for children that start a turn late, and while the parent's turn is still ending) until none runs, bounded at 10 s; a new prompt or the process exiting ends the look. A card's stop (`stopSubtask`) interrupts that child and its own children the same way. A parent turn that does not end within the interrupt grace is closed by the runtime, and its process is then replaced (`stop({ reason: 'restart' })`), since Codex may still be running that turn; the session resumes on its next prompt, and children die with the process. A `turn/start` that times out replaces the process the same way, since Codex may be running a turn it never names to us; one Codex refuses started nothing and leaves the process be. If a `turn/start` answer names a turn the runtime already closed, that turn is blocked and interrupted, so its late events never reach a later turn. A finished turn's subagent items still reach `CodexSubagents`, so a child it spawned gets its card and keeps the runtime `busy`.
- **Busy.** A runtime with a running child is `busy`, so the idle reaper and LRU eviction leave it alone.
- **Never a session.** A child's id never becomes a session id, and `thread/resume` of a subagent's thread unsubscribes from it (`thread/unsubscribe`) and is treated as a missing thread. Listing (not used yet) must keep `thread/list`'s default interactive `sourceKinds`, which exclude subagent threads.

### Tool calls

Each tool item of the session's own turn is a tool call (`CodexTools`, `session/codex/codex-tools.ts`), keyed on Codex's item id, in the shape every provider's tool rows take (docs/sync-foundations.md §6.7). Shapes were checked against 0.170 in the `tool-items` and `terminal-interaction` fixtures.

- **Names.** A built-in tool keeps Codex's item type as its name (`commandExecution`, `fileChange`, `webSearch`, `imageView`, `imageGeneration`, `sleep`); an MCP tool is `mcp__<server>__<tool>`, the name the model calls it by; a dynamic tool is `<namespace>.<tool>`. The shared presenter reads the rest from the input.
- **`commandExecution`.** Input: the command without Codex's `/bin/bash -lc '…'` wrapper, `cwd`, `source`, `commandActions`, and at the end `exitCode` and anything written to it with `write_stdin` (`stdin`, from `item/commandExecution/terminalInteraction`, which names the command it went to). Output streams from `item/commandExecution/outputDelta`; `aggregatedOutput` is what it settles with. A command whose actions are all `read` is a read, with the paths as locations and no output kept, like any read; one `search` or `listFiles` is labelled as that (`Searched for "x" in src`, `Listed src`); anything else is a command. Duration is the row's `startedAt` to `finishedAt`.
- **`fileChange`.** Every change (add, delete, update, move) as a file touched, with line counts read off the diff Codex reported for it. No diff leaves the runtime. `item/fileChange/patchUpdated` keeps it live.
- **`mcpToolCall`.** Arguments as input; `structuredContent` as the result when there is one, else the text content; images move into the reply under the call's id, like any tool's; an error fails it; `item/mcpToolCall/progress` streams as lines of output.
- **Images** ([CAL-256](https://linear.app/calledforth/issue/CAL-256/keep-the-images-codex-generates-or-views), `session/codex/codex-images.ts`). Codex names a file rather than handing an image over, so the runtime reads it the moment the item names it and sends it as the call's image content, in the update that settles the call; the environment stores it as the session's artifact (its row records the call's id) and files it in the reply under the call, as any tool's image (CAL-199). What 0.170 sends (_probed_, `image-generation` and `image-view` fixtures): an `imageGeneration` starts `in_progress` with an empty `result` and no file, and completes `completed` with `savedPath` (a file under `~/.codex/generated_images/<thread>/`), the image's base64 as `result` (~1 MB for a small image) and the prompt as Codex rewrote it (`revisedPrompt`); an `imageView` starts and completes at once with the path the model looked at.
  - Reads are asynchronous, so a slow mount (`/mnt/c` under WSL) holds up no other session. A row settles once its read is done, and the turn's end waits for its rows' reads, for at most 10 s; one still reading then settles without its image.
  - `imageGeneration` is a row ("Generated image") whose input is the rewritten prompt, `savedPath` and `generationId`. A read starts on the first sight of the item that names the saved file; if that read finds nothing, the completed item is read again, and if the file is gone, `result` stands in. A generation Codex reports as anything but `completed`, or with a `failure` (`usageLimitExceeded`, with when it resets), fails the row with why; so does an image that could not be kept.
  - `imageView` stays a read of its path, and its result is the image. A relative path is read from the session's working directory. A file the chat cannot show (gone, too large, a GIF) still completes the read, since the model saw it, with a note on why that the row opens on.
  - What is read: an absolute path to a regular file, opened without blocking and with `O_NOCTTY` (a FIFO or a terminal cannot hang the read), at most 25 MB (the environment's ceiling for a tool's image), and only PNG, JPEG or WebP by the file's leading bytes, never its name. Paths outside the workspace are read, as a Claude `Read` of an image is shown wherever the file is: Codex has already read it and sent it to the model.
- **Others.** `dynamicToolCall`, `webSearch` (search, open page, find in page, from its `action`), `sleep`. Hook runs (`hook/started`, `hook/completed`) are rows of their own, and a `hookPrompt` item is a row holding the text the hook added.
- **Declined and cancelled.** Codex's `declined` status is the declined outcome. Codex has no status for an interrupted call: a call that fails while the turn is being stopped reads as cancelled, and one still open when the turn ends is closed as cancelled by the server.
- **No matches.** A search command (`commandActions` all `search`) that exits 1 with no output found nothing, and completes, like any search with no hits.
- **Background commands.** A unified-exec command (one with a `processId`) still open when its turn ends runs on in the background. It settles as completed, with `[Still running in the background]` as the last line of its output, rather than being closed as cancelled. Not when the turn was stopped: then its process is ended too (see Background terminals).
- **Hook rows.** Each `hook/started` opens a row of its own, and `hook/completed` settles the one its run opened: `HookRunSummary.id` may name the handler rather than one firing (not probed), and a row per handler would hide every firing after the first.
- **Patch order.** A `patchUpdated` that arrives before its item's `item/started` opens the row.
- **Plan.** `turn/plan/updated` is the todo checklist (`plan_update`), and a row (`update_plan`) where the model updated it, since Codex has no item for that call.
- **Skipped on purpose.** `functionCallOutput` is the echo of a `toolOutput` a client hands Codex with `turn/start`; openmanager sends none. `item/fileChange/outputDelta` is deprecated and no longer sent. `plan` items and `item/plan/delta` belong to plan mode, which is not ported.
- A subagent's own items stay out of the parent's turn (see Subagents).

### Background terminals

A command left running when its turn ends is a background task of kind `shell`, in the background tasks pill like Claude's, keyed by Codex's `processId`, labelled with the command (`CodexBackgroundTerminals`, `session/codex/codex-background.ts`). Built in [CAL-272](https://linear.app/calledforth/issue/CAL-272/stop-and-show-codex-background-terminals), gated by the provider-neutral `supportsBackgroundTasks` capability (host-side only: clients show the tasks a session reports and gate Stop on `session.background.stop`).

What 0.170 does (_probed_): an interrupted turn leaves its running command running, and the thread retains it. Codex announces no terminal starting or ending; the command's own `item/completed` arrives late, under the turn that started it, when the process ends (`completed` by itself, `failed` when terminated). `thread/backgroundTerminals/list` names each by `itemId` (the command's item id), `processId` and the command without its shell wrapper; `osPid`, `cpuPercent` and `rssKb` come back null. `thread/backgroundTerminals/terminate` answers `terminated: true`, or `false` for a process already gone. Both answer `-32600 thread not found: …` for a thread the process does not hold.

- **Roster.** Read from `thread/backgroundTerminals/list` whenever it can have changed: a turn ended with a command still running, a listed command's late `item/completed`, a stop, and the thread being let go, closed, archived, deleted or reopened between turns. Nothing is asked when no turn left anything running. It is reported as `background_tasks_update` (replace semantics), like Claude's. A command whose `item/completed` has arrived is kept out of list replies for a minute (by item id), so a list answered just before it ended cannot bring it back; one that ends while a list is out is read again. A list that fails (a timeout, any other error) is read again after 0.5 s and 2 s, and leaves the roster as it was meanwhile.
- **Done.** A Codex terminal ending wakes no turn, so a turn that completes while one runs is done news, unlike Claude's background tasks (whose wake-up turn is the one that is done). The host-side `backgroundTasksWakeAgent` capability says which (true for Claude, false for Codex), read by the server's projection and its in-memory mirror. The session still rests as running in the background while a terminal is listed; the sidebar and the phone show it done (it has news, so it cannot be sent cooking), and it still cannot be settled while the terminal runs.
- **Stop.** The pill's Stop (`session.background.stop`) calls `thread/backgroundTerminals/terminate` for each named process, or each listed one. A process already gone (`terminated: false`) and a thread not found count as stopped; any other refusal is a stop that failed.
- **Stopping a turn.** The user's Stop ends the processes of the turn's commands still running, as T3 Code does, since their rows close as cancelled.
- **A failed turn.** Its commands still running run on: their rows settle as still running in the background, as the pill lists them. Not when the thread was lost (it holds no terminals any more), nor when the host is stopping the process.
- **Stopping the session.** Any stop of the runtime (deletion, a move, an update, shutdown) lists the thread's terminals afresh and terminates each before the process is terminated, bounded at 2 s. Process gone and thread not found count as stopped. On Linux a SIGTERM to `app-server` ends them as well (_probed_); terminating them first does not depend on that, or on the process exiting cleanly.
- **Busy.** A listed terminal keeps the runtime `busy`, so the idle reaper and LRU eviction never stop it under a running command.
- **Refused.** A Codex without the method (`-32601`, or `-32600 Invalid request: unknown variant …`, which is how 0.170 answers a method it does not know, _probed_) or without the experimental API has no background tasks for the rest of that process; the commands still run, and end with the process. Any other error is retried, never taken as a refusal.
- **Not built: subagents' terminals.** Only the session's own thread is listed and terminated. A command a subagent (a child thread on the same connection) leaves running is neither shown nor terminated before the process stops; it ends with the process (on Linux, _probed_ for the session's own thread). This gap predates CAL-272.

### Notifications

`initialize` sends `optOutNotificationMethods`:

- `turn/diff/updated`: the whole turn diff on every change. Chat carries no diffs, and each file change's paths and line counts come with its own item. T3 opts out too.
- `remoteControl/status/changed`: remote control is out of scope (openmanager is the remote).

Everything else is received. Notifications we do not act on are dropped at decode, which is cheaper than maintaining a long opt-out list that changes with every CLI version.

### Restarts

Built in [CAL-254](https://linear.app/calledforth/issue/CAL-254/keep-codex-sessions-consistent-across-restarts-outside-changes-and-errors).

- **After a server restart** a session has no process. The server restores it from SQLite with its stored `provider_session_id`, and the next prompt (or open) starts a runtime that resumes that thread (`thread/resume`). Nothing is started before then.
- **Shutdown and the update handoff** stop every runtime (`AgentRuntime.shutdown`, reason `disposed`). A turn still running is interrupted first and given up to 2 s (bounded by the interrupt grace) to end on its own `turn/completed`, so Codex records it as interrupted. Then the process is terminated. The same holds for any stop the host makes (a move, an eviction). Such a turn fails with a typed problem whose action is "retry" and whose detail says why (a restart or update, a move, an eviction): only the user's own Stop (`cancel`) ends a turn as stopped. Interactions still waiting settle as cancelled (`session_closed`) as the process goes.
- **Busy.** A turn Codex began by itself keeps the runtime `busy`, like a running subagent, so the idle reaper and LRU eviction never stop it.

### Outside changes

Codex threads live in `~/.codex`, which the user's CLI and desktop app share. What another client does to a session's thread reaches the session's runtime as notifications. Built in [CAL-254](https://linear.app/calledforth/issue/CAL-254/keep-codex-sessions-consistent-across-restarts-outside-changes-and-errors).

- **Closed, archived or deleted** (`thread/closed`, `thread/archived`, `thread/deleted`, and `thread/status/changed` to `notLoaded`): the change is shown as a notice, and the runtime reopens the thread before its next turn through the resume fallback (unarchive and resume; a fresh thread with the context handed over when it is gone). A turn running at that moment fails with a typed problem whose action is "retry": Codex no longer runs the thread for this connection. One that fails to reopen fails its prompt and is tried again with the next, so the session never wedges.
- **Our own archive** (deleting a session) and our own unarchive (resuming an archived thread) come back as the same notifications and are not reported.
- **`thread/unarchived`** from elsewhere is shown as an info notice.
- **`thread/status/changed` to `systemError`** is shown as a notice, and the thread is reopened before the next turn unless Codex reports it idle or active again first. A reopen that fails after a system error is logged, and the turn is tried anyway.
- **`thread/reverted`** from elsewhere is shown as a notice and logged. _Not yet built (CAL-234):_ reconciling the stored history with Codex's, by bounded pagination over native ids as one history revision, and not applying a revert we caused twice. Until then the transcript keeps what it had.

Notices said while no turn runs are kept (up to 16, never repeated) and shown at the start of the next turn, because the host files a notice under a turn.

### Errors and notices

How Codex's errors and notices map onto the typed failures and turn notices every provider shares (docs/sync-foundations.md, F7). The mapping is in `session/codex/codex-problems.ts`, with a test for every variant. Built in [CAL-254](https://linear.app/calledforth/issue/CAL-254/keep-codex-sessions-consistent-across-restarts-outside-changes-and-errors).

- **Failures.** A failed turn's `TurnError.codexErrorInfo` (from `turn/completed`, or an earlier `error` notification without `willRetry`) is typed. An upstream HTTP status, when the variant carries one, wins: 401/403 unauthorized, 413 context window, 429 rate limited, 503/529 overloaded, other 5xx server error, and any other 4xx `unknown` (an answered request that was refused is no network error, and is not offered a retry).

  | `codexErrorInfo` | Problem |
  | -- | -- |
  | `contextWindowExceeded` | `context_window_exceeded`, with the `compact` action: its button sends `/compact`, an operation turn ([CAL-268](https://linear.app/calledforth/issue/CAL-268/run-review-and-compact-as-operation-turns)) |
  | `usageLimitExceeded`, `sessionBudgetExceeded` | `usage_limit` |
  | `rateLimitExceeded` | `rate_limited` |
  | `serverOverloaded`, `flexUnavailable`, `policyCapacityUnavailable` | `overloaded` |
  | `internalServerError` | `server_error` |
  | `unauthorized` | `unauthorized` |
  | `httpConnectionFailed`, `responseStreamConnectionFailed`, `responseStreamDisconnected`, `responseTooManyFailedAttempts` | `network`, or by HTTP status |
  | `cyberPolicy`, `misalignmentPolicyViolation`, `inferenceHookDenied` | `refused` |
  | `modelNotFound`, `badRequest`, `sandboxError`, `tooManyDenials`, `threadRollbackFailed`, `activeTurnNotSteerable`, `other`, anything newer | `unknown` |

  Codex's own explanation goes with it as the failure's detail: a policy block's `misalignment.detailedExplanation` when there is one, else the message, then `additionalDetails`. A `turn/start` Codex refuses with a `codexErrorInfo` in its error data is typed the same way.
- **Retries.** An `error` notification with `willRetry` is a recoverable `rpc_error` with a typed problem, so it shows as a live "retrying" notice and the turn goes on. "Reconnecting… n/m" in its message gives the attempt and the maximum.
- **Notices.** `warning`, `guardianWarning`, `configWarning` (with its file), `deprecationNotice` and an MCP server that failed to start (`mcpServer/startupStatus/updated`, with a sign-in hint when it needs reauthentication) are warning notices. `model/rerouted` is a model switch notice (`model_fallback`), which the composer also shows beside the model picker ([CAL-260](https://linear.app/calledforth/issue/CAL-260/codex-models-reasoning-speed-and-access-in-the-composer), "Settings flow"). `model/verification` is an info notice. Notices without a thread come from the session's own process, so they are the session's.
- **Logged, by choice.** Auth recovery (`modelProvider/authRecoveryStarted`/`Completed`) resolves itself or ends in an `unauthorized` failure that is shown. Safety buffering only slows a turn. Moderation metadata is for OpenAI's own clients.

### Turns Codex starts itself

A `turn/started` for the session's thread with no turn open and no `turn/start` out is a turn Codex began by itself: a goal continuing, say. (An automatic compaction is not one: _probed_ with a low `model_auto_compact_token_limit`, Codex compacts inside the next prompted turn, as a `contextCompaction` item before the prompt's echo; see Operation turns.) A review's extra `turn/started` is not one either (see Operation turns). The runtime opens it as a background turn (`background_turn_started`, as Claude's background turns), reports its id, and ends it on its `turn/completed` like any other. It can be stopped and steered (Codex refuses steering a compaction, and the message is queued). A prompt that arrives meanwhile waits for it to end; the server files what it says under that prompt's turn. A stop during that wait stops the prompt too: no turn is started. Built in [CAL-254](https://linear.app/calledforth/issue/CAL-254/keep-codex-sessions-consistent-across-restarts-outside-changes-and-errors). Not probed against a live goal or compaction.

### Operation turns

`/review` and `/compact` typed in the composer are operations, not prompts ([CAL-268](https://linear.app/calledforth/issue/CAL-268/run-review-and-compact-as-operation-turns)). Codex runs each as a turn with no prompt of ours, and neither can be steered (`NonSteerableTurnKind`). Every message goes through the server, so it works from every composer, the queue and the failure row's Compact button alike. The CAL-269 command menu comes later.

- **Dispatch.** The server reads a message the user sent, as typed and with no images, as an operation when the provider lists it in `capabilities.operations` (Codex: `review`, `compact`); anything else is a prompt, and Claude Code still takes its slash commands as prompt text. The turn carries `origin: 'review'` or `'compact'` (protocol 26, stored event format 12, schema 38), its user message is the command. A command is not a prompt to title from: the title pass waits for the first prompt, and a move's marker and note wait for the next prompted turn. `AgentRuntime.prompt` refuses an operation the provider does not list (`capability_missing`, `operations`). The grammar (`parseTurnOperation`, `@agentpack/contract`): `/review` or `/review uncommitted` (uncommitted changes), `/review base <branch>`, `/review commit <sha> [title]` (`<sha>` is 7 to 40 hex digits), `/review <anything else>` (custom instructions), and `/compact`. Command words match in any case. Codex's compaction takes no instructions: words after `/compact` are kept on the operation, and the turn says they were not used.
- **No steering.** A message steered into an operation turn is queued for after it: the server does not steer it, the composer offers no Steer, and the runtime refuses one without asking (`not_steerable`). _Probed:_ Codex refuses it too, `-32600` "cannot steer a review turn" / "a compact turn" with `activeTurnNotSteerable`. A `/review` or `/compact` sent to steer a running turn is queued and runs as its own operation turn.
- **Settings.** Neither request carries settings, so the session's own go first: whatever Codex's read-back does not show (a change queued during the last turn, say) is sent with `thread/settings/update`, and the operation waits for the read-back. A review runs shell commands under the thread's sandbox, and both run on its model.

`/compact` (_probed_, the `compact` fixture):

- `thread/compact/start` answers `{}`; the compaction is a turn that `turn/started` names (`rootTurnId` itself), with one `contextCompaction` item and its `turn/completed`. It works on a thread with no turns too. One Codex accepts but never starts fails after the control timeout; should it start after all, it still shows as the user's compaction, not an automatic one. Compact is not offered again on a compaction that failed. A process's first `/compact` counts no tokens: its reading is the emptied window's estimate, and `total` does not move.
- No `thread/compacted` was seen on 0.170. The deprecated notification is still handled, shown only when no `contextCompaction` item was seen in that turn.
- Codex reads the emptied window during the item (`thread/tokenUsage/updated`: `last.totalTokens` is the new occupancy, `total` unchanged), so the context meter takes that reading as soon as the item completes, not only at the turn's end.
- Shown as the compaction part every provider has: a live `compacting` notice, then a durable `compacted` notice, `manual` in a `/compact` turn and `auto` when Codex compacted by itself (inside a prompted turn, or a turn it began).

`/review` (_probed_, the `review` and `review-interrupt` fixtures):

- `review/start` with `delivery: "inline"` (the only delivery 0.170 offers) answers with the review's turn (`rootTurnId: null`). `enteredReviewMode` follows under that turn, then an extra `turn/started` for another turn whose `rootTurnId` is the review's. Every item and the `turn/completed` name the review's turn; the extra one gets no events and no `turn/completed`. The runtime ties it to the review and opens no background turn for it.
- **Stop.** Only the extra turn can be interrupted: `turn/interrupt` for the review's own turn is refused (`expected active turn id`). The runtime sends it for the extra one, waiting for it to be named. A review Codex names only after the runtime closed its turn is stopped the same way, through its working turn. Codex then sends `exitedReviewMode` ("Reviewer failed to output a response.") and an agent message saying the review was interrupted, and completes the review's turn as interrupted.
- **Output.** Codex's prompt for the review is a `userMessage` item, not shown. The model's own message in review mode never streams. `exitedReviewMode` carries the findings, and an agent message with the same words and no phase follows. The runtime shows the findings once, from `exitedReviewMode`, as the turn's answer (`final_answer`), and drops the repeat; not when the review was stopped, where Codex's own message says why.
- **Markers.** `enteredReviewMode` and `exitedReviewMode` are `info` notices carrying `review` (`started` with Codex's description of the target, "current changes"; `finished`). The app opens the turn with the command's own row ("Code review · changes against main"), shows the markers, and the answer after `finished` as a findings card.
- **Failure.** A review Codex cannot start (not a git repository, _probed_) sends an `error` with `willRetry: false` for the turn and `thread/status/changed` to `systemError`, and never completes the turn. The runtime fails an operation turn on that error.

### Usage

A turn's token counts are the thread's cumulative `total` now, less where the turn began (the last turn's `total`, or for a process's first turn, its first reading's `total` less `last`), so a tool loop's every request counts and a resumed thread's history does not. The context meter is `last.totalTokens` against `modelContextWindow`. A subagent's usage arrives under its own thread id and never reaches the parent's turn. A reading outside any turn moves the next turn's starting point.

### Platform notes

- **Linux.** Without `bubblewrap` on `PATH`, `app-server` logs an error and sends a `configWarning` at startup, then falls back to a bundled copy (_probed_). The warning is surfaced in provider health as advice, not a failure. _Not yet built:_ the warning is not shown in health. A session's own process shows it as a notice in the session's next turn ([CAL-254](https://linear.app/calledforth/issue/CAL-254/keep-codex-sessions-consistent-across-restarts-outside-changes-and-errors)).
- **Windows.** The sandbox runs commands as a separate Windows user, which breaks Git ("dubious ownership") and `%TEMP%` folders. Until [CAL-273](https://linear.app/calledforth/issue/CAL-273/make-the-codex-sandbox-work-on-windows) solves it, native Windows defaults to Full access (see Access presets).

## Product

Recorded from [CAL-245](https://linear.app/calledforth/issue/CAL-245/decide-how-codexs-controls-and-features-appear-in-openmanager), 2026-11-20.

### Access presets

The composer's mode control for Codex is **Access**, with four presets. Each maps to the spellings above:

| Preset | `approvalPolicy` | `approvalsReviewer` | `sandbox` (thread) | `sandboxPolicy` (turn) |
| -- | -- | -- | -- | -- |
| **Full access** (default) | `never` | `user` | `danger-full-access` | `dangerFullAccess` |
| Auto | `on-request` | `auto_review` | `workspace-write` | `workspaceWrite` |
| Accept edits | `on-request` | `user` | `workspace-write` | `workspaceWrite` |
| Ask first | `untrusted` | `user` | `read-only` | `readOnly` |

The presets are the shared access levels (`@agentpack/contract`'s `access.ts`: `full-access`, `auto`, `accept-edits`, `supervised`), the same ids and labels every provider shows. A preset remembered under an older id (`auto-accept-edits`) is read as its level.

Built in [CAL-260](https://linear.app/calledforth/issue/CAL-260/codex-models-reasoning-speed-and-access-in-the-composer): the presets are Codex's modes (`codex-access.ts`), listed by the probe with the default as the profile's `defaultModeId`, restored from the session when a process starts (a draft's mode is seeded at create, so its process starts in it), applied when a prompt names one (a draft's first turn), and changed through `thread/settings/update`. A restored preset the policy now rules out starts in the default, or the first allowed one. The mode shown is the preset Codex's read-back matches. A preset the managed policy, the permission profiles or the `guardian_approval` flag rules out is listed but disabled with the reason, and the runtime refuses it too (the session reads `permissionProfile/list` as the probe does). Codex model rows say `supportsAutoMode: true` (the reviewer serves every model), so the composer's filter for Claude's `auto` mode leaves Codex's Auto alone. Approvals themselves are still declined until [CAL-258](https://linear.app/calledforth/issue/CAL-258).

- **Default: Full access, on every platform**, as for every provider: nothing asks until the user picks a narrower level. A session or subagent that names no preset starts in it. (It was Auto-accept edits outside native Windows; that made Codex subagents stop for approvals Claude's never asked for.) A managed policy that rules Full access out starts in the first preset it allows.

### No plan mode

Codex's plan mode (the experimental `collaborationMode`) is **not ported**. There is no Build/Plan toggle for Codex, and Access is its only mode control. Built in [CAL-260](https://linear.app/calledforth/issue/CAL-260/codex-models-reasoning-speed-and-access-in-the-composer): Codex lists no `plan` mode, so the composer's Build/Plan pair never forms. This replaces the Build/Plan toggle agreed on 2026-10-06. A plan Codex writes on its own (`turn/plan/updated`) still renders as the ordinary plan checklist. [CAL-261](https://linear.app/calledforth/issue/CAL-261/plan-mode-for-codex-a-plan-card-you-can-implement-or-refine) is out of scope.

### Sign-in from the CLI only

Codex is signed in the way Cursor and OpenCode are: on the machine, with `codex login`. Openmanager has no Codex sign-in of its own. When `account/read` reports no account, provider health says "Run `codex login` on this machine" and no session starts. `account/login/*` is unused. [CAL-270](https://linear.app/calledforth/issue/CAL-270/sign-in-to-codex-from-openmanager) is out of scope.

### Threads: archive on delete, no import

- **Titles** go from openmanager to Codex (`thread/name/set`), so a thread is recognisable in the user's Codex history.
- **Deleting a session archives its Codex thread** (`thread/archive`). It never hard-deletes, so the thread can still be recovered in Codex.
- **An archive or delete made outside openmanager** does not delete the session. The next resume follows the resume fallback: it unarchives an archived thread, and starts fresh with a note when the thread is missing. A live runtime that hears of it reopens the thread the same way before its next turn (see "Outside changes").
- **Existing Codex threads are not imported.** [CAL-276](https://linear.app/calledforth/issue/CAL-276/import-existing-codex-threads) stays parked.

How it works (_probed_ on 0.170):

- `thread/name/set` echoes `thread/name/updated` to the connection that sent it, every time, even for the same name, so the runtime drops the echo of its own names. Codex trims a name and keeps the rest (no collapsing, no truncation at 600 characters); an update that arrives while a set is unanswered counts as its echo even if it differs. A refused set is tried again after the next turn. Any other `thread/name/updated`, and the name a resumed thread already has when openmanager has no title of its own, is the agent's title, weighed like any provider title (fallback < provider < generated < user).
- Only user and generated titles are sent. A live runtime gets a rename at once; a session with no live runtime gets its title when its runtime next starts, so a rename never starts a process.
- Codex refuses `thread/archive` (and `thread/resume`) from a second process while another holds the thread ("already has an active writer"). So a deletion first waits for any start or stop of the session's runtime, then archives on that runtime's own connection when one is live (interrupting a running turn first), else on the environment's Codex service process (work outside sessions), and the runtime is then stopped. One service process serves every such archive, one at a time, so deleting many unloaded sessions starts at most one app-server and one hung archive fails alone; an archive the process exits under is tried once more. A live runtime that goes away during its archive hands it to the service process. A thread Codex no longer has (`no rollout found`) counts as archived.
- Removing a project retires its sessions the same way, since their rows go with it.
- Because of the same refusal, an outside archive can only happen while openmanager holds no runtime for the thread, and resuming it answers `-32600` "session … is archived". The runtime unarchives it and resumes once.
- `canDeleteSession` stays false: it advertises deleting from the provider's own list, which this is not.

Built in [CAL-271](https://linear.app/calledforth/issue/CAL-271/sync-titles-archive-and-delete-with-codex).

### Persistent approvals

"Always allow `<prefix>`" and network host rules write the user's Codex rules (`acceptWithExecpolicyAmendment` and similar). They need only the **`agent`** grant, the same as Claude Code's "Always allow", which also persists to the user's own settings. Openmanager does not add a stricter rule for one provider.

### Rewind

History only (`thread/revert`, which rewrites history and never files; `thread/rollback` no longer exists in 0.170), with a clear "files are not restored" warning, until the Wave 6 checkpoints exist ([CAL-264](https://linear.app/calledforth/issue/CAL-264/rewind-codex-sessions-history-only)).

### Queue

Openmanager owns the queue, and a setting chooses what Enter does while a turn runs (agreed 2026-10-06). Codex's native `thread/queue/*` is never used.

### Steer

A steered message goes out as `turn/steer` with `expectedTurnId` and the message's id as `clientUserMessageId` ([CAL-262](https://linear.app/calledforth/issue/CAL-262)). It carries no settings, so it runs on the turn's own model, access and effort. Codex echoes it as a `userMessage` item of the running turn, with that id as `clientId`, within milliseconds of accepting it and before the tool call under way ends (_probed_); the model reads it at its next step. That echo is where openmanager shows the message (`steer_delivered`), from its own copy.

- **Wrong or ended turn.** `-32600`, `expected active turn id … but found …` or `no active turn to steer` (_probed_). The steer is refused and the message is queued for the next turn.
- **Turn that cannot be steered** (a review, a compaction): refused by the runtime before asking, and queued (see Operation turns). Codex refuses it too, `-32600` with `activeTurnNotSteerable` (_probed_).
- **No answer** (a timeout, a broken pipe) is not a refusal: Codex may hold the message, so it stays pending rather than being queued to run twice.
- **No take-back.** Codex has no un-steer. "Send now" only works while the steer waits for Codex to name the turn, before `turn/steer` goes out; after that `withdrawSteer` is false.
- **Turn ends first.** A steer Codex answered but the turn completed without echoing is given back (`steer_withdrawn`) and queued; none has been seen, even with an interrupt sent straight after the steer (_probed_). One still unanswered when openmanager closes the turn itself (an interrupt past its grace) counts as delivered, the side that never sends twice.
- **Mid-message.** Codex takes a steer even while the model is writing. Its delivery is held until the message or thought in progress completes, so the message is not split and the steer sits where the model reads it.
