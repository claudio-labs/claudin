/**
 * The Google sign-in Antigravity uses. The client is the Antigravity
 * installed-app OAuth client (the IDE's; the agy binary carries it with two
 * others), and the scopes are the ones that binary asks for. The redirect is
 * a loopback on 51121 at `/oauth-callback`, the one opencode-antigravity-auth
 * uses with this client.
 *
 * The client's id and secret come from the environment
 * (ANTIGRAVITY_OAUTH_CLIENT_ID / ANTIGRAVITY_OAUTH_CLIENT_SECRET), not from
 * this source: GitHub's push protection refuses a Google client secret in the
 * repository, though an installed-app client's secret is not confidential
 * (Google's OAuth docs for installed apps say so) and every copy of the app
 * carries this one.
 */
import { GO_HTTP_CLIENT_USER_AGENT } from 'src/providers/shims/gemini/antigravity/identity.js'
import { ClaudeError } from 'src/shared/errors.js'

export const ANTIGRAVITY_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
] as const
export const ANTIGRAVITY_OAUTH_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
export const ANTIGRAVITY_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const ANTIGRAVITY_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo'
export const ANTIGRAVITY_OAUTH_CALLBACK_PATH = '/oauth-callback'
export const DEFAULT_ANTIGRAVITY_OAUTH_CALLBACK_PORT = 51121
/** Go's oauth2 package sends its own requests with net/http's default agent. */
export const ANTIGRAVITY_OAUTH_USER_AGENT = GO_HTTP_CLIENT_USER_AGENT

export type AntigravityOAuthClient = { clientId: string; clientSecret: string }

/** The Antigravity app's OAuth client, from the environment; an error naming both variables when either is missing. */
export function getAntigravityOAuthClient(env: NodeJS.ProcessEnv = process.env): AntigravityOAuthClient {
  const clientId = asTrimmedString(env.ANTIGRAVITY_OAUTH_CLIENT_ID)
  const clientSecret = asTrimmedString(env.ANTIGRAVITY_OAUTH_CLIENT_SECRET)
  if (!clientId || !clientSecret) {
    throw new ClaudeError(
      "Antigravity sign-in needs the Antigravity app's OAuth client: set ANTIGRAVITY_OAUTH_CLIENT_ID and ANTIGRAVITY_OAUTH_CLIENT_SECRET.",
    )
  }
  return { clientId, clientSecret }
}

export function getAntigravityOAuthCallbackPort(env: NodeJS.ProcessEnv = process.env): number {
  const port = Number(env.ANTIGRAVITY_OAUTH_CALLBACK_PORT)
  return Number.isInteger(port) && port >= 0 && port <= 65535 && env.ANTIGRAVITY_OAUTH_CALLBACK_PORT?.trim()
    ? port
    : DEFAULT_ANTIGRAVITY_OAUTH_CALLBACK_PORT
}

export function antigravityRedirectUri(port: number): string {
  return `http://localhost:${port}${ANTIGRAVITY_OAUTH_CALLBACK_PATH}`
}

/**
 * A form body in Go's `url.Values.Encode()` order (keys sorted), which is how
 * golang.org/x/oauth2 writes the token requests.
 */
export function goFormBody(values: Record<string, string>): string {
  const params = new URLSearchParams()
  for (const key of Object.keys(values).sort()) params.append(key, values[key]!)
  return params.toString()
}

export type GoogleTokenResponse = {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  id_token?: string
  scope?: string
  token_type?: string
}

export function asTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** Google's token error body: `{"error":"invalid_grant","error_description":"…"}`. */
export function googleTokenErrorMessage(action: string, status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>
    const code = asTrimmedString(parsed.error)
    const description = asTrimmedString(parsed.error_description)
    if (code) return `Antigravity ${action} failed (${code})${description ? `: ${description}` : ''}`
  } catch {
    // not JSON
  }
  const text = bodyText.trim()
  return text ? `Antigravity ${action} failed with status ${status}: ${text}` : `Antigravity ${action} failed with status ${status}.`
}
