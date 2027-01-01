import { execaSync } from 'execa'
import { logForDebugging } from 'src/shared/debug.js'
import { execFileNoThrow } from 'src/shared/proc/execFileNoThrow.js'
import { execSyncWithDefaults_DEPRECATED } from 'src/shared/proc/execFileNoThrowPortable.js'
import { jsonParse, jsonStringify } from 'src/platform/slowOperations.js'
import {
  clearKeychainCache,
  getClaudeCodeKeychainItem,
  getOwnKeychainItem,
  getUsername,
  KEYCHAIN_CACHE_TTL_MS,
  keychainCacheState,
  keychainItemJson,
  loginsIn,
} from 'src/platform/secureStorage/macOsKeychainHelpers.js'
import type { SecureStorage, SecureStorageData } from 'src/platform/secureStorage/index.js'

// `security -i` reads stdin with a 4096-byte fgets() buffer (BUFSIZ on darwin).
// A command line longer than this is truncated mid-argument: the first 4096
// bytes are consumed as one command (unterminated quote → fails), the overflow
// is interpreted as a second unknown command. Net: non-zero exit with NO data
// written, but the *previous* keychain entry is left intact — which fallback
// storage then reads as stale. See #30337.
// Headroom of 64B below the limit guards against edge-case line-terminator
// accounting differences.
const SECURITY_STDIN_LINE_LIMIT = 4096 - 64

/** What `security` exits with for an item that is not there. */
const ITEM_NOT_FOUND = 44

/** Where `security` runs: a folder that is there even when the one the session started in is gone. */
const SPAWN_CWD = '/'

/** Null when there is none, undefined when the Keychain would not say: it is locked, or refuses. */
type KeychainItem = SecureStorageData | null | undefined

/** An item as it is now, past the cache. */
export function readKeychainItem(serviceName: string): KeychainItem {
  try {
    const { exitCode, stdout } = execaSync(
      'security',
      ['find-generic-password', '-a', getUsername(), '-w', '-s', serviceName],
      { cwd: SPAWN_CWD, stdio: ['ignore', 'pipe', 'pipe'], reject: false },
    )
    if (exitCode === ITEM_NOT_FOUND) return null
    return exitCode === 0 ? jsonParse(keychainItemJson(stdout)) : undefined
  } catch (_e) {
    return undefined
  }
}

/** Write an item whole, leaving the cache to the caller. */
export function writeKeychainItem(
  serviceName: string,
  data: SecureStorageData,
): boolean {
  const username = getUsername()
  const jsonString = jsonStringify(data)

  // Convert to hexadecimal to avoid any escaping issues
  const hexValue = Buffer.from(jsonString, 'utf-8').toString('hex')

  // Prefer stdin (`security -i`) so process monitors (CrowdStrike et al.)
  // see only "security -i", not the payload (INC-3028).
  // When the payload would overflow the stdin line buffer, fall back to
  // argv. Hex in argv is recoverable by a determined observer but defeats
  // naive plaintext-grep rules, and the alternative — silent credential
  // corruption — is strictly worse. ARG_MAX on darwin is 1MB so argv has
  // effectively no size limit for our purposes.
  const command = `add-generic-password -U -a "${username}" -s "${serviceName}" -X "${hexValue}"\n`

  let result
  if (command.length <= SECURITY_STDIN_LINE_LIMIT) {
    result = execaSync('security', ['-i'], {
      cwd: SPAWN_CWD,
      input: command,
      stdio: ['pipe', 'pipe', 'pipe'],
      reject: false,
    })
  } else {
    logForDebugging(
      `Keychain payload (${jsonString.length}B JSON) exceeds security -i stdin limit; using argv`,
      { level: 'warn' },
    )
    result = execaSync(
      'security',
      [
        'add-generic-password',
        '-U',
        '-a',
        username,
        '-s',
        serviceName,
        '-X',
        hexValue,
      ],
      { cwd: SPAWN_CWD, stdio: ['ignore', 'pipe', 'pipe'], reject: false },
    )
  }
  return result.exitCode === 0
}

/** The item the logins are in, null while that is not known, and what it has. */
type Found = { item: string | null; data: KeychainItem }

/**
 * Our own item has the logins from the moment it is there: it is made with all
 * of them in it (oauth/keychainItemMigration.ts). Before that they are in the
 * one of Claude Code. With neither there the first login makes our own, and a
 * session that saw that looks no further. When ours would not say if it is
 * there, that changes nothing of what the session knew.
 */
const isSettled = (own: KeychainItem): boolean =>
  own !== null || keychainCacheState.item === getOwnKeychainItem()

function found(own: KeychainItem, claudeCodes: KeychainItem): Found {
  if (own === undefined) return { item: keychainCacheState.item, data: undefined }
  return own === null && claudeCodes !== null
    ? { item: getClaudeCodeKeychainItem(), data: claudeCodes }
    : { item: getOwnKeychainItem(), data: own }
}

function findLogins(): Found {
  const own = readKeychainItem(getOwnKeychainItem())
  if (isSettled(own)) return found(own, null)
  const claudeCodes = readKeychainItem(getClaudeCodeKeychainItem())
  // Again, because the move can have come between the two reads.
  return found(claudeCodes ? readKeychainItem(getOwnKeychainItem()) : own, claudeCodes)
}

async function findLoginsAsync(): Promise<Found> {
  const own = await readKeychainItemAsync(getOwnKeychainItem())
  if (isSettled(own)) return found(own, null)
  const claudeCodes = await readKeychainItemAsync(getClaudeCodeKeychainItem())
  return found(claudeCodes ? await readKeychainItemAsync(getOwnKeychainItem()) : own, claudeCodes)
}

/** Where a write goes: the item its data was read from. None while that is not known. */
function itemInUse(): string | null {
  const { item } = keychainCacheState
  return item === getOwnKeychainItem() || item === getClaudeCodeKeychainItem() ? item : findLogins().item
}

export const macOsKeychainStorage = {
  name: 'keychain',
  read(): SecureStorageData | null {
    const prev = keychainCacheState.cache
    if (Date.now() - prev.cachedAt < KEYCHAIN_CACHE_TTL_MS) {
      return prev.data
    }

    const logins = findLogins()
    keychainCacheState.item = logins.item
    const data = loginsIn(logins.data)
    if (data) {
      keychainCacheState.cache = { data, cachedAt: Date.now() }
      return data
    }
    // Stale-while-error: if we had a value before and the refresh failed,
    // keep serving the stale value rather than caching null. Since #23192
    // clears the upstream memoize on every API request (macOS path), a
    // single transient `security` spawn failure would otherwise poison the
    // cache and surface as "Not logged in" across all subsystems until the
    // next user interaction. clearKeychainCache() sets data=null, so
    // explicit invalidation (logout, delete) still reads through.
    if (prev.data !== null) {
      logForDebugging('[keychain] read failed; serving stale cache', {
        level: 'warn',
      })
      keychainCacheState.cache = { data: prev.data, cachedAt: Date.now() }
      return prev.data
    }
    keychainCacheState.cache = { data: null, cachedAt: Date.now() }
    return null
  },
  async readAsync(): Promise<SecureStorageData | null> {
    const prev = keychainCacheState.cache
    if (Date.now() - prev.cachedAt < KEYCHAIN_CACHE_TTL_MS) {
      return prev.data
    }
    if (keychainCacheState.readInFlight) {
      return keychainCacheState.readInFlight
    }

    const gen = keychainCacheState.generation
    const promise = findLoginsAsync().then(logins => {
      const data = loginsIn(logins.data)
      // If the cache was invalidated or updated while we were reading,
      // our subprocess result is stale — don't overwrite the newer entry.
      if (gen === keychainCacheState.generation) {
        keychainCacheState.item = logins.item
        // Stale-while-error — mirror read() above.
        if (data === null && prev.data !== null) {
          logForDebugging('[keychain] readAsync failed; serving stale cache', {
            level: 'warn',
          })
        }
        const next = data ?? prev.data
        keychainCacheState.cache = { data: next, cachedAt: Date.now() }
        keychainCacheState.readInFlight = null
        return next
      }
      return data
    })
    keychainCacheState.readInFlight = promise
    return promise
  },
  update(data: SecureStorageData): { success: boolean; warning?: string } {
    // Invalidate cache before update
    clearKeychainCache()

    try {
      const item = itemInUse()
      if (!item || !writeKeychainItem(item, data)) {
        return { success: false }
      }

      // Update cache with new data on success
      keychainCacheState.cache = { data, cachedAt: Date.now() }
      return { success: true }
    } catch (_e) {
      return { success: false }
    }
  },
  delete(): boolean {
    // Invalidate cache before delete
    clearKeychainCache()

    try {
      const item = itemInUse()
      if (!item) return false
      // Our own stays, empty: without it the next start would take the logins
      // to be in the one of Claude Code again.
      if (item === getOwnKeychainItem()) {
        return readKeychainItem(item) === null || writeKeychainItem(item, {})
      }
      execSyncWithDefaults_DEPRECATED(
        `security delete-generic-password -a "${getUsername()}" -s "${item}"`,
      )
      return true
    } catch (_e) {
      return false
    }
  },
} satisfies SecureStorage

async function readKeychainItemAsync(serviceName: string): Promise<KeychainItem> {
  try {
    const { stdout, code } = await execFileNoThrow(
      'security',
      ['find-generic-password', '-a', getUsername(), '-w', '-s', serviceName],
      { useCwd: false, preserveOutputOnError: false },
    )
    if (code === ITEM_NOT_FOUND) return null
    return code === 0 ? jsonParse(keychainItemJson(stdout.trim())) : undefined
  } catch (_e) {
    return undefined
  }
}

let keychainLockedCache: boolean | undefined

/**
 * Checks if the macOS keychain is locked.
 * Returns true if on macOS and keychain is locked (exit code 36 from security show-keychain-info).
 * This commonly happens in SSH sessions where the keychain isn't automatically unlocked.
 *
 * Cached for process lifetime — execaSync('security', ...) is a ~27ms sync
 * subprocess spawn, and this is called from render (AssistantTextMessage).
 * During virtual-scroll remounts on sessions with "Not logged in" messages,
 * each remount re-spawned security(1), adding 27ms/message to the commit.
 * Keychain lock state doesn't change during a CLI session.
 */
export function isMacOsKeychainLocked(): boolean {
  if (keychainLockedCache !== undefined) return keychainLockedCache
  // Only check on macOS
  if (process.platform !== 'darwin') {
    keychainLockedCache = false
    return false
  }

  try {
    const result = execaSync('security', ['show-keychain-info'], {
      reject: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    // Exit code 36 indicates the keychain is locked
    keychainLockedCache = result.exitCode === 36
  } catch {
    // If the command fails for any reason, assume keychain is not locked
    keychainLockedCache = false
  }
  return keychainLockedCache
}
