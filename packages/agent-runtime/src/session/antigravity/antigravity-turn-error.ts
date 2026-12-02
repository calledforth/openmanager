import type { ProviderProblem } from '@agentpack/contract'
import {
  antigravityErrorHead,
  antigravityQuotaFailure,
  type AntigravityQuotaFailure,
} from './antigravity-usage-limits.js'

/**
 * What an error step a turn ended on means for the user.
 *
 * Antigravity reports every upstream failure as an ordinary reply and
 * `end_turn`; only its session log's last step says the turn failed. Left as
 * is, the user sees a turn that silently did nothing. Each such turn fails
 * with the CLI's own message, bounded and stripped of control characters,
 * and a problem code the host knows how to present.
 */
// Ported from T3 Code (MIT): apps/server/src/provider/acp/AntigravityTurnOutcome.ts.

export type AntigravityTurnError = {
  message: string
  problem: ProviderProblem
  /** Set when the error is about the plan's limits. */
  quota?: AntigravityQuotaFailure
}

// The Go harness's rendering of a Google API error. Status is a gRPC code, or
// an HTTP status line such as "502 Bad Gateway". A message stops at the next
// error, so each start scans its own span and the match stays linear.
const API_ERROR =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).){1,2000}), Status: ([A-Z_]+|\d{3}[^,\n]{0,64})/s
// 1.5 with a Google account: "STATUS (code NNN): message".
const STATUS_ERROR = /(?<![A-Z_])([A-Z_]{3,40}) \(code (\d{3})\): ([^\p{Cc}]{1,2000})/u
// Claude rejects a saved thinking block without a valid signature; it sits in
// the CLI's history, so every later prompt in that conversation fails the same way.
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/
const VALIDATION_REQUIRED = /"reason"\s*:\s*"VALIDATION_REQUIRED"/
const VALIDATION_URL =
  /"validation_url"\s*:\s*"(https:\/\/accounts\.google\.com\/[^"\s\\]{1,1500})"/
const MAX_DETAIL = 300

const QUOTA_MESSAGE = 'You have reached your Antigravity quota for this model.'
const RATE_LIMIT_MESSAGE = 'Antigravity is rate limited right now.'
const GENERIC_MESSAGE = 'Antigravity stopped this turn because of an error.'

/** The error step's text as a turn failure. `nowMs` anchors a relative reset. */
export function antigravityTurnError(errorText: string, nowMs?: number): AntigravityTurnError {
  const head = antigravityErrorHead(typeof errorText === 'string' ? errorText : '')
  const api = apiError(head)
  const detail = api ? clean(api.message) : undefined
  const quota = antigravityQuotaFailure(head, nowMs)
  if (quota) {
    const problem: ProviderProblem = {
      code: quota.kind === 'quota' ? 'usage_limit' : 'rate_limited',
      ...(quota.kind === 'rate_limit' ? { action: 'retry' as const } : {}),
      ...(quota.resetsAt ? { resetsAt: quota.resetsAt } : {}),
      ...(detail ? { detail } : {}),
    }
    return {
      message: quota.kind === 'quota' ? QUOTA_MESSAGE : RATE_LIMIT_MESSAGE,
      problem,
      quota,
    }
  }
  if (INVALID_THINKING_SIGNATURE.test(head))
    return {
      message: "Antigravity's saved conversation can no longer be sent to the model.",
      problem: {
        code: 'unknown',
        detail: 'Start a new chat to continue; this conversation keeps failing the same way.',
      },
    }
  if (VALIDATION_REQUIRED.test(head)) {
    // Only where to go: the link's query carries a one-time flow token that
    // has no place in a transcript or a log.
    const page = validationPage(VALIDATION_URL.exec(head)?.[1])
    return {
      message: 'Verify your Google account, then retry this turn.',
      problem: {
        code: 'unauthorized',
        detail: page
          ? `Open ${page} in a browser signed in to that account, or run agy in a terminal to get the link.`
          : 'Run agy in a terminal, or sign in at accounts.google.com, to verify it.',
      },
    }
  }
  if (!api) return { message: GENERIC_MESSAGE, problem: { code: 'unknown' } }
  const status = api.httpStatus
  const code: ProviderProblem['code'] =
    status === 503 || api.status === 'UNAVAILABLE'
      ? 'overloaded'
      : status >= 500
        ? 'server_error'
        : status === 401 || api.status === 'UNAUTHENTICATED'
          ? 'unauthorized'
          : 'unknown'
  return {
    message: detail ? `Antigravity stopped this turn: ${detail}` : GENERIC_MESSAGE,
    problem: {
      code,
      ...(code === 'overloaded' || code === 'server_error' ? { action: 'retry' as const } : {}),
      ...(detail ? { detail } : {}),
    },
  }
}

function apiError(
  head: string,
): { httpStatus: number; message: string; status: string } | undefined {
  const api = API_ERROR.exec(head)
  if (api) return { httpStatus: Number(api[1]), message: api[2]!, status: api[3]!.trim() }
  const status = STATUS_ERROR.exec(head)
  if (status) return { httpStatus: Number(status[2]), message: status[3]!, status: status[1]! }
  return undefined
}

/** The verification link's origin and path, without its query or fragment. */
function validationPage(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && parsed.hostname === 'accounts.google.com'
      ? `${parsed.origin}${parsed.pathname}`
      : undefined
  } catch {
    return undefined
  }
}

function clean(message: string): string | undefined {
  const text = message
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return undefined
  return text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL - 1)}…` : text
}
