import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { saveCurrentProjectConfig, saveGlobalConfig } from 'src/platform/config/config.js'
import { anthropicAccountInUse, watchAnthropicAccount } from 'src/providers/auth/accountSwitch.js'
import { emitAuthChanged, getAuthVersion } from 'src/providers/auth/authChanged.js'
import { currentLimits, emitStatusChange, resetClaudeLimits } from 'src/providers/claudeAiLimits.js'
import {
  type AnthropicAccounts,
  claudeLogin,
  HOME,
  installAnthropicAccounts,
  OTHER,
  WORK,
} from 'src/providers/oauth/__testutils__/anthropicAccounts.js'
import { clearAnthropicLogin, saveAnthropicLogin } from 'src/providers/oauth/anthropicCredentials.js'
import { setActiveProviderProfileForProject } from 'src/providers/presets/providerProfiles.js'

let accounts: AnthropicAccounts
let stop: () => void = () => {}
let switches: Array<string | undefined>

beforeEach(() => {
  accounts = installAnthropicAccounts(WORK)
  switches = []
})

afterEach(() => {
  stop()
  resetClaudeLimits()
  saveCurrentProjectConfig(current => ({ ...current, activeProviderProfileId: undefined }))
  accounts.restore()
})

const settle = () => Bun.sleep(1)

function watch(): void {
  stop = watchAnthropicAccount(async () => {
    switches.push(anthropicAccountInUse())
  })
}

describe('watchAnthropicAccount', () => {
  test('a change of the global default to another account is a switch', async () => {
    watch()
    accounts.switchTo(HOME)
    await settle()
    expect(switches).toEqual([HOME])
  })

  test("so are the project's pin and clearing it", async () => {
    watch()
    setActiveProviderProfileForProject(HOME)
    await settle()
    setActiveProviderProfileForProject(null)
    await settle()
    expect(switches).toEqual([HOME, WORK])
  })

  test('leaving Anthropic and coming back to the same account is not; coming back to another is', async () => {
    watch()
    accounts.switchTo(OTHER)
    await settle()
    expect(anthropicAccountInUse()).toBeUndefined()
    accounts.switchTo(WORK)
    await settle()
    expect(switches).toEqual([])

    accounts.switchTo(OTHER)
    accounts.switchTo(HOME)
    await settle()
    expect(switches).toEqual([HOME])
  })

  test('starting on another provider, the first Anthropic account is a switch', async () => {
    accounts.switchTo(OTHER)
    watch()
    accounts.switchTo(WORK)
    await settle()
    expect(switches).toEqual([WORK])
  })

  test('after a sign-in gives the profile in use its own login, going back to the one it borrowed is a switch', async () => {
    clearAnthropicLogin(HOME)
    accounts.switchTo(HOME)
    watch()
    expect(anthropicAccountInUse()).toBe(WORK)
    emitStatusChange({ status: 'rejected', unifiedRateLimitFallbackAvailable: false, resetsAt: 4_102_444_800 })

    saveAnthropicLogin({ ...claudeLogin('home'), profileId: HOME })
    emitAuthChanged()
    // The limits were the borrowed account's; the sign-in announced the rest itself.
    expect(currentLimits.resetsAt).toBeUndefined()
    expect(switches).toEqual([])

    accounts.switchTo(WORK)
    await settle()
    expect(switches).toEqual([WORK])
  })

  test('any other config write is not, and nothing is heard once stopped', async () => {
    watch()
    saveGlobalConfig(current => ({ ...current, numStartups: (current.numStartups ?? 0) + 1 }))
    stop()
    accounts.switchTo(HOME)
    await settle()
    expect(switches).toEqual([])
  })

  test('by default it forgets the limits of the previous account and announces the change', async () => {
    emitStatusChange({ status: 'rejected', unifiedRateLimitFallbackAvailable: false, resetsAt: 4_102_444_800 })
    const before = getAuthVersion()
    stop = watchAnthropicAccount()

    accounts.switchTo(HOME)
    for (let i = 0; i < 100 && getAuthVersion() === before; i++) await Bun.sleep(5)

    expect(getAuthVersion()).toBe(before + 1)
    expect(currentLimits).toMatchObject({ status: 'allowed' })
    expect(currentLimits.resetsAt).toBeUndefined()
  })
})
