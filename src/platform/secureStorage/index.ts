import { createFallbackStorage } from 'src/platform/secureStorage/fallbackStorage.js'
import { macOsKeychainStorage } from 'src/platform/secureStorage/macOsKeychainStorage.js'
import { linuxSecretStorage } from 'src/platform/secureStorage/linuxSecretStorage.js'
import { windowsCredentialStorage } from 'src/platform/secureStorage/windowsCredentialStorage.js'
import { plainTextStorage } from 'src/platform/secureStorage/plainTextStorage.js'
import type { AccountInfo } from 'src/platform/config/config.js'
import type { OAuthTokens } from 'src/providers/oauth/types.js'

/** What a login of each kind keeps (src/providers/oauth/*Credentials.ts). */
export interface AccountCredentials {
  codex: {
    apiKey?: string
    accessToken: string
    refreshToken?: string
    idToken?: string
    accountId?: string
    lastRefreshAt?: number
    lastRefreshFailureAt?: number
  }
  xai: {
    accessToken: string
    refreshToken?: string
    idToken?: string
    expiresAt?: number
    lastRefreshAt?: number
    lastRefreshFailureAt?: number
  }
  kimiCode: {
    accessToken: string
    refreshToken?: string
    expiresAt?: number
    lastRefreshAt?: number
    lastRefreshFailureAt?: number
  }
  /** The Antigravity Google login. */
  antigravity: {
    accessToken: string
    refreshToken?: string
    expiresAt?: number
    email?: string
    project?: string
    tierId?: string
    tierName?: string
    lastRefreshAt?: number
    lastRefreshFailureAt?: number
  }
  /** The Z.ai Coding Plan session. */
  zaiCodingPlan: {
    businessToken: string
    businessExpiresAt: number
    organizationId: string
    projectId: string
    apiKeyId: string
    accessToken: string
    expiresAt: number
    userId?: string
    email?: string
    lastRefreshAt?: number
  }
  /** The GitHub Copilot sign-in. */
  githubModels: {
    accessToken: string
    oauthAccessToken?: string
    /** GitHub Enterprise domain the OAuth token belongs to; unset = github.com. */
    enterpriseDomain?: string
  }
  /** The claude.ai login, and whose it is. */
  claudeAiOauth: OAuthTokens & { account?: AccountInfo }
}

export type AccountKind = keyof AccountCredentials

export type StoredAccount = {
  [K in AccountKind]: { kind: K; credentials: AccountCredentials[K] }
}[AccountKind]

/**
 * One login per provider, the format before `accounts`. Only the migration
 * (src/providers/oauth/accountMigration.ts) reads it; an older Claudin that
 * shares the storage still writes it.
 */
export type LegacyAccountSlots = {
  [K in AccountKind]?: AccountCredentials[K] & { profileId?: string }
}

export interface SecureStorageData extends LegacyAccountSlots {
  /** The OAuth logins, by the id of the provider profile each belongs to. */
  accounts?: Record<string, StoredAccount>
  /**
   * Stable per-install device identifier for Kimi Code's `X-Msh-Device-Id`
   * header. Generated once (before first login) and reused across logins so the
   * backend sees a consistent device. Not a secret, but stored here to survive
   * logout and share the credential store's lifecycle.
   */
  kimiDeviceId?: string
  /** ZCode's per-install `X-Device-Mid`, kept across logins like `kimiDeviceId`. */
  zaiDeviceMid?: string
  mcpOAuth?: Record<
    string,
    {
      serverName: string
      serverUrl: string
      accessToken: string
      refreshToken?: string
      expiresAt: number
      scope?: string
      clientId?: string
      clientSecret?: string
      // The authorization server each was bound to — the `issuer` the MCP SDK
      // stamps on what it saves and checks again on every read.
      clientIssuer?: string
      tokenIssuer?: string
      discoveryState?: {
        authorizationServerUrl: string
        resourceMetadataUrl?: string
      }
      stepUpScope?: string
    }
  >
  mcpOAuthClientConfig?: Record<string, { clientSecret: string }>
  trustedDeviceToken?: string
  pluginSecrets?: Record<string, Record<string, string>>
}

export interface SecureStorage {
  name: string
  read(): SecureStorageData | null
  readAsync(): Promise<SecureStorageData | null>
  update(data: SecureStorageData): { success: boolean; warning?: string }
  delete(): boolean
}

const unavailableSecureStorage: SecureStorage = {
  name: 'unavailable-secure-storage',
  read: () => null,
  readAsync: async () => null,
  update: () => ({
    success: false,
    warning:
      'Secure storage is unavailable on this platform without plaintext fallback.',
  }),
  delete: () => true,
}

let storageOverride: SecureStorage | null = null

/**
 * Test seam: getSecureStorage() returns `storage` until this is called again
 * with null. The real implementations write into the OS credential vault.
 */
export function _setSecureStorageForTesting(storage: SecureStorage | null): void {
  storageOverride = storage
}

/** Whether the logins are in the macOS Keychain, where another program can open the same item. */
export function usesKeychain(): boolean {
  return storageOverride === null && process.platform === 'darwin'
}

/**
 * Get the appropriate secure storage implementation for the current platform.
 * Prefers native OS vaults (Keychain, libsecret, Credential Locker) with a plaintext fallback.
 */
export function getSecureStorage(options?: {
  allowPlainTextFallback?: boolean
}): SecureStorage {
  if (storageOverride) return storageOverride
  const allowPlainTextFallback = options?.allowPlainTextFallback ?? true

  if (process.platform === 'darwin') {
    return allowPlainTextFallback
      ? createFallbackStorage(macOsKeychainStorage, plainTextStorage)
      : macOsKeychainStorage
  }

  if (process.platform === 'linux') {
    return allowPlainTextFallback
      ? createFallbackStorage(linuxSecretStorage, plainTextStorage)
      : linuxSecretStorage
  }

  if (process.platform === 'win32') {
    return allowPlainTextFallback
      ? createFallbackStorage(windowsCredentialStorage, plainTextStorage)
      : windowsCredentialStorage
  }

  return allowPlainTextFallback ? plainTextStorage : unavailableSecureStorage
}
