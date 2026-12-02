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
(Windows: the full path to `agy.exe`).

## Sign in

OpenManager keeps a separate Antigravity profile of its own, so your terminal's
`agy` sign-in, hooks and MCP servers stay yours. That profile has to be signed
in once, with your Google account.

Until OpenManager can run the sign-in itself, do it from a terminal on the
machine running the environment server. The exact command, with your profile's
path filled in, is shown in OpenManager when Antigravity reports that it is not
signed in (in Settings under the provider's health, or in the chat that tried
to start). On macOS and Linux it looks like this:

```bash
GEMINI_HOME=~/.openmanager/providers/antigravity/.gemini \
AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 AGY_ACP_FORCE_FILE_STORAGE=1 \
SSH_CONNECTION='127.0.0.1 0 127.0.0.1 0' \
agy acp --gemini-dir ~/.openmanager/providers/antigravity/.gemini \
  --app-data-dir antigravity-acp --login
```

`agy` prints a Google link. Open it in any browser, sign in, and paste the code
(or the address of the page you land on) back into the terminal. Then press
**Retry** for Antigravity in Settings, or just start a chat.

The profile lives in the environment server's data directory
(`OPENMANAGER_DATA_DIR`, by default `~/.openmanager`), under
`providers/antigravity`. Deleting that folder signs OpenManager out.

## What works

- Chats with the models your account offers, and their thinking level.
- Modes: Antigravity's own, plus **Accept edits** and **Full access**, which
  Antigravity does not run itself over ACP. In those, OpenManager answers
  Antigravity's permission requests for you (edits only, or everything).
- Permission prompts, including "Allow for this session" and Antigravity's
  warning when allowing something for the session is risky.
- Questions Antigravity asks you, plans (its step list), tool calls with their
  commands and output, and token usage.
- OpenManager's own tools, such as `spawn_agent`, run without a prompt.
- Your skills and `GEMINI.md`/`AGENTS.md` from `~/.gemini` are linked into the
  profile, so Antigravity sees them here too.

## Usage limits

The usage page and the sidebar show what Antigravity itself has said, without
starting anything of their own:

- **Your plan** ("Google AI Pro"), as Antigravity names it when it signs in
  and opens a session. It is also shown as the signed-in account.
- **A used-up quota.** When a turn stops because the model's quota is used
  up, the turn ends with a usage-limit error that says when the quota resets,
  and that model shows as limited (100%) on the usage page until then. The
  next turn that runs on that model clears it.

Antigravity's own `/usage` numbers (how much of each quota is left) are not
shown yet. The CLI only gives them in print mode (`agy -p "/usage"`), and in
the current CLI print mode signs in from a different file than the ACP sessions
OpenManager runs, so it would not read OpenManager's sign-in. OpenManager does
not run it then. Should a later CLI share the sign-in, OpenManager reads
`/usage` that way, at most once a minute and only while signed in; set
`OPENMANAGER_ANTIGRAVITY_USAGE_READ=0` in the environment server's environment
to never do so.

Not yet: signing in from the app, Antigravity's own subagents, Antigravity's
`/usage` numbers, and commands Antigravity keeps running after its turn ends
(its later reply is not shown).
