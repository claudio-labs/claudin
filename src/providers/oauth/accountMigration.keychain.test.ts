// On macOS Claudin kept its logins in `Claude Code-credentials`, the item the
// official Claude Code uses, and every start took the login it found there:
// Claude Code was signed out minutes after each sign-in (2026-12-31).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { getGlobalConfig, saveGlobalConfig, type ProviderProfile } from 'src/platform/config/config.js'
import { type FakeSecurity, installFakeSecurity } from 'src/platform/secureStorage/__testutils__/fakeSecurity.js'
import { getSecureStorage } from 'src/platform/secureStorage/index.js'
import {
  clearKeychainCache,
  CREDENTIALS_SERVICE_SUFFIX,
  getSecureStorageServiceName,
} from 'src/platform/secureStorage/macOsKeychainHelpers.js'
import { migrateAccounts } from 'src/providers/oauth/accountMigration.js'
import { LOGIN_PROFILES } from 'src/providers/oauth/loginProfiles.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'

const saved = { configDir: process.env.CLAUDIN_CONFIG_DIR, simple: process.env.CLAUDIN_SIMPLE }
let configDir: string
let security: FakeSecurity
let claudeCodes: string
let claudins: string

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

/** Another process: no cached read of the Keychain. */
async function start(): Promise<string[]> {
  clearKeychainCache()
  return migrateAccounts()
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'claudin-keychain-item-'))
  process.env.CLAUDIN_CONFIG_DIR = configDir
  delete process.env.CLAUDIN_SIMPLE
  security = installFakeSecurity()
  claudeCodes = getSecureStorageServiceName(CREDENTIALS_SERVICE_SUFFIX)
  claudins = claudeCodes.replace('Claude Code', 'Claudin')
  setUp(profile('claudeAiOauth', 'mine'), profile('codex', 'codex'))
})

afterEach(() => {
  security.restore()
  saveGlobalConfig(current => ({
    ...current,
    providerProfiles: undefined,
    activeProviderProfileId: undefined,
    ownKeychainItem: undefined,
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

describe('the first start', () => {
  test('leaves the Claude Code login, and takes only what is its own', async () => {
    security.put(claudeCodes, shared())

    expect(await start()).toEqual([])

    expect(security.item(claudeCodes)).toEqual({
      claudeAiOauth: login('claude-code'),
      mcpOAuth,
      pluginSecrets: { plugin: { key: 'secret' } },
      somethingOfClaudeCode: { kept: true },
    })
    expect(security.item(claudins)).toEqual({
      accounts: shared().accounts,
      kimiDeviceId: 'device',
      mcpOAuth,
      pluginSecrets: { plugin: { key: 'secret' } },
    })
    expect(getSecureStorage().read()?.accounts?.mine?.credentials.accessToken).toBe('token:claudin')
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

  test('of a Claudin with no provider set up takes nothing at all', async () => {
    setUp()
    const before = { claudeAiOauth: login('claude-code'), mcpOAuth }
    security.put(claudeCodes, before)

    expect(await start()).toEqual([])

    expect(security.item(claudeCodes)).toEqual(before)
    expect(security.item(claudins)).toBeUndefined()
    expect(getGlobalConfig().providerProfiles).toEqual([])
  })

  test('with the logins in the plain text file leaves the Keychain alone', async () => {
    const file = join(configDir, '.credentials.json')
    writeFileSync(file, JSON.stringify({ accounts: shared().accounts }))
    security.put(claudeCodes, { claudeAiOauth: login('claude-code') })

    await start()

    expect(security.item(claudeCodes)).toEqual({ claudeAiOauth: login('claude-code') })
    expect(security.item(claudins)).toBeUndefined()
    expect(existsSync(file)).toBe(true)
    expect(getSecureStorage().read()?.accounts?.mine?.credentials.accessToken).toBe('token:claudin')
  })

  test('takes its own all the same when the plain text file has logins too', async () => {
    // Claudin over SSH, or in a container with the config dir mounted, signs in to the file.
    const file = join(configDir, '.credentials.json')
    writeFileSync(file, JSON.stringify({ accounts: { mine: { kind: 'claudeAiOauth', credentials: login('over-ssh') } } }))
    security.put(claudeCodes, shared())

    await start()

    expect(getSecureStorage().read()?.accounts).toEqual(shared().accounts as never)
    expect(security.item(claudeCodes)).toHaveProperty('claudeAiOauth', login('claude-code'))
    expect(existsSync(file)).toBe(true)
  })

  test('in --bare takes them as well, for its MCP servers', async () => {
    process.env.CLAUDIN_SIMPLE = '1'
    security.put(claudeCodes, { claudeAiOauth: login('both'), mcpOAuth })

    expect(await start()).toEqual([])

    expect(getSecureStorage().read()).toEqual({ claudeAiOauth: login('both'), mcpOAuth } as never)

    delete process.env.CLAUDIN_SIMPLE
    await start()

    expect(getSecureStorage().read()?.accounts?.mine?.credentials.accessToken).toBe('token:both')
  })

  test('twice at once moves the logins once', async () => {
    security.put(claudeCodes, shared())

    await Promise.all([start(), start()])

    expect(security.calls().filter(call => call === `add ${claudins}`)).toHaveLength(1)
    expect(security.item(claudeCodes)).toHaveProperty('claudeAiOauth', login('claude-code'))
  })
})

describe('the starts after it', () => {
  test('never ask for the Claude Code item again, whatever is in it', async () => {
    security.put(claudeCodes, shared())
    await start()
    security.put(claudeCodes, { claudeAiOauth: login('signed in again') })
    security.calls()

    await start()

    expect(security.calls().filter(call => call.endsWith(claudeCodes))).toEqual([])
    expect(security.item(claudeCodes)).toEqual({ claudeAiOauth: login('signed in again') })
    expect(getSecureStorage().read()?.accounts?.mine?.credentials.accessToken).toBe('token:claudin')
  })

  test('do not go back for the Claude Code login after signing out', async () => {
    security.put(claudeCodes, shared())
    await start()

    getSecureStorage().delete()
    await start()

    expect(security.item(claudeCodes)).toHaveProperty('claudeAiOauth', login('claude-code'))
    expect(getSecureStorage().read()).toEqual({})
  })
})

test('a start moves them before it asks whether the account has managed settings', () => {
  const entry = readFileSync(join(import.meta.dir, '../../platform/entrypoints/cli.tsx'), 'utf8')
  const at = (call: string): number => entry.indexOf(`${call}()`)

  expect(at('enableConfigs')).toBeGreaterThan(0)
  expect(at('await migrateAccounts')).toBeGreaterThan(at('enableConfigs'))
  expect(at('applySafeConfigEnvironmentVariables')).toBeGreaterThan(at('await migrateAccounts'))
})

describe('a Keychain that refuses', () => {
  test.each(['claudeCodes', 'claudins'] as const)('to read %s: nothing moves, and the next start tries again', async which => {
    const service = { claudeCodes, claudins }[which]
    security.put(claudeCodes, shared())
    security.refuse(service, 'unreadable')

    await start()

    expect(security.item(claudeCodes)).toEqual(shared())
    expect(security.item(claudins)).toBeUndefined()

    security.allow(service)
    await start()

    expect(security.item(claudins)).toHaveProperty('accounts', shared().accounts)
  })

  test('to write the new item: the logins stay where they are, and the next start tries again', async () => {
    security.put(claudeCodes, shared())
    security.refuse(claudins, 'unwritable')

    await start()

    expect(security.item(claudeCodes)).toEqual(shared())

    security.allow(claudins)
    await start()

    expect(security.item(claudins)).toHaveProperty('accounts', shared().accounts)
    expect(security.item(claudeCodes)).not.toHaveProperty('accounts')
  })
})
