// ProviderManager — deleting a profile: which OAuth / token credentials go with
// it, the warnings when a store refuses, and the session model that follows
// the deletion. Real profiles and an in-memory secure store; see
// __testutils__/providerManagerHarness.tsx.

import { describe, expect, test } from 'bun:test'

import { DEFAULT_XAI_BASE_URL } from 'src/providers/presets/providerConfig.js'
import { deleteProviderProfile } from 'src/providers/presets/providerProfiles.js'
import {
  confirmRow,
  focusRow,
  globalActiveId,
  modelChanges,
  mountProviderManager,
  profile,
  type MountedProviderManager,
  seedProfiles,
  selectRow,
  storedProfiles,
  useProviderManagerHarness,
  waitForText,
} from 'src/providers/ui/__testutils__/providerManagerHarness.js'
import { KIMI_OAUTH_BASE_URL } from 'src/providers/ui/providerManagerConstants.js'
import { loginIn, storedLogins } from 'src/providers/oauth/__testutils__/memorySecureStorage.js'

const harness = useProviderManagerHarness()

async function deleteByName(
  m: MountedProviderManager,
  name: string,
  beforeConfirm?: () => void,
): Promise<string> {
  await waitForText(m, 'Provider manager', 'Delete provider')
  await selectRow(m, 'Delete provider')
  await waitForText(m, 'Delete provider', 'Search providers')
  await focusRow(m, name)
  beforeConfirm?.()
  await confirmRow(m, name)
  return waitForText(m, 'Provider manager', 'Add provider')
}

const xaiOAuth = profile('xai', {
  name: 'xAI / Grok (OAuth)',
  baseUrl: DEFAULT_XAI_BASE_URL,
  model: 'grok-4',
  apiKey: undefined,
})
const kimiOAuth = profile('kimi', {
  name: 'Moonshot AI',
  baseUrl: KIMI_OAUTH_BASE_URL,
  model: 'kimi-for-coding',
  apiKey: undefined,
})
const copilot = profile('copilot', {
  name: 'GitHub Copilot',
  baseUrl: 'https://api.githubcopilot.com',
  model: 'github:copilot',
  apiKey: 'gh-token',
  extras: { githubToken: 'gh-token' },
})
const codex = profile('codex', {
  name: 'Codex OAuth',
  baseUrl: 'https://chatgpt.com/backend-api/codex',
  model: 'codexplan',
  apiKey: undefined,
})
const keep = profile('keep', { name: 'Keeper', model: 'keep-1; keep-2' })

describe('ProviderManager delete', () => {
  test('deleting an inactive plain profile touches no credentials and no session model', async () => {
    seedProfiles([keep, profile('p2', { name: 'Doomed' })], { activeId: 'keep' })
    harness.storage.data = storedLogins({ xai: { accessToken: 'x', profileId: 'xai' } })
    const m = await mountProviderManager()
    try {
      const menu = await deleteByName(m, 'Doomed')
      expect(menu).toContain('Provider deleted')
      expect(menu).not.toContain('Warning')
      expect(storedProfiles().map(p => p.id)).toEqual(['keep'])
      expect(loginIn(harness.storage.data, 'xai')).toEqual({ accessToken: 'x', profileId: 'xai' })
      expect(modelChanges(m)).toEqual([])
      expect(m.onDone).not.toHaveBeenCalled()
    } finally {
      await m.dispose()
    }
  })

  test('deleting the active profile moves the session to the next profile primary model', async () => {
    seedProfiles([profile('p1', { name: 'Doomed' }), keep], { activeId: 'p1' })
    const m = await mountProviderManager()
    try {
      await deleteByName(m, 'Doomed')
      expect(globalActiveId()).toBe('keep')
      expect(modelChanges(m)).toEqual(['keep-1'])
    } finally {
      await m.dispose()
    }
  })

  test('deleting the last profile clears the session model', async () => {
    seedProfiles([profile('p1', { name: 'Only' })], { activeId: 'p1' })
    const m = await mountProviderManager({ mainLoopModel: 'model-p1' })
    try {
      const menu = await deleteByName(m, 'Only')
      expect(menu).toContain('Provider deleted')
      expect(menu).toContain('No provider profiles configured yet.')
      expect(storedProfiles()).toEqual([])
      expect(modelChanges(m)).toEqual([null])
    } finally {
      await m.dispose()
    }
  })

  test('a profile deleted behind the list says it could not be deleted', async () => {
    seedProfiles([keep, profile('p2', { name: 'Ghost' })], { activeId: 'keep' })
    const m = await mountProviderManager()
    try {
      const menu = await deleteByName(m, 'Ghost', () => deleteProviderProfile('p2'))
      expect(menu).toContain('Could not delete provider.')
      expect(menu).not.toContain('Provider deleted')
    } finally {
      await m.dispose()
    }
  })

  test('the xAI OAuth profile takes its stored credentials with it', async () => {
    seedProfiles([keep, xaiOAuth], { activeId: 'keep' })
    harness.storage.data = storedLogins({ xai: { accessToken: 'x', refreshToken: 'r', profileId: 'xai' }, kimiCode: { accessToken: 'k', profileId: 'kimi' } })
    const m = await mountProviderManager()
    try {
      const menu = await deleteByName(m, 'xAI / Grok (OAuth)')
      expect(menu).toContain('Provider deleted')
      expect(menu).not.toContain('Warning')
      expect(loginIn(harness.storage.data, 'xai')).toBeUndefined()
      expect(loginIn(harness.storage.data, 'kimiCode')).toEqual({ accessToken: 'k', profileId: 'kimi' })
    } finally {
      await m.dispose()
    }
  })

  test('an xAI profile with a static key keeps the OAuth session', async () => {
    seedProfiles([keep, { ...xaiOAuth, apiKey: 'xai-static' }], { activeId: 'keep' })
    harness.storage.data = storedLogins({ xai: { accessToken: 'x', profileId: 'login' } })
    const m = await mountProviderManager()
    try {
      await deleteByName(m, 'xAI / Grok (OAuth)')
      expect(loginIn(harness.storage.data, 'xai')).toEqual({ accessToken: 'x', profileId: 'login' })
    } finally {
      await m.dispose()
    }
  })

  test('an xAI OAuth profile the stored session does not name keeps the session', async () => {
    seedProfiles([keep, xaiOAuth], { activeId: 'keep' })
    harness.storage.data = storedLogins({ xai: { accessToken: 'x', profileId: 'someone-else' } })
    const m = await mountProviderManager()
    try {
      await deleteByName(m, 'xAI / Grok (OAuth)')
      expect(loginIn(harness.storage.data, 'xai')).toEqual({ accessToken: 'x', profileId: 'someone-else' })
    } finally {
      await m.dispose()
    }
  })

  test('the Kimi Code OAuth profile takes its stored credentials with it', async () => {
    seedProfiles([keep, kimiOAuth], { activeId: 'keep' })
    harness.storage.data = {
      ...storedLogins({ kimiCode: { accessToken: 'k', refreshToken: 'r', profileId: 'kimi' }, xai: { accessToken: 'x', profileId: 'xai' } }),
      kimiDeviceId: 'device-1',
    }
    const m = await mountProviderManager()
    try {
      const menu = await deleteByName(m, 'Moonshot AI')
      expect(menu).toContain('Provider deleted')
      expect(loginIn(harness.storage.data, 'kimiCode')).toBeUndefined()
      expect(harness.storage.data?.kimiDeviceId).toBe('device-1')
      expect(loginIn(harness.storage.data, 'xai')).toEqual({ accessToken: 'x', profileId: 'xai' })
    } finally {
      await m.dispose()
    }
  })

  test('a Kimi profile with a static key keeps the OAuth session', async () => {
    seedProfiles([keep, { ...kimiOAuth, apiKey: 'sk-kimi' }], { activeId: 'keep' })
    harness.storage.data = storedLogins({ kimiCode: { accessToken: 'k', profileId: 'login' } })
    const m = await mountProviderManager()
    try {
      await deleteByName(m, 'Moonshot AI')
      expect(loginIn(harness.storage.data, 'kimiCode')).toEqual({ accessToken: 'k', profileId: 'login' })
    } finally {
      await m.dispose()
    }
  })

  test('a Copilot profile takes the GitHub token with it', async () => {
    seedProfiles([keep, copilot], { activeId: 'keep' })
    harness.storage.data = storedLogins({ githubModels: { accessToken: 'gh-token', profileId: copilot.id } })
    const m = await mountProviderManager()
    try {
      const menu = await deleteByName(m, 'GitHub Copilot')
      expect(menu).toContain('Provider deleted')
      expect(loginIn(harness.storage.data, 'githubModels')).toBeUndefined()
    } finally {
      await m.dispose()
    }
  })

  test('the stored Codex OAuth profile takes its credentials with it', async () => {
    seedProfiles([keep, codex], { activeId: 'keep' })
    harness.storage.data = storedLogins({ codex: { accessToken: 'at', accountId: 'acct', profileId: 'codex' } })
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Log out Codex OAuth')
      const menu = await deleteByName(m, 'Codex OAuth')
      expect(menu).toContain('Provider deleted')
      expect(loginIn(harness.storage.data, 'codex')).toBeUndefined()
      expect(menu).not.toContain('Log out Codex OAuth')
    } finally {
      await m.dispose()
    }
  })

  test('a refusing store turns every credential clear into a warning', async () => {
    // Kimi and xAI name their own cause; Codex and Copilot pass the store's
    // (missing) warning through, so their fallback text shows.
    seedProfiles([keep, codex], { activeId: 'keep' })
    harness.storage.data = storedLogins({ codex: { accessToken: 'at', accountId: 'acct', profileId: 'codex' } })
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Log out Codex OAuth')
      const menu = await deleteByName(m, 'Codex OAuth', () => {
        harness.storage.failUpdates = true
      })
      expect(menu).toContain(
        'Provider deleted. Warning: could not clear the Codex login.',
      )
      expect(storedProfiles().map(p => p.id)).toEqual(['keep'])
      // The clear failed, so the stored login still names the deleted
      // profile — and the logout entry stays.
      expect(loginIn(harness.storage.data, 'codex')?.profileId).toBe('codex')
      expect(menu).toContain('Log out Codex OAuth')
    } finally {
      await m.dispose()
    }
  })

  test('a refusing store warns for Copilot with its own fallback', async () => {
    seedProfiles([keep, copilot], { activeId: 'keep' })
    harness.storage.data = storedLogins({ githubModels: { accessToken: 'gh-token', profileId: copilot.id } })
    const m = await mountProviderManager()
    try {
      const menu = await deleteByName(m, 'GitHub Copilot', () => {
        harness.storage.failUpdates = true
      })
      expect(menu).toContain('Provider deleted. Warning: could not clear the Copilot login.')
    } finally {
      await m.dispose()
    }
  })

  test('a store warning is passed through for xAI', async () => {
    seedProfiles([keep, xaiOAuth], { activeId: 'keep' })
    harness.storage.data = storedLogins({ xai: { accessToken: 'x', profileId: 'xai' } })
    const m = await mountProviderManager()
    try {
      const menu = await deleteByName(m, 'xAI / Grok (OAuth)', () => {
        harness.storage.failUpdates = 'keyring locked'
      })
      expect(menu).toContain('Provider deleted. Warning: keyring locked.')
      expect(loginIn(harness.storage.data, 'xai')).toEqual({ accessToken: 'x', profileId: 'xai' })
    } finally {
      await m.dispose()
    }
  })

  test('a store with no warning still names the cause for Kimi', async () => {
    seedProfiles([keep, kimiOAuth], { activeId: 'keep' })
    harness.storage.data = storedLogins({ kimiCode: { accessToken: 'k', profileId: 'kimi' } })
    const m = await mountProviderManager()
    try {
      const menu = await deleteByName(m, 'Moonshot AI', () => {
        harness.storage.failUpdates = true
      })
      // clearKimiCredentials substitutes its own cause, so the
      // 'could not clear Kimi Code OAuth credentials' fallback never shows.
      expect(menu).toContain('Provider deleted. Warning: secure storage update failed.')
      expect(menu).not.toContain('could not clear Kimi Code OAuth credentials')
    } finally {
      await m.dispose()
    }
  })
})
