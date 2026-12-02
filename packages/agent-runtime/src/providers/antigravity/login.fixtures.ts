/** What `antigravity acp --gemini-dir <profile> --app-data-dir <dir> --login`
 * actually printed, recorded from the Antigravity CLI 1.5.21 Linux x64 build
 * in a headless container (no DISPLAY, no D-Bus) with the environment
 * `login.ts` builds. First recorded with `antigravity-acp`, then checked again
 * with `antigravity-cli`, the folder the provider uses now: the output is the
 * same, byte for byte apart from the per-run values below.
 *
 * Only `client_id`, `code_challenge` and `state` were replaced, with stable
 * placeholders so tests do not churn; they are per-run values, not secrets.
 * Every chunk arrived on stdout. Nothing was written to stderr, and the CLI
 * did not launch a browser or the BROWSER helper even with a DISPLAY set.
 *
 * The success line was not observed: completing a sign-in needs a real Google
 * account. `SUCCESS_OUTPUT` is the format string found in the 1.5.21 binary
 * ("Logged in as %s.") with a placeholder address; the code under test decides
 * success from the exit code and the stored token file, not from this text. */

export const RECORDED_STATE = 'fixture-state_0123456789'

export const RECORDED_AUTHORIZATION_URL =
  'https://accounts.google.com/o/oauth2/auth?access_type=offline' +
  '&client_id=fixture-client-id.apps.googleusercontent.com' +
  '&code_challenge=fixture-code-challenge-0123456789abcdefghijklm' +
  '&code_challenge_method=S256&prompt=consent' +
  '&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code' +
  '&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform' +
  '+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fuserinfo.email' +
  '+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fuserinfo.profile' +
  '+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcclog' +
  '+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fexperimentsandconfigs' +
  '+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Faicode+openid' +
  `&state=${RECORDED_STATE}`

/** The prompt, as one stdout chunk ~130 ms after spawn. Identical for
 * `oauth-personal`, `oauth-business` and no `settings.json` at all. The CLI
 * then blocks reading one line from stdin. */
export const PROMPT_OUTPUT =
  'Open this link in a browser to log in with Google:\n' +
  '\n' +
  `  ${RECORDED_AUTHORIZATION_URL}\n` +
  '\n' +
  'Then paste the authorization code, or the full URL of the page you land on, and press Enter:\n'

/** After a code Google refused (a made-up one here); exit code 1, ~0.4 s after
 * the code was written. A pasted page URL whose `state` belongs to another
 * sign-in produced exactly the same output: the CLI does not check `state`. */
export const INVALID_GRANT_OUTPUT =
  '\ncouldn\'t log in: token exchange failed: oauth2: "invalid_grant" "Bad Request"\n'

/** After stdin was closed without a line; exit code 1, immediately. */
export const NO_CODE_OUTPUT = '\nlogin cancelled: no authorization code was entered\n'

/** Not observed; see the file comment. Exit code 0. */
export const SUCCESS_OUTPUT = '\nLogged in as fixture-user@example.com.\n'

/** The file 1.5.21 keeps the sign-in in once file storage is forced, inside
 * the app-data folder (`antigravityTokenPath`). Observed with strace under
 * both `antigravity-acp` and `antigravity-cli`: the ACP server opens it at
 * startup, and the ACP `logout` request unlinks it together with
 * `cache/acp-auth-state.json`. */
export const RECORDED_TOKEN_FILE_NAME = 'antigravity-oauth-token'

/** The ACP `initialize` result's capabilities from 1.5.21, trimmed to what
 * sign-out reads. */
export const RECORDED_INITIALIZE_RESULT = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    auth: { logout: {} },
  },
  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.21' },
  authMethods: [
    { id: 'oauth-personal', name: 'Log in with Google' },
    { id: 'oauth-business', name: 'Log in with Gemini Enterprise' },
    { id: 'gemini-api-key', name: 'Gemini API key' },
    { id: 'agent-platform', name: 'Gemini Enterprise Agent Platform' },
  ],
} as const
