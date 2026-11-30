/**
 * The Z.ai Coding Plan token chain, hop by hop as ZCode 4.0.0 runs it
 * (`docs/tech/zai-coding-plan/wire-format.md`):
 *
 *  1. `startZaiLogin` — zcode.z.ai opens a login flow for a poll token the client made up,
 *     and answers with the chat.z.ai authorize URL the user opens.
 *  2. `pollZaiLogin` — the same poll token reads the flow until the user has signed in;
 *     the result is a one-hour Z.ai token with no refresh token.
 *  3. `exchangeZaiBusinessToken` — api.z.ai trades it for a 180-day business token.
 *  4. `resolveZaiProjectKey` — the account's default organization and project, and the
 *     `zcode-api-key` key in it (created when missing).
 *  5. `mintZaiAccessToken` — a ~5 h access token for that key, which the Coding Plan
 *     API takes as an API key. Re-minted from the business token, no browser.
 *
 * Every function takes its `fetch`, so the chain is tested hop by hop without a mock.
 */

import { randomBytes } from 'crypto'
import { buildZaiBizHeaders, buildZcodeHostHeaders } from 'src/providers/oauth/zaiHeaders.js'
import {
  asTrimmedString,
  getZcodeVersion,
  parseJwtExpiryMs,
  ZAI_BUSINESS_LOGIN_URL,
  ZAI_CODING_PLAN_USAGE_SCENE,
  ZAI_CUSTOMER_INFO_URL,
  ZAI_DEFAULT_ORGANIZATION_NAME,
  ZAI_DEFAULT_PROJECT_NAME,
  ZAI_OAUTH_CLI_INIT_URL,
  ZAI_OAUTH_CLI_POLL_URL,
  ZAI_OAUTH_PROVIDER,
  zaiApiKeysUrl,
  ZCODE_API_KEY_NAME,
  ZCODE_CLIENT_TYPE,
} from 'src/providers/oauth/zaiOAuthShared.js'

const REQUEST_TIMEOUT_MS = 15_000
const DEFAULT_POLL_INTERVAL_MS = 2_000
const MIN_POLL_INTERVAL_MS = 1_000
const DEFAULT_LOGIN_WINDOW_MS = 5 * 60 * 1000
// The business token lives 180 days; the access token about 5 h.
const DEFAULT_BUSINESS_TOKEN_TTL_MS = 180 * 24 * 60 * 60 * 1000
const DEFAULT_ACCESS_TOKEN_TTL_MS = 5 * 60 * 60 * 1000

type FetchOptions = { fetchImpl?: typeof fetch; signal?: AbortSignal }

/** A Z.ai answer that was not a success, with the HTTP status the store branches on. */
export class ZaiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'ZaiRequestError'
  }
}

export type ZaiLoginFlow = {
  flowId: string
  pollToken: string
  authorizeUrl: string
  /** Epoch-ms after which the flow is dead. */
  expiresAt: number
  pollIntervalMs: number
}

export type ZaiLoginResult = {
  zaiAccessToken: string
  userId?: string
  email?: string
  name?: string
}

export type ZaiToken = { token: string; expiresAt: number }

export type ZaiProjectKey = { organizationId: string; projectId: string; apiKeyId: string }

function signalWithTimeout(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
}

/**
 * Read a Z.ai JSON envelope. zcode.z.ai answers `{code: 0, data}`, api.z.ai `{code: 200,
 * data, success}`; anything else throws with the server's `msg`.
 */
export async function readZaiEnvelope(response: Response, what: string): Promise<unknown> {
  const text = await response.text().catch(() => '')
  let body: Record<string, unknown> | undefined
  try {
    body = asRecord(JSON.parse(text))
  } catch {
    body = undefined
  }
  const code = body?.code
  const ok = code === 0 || code === 200 || code === '0' || code === '200'
  if (response.ok && ok && body?.success !== false) return body?.data
  const detail = asTrimmedString(body?.msg) ?? asTrimmedString(text)
  throw new ZaiRequestError(
    `${what} failed (${response.status}${code !== undefined && !ok ? `, code ${String(code)}` : ''})${detail ? `: ${detail}` : ''}`,
    response.status,
  )
}

function expiryFrom(token: string, expiresInSec: unknown, fallbackMs: number, now: number): number {
  const fromBody =
    typeof expiresInSec === 'number' && Number.isFinite(expiresInSec) && expiresInSec > 0
      ? now + expiresInSec * 1000
      : undefined
  const candidates = [parseJwtExpiryMs(token), fromBody].filter((v): v is number => v !== undefined)
  return candidates.length > 0 ? Math.min(...candidates) : now + fallbackMs
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Hop 1: open a login flow. The poll token is ours: 32 random bytes, as ZCode makes it. */
export async function startZaiLogin(options?: FetchOptions): Promise<ZaiLoginFlow> {
  const fetchFn = options?.fetchImpl ?? fetch
  const pollToken = randomBytes(32).toString('hex')
  const response = await fetchFn(ZAI_OAUTH_CLI_INIT_URL, {
    method: 'POST',
    headers: {
      ...(await buildZcodeHostHeaders()),
      Authorization: `Bearer ${pollToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ provider: ZAI_OAUTH_PROVIDER }),
    signal: signalWithTimeout(options?.signal),
  })
  const data = asRecord(await readZaiEnvelope(response, 'Z.ai login start'))
  const flowId = asTrimmedString(data?.flow_id)
  const authorizeUrl = asTrimmedString(data?.authorize_url)
  if (!flowId || !authorizeUrl || !authorizeUrl.startsWith('https://')) {
    throw new Error('Z.ai login start answered without a flow id or an https authorize URL.')
  }
  const expiresAtSec = data?.expires_at
  const intervalSec = data?.poll_interval_sec
  return {
    flowId,
    pollToken,
    authorizeUrl,
    expiresAt:
      typeof expiresAtSec === 'number' && Number.isFinite(expiresAtSec)
        ? expiresAtSec * 1000
        : Date.now() + DEFAULT_LOGIN_WINDOW_MS,
    pollIntervalMs:
      typeof intervalSec === 'number' && Number.isFinite(intervalSec)
        ? Math.max(intervalSec * 1000, MIN_POLL_INTERVAL_MS)
        : DEFAULT_POLL_INTERVAL_MS,
  }
}

/** Hop 2: poll the flow until the user signed in, it failed, or it expired. */
export async function pollZaiLogin(
  flow: ZaiLoginFlow,
  options?: FetchOptions & {
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
    now?: () => number
  },
): Promise<ZaiLoginResult> {
  const fetchFn = options?.fetchImpl ?? fetch
  const sleep = options?.sleep ?? defaultSleep
  const now = options?.now ?? Date.now
  const url = `${ZAI_OAUTH_CLI_POLL_URL}/${encodeURIComponent(flow.flowId)}`

  while (now() < flow.expiresAt) {
    if (options?.signal?.aborted) throw new Error('Z.ai login was cancelled.')
    const response = await fetchFn(url, {
      method: 'GET',
      headers: { ...(await buildZcodeHostHeaders()), Authorization: `Bearer ${flow.pollToken}` },
      signal: signalWithTimeout(options?.signal),
    })
    const data = asRecord(await readZaiEnvelope(response, 'Z.ai login poll'))
    const status = data?.status
    if (status === 'ready') {
      const zaiAccessToken = asTrimmedString(asRecord(data?.[ZAI_OAUTH_PROVIDER])?.access_token)
      if (!zaiAccessToken) throw new Error('Z.ai login finished without a Z.ai access token.')
      const user = asRecord(data?.user)
      return {
        zaiAccessToken,
        userId: asTrimmedString(user?.user_id),
        email: asTrimmedString(user?.email),
        name: asTrimmedString(user?.name),
      }
    }
    if (status === 'failed') throw new Error('Z.ai login failed. Try again.')
    await sleep(Math.min(flow.pollIntervalMs, Math.max(0, flow.expiresAt - now())), options?.signal)
  }
  throw new Error('Z.ai login expired before it finished. Try again.')
}

/** Hop 3: the one-hour Z.ai token buys the 180-day business token. */
export async function exchangeZaiBusinessToken(
  zaiAccessToken: string,
  options?: FetchOptions,
): Promise<ZaiToken> {
  const fetchFn = options?.fetchImpl ?? fetch
  const response = await fetchFn(ZAI_BUSINESS_LOGIN_URL, {
    method: 'POST',
    headers: buildZaiBizHeaders(),
    body: JSON.stringify({ token: zaiAccessToken }),
    signal: signalWithTimeout(options?.signal),
  })
  const data = asRecord(await readZaiEnvelope(response, 'Z.ai account login'))
  const token = asTrimmedString(data?.access_token) ?? asTrimmedString(data?.accessToken)
  if (!token) throw new Error('Z.ai account login answered without a token.')
  return { token, expiresAt: expiryFrom(token, data?.expires_in, DEFAULT_BUSINESS_TOKEN_TTL_MS, Date.now()) }
}

function pickByName<T>(items: readonly T[], nameOf: (item: T) => unknown, wanted: string): T | undefined {
  return items.find(item => String(nameOf(item) ?? '').includes(wanted)) ?? items[0]
}

/** Hop 4: the default organization and project, and the `zcode-api-key` key in it. */
export async function resolveZaiProjectKey(
  businessToken: string,
  options?: FetchOptions,
): Promise<ZaiProjectKey> {
  const fetchFn = options?.fetchImpl ?? fetch
  // getCustomerInfo takes the token bare; the key endpoints take it as a bearer.
  const customer = asRecord(
    await readZaiEnvelope(
      await fetchFn(ZAI_CUSTOMER_INFO_URL, {
        method: 'GET',
        headers: buildZaiBizHeaders(businessToken),
        signal: signalWithTimeout(options?.signal),
      }),
      'Z.ai account lookup',
    ),
  )
  const organizations = (Array.isArray(customer?.organizations) ? customer.organizations : [])
    .map(asRecord)
    .filter((org): org is Record<string, unknown> => !!asTrimmedString(org?.organizationId))
  const organization = pickByName(organizations, org => org.organizationName, ZAI_DEFAULT_ORGANIZATION_NAME)
  const projects = (Array.isArray(organization?.projects) ? organization.projects : [])
    .map(asRecord)
    .filter((project): project is Record<string, unknown> => !!asTrimmedString(project?.projectId))
  const project = pickByName(projects, p => p.projectName, ZAI_DEFAULT_PROJECT_NAME)
  const organizationId = asTrimmedString(organization?.organizationId)
  const projectId = asTrimmedString(project?.projectId)
  if (!organizationId || !projectId) {
    throw new Error('Z.ai account has no organization or project to hold a Coding Plan key.')
  }

  const keysUrl = zaiApiKeysUrl({ organizationId, projectId })
  const listed = await readZaiEnvelope(
    await fetchFn(keysUrl, {
      method: 'GET',
      headers: buildZaiBizHeaders(`Bearer ${businessToken}`),
      signal: signalWithTimeout(options?.signal),
    }),
    'Z.ai key list',
  )
  const existing = (Array.isArray(listed) ? listed : [])
    .map(asRecord)
    .find(key => key?.name === ZCODE_API_KEY_NAME && asTrimmedString(key.apiKey))
  const key =
    existing ??
    asRecord(
      await readZaiEnvelope(
        await fetchFn(keysUrl, {
          method: 'POST',
          headers: buildZaiBizHeaders(`Bearer ${businessToken}`),
          body: JSON.stringify({ name: ZCODE_API_KEY_NAME, usageScene: ZAI_CODING_PLAN_USAGE_SCENE }),
          signal: signalWithTimeout(options?.signal),
        }),
        'Z.ai key creation',
      ),
    )
  const apiKeyId = asTrimmedString(key?.apiKey)
  if (!apiKeyId) throw new Error(`Z.ai did not return the ${ZCODE_API_KEY_NAME} key.`)
  return { organizationId, projectId, apiKeyId }
}

/**
 * Hop 5: a fresh access token for the key. A 401 means the business token is dead
 * (re-login); a 404 means the key is gone (resolve it again).
 */
export async function mintZaiAccessToken(
  businessToken: string,
  key: ZaiProjectKey,
  options?: FetchOptions,
): Promise<ZaiToken> {
  const fetchFn = options?.fetchImpl ?? fetch
  const response = await fetchFn(`${zaiApiKeysUrl(key)}/${encodeURIComponent(key.apiKeyId)}/access_tokens`, {
    method: 'POST',
    headers: buildZaiBizHeaders(`Bearer ${businessToken}`),
    body: JSON.stringify({ clientType: ZCODE_CLIENT_TYPE, clientVersion: getZcodeVersion() }),
    signal: signalWithTimeout(options?.signal),
  })
  const data = asRecord(await readZaiEnvelope(response, 'Z.ai access token'))
  if (data?.enabled === false) {
    throw new Error(`The Z.ai key ${ZCODE_API_KEY_NAME} is disabled; enable it at https://z.ai/manage-apikey/apikey-list.`)
  }
  const token = asTrimmedString(data?.accessToken)
  if (!token) throw new Error('Z.ai answered without an access token.')
  const expiresAtSec = data?.expiresAt
  const now = Date.now()
  return {
    token,
    expiresAt:
      typeof expiresAtSec === 'number' && Number.isFinite(expiresAtSec)
        ? Math.min(expiresAtSec * 1000, parseJwtExpiryMs(token) ?? Number.POSITIVE_INFINITY)
        : expiryFrom(token, data?.expiresIn, DEFAULT_ACCESS_TOKEN_TTL_MS, now),
  }
}

export type ZaiSession = {
  businessToken: string
  businessExpiresAt: number
  organizationId: string
  projectId: string
  apiKeyId: string
  accessToken: string
  expiresAt: number
  userId?: string
  email?: string
}

/** Hops 3-5 after a finished login: everything the session store keeps. */
export async function completeZaiLogin(login: ZaiLoginResult, options?: FetchOptions): Promise<ZaiSession> {
  const business = await exchangeZaiBusinessToken(login.zaiAccessToken, options)
  const key = await resolveZaiProjectKey(business.token, options)
  const access = await mintZaiAccessToken(business.token, key, options)
  return {
    businessToken: business.token,
    businessExpiresAt: business.expiresAt,
    ...key,
    accessToken: access.token,
    expiresAt: access.expiresAt,
    userId: login.userId,
    email: login.email,
  }
}

/** The whole login for the setup screen: start, hand the URL out, poll, complete. */
export class ZaiOAuthService {
  private abortController: AbortController | null = null

  constructor(private readonly fetchImpl?: typeof fetch) {}

  async startLogin(onAuthorizeUrl: (url: string) => void | Promise<void>): Promise<ZaiSession> {
    const abortController = new AbortController()
    this.abortController = abortController
    const options = { fetchImpl: this.fetchImpl, signal: abortController.signal }
    try {
      const flow = await startZaiLogin(options)
      await onAuthorizeUrl(flow.authorizeUrl)
      return await completeZaiLogin(await pollZaiLogin(flow, options), options)
    } finally {
      if (this.abortController === abortController) this.abortController = null
    }
  }

  cleanup(): void {
    this.abortController?.abort(new Error('Z.ai login was cancelled.'))
    this.abortController = null
  }
}
