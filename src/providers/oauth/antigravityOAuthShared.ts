/**
 * The Google sign-in Antigravity uses. The client is the Antigravity
 * installed-app OAuth client (the IDE's; the agy binary carries it with two
 * others), and the scopes are the ones that binary asks for. The redirect is
 * a loopback on 51121 at `/oauth-callback`, the one opencode-antigravity-auth
 * uses with this client.
 *
 * The client's id and secret live in the Antigravity profile, as
 * `extras.oauthClientId` / `oauthClientSecret` in config.json: the sign-in
 * asks for them when neither the profile nor the environment has a pair, and
 * the pair that issued the login is the one kept there and used for every
 * refresh. ANTIGRAVITY_OAUTH_CLIENT_ID / ANTIGRAVITY_OAUTH_CLIENT_SECRET are
 * the fallback for a profile without one. Not in this source: GitHub's push
 * protection refuses a Google client secret in the repository, though an
 * installed-app client's secret is not confidential (Google's OAuth docs for
 * installed apps say so) and every copy of the app carries this one.
 */
import type { ProviderProfileExtras } from 'src/platform/config/config.js'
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

export const ANTIGRAVITY_NO_OAUTH_CLIENT =
  'Antigravity has no OAuth client: sign in again from /provider → Google → Sign in with Google (Antigravity) and enter it, or set ANTIGRAVITY_OAUTH_CLIENT_ID and ANTIGRAVITY_OAUTH_CLIENT_SECRET.'

const CLIENT_ID_RE = /^[^\s.]\S*\.apps\.googleusercontent\.com$/

function clientPair(clientId: unknown, clientSecret: unknown): AntigravityOAuthClient | undefined {
  const id = asTrimmedString(clientId)
  const secret = asTrimmedString(clientSecret)
  return id && secret ? { clientId: id, clientSecret: secret } : undefined
}

/** The pair a profile keeps: the one that issued its login. */
export function antigravityClientFromExtras(extras: ProviderProfileExtras | undefined): AntigravityOAuthClient | undefined {
  return clientPair(extras?.oauthClientId, extras?.oauthClientSecret)
}

/** ANTIGRAVITY_OAUTH_CLIENT_ID and _SECRET, both set; one alone counts as unset. */
export function antigravityClientFromEnv(env: NodeJS.ProcessEnv = process.env): AntigravityOAuthClient | undefined {
  return clientPair(env.ANTIGRAVITY_OAUTH_CLIENT_ID, env.ANTIGRAVITY_OAUTH_CLIENT_SECRET)
}

/** The profile's pair, else the env pair; an error naming both fixes when neither has one. */
export function resolveAntigravityOAuthClient(options: {
  extras: ProviderProfileExtras | undefined
  env?: NodeJS.ProcessEnv
}): AntigravityOAuthClient {
  const client = antigravityClientFromExtras(options.extras) ?? antigravityClientFromEnv(options.env)
  if (!client) throw new ClaudeError(ANTIGRAVITY_NO_OAUTH_CLIENT)
  return client
}

/** Where the pair comes from, for /provider doctor — never the values. */
export function antigravityOAuthClientSource(
  extras: ProviderProfileExtras | undefined,
  env: NodeJS.ProcessEnv = process.env,
): 'profile' | 'env' | undefined {
  if (antigravityClientFromExtras(extras)) return 'profile'
  return antigravityClientFromEnv(env) ? 'env' : undefined
}

/** A Google installed-app client id, `<project>-<hash>.apps.googleusercontent.com`. */
export function isAntigravityOAuthClientId(value: string): boolean {
  return CLIENT_ID_RE.test(value.trim())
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
