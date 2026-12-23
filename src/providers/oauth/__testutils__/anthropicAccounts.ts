/**
 * Two claude.ai accounts, each under its own /provider profile, in the test
 * config and an in-memory storage. `restore` puts back what was there.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { getGlobalConfig, saveGlobalConfig, type ProviderProfile } from 'src/platform/config/config.js'
import { _setSecureStorageForTesting, type AccountCredentials } from 'src/platform/secureStorage/index.js'
import { clearOAuthTokenCache } from 'src/providers/auth/auth.js'
import {
  createMemorySecureStorage,
  type MemorySecureStorage,
} from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'

export const WORK = 'provider_work'
export const HOME = 'provider_home'
/** A profile of another provider, to leave Anthropic for. */
export const OTHER = 'provider_other'

export function claudeLogin(name: string): AccountCredentials['claudeAiOauth'] {
  return {
    accessToken: `token:${name}`,
    refreshToken: name,
    expiresAt: 4_102_444_800_000,
    scopes: ['user:inference', 'user:profile', 'user:mcp_servers'],
    subscriptionType: 'max',
    rateLimitTier: null,
    account: { accountUuid: name, emailAddress: `${name}@example.test` },
  }
}

export type AnthropicAccounts = {
  storage: MemorySecureStorage
  switchTo: (profileId: string) => void
  restore: () => void
}

const ENV = ['CLAUDIN_CONFIG_DIR', 'CLAUDIN_SIMPLE', 'CLAUDE_CODE_OAUTH_TOKEN'] as const

export function installAnthropicAccounts(activeId = WORK): AnthropicAccounts {
  const savedEnv = ENV.map(key => [key, process.env[key]] as const)
  const { providerProfiles, activeProviderProfileId } = getGlobalConfig()
  const configDir = mkdtempSync(join(tmpdir(), 'claudin-accounts-'))
  for (const key of ENV) delete process.env[key]
  process.env.CLAUDIN_CONFIG_DIR = configDir

  const storage = createMemorySecureStorage({
    accounts: {
      [WORK]: { kind: 'claudeAiOauth', credentials: claudeLogin('work') },
      [HOME]: { kind: 'claudeAiOauth', credentials: claudeLogin('home') },
    },
  })
  _setSecureStorageForTesting(storage)
  clearOAuthTokenCache()

  const anthropic = (id: string): ProviderProfile => ({
    id,
    name: id,
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    model: '',
  })
  const other: ProviderProfile = { id: OTHER, name: OTHER, provider: 'openai', baseUrl: 'https://other.test/v1', model: 'm' }
  saveGlobalConfig(current => ({
    ...current,
    providerProfiles: [anthropic(WORK), anthropic(HOME), other],
    activeProviderProfileId: activeId,
  }))
  invalidateActiveProviderCache()

  return {
    storage,
    switchTo: profileId => saveGlobalConfig(current => ({ ...current, activeProviderProfileId: profileId })),
    restore() {
      saveGlobalConfig(current => ({ ...current, providerProfiles, activeProviderProfileId }))
      invalidateActiveProviderCache()
      _setSecureStorageForTesting(null)
      clearOAuthTokenCache()
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(configDir, { recursive: true, force: true })
    },
  }
}
