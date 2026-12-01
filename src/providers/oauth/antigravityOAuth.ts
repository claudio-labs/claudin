/**
 * "Sign in with Google" for Antigravity: an authorization-code flow with
 * PKCE in the browser, the code caught on a loopback callback, then the
 * account's e-mail from `oauth2/v2/userinfo`, the call agy makes after
 * signing in. The token and userinfo requests go out on the agy HTTP client,
 * as Go's oauth2 package writes them.
 */
import { AuthCodeListener } from 'src/providers/oauth/auth-code-listener.js'
import {
  credentialsFromTokenResponse,
  type AntigravityCredentialBlob,
} from 'src/providers/oauth/antigravityCredentials.js'
import {
  ANTIGRAVITY_NO_OAUTH_CLIENT,
  ANTIGRAVITY_OAUTH_AUTHORIZE_URL,
  ANTIGRAVITY_OAUTH_CALLBACK_PATH,
  ANTIGRAVITY_OAUTH_SCOPES,
  ANTIGRAVITY_OAUTH_TOKEN_URL,
  ANTIGRAVITY_OAUTH_USER_AGENT,
  ANTIGRAVITY_USERINFO_URL,
  antigravityRedirectUri,
  asTrimmedString,
  getAntigravityOAuthCallbackPort,
  goFormBody,
  googleTokenErrorMessage,
  type AntigravityOAuthClient,
  type GoogleTokenResponse,
} from 'src/providers/oauth/antigravityOAuthShared.js'
import { generateCodeChallenge, generateCodeVerifier, generateState } from 'src/providers/oauth/crypto.js'
import { antigravityFetch, type AntigravityHttpRequest } from 'src/providers/shims/gemini/antigravity/antigravityHttp.js'
import { logForDebugging } from 'src/shared/debug.js'
import { ClaudeError } from 'src/shared/errors.js'

const CANCELLED = 'Antigravity sign-in was cancelled.'
const HTML_SPECIAL_RE = /[&<>"']/g

type AntigravityFetch = (req: AntigravityHttpRequest) => Promise<Response>

export function buildAntigravityAuthorizeUrl(options: {
  clientId: string
  port: number
  codeChallenge: string
  state: string
}): string {
  const url = new URL(ANTIGRAVITY_OAUTH_AUTHORIZE_URL)
  // golang.org/x/oauth2's AuthCodeURL: url.Values, so sorted by key.
  url.search = goFormBody({
    access_type: 'offline',
    client_id: options.clientId,
    code_challenge: options.codeChallenge,
    code_challenge_method: 'S256',
    prompt: 'consent',
    redirect_uri: antigravityRedirectUri(options.port),
    response_type: 'code',
    scope: ANTIGRAVITY_OAUTH_SCOPES.join(' '),
    state: options.state,
  })
  return url.toString()
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>${title}</title><style>body { font-family: sans-serif; padding: 32px; line-height: 1.5; color: #111827; }</style></head><body><h1>${title}</h1><p>${body}</p></body></html>`
}

function escapeHtml(text: string): string {
  return text.replace(HTML_SPECIAL_RE, c => `&#${c.charCodeAt(0)};`)
}

async function exchangeCode(
  client: AntigravityOAuthClient,
  code: string,
  verifier: string,
  port: number,
  signal: AbortSignal,
  fetchFn: AntigravityFetch,
): Promise<GoogleTokenResponse> {
  const response = await fetchFn({
    method: 'POST',
    url: ANTIGRAVITY_OAUTH_TOKEN_URL,
    userAgent: ANTIGRAVITY_OAUTH_USER_AGENT,
    contentType: 'application/x-www-form-urlencoded',
    body: goFormBody({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      code,
      code_verifier: verifier,
      grant_type: 'authorization_code',
      redirect_uri: antigravityRedirectUri(port),
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(googleTokenErrorMessage('sign-in', response.status, text))
  return JSON.parse(text) as GoogleTokenResponse
}

/** The signed-in account's e-mail, or undefined (logged) when userinfo does not answer. */
export async function fetchGoogleAccountEmail(
  accessToken: string,
  fetchFn: AntigravityFetch = req => antigravityFetch(req),
): Promise<string | undefined> {
  try {
    const response = await fetchFn({
      method: 'GET',
      url: ANTIGRAVITY_USERINFO_URL,
      userAgent: ANTIGRAVITY_OAUTH_USER_AGENT,
      authorization: `Bearer ${accessToken}`,
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) {
      logForDebugging(`[antigravity] userinfo answered ${response.status}`, { level: 'warn' })
      return undefined
    }
    const body = (await response.json()) as { email?: unknown } | null
    return asTrimmedString(body?.email)
  } catch (error) {
    logForDebugging(`[antigravity] userinfo failed: ${error instanceof Error ? error.message : String(error)}`, { level: 'warn' })
    return undefined
  }
}

export class AntigravityOAuthService {
  private listener: AuthCodeListener | null = null
  private exchangeAbort: AbortController | null = null
  private readonly fetchFn: AntigravityFetch

  /** `deps.fetch` stands in for the agy HTTP client on the token exchange and userinfo. */
  constructor(deps: { fetch?: AntigravityFetch } = {}) {
    this.fetchFn = deps.fetch ?? (req => antigravityFetch(req))
  }

  /**
   * Opens the browser through `openUrl` and resolves with the signed-in login.
   * `client` is the pair the caller resolved (the profile's, the env's, or
   * the one typed at the client step).
   */
  async startOAuthFlow(openUrl: (url: string) => Promise<void>, client: AntigravityOAuthClient): Promise<AntigravityCredentialBlob> {
    // Before the listener: without a client there is nothing to sign in with.
    if (!client.clientId.trim() || !client.clientSecret.trim()) throw new ClaudeError(ANTIGRAVITY_NO_OAUTH_CLIENT)
    const verifier = generateCodeVerifier()
    const callbackPort = getAntigravityOAuthCallbackPort()
    const listener = new AuthCodeListener(ANTIGRAVITY_OAUTH_CALLBACK_PATH)
    this.listener = listener
    let port: number
    try {
      port = await listener.start(callbackPort)
    } catch (error) {
      this.listener = null
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('EADDRINUSE') || message.includes(String(callbackPort))) {
        throw new Error(
          `Antigravity sign-in needs localhost:${callbackPort} for its callback. Close the app using that port (an Antigravity login in progress, for one) and try again.`,
        )
      }
      throw error
    }

    try {
      const state = generateState()
      const authUrl = buildAntigravityAuthorizeUrl({
        clientId: client.clientId,
        port,
        codeChallenge: await generateCodeChallenge(verifier),
        state,
      })
      const code = await listener.waitForAuthorization(state, () => openUrl(authUrl))
      const abort = new AbortController()
      this.exchangeAbort = abort
      const tokens = await exchangeCode(client, code, verifier, port, abort.signal, this.fetchFn)
      if (this.listener !== listener) throw new Error(CANCELLED)
      const credentials = credentialsFromTokenResponse(tokens)
      if (!credentials.refreshToken) throw new Error('Antigravity sign-in returned no refresh token.')
      const email = await fetchGoogleAccountEmail(credentials.accessToken, this.fetchFn)
      listener.handleSuccessRedirect([], res => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(page('Antigravity sign-in complete', 'You can return to Claudin now.'))
      })
      return { ...credentials, ...(email && { email }) }
    } catch (error) {
      const resolved = this.listener === listener ? error : new Error(CANCELLED)
      if (listener.hasPendingResponse()) {
        const message = resolved instanceof Error ? resolved.message : String(resolved)
        const cancelled = message === CANCELLED
        listener.handleErrorRedirect(res => {
          res.writeHead(cancelled ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(
            cancelled
              ? page('Antigravity sign-in cancelled', 'You can close this window and retry in Claudin.')
              : page('Antigravity sign-in failed', escapeHtml(message)),
          )
        })
      }
      throw resolved
    } finally {
      this.cleanup()
    }
  }

  cleanup(): void {
    const cancelled = new Error(CANCELLED)
    this.exchangeAbort?.abort(cancelled)
    this.exchangeAbort = null
    if (this.listener?.hasPendingResponse()) {
      this.listener.handleErrorRedirect(res => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(page('Antigravity sign-in cancelled', 'You can close this window and retry in Claudin.'))
      })
    }
    this.listener?.cancelPendingAuthorization(cancelled)
    this.listener = null
  }
}
