/**
 * An Anthropic login replaces the stored Anthropic account and nothing else:
 * secure storage is one item that also holds the other providers' logins, the
 * MCP logins and the plugin secrets.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import axios from 'axios'

import { getGlobalConfig, saveGlobalConfig } from 'src/platform/config/config.js'
import { installOAuthTokens } from 'src/platform/headless/handlers/auth.js'
import { _setSecureStorageForTesting, type SecureStorageData } from 'src/platform/secureStorage/index.js'
import {
  createMemorySecureStorage,
  type MemorySecureStorage,
} from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import type { OAuthTokens } from 'src/providers/oauth/types.js'

const OTHER_CREDENTIALS: SecureStorageData = {
  codex: { accessToken: 'codex-access', refreshToken: 'codex-refresh', profileId: 'provider_codex' },
  xai: { accessToken: 'xai-access', profileId: 'provider_xai' },
  mcpOAuth: {
    'server|1': { serverName: 'server', serverUrl: 'https://mcp.test', accessToken: 'mcp-access', expiresAt: 1 },
  },
  pluginSecrets: { plugin: { token: 'secret' } },
}

const OLD_LOGIN: OAuthTokens = {
  accessToken: 'old-access',
  refreshToken: 'old-refresh',
  expiresAt: 1,
  scopes: ['user:inference'],
  subscriptionType: 'pro',
  rateLimitTier: null,
}

const NEW_LOGIN: OAuthTokens = {
  accessToken: 'new-access',
  refreshToken: 'new-refresh',
  expiresAt: 4_102_444_800_000,
  scopes: ['user:inference', 'user:profile'],
  subscriptionType: 'max',
  rateLimitTier: null,
  profile: { account: { uuid: 'new-account', email: 'new@example.test' } },
}

// The scoped config dir also scopes the keychain entry removeApiKey deletes.
const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let configDir = ''
let storage: MemorySecureStorage
let savedOauthAccount: ReturnType<typeof getGlobalConfig>['oauthAccount']
let savedFirstTokenDate: ReturnType<typeof getGlobalConfig>['claudeCodeFirstTokenDate']
let get: ReturnType<typeof spyOn>
let post: ReturnType<typeof spyOn>

beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), 'install-oauth-'))
  process.env.CLAUDIN_CONFIG_DIR = configDir
  savedOauthAccount = getGlobalConfig().oauthAccount
  savedFirstTokenDate = getGlobalConfig().claudeCodeFirstTokenDate
})

beforeEach(() => {
  storage = createMemorySecureStorage({ ...OTHER_CREDENTIALS, claudeAiOauth: OLD_LOGIN })
  _setSecureStorageForTesting(storage)
  saveGlobalConfig(current => ({
    ...current,
    oauthAccount: { accountUuid: 'old-account', emailAddress: 'old@example.test' },
    claudeCodeFirstTokenDate: '2026-01-01T00:00:00Z',
  }))
  get = spyOn(axios, 'get').mockRejectedValue(new Error('offline'))
  post = spyOn(axios, 'post').mockRejectedValue(new Error('offline'))
})

afterEach(() => {
  get.mockRestore()
  post.mockRestore()
  _setSecureStorageForTesting(null)
})

afterAll(() => {
  saveGlobalConfig(current => ({
    ...current,
    oauthAccount: savedOauthAccount,
    claudeCodeFirstTokenDate: savedFirstTokenDate,
  }))
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(configDir, { recursive: true, force: true })
})

describe('installOAuthTokens', () => {
  test('a claude.ai login replaces the old one and keeps every other credential', async () => {
    await installOAuthTokens(NEW_LOGIN)

    const { claudeAiOauth, ...others } = storage.data
    expect(claudeAiOauth?.accessToken).toBe('new-access')
    expect(others).toEqual(OTHER_CREDENTIALS)
    expect(getGlobalConfig().oauthAccount?.accountUuid).toBe('new-account')
  })

  test('the old subscription is not carried into a login that reports none', async () => {
    await installOAuthTokens({ ...NEW_LOGIN, subscriptionType: null })

    expect(storage.data.claudeAiOauth?.subscriptionType).toBeNull()
  })

  test('a Console login drops the old claude.ai tokens and keeps every other credential', async () => {
    await expect(installOAuthTokens({ ...NEW_LOGIN, scopes: ['org:create_api_key'] })).rejects.toThrow('offline')

    expect(storage.data).toEqual(OTHER_CREDENTIALS)
  })
})
