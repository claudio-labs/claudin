import { createFallbackStorage } from 'src/platform/secureStorage/fallbackStorage.js'
import { macOsKeychainStorage } from 'src/platform/secureStorage/macOsKeychainStorage.js'
import { linuxSecretStorage } from 'src/platform/secureStorage/linuxSecretStorage.js'
import { windowsCredentialStorage } from 'src/platform/secureStorage/windowsCredentialStorage.js'
import { plainTextStorage } from 'src/platform/secureStorage/plainTextStorage.js'
import type { OAuthTokens } from 'src/providers/oauth/types.js'

export interface SecureStorageData {
  /** The primary Anthropic web-login OAuth credentials. */
  claudeAiOauth?: OAuthTokens
  codex?: {
    apiKey?: string
    accessToken: string
    refreshToken?: string
    idToken?: string
    accountId?: string
    profileId?: string
    lastRefreshAt?: number
    lastRefreshFailureAt?: number
  }
  xai?: {
    accessToken: string
    refreshToken?: string
    idToken?: string
    profileId?: string
    expiresAt?: number
    lastRefreshAt?: number
    lastRefreshFailureAt?: number
  }
  kimiCode?: {
    accessToken: string
    refreshToken?: string
    profileId?: string
    expiresAt?: number
    lastRefreshAt?: number
    lastRefreshFailureAt?: number
  }
  /** The Antigravity Google login (src/providers/oauth/antigravityCredentials.ts). */
  antigravity?: {
    accessToken: string
    refreshToken?: string
    expiresAt?: number
    email?: string
    project?: string
    tierId?: string
    tierName?: string
    profileId?: string
    lastRefreshAt?: number
    lastRefreshFailureAt?: number
  }
  /**
   * Stable per-install device identifier for Kimi Code's `X-Msh-Device-Id`
   * header. Generated once (before first login) and reused across logins so the
   * backend sees a consistent device. Not a secret, but stored here to survive
   * logout and share the credential store's lifecycle.
   */
  kimiDeviceId?: string
  /** The Z.ai Coding Plan session (src/providers/oauth/zaiCredentials.ts). */
  zaiCodingPlan?: {
    businessToken: string
    businessExpiresAt: number
    organizationId: string
    projectId: string
    apiKeyId: string
    accessToken: string
    expiresAt: number
    userId?: string
    email?: string
    profileId?: string
    lastRefreshAt?: number
  }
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
