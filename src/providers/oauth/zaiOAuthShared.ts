/**
 * Shared constants for the Z.ai Coding Plan login, done the way ZCode 4.0.0 (Z.ai's
 * desktop app) does it — see `docs/tech/zai-coding-plan/wire-format.md`.
 *
 * The login is a polling flow on zcode.z.ai: no loopback server, no device code. Its
 * result is a one-hour Z.ai token that buys a 180-day business token on api.z.ai,
 * which in turn mints the ~5 h access token the Coding Plan API takes as a key.
 *
 * `CLAUDIN_ZAI_ZCODE_VERSION` overrides the ZCode version every hop advertises.
 */

import { decodeJwtExpiry } from 'src/platform/bridge/jwtUtils.js'

export const ZCODE_ORIGIN = 'https://zcode.z.ai'
const ZAI_API_ORIGIN = 'https://api.z.ai'

export const ZAI_OAUTH_CLI_INIT_URL = `${ZCODE_ORIGIN}/api/v1/oauth/cli/init`
export const ZAI_OAUTH_CLI_POLL_URL = `${ZCODE_ORIGIN}/api/v1/oauth/cli/poll`
export const ZAI_BUSINESS_LOGIN_URL = `${ZAI_API_ORIGIN}/api/auth/z/login`
export const ZAI_CUSTOMER_INFO_URL = `${ZAI_API_ORIGIN}/api/biz/customer/getCustomerInfo`
export const ZAI_QUOTA_LIMIT_URL = `${ZAI_API_ORIGIN}/api/monitor/usage/quota/limit`

/** The `provider` the login is started for: Z.ai international. */
export const ZAI_OAUTH_PROVIDER = 'zai'

/** The base URL a Z.ai OAuth profile keeps: the Coding Plan's chat endpoint. */
export const ZAI_CODING_PLAN_BASE_URL = 'https://api.z.ai/api/coding/paas/v4'
/** ZCode's Coding Plan models (its CDN provider config, revision 48), primary first. */
export const ZAI_CODING_PLAN_MODEL_LIST = 'glm-5.4, glm-5.3, glm-5.3-flash'

const ZCODE_VERSION_DEFAULT = '4.0.0'
/** The API key ZCode creates in the account's project and mints access tokens from. */
export const ZCODE_API_KEY_NAME = 'zcode-api-key'
export const ZCODE_CLIENT_TYPE = 'zcode'
/** `usageScene` of a Coding Plan key (ZCode's `{CODING_PLAN: 1, STANDARD: 2}`). */
export const ZAI_CODING_PLAN_USAGE_SCENE = 1
/** The names Z.ai gives an account's default organization and project. */
export const ZAI_DEFAULT_ORGANIZATION_NAME = '默认机构'
export const ZAI_DEFAULT_PROJECT_NAME = '默认项目'
/** Every Z.ai request gives up after this long. */
export const ZAI_REQUEST_TIMEOUT_MS = 15_000

export function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
}

export function getZcodeVersion(env: NodeJS.ProcessEnv = process.env): string {
  return asTrimmedString(env.CLAUDIN_ZAI_ZCODE_VERSION) ?? ZCODE_VERSION_DEFAULT
}

export function zaiApiKeysUrl(location: { organizationId: string; projectId: string }): string {
  return `${ZAI_API_ORIGIN}/api/biz/v1/organization/${encodeURIComponent(location.organizationId)}/projects/${encodeURIComponent(location.projectId)}/api_keys`
}

export function parseJwtExpiryMs(token: string): number | undefined {
  const exp = decodeJwtExpiry(token)
  return exp === null || !Number.isFinite(exp) ? undefined : exp * 1000
}
