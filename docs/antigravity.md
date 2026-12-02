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

## Sign in

OpenManager keeps a separate Antigravity profile of its own, so your terminal's
`agy` sign-in, hooks and MCP servers stay yours. That profile has to be signed
in once, with your Google account.

The profile lives in the environment server's data directory, under
`providers/antigravity/.gemini`. The data directory is the server's
`--data-dir`, else `OPENMANAGER_DATA_DIR`, else `~/.openmanager`. Deleting the
`providers/antigravity` folder signs OpenManager out.

Until OpenManager can run the sign-in itself, do it from a terminal on the
machine running the environment server. When you start a chat with Antigravity
before signing in, the chat's error shows the exact command for your profile.
With the default data directory on macOS and Linux it is:

```bash
GEMINI_HOME=~/.openmanager/providers/antigravity/.gemini \
AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 AGY_ACP_FORCE_FILE_STORAGE=1 \
SSH_CONNECTION='127.0.0.1 0 127.0.0.1 0' AGY_CLI_DISABLE_AUTO_UPDATE=true \
agy acp --gemini-dir ~/.openmanager/providers/antigravity/.gemini \
  --app-data-dir antigravity-cli --login
```

If you started the server with `--data-dir` or `OPENMANAGER_DATA_DIR`, replace
`~/.openmanager` with that directory in both places. On Windows the command
shown is a PowerShell one; it sets those variables only while the sign-in runs.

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
  Antigravity's call is unmistakably OpenManager's. Antigravity sees them under
  a name with a random suffix (`openmanager_…`), drawn each time it starts, so
  no other MCP server can pass for them; OpenManager shows them as
  `openmanager`. A subagent of any provider (Antigravity included) can be
  started from here.
- Antigravity's own subagents (`invoke_subagent`) and swarm workers: each is a
  card in the chat with a page of its own showing what it does, and its
  answer when it is done. Ones that keep running after Antigravity's turn
  ends carry on in the background, also when you stop the turn that started
  them (their records then say how they end). They cannot be stopped from the
  card (Antigravity offers no way to). Antigravity asks for their permissions
  in the parent chat, with nothing saying which subagent asks. A subagent of
  Antigravity's that calls OpenManager's tools acts as the chat that started
  it.
- Your skills and `GEMINI.md`/`AGENTS.md` from `~/.gemini` are linked into the
  profile, so Antigravity sees them here too.

## Good to know

- So that only the profile's sign-in is used, Antigravity runs without your
  shell's Google credentials and Antigravity settings: `GEMINI_API_KEY`,
  `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_*`,
  `CLOUDSDK_CONFIG`, any `AGY_*`, and similar. Commands Antigravity runs for
  you inherit that environment, so they do not see those variables either, and
  they see `SSH_CONNECTION` set (it keeps the sign-in in the profile). Your
  home directory, git identity and other credentials are untouched.
- If Antigravity asks for a permission after its turn has ended (a command it
  kept running, or a subagent still at work in the background), there is no
  turn to show it in. In Full access it is allowed, as in a turn (a question
  Antigravity asks you never is). Otherwise OpenManager declines it at once,
  and a warning on the page of the subagent running in the background says
  so (with several running, on each, since Antigravity does not say which
  one asked).

Not yet: signing in from the app, usage limits, and work Antigravity does on
its own after its turn ends (a command it kept running, or its reply when a
subagent reports back): that later reply is not shown, though a subagent's
answer is on its card.
