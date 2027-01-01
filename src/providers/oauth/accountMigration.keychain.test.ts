// On macOS Claudin kept its logins in `Claude Code-credentials`, the item the
// official Claude Code uses, and every start took the login it found there:
// Claude Code was signed out minutes after each sign-in (2026-12-31).
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as claudinMigration from 'src/platform/config/claudinMigration.js'
import { getGlobalConfig, saveGlobalConfig, type ProviderProfile } from 'src/platform/config/config.js'
import { type FakeSecurity, forgetKeychain, installFakeSecurity } from 'src/platform/secureStorage/__testutils__/fakeSecurity.js'
import { getSecureStorage, type SecureStorageData } from 'src/platform/secureStorage/index.js'
import {
  clearKeychainCache,
  getClaudeCodeKeychainItem,
  getOwnKeychainItem,
} from 'src/platform/secureStorage/macOsKeychainHelpers.js'
import { migrateAccounts } from 'src/providers/oauth/accountMigration.js'
import { writeAccount } from 'src/providers/oauth/accountStore.js'
import { LOGIN_PROFILES } from 'src/providers/oauth/loginProfiles.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'
import * as lockfile from 'src/shared/fs/lockfile.js'

const saved = { configDir: process.env.CLAUDIN_CONFIG_DIR, simple: process.env.CLAUDIN_SIMPLE }
let configDir: string
let security: FakeSecurity
let claudeCodes: string
let claudins: string
let claudeCodeDir: ReturnType<typeof spyOn<typeof claudinMigration, 'legacyClaudeDirExists'>>
let claudeCodeConfig: ReturnType<typeof spyOn<typeof claudinMigration, 'legacyGlobalConfigExists'>>

const login = (name: string) => ({
  accessToken: `token:${name}`,
  refreshToken: name,
  expiresAt: 4_102_444_800_000,
  scopes: ['user:inference'],
  subscriptionType: 'max',
  rateLimitTier: null,
})
const mcpOAuth = { 'docs|1': { serverName: 'docs', serverUrl: 'https://docs.test', accessToken: 'mcp', expiresAt: 1 } }

function profile(kind: 'claudeAiOauth' | 'codex', id: string, overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  const { provider = 'openai', ...defaults } = LOGIN_PROFILES[kind].defaults
  return { ...defaults, provider, id, name: id, ...overrides }
}

function setUp(...providerProfiles: ProviderProfile[]): void {
  saveGlobalConfig(current => ({ ...current, providerProfiles, activeProviderProfileId: providerProfiles[0]?.id }))
  invalidateActiveProviderCache()
}

/** The 30 s a read of the Keychain is cached for go by. */
const later = clearKeychainCache

/** Another process. */
async function start(): Promise<string[]> {
  forgetKeychain()
  return migrateAccounts()
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'claudin-keychain-item-'))
  process.env.CLAUDIN_CONFIG_DIR = configDir
  delete process.env.CLAUDIN_SIMPLE
  security = installFakeSecurity()
  claudeCodes = getClaudeCodeKeychainItem()
  claudins = getOwnKeychainItem()
  claudeCodeDir = spyOn(claudinMigration, 'legacyClaudeDirExists').mockReturnValue(true)
  claudeCodeConfig = spyOn(claudinMigration, 'legacyGlobalConfigExists').mockReturnValue(true)
  setUp(profile('claudeAiOauth', 'mine'), profile('codex', 'codex'))
})

afterEach(() => {
  security.restore()
  claudeCodeDir.mockRestore()
  claudeCodeConfig.mockRestore()
  saveGlobalConfig(current => ({
    ...current,
    providerProfiles: undefined,
    activeProviderProfileId: undefined,
    oauthAccount: undefined,
  }))
  invalidateActiveProviderCache()
  if (saved.configDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = saved.configDir
  if (saved.simple === undefined) delete process.env.CLAUDIN_SIMPLE
  else process.env.CLAUDIN_SIMPLE = saved.simple
  rmSync(configDir, { recursive: true, force: true })
})

/** The shared item as 1.2.10 and later left it, after Claude Code signed in again. */
const shared = () => ({
  accounts: {
    mine: { kind: 'claudeAiOauth', credentials: login('claudin') },
    codex: { kind: 'codex', credentials: { accessToken: 'codex' } },
  },
  kimiDeviceId: 'device',
  claudeAiOauth: login('claude-code'),
  mcpOAuth,
  pluginSecrets: { plugin: { key: 'secret' } },
  somethingOfClaudeCode: { kept: true },
})

/** What is left of it once our logins are out. */
const left = () => ({
  claudeAiOauth: login('claude-code'),
  mcpOAuth,
  pluginSecrets: { plugin: { key: 'secret' } },
  somethingOfClaudeCode: { kept: true },
})

/** Our own item after that. */
const taken = () => ({
  accounts: shared().accounts,
  kimiDeviceId: 'device',
  mcpOAuth,
  pluginSecrets: { plugin: { key: 'secret' } },
})

/** The logins a session of ours reads now. */
const inUse = () => getSecureStorage().read()?.accounts

describe('the start that moves them', () => {
  test('leaves the Claude Code login, and takes only what is its own', async () => {
    security.put(claudeCodes, shared())

    expect(await start()).toEqual([])

    expect(security.item(claudeCodes)).toEqual(left())
    expect(security.item(claudins)).toEqual(taken())
    expect(inUse()).toEqual(shared().accounts as never)
  })

  test('takes the claude.ai login with it when an older Claudin had it in the shared slot', async () => {
    security.put(claudeCodes, { claudeAiOauth: login('both'), codex: { accessToken: 'codex' }, mcpOAuth })

    expect(await start()).toEqual([])

    expect(security.item(claudeCodes)).toEqual({ mcpOAuth })
    expect(security.item(claudins)).toEqual({
      accounts: {
        mine: { kind: 'claudeAiOauth', credentials: login('both') },
        codex: { kind: 'codex', credentials: { accessToken: 'codex' } },
      },
      mcpOAuth,
    })
  })

  test('leaves it when no profile here signs in with claude.ai', async () => {
    setUp(profile('claudeAiOauth', 'key', { apiKey: 'sk-ant-user' }), profile('codex', 'codex'))
    security.put(claudeCodes, { claudeAiOauth: login('claude-code'), codex: { accessToken: 'codex' } })

    expect(await start()).toEqual([])

    expect(security.item(claudeCodes)).toEqual({ claudeAiOauth: login('claude-code') })
    expect(security.item(claudins)).toEqual({ accounts: { codex: { kind: 'codex', credentials: { accessToken: 'codex' } } } })
  })

  test('knows whose every entry is', async () => {
    const ours = { accounts: {}, kimiDeviceId: 'kimi', zaiDeviceMid: 'zai' }
    const both = { mcpOAuth, mcpOAuthClientConfig: { docs: { clientSecret: 's' } }, pluginSecrets: { plugin: { key: 's' } } }
    const theirs = { claudeAiOauth: login('claude-code'), trustedDeviceToken: 'device' }
    const token = { accessToken: 'token' }
    const old = { codex: token, xai: token, kimiCode: token, antigravity: token, zaiCodingPlan: token, githubModels: token }
    security.put(claudeCodes, {
      ...ours,
      ...both,
      ...theirs,
      ...old,
    } satisfies Record<keyof SecureStorageData, unknown>)

    await start()

    expect(security.item(claudeCodes)).toEqual({ ...both, ...theirs })
    expect(security.item(claudins)).toMatchObject({ ...both, kimiDeviceId: 'kimi', zaiDeviceMid: 'zai' })
    const kinds = Object.values(inUse() ?? {}).map(account => account.kind)
    expect(kinds.sort()).toEqual(Object.keys(old).sort() as never)
  })

  test('leaves it when ours are in the plain text file, and those stay in use', async () => {
    // Claudin over SSH, or in a container with the config dir mounted, signs in to that file.
    const file = join(configDir, '.credentials.json')
    writeFileSync(file, JSON.stringify({ accounts: shared().accounts }))
    security.put(claudeCodes, { claudeAiOauth: login('claude-code') })

    await start()

    expect(security.item(claudeCodes)).toEqual({ claudeAiOauth: login('claude-code') })
    expect(existsSync(file)).toBe(true)
    expect(inUse()).toEqual(shared().accounts as never)
  })

  test('goes by the Keychain where both have logins', async () => {
    const stale = { claudeAiOauth: login('left behind'), accounts: { mine: { kind: 'codex', credentials: {} } } }
    writeFileSync(join(configDir, '.credentials.json'), JSON.stringify(stale))
    security.put(claudeCodes, shared())

    expect(await start()).toEqual([])

    expect(inUse()).toEqual(shared().accounts as never)
  })

  test('takes the MCP logins of a Claudin with no provider set up, which can run on a token of the environment', async () => {
    setUp()
    writeFileSync(join(configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: login('left behind') }))
    security.put(claudeCodes, { claudeAiOauth: login('claude-code'), mcpOAuth, pluginSecrets: shared().pluginSecrets })

    expect(await start()).toEqual([])

    expect(getSecureStorage().read()).toEqual({ mcpOAuth, pluginSecrets: shared().pluginSecrets })
    expect(security.item(claudeCodes)).toHaveProperty('claudeAiOauth', login('claude-code'))
    expect(getGlobalConfig().providerProfiles).toEqual([])
  })

  test('takes the login of `claudin auth login` from before the profiles, and makes one for it', async () => {
    setUp()
    saveGlobalConfig(current => ({ ...current, oauthAccount: { accountUuid: 'me', emailAddress: 'me@example.test' } }))
    security.put(claudeCodes, { claudeAiOauth: login('mine') })

    expect(await start()).toEqual(['added "Anthropic" to /provider for the login already stored'])

    expect(Object.values(inUse() ?? {}).map(account => account.credentials.accessToken)).toEqual(['token:mine'])
    expect(security.item(claudeCodes)).toEqual({})
  })

  describe('what both programs write', () => {
    const ours = () => ({ accounts: shared().accounts, mcpOAuth, pluginSecrets: shared().pluginSecrets })

    test.each([
      ['its folder', true, false],
      ['its config', false, true],
    ])('stays as a copy on a Mac with Claude Code: it has %s', async (_what, dir, file) => {
      claudeCodeDir.mockReturnValue(dir)
      claudeCodeConfig.mockReturnValue(file)
      security.put(claudeCodes, ours())

      await start()

      expect(security.item(claudeCodes)).toEqual({ mcpOAuth, pluginSecrets: shared().pluginSecrets })
      expect(security.item(claudins)).toEqual(ours())
    })

    test('moves on one without it, unless its login is there', async () => {
      claudeCodeDir.mockReturnValue(false)
      claudeCodeConfig.mockReturnValue(false)
      security.put(claudeCodes, shared())
      await start()
      expect(security.item(claudeCodes)).toEqual(left())

      security.restore()
      security = installFakeSecurity()
      security.put(claudeCodes, ours())
      await start()

      expect(security.item(claudeCodes)).toEqual({})
      expect(security.item(claudins)).toEqual(ours())
    })
  })

  test('of a new install beside Claude Code takes nothing, and the first login goes to our item', async () => {
    setUp()
    security.put(claudeCodes, { claudeAiOauth: login('claude-code') })

    expect(await start()).toEqual([])
    expect(getGlobalConfig().providerProfiles).toEqual([])
    expect(getSecureStorage().read()).toEqual({})

    setUp(profile('claudeAiOauth', 'mine'))
    writeAccount('claudeAiOauth', { ...login('first'), profileId: 'mine' } as never)

    expect(security.item(claudeCodes)).toEqual({ claudeAiOauth: login('claude-code') })
    expect(security.item(claudins)).toEqual({ accounts: { mine: { kind: 'claudeAiOauth', credentials: login('first') } } })
  })

  test('of a Mac with neither item makes none, and the first login goes to ours', async () => {
    await start()
    expect(security.calls().filter(call => call.startsWith('add'))).toEqual([])

    writeAccount('claudeAiOauth', { ...login('first'), profileId: 'mine' } as never)

    expect(security.item(claudeCodes)).toBeUndefined()
    expect(security.item(claudins)).toEqual({ accounts: { mine: { kind: 'claudeAiOauth', credentials: login('first') } } })
  })
})

describe('until they have moved everything is as it was', () => {
  /** What the next start has to make of it, whatever happened in this one. */
  async function nextStartMovesAll(mine: string): Promise<void> {
    await start()

    expect(security.item(claudeCodes)).toEqual(left())
    expect(security.item(claudins)).toMatchObject({ kimiDeviceId: 'device', mcpOAuth })
    expect(inUse()?.mine?.credentials.accessToken).toBe(`token:${mine}`)
    expect(inUse()?.codex?.credentials.accessToken).toBe('codex')
  }

  test('with the Keychain locked: the session has its logins once it is not', async () => {
    security.put(claudeCodes, shared())
    security.refuse(claudeCodes, 'unreadable')
    await start()
    // Once: each try can open a dialog.
    expect(security.calls().filter(call => call === `find ${claudeCodes}`)).toHaveLength(1)
    expect(security.item(claudeCodes)).toEqual(shared())
    expect(security.item(claudins)).toBeUndefined()

    security.allow(claudeCodes)
    later()

    expect(inUse()).toEqual(shared().accounts as never)
    await nextStartMovesAll('claudin')
  })

  test('with no answer about our item: a login made in that session is not all there is at the next start', async () => {
    security.put(claudeCodes, shared())
    security.refuse(claudins, 'unreadable')
    await start()
    expect(inUse()).toBeUndefined()

    security.allow(claudins)
    later()
    expect(inUse()).toEqual(shared().accounts as never)

    writeAccount('claudeAiOauth', { ...login('again'), profileId: 'mine' } as never)
    await nextStartMovesAll('again')
  })

  test('with our item refused: a login made in that session is not all there is at the next start', async () => {
    security.put(claudeCodes, shared())
    security.refuse(claudins, 'unwritable')
    await start()
    // The login of Claude Code is not ours to move in there either.
    expect(security.item(claudeCodes)).toEqual(shared())

    security.allow(claudins)
    writeAccount('claudeAiOauth', { ...login('again'), profileId: 'mine' } as never)

    expect(inUse()?.mine?.credentials.accessToken).toBe('token:again')
    await nextStartMovesAll('again')
  })

  test('without the lock', async () => {
    security.put(claudeCodes, shared())
    const lock = spyOn(lockfile, 'lock').mockRejectedValue(new Error('held by another start'))
    await start()
    lock.mockRestore()

    expect(security.item(claudeCodes)).toEqual(shared())
    expect(security.item(claudins)).toBeUndefined()
    expect(inUse()).toEqual(shared().accounts as never)
    await nextStartMovesAll('claudin')
  })

  test('with no item to be found, which can be another user or a Keychain not there yet', async () => {
    await start()
    security.put(claudeCodes, shared())

    await nextStartMovesAll('claudin')
  })

  test('in --bare, whose MCP servers read theirs from it', async () => {
    process.env.CLAUDIN_SIMPLE = '1'
    security.put(claudeCodes, shared())
    await start()

    expect(security.item(claudeCodes)).toEqual(shared())
    expect(getSecureStorage().read()?.mcpOAuth).toEqual(mcpOAuth)

    delete process.env.CLAUDIN_SIMPLE
    await nextStartMovesAll('claudin')
  })

  test('but for the plain text file, where an old login is always ours', async () => {
    writeFileSync(join(configDir, '.credentials.json'), JSON.stringify({ codex: { accessToken: 'codex' } }))
    security.put(claudeCodes, { claudeAiOauth: login('claude-code') })
    security.refuse(claudeCodes, 'unreadable')

    await start()

    expect(inUse()).toEqual({ codex: { kind: 'codex', credentials: { accessToken: 'codex' } } } as never)
  })

  test('in every Keychain, and for every spelling of the config dir: each has an item of its own', async () => {
    security.put(claudeCodes, shared())
    await start()

    // The same folder, and so the same config.
    process.env.CLAUDIN_CONFIG_DIR = `${configDir}/`
    const other = getClaudeCodeKeychainItem()
    expect(other).not.toBe(claudeCodes)
    security.put(other, shared())
    await start()
    expect(inUse()).toEqual(shared().accounts as never)
    process.env.CLAUDIN_CONFIG_DIR = configDir

    // Another Mac, with that config synced to it.
    security.restore()
    security = installFakeSecurity()
    security.put(claudeCodes, shared())
    await nextStartMovesAll('claudin')
  })
})

describe('two starts at once', () => {
  test('move the logins once', async () => {
    security.put(claudeCodes, shared())

    await Promise.all([start(), start()])

    expect(security.calls().filter(call => call === `add ${claudins}`)).toHaveLength(1)
    expect(security.item(claudeCodes)).toEqual(left())
  })

  // A lock can be taken over while its owner waits at the dialog of a locked Keychain.
  describe.each([
    ['beside Claude Code', () => ({ isHere: true, before: shared(), after: left() })],
    ['on a Mac without it', () => ({ isHere: false, before: taken(), after: {} })],
  ])('%s have all their logins when the other one is through', (_where, mac) => {
    test.each([
      ...[1, 2, 3, 4, 5].map(read => [read, 'with'] as const),
      ...[4, 5, 6].map(read => [read, 'without'] as const),
    ])('after read %i of this one, %s the lock', async (read, lock) => {
      const { isHere, before, after } = mac()
      claudeCodeDir.mockReturnValue(isHere)
      claudeCodeConfig.mockReturnValue(isHere)
      security.put(claudeCodes, before)
      security.giveTurn(read, { [claudins]: taken(), [claudeCodes]: after })
      const held = lock === 'without' && spyOn(lockfile, 'lock').mockRejectedValue(new Error('held by another start'))

      await start()
      if (held) held.mockRestore()

      expect(inUse()).toEqual(shared().accounts as never)
      expect(security.item(claudins)).toEqual(taken())
      expect(security.item(claudeCodes)).toEqual(after)
    })
  })
})

describe('once they have moved', () => {
  beforeEach(async () => {
    security.put(claudeCodes, shared())
    await start()
  })

  test('the Claude Code item is never asked for again, whatever is in it', async () => {
    security.put(claudeCodes, { claudeAiOauth: login('signed in again') })
    security.calls()

    await start()

    expect(security.calls().filter(call => call.endsWith(claudeCodes))).toEqual([])
    expect(security.item(claudeCodes)).toEqual({ claudeAiOauth: login('signed in again') })
    expect(inUse()).toEqual(shared().accounts as never)
  })

  test('our item locked does not stand for none', async () => {
    security.refuse(claudins, 'unreadable')
    security.calls()

    await start()

    expect(inUse()).toBeUndefined()
    expect(security.calls().filter(call => call.endsWith(claudeCodes))).toEqual([])

    security.allow(claudins)
    later()
    expect(inUse()).toEqual(shared().accounts as never)
  })

  test('signing out does not bring the next start back for the Claude Code login', async () => {
    getSecureStorage().delete()
    expect(getSecureStorage().read()).toEqual({})
    await start()

    expect(security.item(claudeCodes)).toEqual(left())
    expect(getSecureStorage().read()).toEqual({})
  })
})

test('a session open since before the move follows it at its next read', async () => {
  security.put(claudeCodes, shared())
  expect(inUse()).toEqual(shared().accounts as never)

  // Another session makes the move and renews the login.
  const renewed = { mine: { kind: 'claudeAiOauth', credentials: login('renewed') } }
  security.leave({ [claudins]: { accounts: renewed }, [claudeCodes]: left() })
  later()

  expect(inUse()).toEqual(renewed as never)
  writeAccount('claudeAiOauth', { ...login('again'), profileId: 'mine' } as never)
  expect(security.item(claudeCodes)).toEqual(left())
})

test('a start moves them before it asks whether the account has managed settings', () => {
  const entry = readFileSync(join(import.meta.dir, '../../platform/entrypoints/cli.tsx'), 'utf8')
  const at = (call: string): number => entry.indexOf(`${call}()`)

  expect(at('enableConfigs')).toBeGreaterThan(0)
  expect(at('await migrateAccounts')).toBeGreaterThan(at('enableConfigs'))
  expect(at('applySafeConfigEnvironmentVariables')).toBeGreaterThan(at('await migrateAccounts'))
})
