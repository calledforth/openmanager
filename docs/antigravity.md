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

Sign in from OpenManager: **Settings → Providers → Antigravity → Sign in with
Google** (web, desktop or phone). OpenManager runs `agy`'s own sign-in on the
machine with the environment server and shows you its Google link. Open it in
any browser, sign in, and paste the code the Antigravity page shows (or that
page's address) back into OpenManager. Antigravity's running chats stop when
you sign in or out, and pick up again on their next message.

Signing in or out needs the **Admin** permission on the device you use. A
phone paired with the Read only or Standard preset is told so; sign in from
the computer the environment runs on, or pair the phone with Admin.

**Sign out** in the same place removes OpenManager's sign-in (it runs `agy`'s
own logout against OpenManager's profile). Your terminal's `agy` sign-in is
not touched.

If the app cannot run the sign-in (an older client), the same command works
from a terminal on the machine running the environment server. The exact
command, with your profile's path filled in, is shown in OpenManager when
Antigravity reports that it is not signed in. On macOS and Linux it looks like
this:

```bash
GEMINI_HOME=~/.openmanager/providers/antigravity/.gemini \
AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 AGY_ACP_FORCE_FILE_STORAGE=1 \
SSH_CONNECTION='127.0.0.1 0 127.0.0.1 0' \
agy acp --gemini-dir ~/.openmanager/providers/antigravity/.gemini \
  --app-data-dir antigravity-acp --login
```

`agy` prints a Google link. Open it in any browser, sign in, and paste the code
back into the terminal. Then press **Retry** for Antigravity in Settings, or
just start a chat.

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

Not yet: Antigravity's own subagents, usage limits,
and commands Antigravity keeps running after its turn ends (its later reply is
not shown).
