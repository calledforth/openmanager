# Using Google Antigravity

OpenManager runs Google Antigravity through Google's own command-line tool,
`agy`, in its ACP mode. OpenManager never talks to Google itself: it starts
`agy` on the machine where the environment server runs, and `agy` does all
the talking.

## Install the CLI

Install Antigravity's CLI the way Google documents it, so that `agy` (or
`antigravity`) is on the `PATH` of the environment server. OpenManager does not
install or update it.

Check it from a terminal on that machine:

```bash
agy --version
```

If the CLI lives somewhere else, point OpenManager at it with
`ACP_ANTIGRAVITY_BIN=/path/to/agy` in the environment server's environment
(Windows: the full path to `agy.exe` or `agy.cmd`).

If the environment server runs as an installed service (launchd, systemd, a
Windows service), it has the service's `PATH`, not your terminal's: `agy`
must be on that `PATH`, or set `ACP_ANTIGRAVITY_BIN` in the service's
environment. `agy --version` working in your terminal does not mean the
service can find it.

## Sign in

OpenManager keeps a separate Antigravity profile of its own, so your terminal's
`agy` sign-in, hooks and MCP servers stay yours. That profile has to be signed
in once, with your Google account.

The profile lives in the environment server's data directory, under
`providers/antigravity/.gemini`. The data directory is the server's
`--data-dir`, else `OPENMANAGER_DATA_DIR`, else `~/.openmanager`. Deleting the
`providers/antigravity` folder signs OpenManager out.

Sign in from OpenManager: **Settings → Providers → Antigravity → Sign in with
Google** (web, desktop or phone). OpenManager runs `agy`'s own sign-in on the
machine with the environment server and shows you its Google link. Open it in
any browser, sign in, and paste the code the Antigravity page shows (or that
page's address) back into OpenManager. When the code goes, and when you sign
out, Antigravity's running chats stop and pick up again on their next message;
a chat sent while the sign-in is changing asks you to send again in a moment.

Signing in or out needs the **Manage access** permission on the device you
use. Neither preset (**View only**, **Full access**) includes it; a device
paired without it is told so when it tries. Sign in from the computer the
environment runs on, or pair the device again with **Manage access** ticked.

**Sign out** in the same place removes OpenManager's sign-in (it runs `agy`'s
own logout against OpenManager's profile). Your terminal's `agy` sign-in is
not touched.

Where the app cannot sign in for you (a device paired without Manage access, or the
desktop app on its legacy Convex backend), the same sign-in works from a
terminal on the machine running the environment server. When you start a chat
with Antigravity before signing in, the chat's error shows the exact command
for your profile. With the default data directory on macOS and Linux it is (on
one line in the error; split here to read):

```bash
(unset GEMINI_API_KEY GOOGLE_API_KEY GOOGLE_APPLICATION_CREDENTIALS \
   GOOGLE_GENAI_USE_VERTEXAI GOOGLE_GENAI_USE_ENTERPRISE GCLOUD_PROJECT \
   CLOUDSDK_CORE_PROJECT CLOUDSDK_CONFIG BROWSER PYTHONUNBUFFERED \
   CLOUD_CODE_URL GOOGLE_GEMINI_BASE_URL;
 for v in $(env | awk -F= '/^(GOOGLE_CLOUD|AGY)_/ { print $1 }'); do unset "$v"; done;
 GEMINI_HOME=~/.openmanager/providers/antigravity/.gemini \
 AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 AGY_ACP_FORCE_FILE_STORAGE=1 \
 SSH_CONNECTION='127.0.0.1 0 127.0.0.1 0' AGY_CLI_DISABLE_AUTO_UPDATE=true \
 exec agy acp --gemini-dir ~/.openmanager/providers/antigravity/.gemini \
   --app-data-dir antigravity-cli --login)
```

It runs in a subshell without the variables a chat runs without (your shell's
Google credentials and `AGY_*` settings, such as `AGY_ADC_AUTH` or
`GEMINI_API_KEY`; see below), so the sign-in lands in the profile the same
way a chat reads it, and your terminal keeps its own variables. If you started
the server with `--data-dir` or `OPENMANAGER_DATA_DIR`, replace
`~/.openmanager` with that directory in both places. On Windows the command
shown is a PowerShell one: it clears and sets those variables only while the
sign-in runs, and puts them back after.

`agy` prints a Google link. Open it in any browser, sign in, and paste the code
(or the address of the page you land on) back into the terminal. Within five
minutes the server's next health check sees the sign-in and offers Antigravity
again; to skip the wait, press **Retry** for Antigravity in Settings. Then
start a chat.

## What works

- Chats with the models your account offers, and their thinking level. Until
  the first chat has run, the model list shows a single "Default".
- Modes: Antigravity's own (Default, Accept edits, Plan, and Auto where your
  CLI offers it), plus **Full access**, which Antigravity does not have over
  ACP. In Full access OpenManager allows every permission Antigravity asks for;
  questions it asks you still come to you.
- Permission prompts, including "Allow for this session" and Antigravity's
  warning when allowing something for the session is risky.
- Questions Antigravity asks you, plans (its step list), tool calls with their
  commands and output, and token usage.
- OpenManager's own tools, such as `spawn_agent`, run without a prompt when
  Antigravity routes the call to OpenManager's server by its exact name (its
  `call_mcp_tool`). When Antigravity calls one of them directly, you are asked,
  because that call's title could also be spelled by another server's tool.
  Antigravity sees them under a name with a random suffix (`openmanager_…`),
  drawn each time it starts; OpenManager shows them as `openmanager`, and any
  other MCP server whose name looks like it is shown with "(not OpenManager)"
  after the tool. A subagent of any provider (Antigravity included) can be
  started from here.
- Antigravity's own subagents (`invoke_subagent`) and swarm workers: each call
  that starts them is a card in the chat with a page of its own showing what
  they do, and their answer when they are done. A call that starts several
  (a batch, or `swarm add` with more workers) is one card, each worker's text
  headed with its `@name`. Ones that keep running after Antigravity's turn
  ends carry on in the background, also when you stop the turn that started
  them (their records then say how they end). They cannot be stopped from the
  card (Antigravity offers no way to). Antigravity asks for their permissions
  in the parent chat, with nothing saying which subagent asks. A subagent of
  Antigravity's that calls OpenManager's tools acts as the chat that started
  it.
- Your skills and `GEMINI.md`/`AGENTS.md` from `~/.gemini` are linked into the
  profile, so Antigravity sees them here too.

## Usage limits

The usage page and the sidebar show what Antigravity itself says:

- **Your plan** ("Google AI Pro"), as Antigravity names it when it signs in
  and opens a session. The legacy desktop app also shows it as the signed-in
  account; the web app and the phone do not.
- **A used-up quota.** When a turn stops because the model's quota is used
  up (Antigravity's own error says so), the turn ends with a usage-limit error
  that says when the quota resets, and that model shows as limited (100%) on
  the usage page until then. The next turn that runs on that model clears it.
  A turn where the model only declines to answer is not a used-up quota.
- **How much of each quota is left**, with its reset time, from Antigravity's
  own `/usage`. OpenManager asks the CLI for it (`agy -p "/usage"`, which runs
  no turn and leaves no conversation behind) when the usage page or the
  sidebar asks, and when the signed-in account changes (signing in counts),
  at most once a minute, and only while the profile is signed in. It runs in
  an empty folder of OpenManager's, never in one of your projects. A CLI that
  ever answers it with a turn instead is not asked again until it is updated.

`/usage` needs Antigravity's CLI 1.5.8 or newer. With an older CLI, or on
Windows when `agy` is installed as a `.cmd`/`.bat` script rather than an
`.exe`, the usage page shows only what sessions observed: the plan and any
used-up quota.

To never run it, set `OPENMANAGER_ANTIGRAVITY_USAGE_READ` to `0`, `false`,
`off` or `no` in the environment server's environment; Antigravity then shows
no usage limits, and a turn that runs out of quota still ends with that error.

What is remembered (the plan, used-up quotas) belongs to the account that is
signed in: signing in with another account starts afresh.

## Good to know

- Antigravity reports a failed turn (a server error, a used-up quota, a request
  to verify your Google account) as an ordinary reply. OpenManager reads
  Antigravity's own record of the turn afterwards and ends such a turn with
  that error, instead of letting it look finished.

- So that only the profile's sign-in is used, Antigravity runs without your
  shell's Google credentials and Antigravity settings: `GEMINI_API_KEY`,
  `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_*`,
  `CLOUDSDK_CONFIG`, any `AGY_*`, and similar. Commands Antigravity runs for
  you inherit that environment, so they do not see those variables either, and
  they see `SSH_CONNECTION` set (it keeps the sign-in in the profile). Your
  home directory, git identity and other credentials are untouched.
- If Antigravity asks for a permission after its turn has ended (a command it
  kept running, or a subagent still at work in the background), OpenManager
  declines it at once; there is no turn to show it in yet. That includes what
  OpenManager would allow without asking during a turn (its own tools, and
  everything in Full access): after the turn they are declined too. A warning
  on the page of the subagent running in the background says so (with several
  running, on each, since Antigravity does not say which one asked). A turn you stopped counts as running until Antigravity answers
  the stop (at most 10 seconds, after which its process is replaced), so in
  that window OpenManager's own tools and Full access are still allowed
  without asking. Questions are never answered for you.
- OpenManager only ever allows the one call when it answers for you (its own
  tools, Full access). If Antigravity offers no one-time "Allow", you are
  asked instead.
- Full access ends as soon as Antigravity moves itself to another mode (into
  Plan, say), however it reports the change; after that you are asked again.
- Deleting a chat in OpenManager does not delete Antigravity's own record of
  the conversation: OpenManager does not ask the CLI to delete it. It stays in
  the profile (under `providers/antigravity/.gemini`) until you delete the
  profile.

Not yet: work Antigravity does on its own after its turn ends (a command it
kept running, or its reply when a subagent reports back): that later reply is
not shown, though a subagent's answer is on its card.
