// ProviderManager — lifecycle and the manage menu: what the mount reads, the
// async Codex credential refresh, where activation leaves the menu focus, and
// the activation branches the menu suite does not pin (an override that already
// names the activated profile, a Codex login missing its account id, a Codex
// profile that will not delete). Real profiles in the in-memory test config;
// see __testutils__/providerManagerHarness.tsx.
//
// Not reachable under `bun test`, and so not pinned here: the deferred
// (queueMicrotask) first load, the "Loading providers..." screen and the
// migration banner all sit behind `NODE_ENV !== 'test'`, and flipping NODE_ENV
// would make `saveGlobalConfig` write the developer's real config.

import { describe, expect, spyOn, test } from 'bun:test'

import * as providerProfiles from 'src/providers/presets/providerProfiles.js'
import {
  confirmRow,
  focusRow,
  globalActiveId,
  isRowFocused,
  modelChanges,
  mountProviderManager,
  pressEscUntil,
  profile,
  projectActiveId,
  seedProfiles,
  selectRow,
  storedProfiles,
  useProviderManagerHarness,
  waitForCondition,
  waitForFrame,
  waitForText,
} from 'src/providers/ui/__testutils__/providerManagerHarness.js'
import { loginIn, storedLogins } from 'src/providers/oauth/__testutils__/memorySecureStorage.js'

const harness = useProviderManagerHarness()

const codexProfile = profile('codex', {
  name: 'Codex OAuth',
  baseUrl: 'https://chatgpt.com/backend-api/codex',
  model: 'codexplan',
  apiKey: undefined,
})

const has =
  (text: string) =>
  (frame: string): boolean =>
    frame.includes(text)

describe('ProviderManager mount', () => {
  test('the menu lists each profile, marks the resolved one active and names both scopes', async () => {
    seedProfiles(
      [
        profile('p1', { name: 'Alpha' }),
        profile('p2', { name: 'Beta', model: 'b1, b2, b3, b4', apiKey: undefined }),
      ],
      { activeId: 'p1', projectActiveId: 'p2' },
    )
    const m = await mountProviderManager()
    try {
      const frame = await waitForText(m, 'Provider manager', '- Alpha', '- Beta')
      // The project override is what resolves, so Beta carries the marker.
      expect(frame).toContain(
        '- Alpha: openai-compatible · https://api.example.test/v1 · model-p1 · key set -',
      )
      expect(frame).toContain(
        '- Beta: openai-compatible · https://api.example.test/v1 · b1, b2 + 2 more · no key (active)',
      )
      expect(frame).toContain('Currently: Alpha')
      expect(frame).toContain('Currently: Beta (this project)')
      expect(frame).toContain('Stop overriding for this project; fall back to global')
      expect(frame).toContain('Active profile controls base URL, model, and API key used by this session.')
    } finally {
      await m.dispose()
    }
  })

  test('a global default naming a missing profile reads as unknown', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' })], { activeId: 'ghost' })
    const m = await mountProviderManager()
    try {
      const frame = await waitForText(m, 'Provider manager', '- Alpha')
      expect(frame).toContain('Currently: unknown')
      expect(frame).toContain('Override the global default for this project only')
      expect(frame).not.toContain('Clear project provider override')
    } finally {
      await m.dispose()
    }
  })

  test('first-run opens on the preset list, not the menu', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' })], { activeId: 'p1' })
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      const frame = await waitForText(m, 'Set up provider')
      expect(frame).not.toContain('Provider manager')
      expect(frame).not.toContain('Add provider')
    } finally {
      await m.dispose()
    }
  })

  test('manage mode opens on the menu, not the preset list', async () => {
    const m = await mountProviderManager({ mode: 'manage' })
    try {
      const frame = await waitForText(m, 'Provider manager', 'Add provider')
      expect(frame).not.toContain('Set up provider')
    } finally {
      await m.dispose()
    }
  })

  test('with no profiles the rows that need one do nothing on Enter', async () => {
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'No provider profiles configured yet.')
      for (const label of [
        'Set active provider (Global)',
        'Set active provider (Project)',
        'Edit provider',
        'Delete provider',
      ]) {
        await focusRow(m, label)
        m.stdin.write('\r')
        await Bun.sleep(150)
        const frame = m.frame()
        expect(frame).toContain('Provider manager')
        expect(frame).toContain('No provider profiles configured yet.')
        expect(frame).not.toContain('No providers available. Add one first.')
      }
      expect(m.onDone).not.toHaveBeenCalled()
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager Codex credential refresh', () => {
  test('the logout entry appears once a slow credential read lands after mount', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' })], { activeId: 'p1' })
    harness.storage.data = storedLogins({ codex: { accessToken: 'at', refreshToken: 'rt', accountId: 'acct', profileId: 'codex' } })
    harness.storage.readAsyncDelayMs = 250
    const m = await mountProviderManager()
    try {
      const first = await waitForText(m, 'Provider manager', '- Alpha')
      expect(first).not.toContain('Log out Codex OAuth')
      const later = await waitForText(m, 'Log out Codex OAuth')
      expect(later).toContain('Clear securely stored Codex OAuth credentials')
    } finally {
      await m.dispose()
    }
  })

  test('a stored blob with a blank access token is not a login', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' })], { activeId: 'p1' })
    harness.storage.data = {
      ...storedLogins({ codex: {
        accessToken: '   ',
        refreshToken: 'rt',
        idToken: 'id',
        accountId: 'acct',
        profileId: 'codex',
      } }),
    }
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager', '- Alpha')
      await Bun.sleep(150)
      expect(m.frame()).not.toContain('Log out Codex OAuth')
    } finally {
      await m.dispose()
    }
  })

  test('unmounting while the credential read is pending does not throw', async () => {
    harness.storage.data = storedLogins({ codex: { accessToken: 'at', refreshToken: 'rt', accountId: 'acct' } })
    harness.storage.readAsyncDelayMs = 150
    const m = await mountProviderManager()
    await waitForText(m, 'Provider manager')
    await m.dispose()
    await Bun.sleep(250)
    expect(m.onDone).not.toHaveBeenCalled()
  })

  test('a Codex profile that cannot be removed keeps the profile but the credentials go', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' }), codexProfile], { activeId: 'p1' })
    harness.storage.data = storedLogins({ codex: { accessToken: 'at', refreshToken: 'rt', accountId: 'acct', profileId: 'codex' } })
    const deleteSpy = spyOn(providerProfiles, 'deleteProviderProfile').mockReturnValue({
      removed: false,
    })
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager', 'Log out Codex OAuth')
      await selectRow(m, 'Log out Codex OAuth')
      await waitForFrame(m, frame => !frame.includes('Log out Codex OAuth'), 'logout entry gone')
      await Bun.sleep(150)
      // The failure goes to errorMessage, which the menu does not render; the
      // success status must not show.
      expect(m.frame()).not.toContain('Codex OAuth logged out.')
      expect(deleteSpy).toHaveBeenCalledWith('codex')
      expect(loginIn(harness.storage.data, 'codex')).toBeUndefined()
      expect(storedProfiles().map(p => p.id)).toEqual(['p1', 'codex'])
      expect(m.frame()).toContain('- Codex OAuth')
    } finally {
      deleteSpy.mockRestore()
      await m.dispose()
    }
  })
})

describe('ProviderManager global activation', () => {
  test('returns to the menu with the focus on Done', async () => {
    seedProfiles(
      [profile('p1', { name: 'Alpha' }), profile('p2', { name: 'Beta' })],
      { activeId: 'p1' },
    )
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager')
      expect(isRowFocused(m, 'Add provider')).toBe(true)
      await selectRow(m, 'Set active provider (Global)')
      await waitForText(m, 'Set active provider (Global)', 'Beta')
      await selectRow(m, 'Beta')
      await waitForText(m, 'Active provider: Beta', 'Add provider')
      await waitForCondition(() => isRowFocused(m, 'Done'), { label: 'Done focused' })
      expect(isRowFocused(m, 'Add provider')).toBe(false)
    } finally {
      await m.dispose()
    }
  })

  test('activating the profile the project override already names adds no note and keeps the session model', async () => {
    seedProfiles(
      [profile('p1', { name: 'Alpha' }), profile('p2', { name: 'Beta' })],
      { activeId: 'p1', projectActiveId: 'p2' },
    )
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager', 'Currently: Beta (this project)')
      await selectRow(m, 'Set active provider (Global)')
      await waitForText(m, 'Set active provider (Global)', 'Beta')
      await selectRow(m, 'Beta')
      await waitForCondition(() => m.onDone.mock.calls.length > 0)
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'activated',
        activeProfileId: 'p2',
        activeProviderName: 'Beta',
        activeProviderModel: 'model-p2',
        message: 'Provider switched to Beta (model-p2)',
      })
      const menu = await waitForText(m, 'Active provider: Beta', 'Add provider')
      expect(menu).not.toContain('project override still active')
      // An override was in place, so the session model is left alone even
      // though it resolves to the same profile.
      expect(modelChanges(m)).toEqual([])
      expect(globalActiveId()).toBe('p2')
      expect(projectActiveId()).toBe('p2')
    } finally {
      await m.dispose()
    }
  })

  test('under an override naming another profile, the reported model is the override one', async () => {
    seedProfiles(
      [
        profile('p1', { name: 'Alpha', model: 'a1; a2' }),
        profile('p2', { name: 'Beta', model: 'b1' }),
      ],
      { activeId: 'p2', projectActiveId: 'p1' },
    )
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager')
      await selectRow(m, 'Set active provider (Global)')
      await waitForText(m, 'Set active provider (Global)', 'Beta')
      await selectRow(m, 'Beta')
      await waitForCondition(() => m.onDone.mock.calls.length > 0)
      expect(m.onDone.mock.calls[0]?.[0]).toMatchObject({
        activeProfileId: 'p2',
        activeProviderModel: 'a1',
        message: 'Provider switched to Beta (a1)',
      })
      await waitForText(
        m,
        'Active provider: Beta (project override still active — this project keeps using Alpha; use "Clear project provider override" to apply the new default here)',
      )
    } finally {
      await m.dispose()
    }
  })

  test('the stored Codex profile switches the session; another profile gets the plain message', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' }), codexProfile], { activeId: 'codex' })
    harness.storage.data = storedLogins({ codex: { accessToken: 'at', refreshToken: 'rt', accountId: 'acct', profileId: 'codex' } })
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager', 'Log out Codex OAuth')
      await selectRow(m, 'Set active provider (Global)')
      await waitForText(m, 'Set active provider (Global)', 'Alpha')
      await selectRow(m, 'Alpha')
      const plain = await waitForText(m, 'Active provider: Alpha', 'Add provider')
      expect(plain).not.toContain('Claudin switched to it for this session')

      await selectRow(m, 'Set active provider (Global)', 'k')
      await waitForText(m, 'Set active provider (Global)', 'Codex OAuth')
      await selectRow(m, 'Codex OAuth')
      await waitForText(m, 'Active provider: Codex OAuth. Claudin switched to it for this session.')
      expect(m.onDone.mock.calls[1]?.[0]).toMatchObject({
        activeProfileId: 'codex',
        activeProviderModel: 'codexplan',
      })
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager project activation and override', () => {
  test('a Codex login missing its account id is saved for next startup with a warning', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' }), codexProfile], { activeId: 'p1' })
    harness.storage.data = storedLogins({ codex: { accessToken: 'opaque-token', refreshToken: 'rt', profileId: 'codex' } })
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager', 'Log out Codex OAuth')
      await selectRow(m, 'Set active provider (Project)')
      await waitForText(m, 'Set active provider (Project)', 'Codex OAuth')
      await selectRow(m, 'Codex OAuth')
      await waitForText(
        m,
        'Active provider for this project: Codex OAuth. Other projects keep the global default.. Saved for next startup. Warning: stored Codex OAuth credentials are missing a ChatGPT account id.',
      )
      expect(m.onDone.mock.calls[0]?.[0]).toMatchObject({
        action: 'activated',
        activeProfileId: 'codex',
        message: 'Provider switched to Codex OAuth (codexplan) for this project',
      })
      expect(projectActiveId()).toBe('codex')
      expect(globalActiveId()).toBe('p1')
    } finally {
      await m.dispose()
    }
  })

  test('Esc on the project list returns to the menu untouched', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' })], { activeId: 'p1' })
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager')
      await selectRow(m, 'Set active provider (Project)')
      await waitForText(m, 'Set active provider (Project)', 'Alpha')
      await pressEscUntil(m, has('Add provider'))
      expect(m.onDone).not.toHaveBeenCalled()
      expect(projectActiveId()).toBeUndefined()
    } finally {
      await m.dispose()
    }
  })

  test('clearing the override switches the session to the global default', async () => {
    seedProfiles(
      [profile('p1', { name: 'Alpha', model: 'a1; a2' }), profile('p2', { name: 'Beta' })],
      { activeId: 'p1', projectActiveId: 'p2' },
    )
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager', 'Clear project provider override')
      await selectRow(m, 'Clear project provider override')
      await waitForCondition(() => m.onDone.mock.calls.length > 0)
      expect(m.onDone.mock.calls[0]?.[0]).toMatchObject({
        action: 'activated',
        activeProfileId: 'p1',
        activeProviderModel: 'a1',
      })
      expect(modelChanges(m)).toEqual(['a1'])
      await waitForText(m, 'Project override cleared. Using global default: Alpha.')
      await waitForCondition(() => isRowFocused(m, 'Done'), { label: 'Done focused' })
      expect(projectActiveId()).toBeUndefined()
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager edit list', () => {
  test('picking a profile opens its edit form; Esc on the list goes back', async () => {
    seedProfiles(
      [profile('p1', { name: 'Alpha' }), profile('p2', { name: 'Beta' })],
      { activeId: 'p1' },
    )
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager')
      await selectRow(m, 'Edit provider')
      await waitForText(m, 'Edit provider', 'Beta')
      await pressEscUntil(m, has('Add provider'))

      await focusRow(m, 'Edit provider')
      await confirmRow(m, 'Edit provider')
      await waitForText(m, 'Edit provider', 'Beta')
      await selectRow(m, 'Beta')
      const form = await waitForText(m, 'Edit provider profile', 'Step 1 of')
      expect(form).toContain('Beta')
      expect(m.onDone).not.toHaveBeenCalled()
    } finally {
      await m.dispose()
    }
  })
})
