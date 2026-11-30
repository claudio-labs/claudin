// ProviderManager — the manage menu: listing, activation (global and project),
// clearing a project override and the Codex OAuth logout entry. Real profiles
// in the in-memory test config; see __testutils__/providerManagerHarness.tsx.

import { describe, expect, test } from 'bun:test'

import { getDefaultMainLoopModel } from 'src/providers/model/model.js'
import {
  confirmRow,
  focusRow,
  globalActiveId,
  modelChanges,
  mountProviderManager,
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
import { deleteProviderProfile } from 'src/providers/presets/providerProfiles.js'

const harness = useProviderManagerHarness()

describe('ProviderManager menu', () => {
  test('lists profiles with the active marker and closes on Done', async () => {
    seedProfiles(
      [
        profile('p1', { name: 'Alpha' }),
        profile('p2', { name: 'Beta' }),
      ],
      { activeId: 'p2' },
    )
    const m = await mountProviderManager()
    try {
      const frame = await waitForText(m, 'Provider manager', '- Alpha', '- Beta')
      expect(frame).toContain('Currently: Beta')
      expect(frame).not.toContain('No provider profiles configured yet.')
      // No project override → no clear entry; no Codex creds → no logout.
      expect(frame).not.toContain('Clear project provider override')
      expect(frame).not.toContain('Log out Codex OAuth')

      await selectRow(m, 'Done', 'j', () => m.onDone.mock.calls.length > 0)
      expect(m.onDone).toHaveBeenCalledWith({
        action: 'cancelled',
        message: 'Provider manager closed',
      })
    } finally {
      await m.dispose()
    }
  })

  test('with no profiles it says so, and Esc closes as cancelled', async () => {
    const m = await mountProviderManager()
    try {
      const frame = await waitForText(m, 'No provider profiles configured yet.')
      expect(frame).toContain('Default profile for projects without an override')
      expect(frame).toContain('Override the global default for this project only')
      m.stdin.write('\x1b')
      await waitForCondition(() => m.onDone.mock.calls.length > 0)
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'cancelled',
        message: 'Provider manager closed',
      })
    } finally {
      await m.dispose()
    }
  })

  test('global activation switches the session model to the primary model', async () => {
    seedProfiles(
      [
        profile('p1', { name: 'Alpha', model: 'alpha-1; alpha-2' }),
        profile('p2', { name: 'Beta', model: 'beta-1, beta-2' }),
      ],
      { activeId: 'p1' },
    )
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager')
      await selectRow(m, 'Set active provider (Global)')
      const list = await waitForText(m, 'Set active provider (Global)', 'Beta')
      expect(list).toContain('Alpha (active, global default)')
      expect(list).toContain('openai-compatible · https://api.example.test/v1 · beta-1, beta-2')
      await selectRow(m, 'Beta')

      await waitForCondition(() => m.onDone.mock.calls.length > 0)
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'activated',
        activeProfileId: 'p2',
        activeProviderName: 'Beta',
        activeProviderModel: 'beta-1',
        message: 'Provider switched to Beta (beta-1)',
      })
      expect(globalActiveId()).toBe('p2')
      expect(
        m.appStateChanges.some(
          ({ newState }) =>
            newState.mainLoopModel === 'beta-1' &&
            newState.mainLoopModelForSession === null,
        ),
      ).toBe(true)
      const menu = await waitForText(m, 'Active provider: Beta')
      expect(menu).toContain('Provider manager')
    } finally {
      await m.dispose()
    }
  })

  test('global activation under a project override keeps the session model and says why', async () => {
    seedProfiles(
      [
        profile('p1', { name: 'Alpha' }),
        profile('p2', { name: 'Beta' }),
      ],
      { activeId: 'p1', projectActiveId: 'p1' },
    )
    const m = await mountProviderManager()
    try {
      const menu = await waitForText(m, 'Provider manager', 'Clear project provider override')
      expect(menu).toContain('Currently: Alpha (this project)')
      expect(menu).toContain('Stop overriding for this project; fall back to global')
      await selectRow(m, 'Set active provider (Global)')
      const list = await waitForText(m, 'Set active provider (Global)', 'Beta')
      expect(list).toContain('Alpha (active, this project, global default)')
      await selectRow(m, 'Beta')

      await waitForCondition(() => m.onDone.mock.calls.length > 0)
      expect(m.onDone.mock.calls[0]?.[0]).toMatchObject({
        action: 'activated',
        activeProfileId: 'p2',
        activeProviderModel: 'model-p1',
      })
      // The override keeps resolving to Alpha, so the session model is not
      // touched by a global-default change.
      expect(modelChanges(m)).toEqual([])
      await waitForText(m, 'project override still active — this project keeps using Alpha')
      expect(globalActiveId()).toBe('p2')
      expect(projectActiveId()).toBe('p1')
    } finally {
      await m.dispose()
    }
  })

  test('a blank-model profile activates with the provider default model', async () => {
    seedProfiles(
      [
        profile('p1', { name: 'Alpha' }),
        profile('anth', {
          name: 'Anthropic',
          provider: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          model: '',
        }),
      ],
      { activeId: 'p1' },
    )
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager')
      await selectRow(m, 'Set active provider (Global)')
      const list = await waitForText(m, 'Set active provider (Global)', 'Anthropic')
      expect(list).toContain('anthropic · https://api.anthropic.com')
      await selectRow(m, 'Anthropic')
      await waitForCondition(() => m.onDone.mock.calls.length > 0)
      const result = m.onDone.mock.calls[0]?.[0]
      expect(result?.activeProviderModel).toBe(getDefaultMainLoopModel())
      expect(result?.activeProviderModel).not.toBe('')
    } finally {
      await m.dispose()
    }
  })

  test('activating a profile deleted behind the list fails, and the menu keeps the busy status', async () => {
    seedProfiles(
      [profile('p1', { name: 'Alpha' }), profile('p2', { name: 'Beta' })],
      { activeId: 'p1' },
    )
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager')
      await selectRow(m, 'Set active provider (Global)')
      await waitForText(m, 'Set active provider (Global)', 'Beta')
      await focusRow(m, 'Beta')
      deleteProviderProfile('p2')
      await confirmRow(m, 'Beta')
      // BUG (pinned): the failure sets errorMessage, which the menu never
      // renders, and the "Activating provider..." status set before the
      // attempt is never cleared — the user sees a stale progress line.
      const menu = await waitForText(m, 'Provider manager', 'Activating provider...')
      expect(menu).not.toContain('Could not change active provider.')
      expect(m.onDone).not.toHaveBeenCalled()
    } finally {
      await m.dispose()
    }
  })

  test('an error thrown while finishing activation is caught and the menu returns', async () => {
    seedProfiles(
      [profile('p1', { name: 'Alpha' }), profile('p2', { name: 'Beta' })],
      { activeId: 'p1' },
    )
    let throws = true
    const m = await mountProviderManager({
      onDone: () => {
        if (throws) {
          throws = false
          throw new Error('caller blew up')
        }
      },
    })
    try {
      await waitForText(m, 'Provider manager')
      await selectRow(m, 'Set active provider (Global)')
      await waitForText(m, 'Set active provider (Global)', 'Beta')
      await selectRow(m, 'Beta')
      const menu = await waitForText(m, 'Provider manager', 'Add provider')
      // statusMessage is cleared in the catch; the error itself is set as
      // errorMessage, which the menu does not render.
      expect(menu).not.toContain('Activating provider...')
      expect(menu).not.toContain('caller blew up')
      expect(globalActiveId()).toBe('p2')
    } finally {
      await m.dispose()
    }
  })

  test('Esc on the profile list returns to the menu', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' })], { activeId: 'p1' })
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager')
      await selectRow(m, 'Set active provider (Global)')
      await waitForText(m, 'Set active provider (Global)', 'Search providers')
      await Bun.sleep(50)
      m.stdin.write('\x1b')
      await waitForText(m, 'Provider manager', 'Add provider')
      expect(m.onDone).not.toHaveBeenCalled()
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager project activation', () => {
  test('sets the project override and the session model', async () => {
    seedProfiles(
      [profile('p1', { name: 'Alpha' }), profile('p2', { name: 'Beta', model: 'b1; b2' })],
      { activeId: 'p1' },
    )
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager')
      await selectRow(m, 'Set active provider (Project)')
      await waitForText(m, 'Set active provider (Project)', 'Beta')
      await selectRow(m, 'Beta')
      await waitForCondition(() => m.onDone.mock.calls.length > 0)
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'activated',
        activeProfileId: 'p2',
        activeProviderName: 'Beta',
        activeProviderModel: 'b1',
        message: 'Provider switched to Beta (b1) for this project',
      })
      expect(projectActiveId()).toBe('p2')
      expect(globalActiveId()).toBe('p1')
      expect(m.appStateChanges.some(({ newState }) => newState.mainLoopModel === 'b1')).toBe(true)
      await waitForText(
        m,
        'Active provider for this project: Beta. Other projects keep the global default.',
      )
    } finally {
      await m.dispose()
    }
  })

  test('re-selecting the current project profile keeps it', async () => {
    seedProfiles(
      [profile('p1', { name: 'Alpha' }), profile('p2', { name: 'Beta' })],
      { activeId: 'p1', projectActiveId: 'p2' },
    )
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager', 'Currently: Beta (this project)')
      await selectRow(m, 'Set active provider (Project)')
      await waitForText(m, 'Set active provider (Project)', 'Beta (active, this project)')
      await selectRow(m, 'Beta')
      await waitForCondition(() => m.onDone.mock.calls.length > 0)
      expect(m.onDone.mock.calls[0]?.[0]).toMatchObject({
        action: 'activated',
        activeProfileId: 'p2',
      })
      expect(projectActiveId()).toBe('p2')
    } finally {
      await m.dispose()
    }
  })

  test('a profile deleted behind the list fails and leaves the busy status', async () => {
    seedProfiles(
      [profile('p1', { name: 'Alpha' }), profile('p2', { name: 'Beta' })],
      { activeId: 'p1' },
    )
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager')
      await selectRow(m, 'Set active provider (Project)')
      await waitForText(m, 'Set active provider (Project)', 'Beta')
      await focusRow(m, 'Beta')
      deleteProviderProfile('p2')
      await confirmRow(m, 'Beta')
      // BUG (pinned): same stale status as the global path.
      const menu = await waitForText(m, 'Provider manager', 'Setting provider for this project...')
      expect(menu).not.toContain('Could not set project provider override.')
      expect(projectActiveId()).toBeUndefined()
    } finally {
      await m.dispose()
    }
  })

  test('an error thrown while finishing is caught and the menu returns', async () => {
    seedProfiles(
      [profile('p1', { name: 'Alpha' }), profile('p2', { name: 'Beta' })],
      { activeId: 'p1' },
    )
    let throws = true
    const m = await mountProviderManager({
      onDone: () => {
        if (throws) {
          throws = false
          throw new Error('caller blew up')
        }
      },
    })
    try {
      await waitForText(m, 'Provider manager')
      await selectRow(m, 'Set active provider (Project)')
      await waitForText(m, 'Set active provider (Project)', 'Beta')
      await selectRow(m, 'Beta')
      const menu = await waitForText(m, 'Provider manager', 'Add provider')
      expect(menu).not.toContain('Setting provider for this project...')
      expect(projectActiveId()).toBe('p2')
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager clear project override', () => {
  test('falls back to the global default and reports it', async () => {
    seedProfiles(
      [profile('p1', { name: 'Alpha', model: 'a1; a2' }), profile('p2', { name: 'Beta' })],
      { activeId: 'p1', projectActiveId: 'p2' },
    )
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager', 'Clear project provider override')
      await selectRow(m, 'Clear project provider override')
      await waitForCondition(() => m.onDone.mock.calls.length > 0)
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'activated',
        activeProfileId: 'p1',
        activeProviderName: 'Alpha',
        activeProviderModel: 'a1',
        message: 'Project override cleared — using Alpha (a1)',
      })
      expect(projectActiveId()).toBeUndefined()
      expect(m.appStateChanges.some(({ newState }) => newState.mainLoopModel === 'a1')).toBe(true)
      const menu = await waitForText(m, 'Project override cleared. Using global default: Alpha.')
      expect(menu).not.toContain('Clear project provider override')
    } finally {
      await m.dispose()
    }
  })

  test('a stale override with no profiles left is cleared as a plain save', async () => {
    seedProfiles([], { projectActiveId: 'gone' })
    const m = await mountProviderManager()
    try {
      const menu = await waitForText(m, 'Provider manager', 'Clear project provider override')
      expect(menu).toContain('Project override points to a missing profile; clear it')
      await selectRow(m, 'Clear project provider override')
      await waitForCondition(() => m.onDone.mock.calls.length > 0)
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'saved',
        message: 'Project provider override cleared. No global default set.',
      })
      expect(projectActiveId()).toBeUndefined()
      expect(modelChanges(m)).toEqual([])
      await waitForText(m, 'Project provider override cleared. No global default set.')
    } finally {
      await m.dispose()
    }
  })

  test('an error thrown while finishing is caught and the menu returns', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' })], { activeId: 'p1', projectActiveId: 'p1' })
    let throws = true
    const m = await mountProviderManager({
      onDone: () => {
        if (throws) {
          throws = false
          throw new Error('caller blew up')
        }
      },
    })
    try {
      await waitForText(m, 'Provider manager', 'Clear project provider override')
      await selectRow(m, 'Clear project provider override')
      await waitForFrame(
        m,
        frame =>
          frame.includes('Add provider') &&
          !frame.includes('Clear project provider override') &&
          !frame.includes('Clearing project provider override...'),
        'menu after a failed clear',
      )
      expect(projectActiveId()).toBeUndefined()
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager Codex OAuth state', () => {
  const codexProfile = profile('codex', {
    name: 'Codex OAuth',
    baseUrl: 'https://chatgpt.com/backend-api/codex',
    model: 'codexplan',
    apiKey: undefined,
  })

  test('activating the stored Codex profile switches the session', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' }), codexProfile], { activeId: 'p1' })
    harness.storage.data = {
      codex: { accessToken: 'at', refreshToken: 'rt', accountId: 'acct', profileId: 'codex' },
    }
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager', 'Log out Codex OAuth')
      await selectRow(m, 'Set active provider (Global)')
      await waitForText(m, 'Set active provider (Global)', 'Codex OAuth')
      await selectRow(m, 'Codex OAuth')
      await waitForText(m, 'Active provider: Codex OAuth. Claudin switched to it for this session.')
      expect(m.onDone.mock.calls[0]?.[0]).toMatchObject({
        action: 'activated',
        activeProfileId: 'codex',
        activeProviderModel: 'codexplan',
      })
    } finally {
      await m.dispose()
    }
  })

  test('a stored Codex login without an account id activates with a warning', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' }), codexProfile], { activeId: 'p1' })
    harness.storage.data = {
      codex: { accessToken: 'opaque-token', refreshToken: 'rt', profileId: 'codex' },
    }
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager', 'Log out Codex OAuth')
      await selectRow(m, 'Set active provider (Global)')
      await waitForText(m, 'Set active provider (Global)', 'Codex OAuth')
      // Hold the activation's credential read so the busy screen renders.
      harness.storage.readAsyncDelayMs = 150
      await selectRow(m, 'Codex OAuth')
      await waitForText(m, 'Activating provider...', 'Please wait while the provider is being configured.')
      await waitForText(
        m,
        'Active provider: Codex OAuth. Saved for next startup. Warning: stored Codex OAuth credentials are missing a ChatGPT account id.',
      )
    } finally {
      await m.dispose()
    }
  })

  test('Codex credentials that vanish before activation warn they could not be loaded (project scope)', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' }), codexProfile], { activeId: 'p1' })
    harness.storage.data = {
      codex: { accessToken: 'at', refreshToken: 'rt', accountId: 'acct', profileId: 'codex' },
    }
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager', 'Log out Codex OAuth')
      await selectRow(m, 'Set active provider (Project)')
      await waitForText(m, 'Set active provider (Project)', 'Codex OAuth')
      harness.storage.data = null
      await selectRow(m, 'Codex OAuth')
      await waitForText(
        m,
        'Active provider for this project: Codex OAuth. Other projects keep the global default.. Saved for next startup. Warning: stored Codex OAuth credentials could not be loaded.',
      )
      expect(projectActiveId()).toBe('codex')
    } finally {
      await m.dispose()
    }
  })

  test('project activation of the stored Codex profile with a full login', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' }), codexProfile], { activeId: 'p1' })
    harness.storage.data = {
      codex: { accessToken: 'at', refreshToken: 'rt', accountId: 'acct', profileId: 'codex' },
    }
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager', 'Log out Codex OAuth')
      await selectRow(m, 'Set active provider (Project)')
      await waitForText(m, 'Set active provider (Project)', 'Codex OAuth')
      await selectRow(m, 'Codex OAuth')
      await waitForText(
        m,
        'Active provider for this project: Codex OAuth. Other projects keep the global default.. Claudin switched to it for this session.',
      )
    } finally {
      await m.dispose()
    }
  })

  test('bare mode never offers the Codex logout, whatever is stored', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' }), codexProfile], { activeId: 'p1' })
    harness.storage.data = {
      codex: { accessToken: 'at', refreshToken: 'rt', accountId: 'acct', profileId: 'codex' },
    }
    // The harness restores CLAUDIN_SIMPLE after each test.
    process.env.CLAUDIN_SIMPLE = '1'
    const m = await mountProviderManager()
    try {
      const menu = await waitForText(m, 'Provider manager', '- Codex OAuth')
      await Bun.sleep(100)
      expect(menu).not.toContain('Log out Codex OAuth')
      expect(m.frame()).not.toContain('Log out Codex OAuth')
    } finally {
      await m.dispose()
    }
  })

  test('logging out clears the credentials and removes the Codex profile', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' }), codexProfile], { activeId: 'codex' })
    harness.storage.data = {
      codex: { accessToken: 'at', refreshToken: 'rt', accountId: 'acct', profileId: 'codex' },
      xai: { accessToken: 'keep-me' },
    }
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager', 'Log out Codex OAuth')
      await selectRow(m, 'Log out Codex OAuth')
      const menu = await waitForText(m, 'Codex OAuth logged out.')
      expect(menu).not.toContain('Log out Codex OAuth')
      expect(harness.storage.data?.codex).toBeUndefined()
      expect(harness.storage.data?.xai).toEqual({ accessToken: 'keep-me' })
      expect(storedProfiles().map(p => p.id)).toEqual(['p1'])
      expect(globalActiveId()).toBe('p1')
      expect(m.onDone).not.toHaveBeenCalled()
    } finally {
      await m.dispose()
    }
  })

  test('logging out with no linked profile only clears the credentials', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' })], { activeId: 'p1' })
    harness.storage.data = {
      codex: { accessToken: 'at', refreshToken: 'rt', accountId: 'acct' },
    }
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager', 'Log out Codex OAuth')
      await selectRow(m, 'Log out Codex OAuth')
      await waitForText(m, 'Codex OAuth logged out.')
      expect(harness.storage.data?.codex).toBeUndefined()
      expect(storedProfiles().map(p => p.id)).toEqual(['p1'])
    } finally {
      await m.dispose()
    }
  })

  test('a failed logout keeps the profile and the menu entry', async () => {
    seedProfiles([profile('p1', { name: 'Alpha' }), codexProfile], { activeId: 'p1' })
    harness.storage.data = {
      codex: { accessToken: 'at', refreshToken: 'rt', accountId: 'acct', profileId: 'codex' },
    }
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager', 'Log out Codex OAuth')
      await focusRow(m, 'Log out Codex OAuth')
      harness.storage.failUpdates = 'vault locked'
      m.stdin.write('\r')
      await Bun.sleep(300)
      // The warning goes to errorMessage, which the menu does not render.
      const menu = await waitForText(m, 'Provider manager', 'Log out Codex OAuth')
      expect(menu).not.toContain('vault locked')
      expect(menu).not.toContain('Codex OAuth logged out.')
      expect(storedProfiles().map(p => p.id)).toEqual(['p1', 'codex'])
      expect(harness.storage.data?.codex?.profileId).toBe('codex')
    } finally {
      await m.dispose()
    }
  })
})
