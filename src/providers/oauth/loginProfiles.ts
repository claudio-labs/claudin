/**
 * The provider profile an OAuth login lives in, one row per kind of login: what
 * a new one starts with, and how to tell which profiles are of that kind.
 *
 * An account is a profile. Two accounts of one provider are two profiles, told
 * apart by a nickname in the profile's name (`Codex · work`), which is what the
 * footer, /usage and the provider lists already show.
 */
import type { ProviderProfile } from 'src/platform/config/config.js'
import type { AccountCredentials, AccountKind } from 'src/platform/secureStorage/index.js'
import {
  accountKindOf,
  accountProfileIds,
  readAccounts,
  type AccountWriteResult,
} from 'src/providers/oauth/accountStore.js'
import { clearAnthropicLogin } from 'src/providers/oauth/anthropicCredentials.js'
import { clearAntigravityCredentials } from 'src/providers/oauth/antigravityCredentials.js'
import { clearCodexCredentials } from 'src/providers/oauth/codexCredentials.js'
import { clearGithubModelsToken } from 'src/providers/oauth/githubModelsCredentials.js'
import { clearKimiCredentials } from 'src/providers/oauth/kimiCredentials.js'
import { clearXaiCredentials } from 'src/providers/oauth/xaiCredentials.js'
import { decodeJwtPayload } from 'src/providers/oauth/xaiOAuthShared.js'
import { clearZaiCredentials } from 'src/providers/oauth/zaiCredentials.js'
import {
  DEFAULT_CODEX_BASE_URL,
  DEFAULT_XAI_BASE_URL,
} from 'src/providers/presets/providerConfig.js'
import {
  getProviderPresetDefaults,
  getProviderProfiles,
  type ProviderProfileInput,
} from 'src/providers/presets/providerProfiles.js'
import { ANTIGRAVITY_BASE_URL } from 'src/providers/shims/gemini/antigravity/identity.js'
import { isAntigravityBaseUrl } from 'src/providers/shims/gemini/endpoints.js'
import {
  ANTIGRAVITY_PROVIDER_MODEL,
  ANTIGRAVITY_PROVIDER_NAME,
  CODEX_OAUTH_PROVIDER_MODEL,
  CODEX_OAUTH_PROVIDER_NAME,
  KIMI_OAUTH_BASE_URL,
  KIMI_OAUTH_PROVIDER_MODEL,
  KIMI_OAUTH_PROVIDER_NAME,
  XAI_OAUTH_PROVIDER_MODEL,
  XAI_OAUTH_PROVIDER_NAME,
  ZAI_OAUTH_BASE_URL,
  ZAI_OAUTH_PROVIDER_MODEL,
  ZAI_OAUTH_PROVIDER_NAME,
} from 'src/providers/ui/providerManagerConstants.js'
import { COMMON_HELP_ARGS, COMMON_INFO_ARGS } from 'src/shared/constants/xml.js'

export const GITHUB_COPILOT_MODEL = 'github:copilot'
export const GITHUB_COPILOT_BASE_URL = 'https://api.githubcopilot.com'

const ANTHROPIC = getProviderPresetDefaults('anthropic')

type LoginProfileSpec = {
  /** In front of a nickname, and of a number when there is none. */
  label: string
  /** What a new profile of this kind starts with. */
  defaults: ProviderProfileInput
  /** Whether a profile is one a login of this kind goes into, never one with the user's own key. */
  matches: (profile: ProviderProfile) => boolean
  clear: (profileId: string) => AccountWriteResult
}

function keylessOn(baseUrl: string): (profile: ProviderProfile) => boolean {
  return profile => profile.provider === 'openai' && profile.baseUrl === baseUrl && !profile.apiKey
}

export const LOGIN_PROFILES: Readonly<Record<AccountKind, LoginProfileSpec>> = {
  codex: {
    label: 'Codex',
    defaults: {
      provider: 'openai',
      name: CODEX_OAUTH_PROVIDER_NAME,
      baseUrl: DEFAULT_CODEX_BASE_URL,
      model: CODEX_OAUTH_PROVIDER_MODEL,
      apiKey: '',
    },
    matches: keylessOn(DEFAULT_CODEX_BASE_URL),
    clear: clearCodexCredentials,
  },
  xai: {
    label: 'Grok',
    defaults: {
      provider: 'openai',
      name: XAI_OAUTH_PROVIDER_NAME,
      baseUrl: DEFAULT_XAI_BASE_URL,
      model: XAI_OAUTH_PROVIDER_MODEL,
      apiKey: '',
    },
    matches: keylessOn(DEFAULT_XAI_BASE_URL),
    clear: clearXaiCredentials,
  },
  kimiCode: {
    label: 'Kimi',
    defaults: {
      provider: 'openai',
      name: KIMI_OAUTH_PROVIDER_NAME,
      baseUrl: KIMI_OAUTH_BASE_URL,
      model: KIMI_OAUTH_PROVIDER_MODEL,
      apiKey: '',
    },
    matches: keylessOn(KIMI_OAUTH_BASE_URL),
    clear: clearKimiCredentials,
  },
  antigravity: {
    label: 'Antigravity',
    defaults: {
      provider: 'gemini',
      name: ANTIGRAVITY_PROVIDER_NAME,
      baseUrl: ANTIGRAVITY_BASE_URL,
      model: ANTIGRAVITY_PROVIDER_MODEL,
      apiKey: '',
    },
    matches: profile => profile.provider === 'gemini' && isAntigravityBaseUrl(profile.baseUrl),
    clear: clearAntigravityCredentials,
  },
  zaiCodingPlan: {
    label: 'Z.AI',
    defaults: {
      provider: 'openai',
      name: ZAI_OAUTH_PROVIDER_NAME,
      baseUrl: ZAI_OAUTH_BASE_URL,
      model: ZAI_OAUTH_PROVIDER_MODEL,
      apiKey: '',
    },
    matches: keylessOn(ZAI_OAUTH_BASE_URL),
    clear: clearZaiCredentials,
  },
  githubModels: {
    label: 'Copilot',
    defaults: {
      provider: 'openai',
      name: 'GitHub Copilot',
      baseUrl: GITHUB_COPILOT_BASE_URL,
      model: GITHUB_COPILOT_MODEL,
      apiKey: '',
    },
    matches: profile => profile.provider === 'openai' && profile.extras?.githubToken !== undefined,
    clear: clearGithubModelsToken,
  },
  claudeAiOauth: {
    label: 'Anthropic',
    defaults: {
      provider: 'anthropic',
      name: ANTHROPIC.name,
      baseUrl: ANTHROPIC.baseUrl,
      model: ANTHROPIC.model,
      apiKey: '',
    },
    matches: profile => profile.provider === 'anthropic' && profile.baseUrl === ANTHROPIC.baseUrl && !profile.apiKey,
    clear: clearAnthropicLogin,
  },
}

/**
 * The accounts of this kind: every profile made for such a login, or holding
 * one. A profile with the user's own key is not an account, even with a login
 * left over from before: signing in to it would wipe the key.
 */
export function loginProfilesOf(
  kind: AccountKind,
  profiles: readonly ProviderProfile[] = getProviderProfiles(),
): ProviderProfile[] {
  const withLogin = new Set(accountProfileIds(kind))
  return profiles.filter(
    profile => LOGIN_PROFILES[kind].matches(profile) || (withLogin.has(profile.id) && !profile.apiKey),
  )
}

/** Forget the login of a deleted profile, whatever its kind. Other accounts stay. */
export function clearProfileLogin(profileId: string): AccountWriteResult {
  const kind = accountKindOf(profileId)
  if (!kind) return { success: true }
  const result = LOGIN_PROFILES[kind].clear(profileId)
  return result.success
    ? result
    : { ...result, warning: result.warning ?? `could not clear the ${LOGIN_PROFILES[kind].label} login` }
}

function emailOf(credentials: AccountCredentials[AccountKind]): string | undefined {
  if ('email' in credentials && credentials.email) return credentials.email
  if ('account' in credentials && credentials.account?.emailAddress) return credentials.account.emailAddress
  const claim = 'idToken' in credentials && credentials.idToken ? decodeJwtPayload(credentials.idToken)?.email : undefined
  return typeof claim === 'string' && claim ? claim : undefined
}

/** The e-mail each stored login names, by profile id. Kimi and Copilot name none. */
export function readAccountEmails(): ReadonlyMap<string, string> {
  const emails = new Map<string, string>()
  for (const [profileId, account] of Object.entries(readAccounts())) {
    const email = emailOf(account.credentials)
    if (email) emails.set(profileId, email)
  }
  return emails
}

const NICKNAME_SEPARATOR = ' · '

/** Words `/provider <text>` already gives another meaning. */
const RESERVED_NAMES: ReadonlySet<string> = new Set(['migrate', 'doctor', ...COMMON_HELP_ARGS, ...COMMON_INFO_ARGS])

/** Why this cannot name an account, or undefined when it can. */
export function accountNameIssue(name: string, taken: readonly string[]): string | undefined {
  const wanted = name.trim().toLowerCase()
  const nickname = nicknameOf(name).toLowerCase()
  if (RESERVED_NAMES.has(wanted) || RESERVED_NAMES.has(nickname)) return `"${nicknameOf(name)}" is a /provider command. Pick another name.`
  if (taken.some(other => other.trim().toLowerCase() === wanted)) return `There is already a provider named "${name.trim()}".`
  return undefined
}

/** `Codex · work`, or the first free `Codex 2`, `Codex 3`… without a nickname. */
export function accountName(kind: AccountKind, nickname: string, taken: readonly string[]): string {
  const { label } = LOGIN_PROFILES[kind]
  const trimmed = nickname.trim()
  if (trimmed) return `${label}${NICKNAME_SEPARATOR}${trimmed}`
  const names = new Set(taken)
  let number = 2
  while (names.has(`${label} ${number}`)) number++
  return `${label} ${number}`
}

/** The name of an account given another nickname. Without one it is the provider's plain name, while that is free. */
export function renamedAccount(kind: AccountKind, nickname: string, taken: readonly string[]): string {
  const plain = LOGIN_PROFILES[kind].defaults.name
  return nickname.trim() || taken.includes(plain) ? accountName(kind, nickname, taken) : plain
}

/** The nickname in an account's name, empty when it has none. */
export function accountNickname(name: string): string {
  const at = name.lastIndexOf(NICKNAME_SEPARATOR)
  return at < 0 ? '' : name.slice(at + NICKNAME_SEPARATOR.length).trim()
}

/** The part of a profile's name after the provider, or the whole name when it has no nickname. */
function nicknameOf(name: string): string {
  return accountNickname(name) || name.trim()
}

/**
 * The profiles `/provider <text>` means: those whose name or nickname is exactly
 * the text, else those whose name contains it. Case does not count.
 */
export function findProfilesByName(profiles: readonly ProviderProfile[], text: string): ProviderProfile[] {
  const wanted = text.trim().toLowerCase()
  if (!wanted) return []
  const exact = profiles.filter(
    ({ name }) => name.trim().toLowerCase() === wanted || nicknameOf(name).toLowerCase() === wanted,
  )
  return exact.length > 0 ? exact : profiles.filter(({ name }) => name.toLowerCase().includes(wanted))
}
