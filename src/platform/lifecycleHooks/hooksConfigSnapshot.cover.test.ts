/**
 * Characterization of the hooks snapshot and the policy gates that decide
 * which settings sources contribute hooks to it.
 *
 * The subject reads settings through `settingsModule.*` (a namespace object,
 * see the comment at the top of hooksConfigSnapshot.ts), so the two readers
 * are replaced with `spyOn`. `isRestrictedToPluginOnly` imports
 * `getSettingsForSource` by name, so the per-source settings cache is seeded
 * with the same policy object too: whichever path the read takes, it sees the
 * policy under test. Every spy, the settings cache and the snapshot are put
 * back after each test.
 *
 * Other suites `mock.module` this file (goal.test.ts, and
 * matching.characterization.test.ts without restoring it). Importing it under
 * a query string loads a fresh, unmocked instance — which also keeps the
 * process-wide snapshot that production code reads untouched by this file.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import type { Mock } from 'bun:test'
import * as settingsModule from 'src/platform/settings/settings.js'
import {
  getSessionSettingsCache,
  resetSettingsCache,
  setCachedSettingsForSource,
  setSessionSettingsCache,
} from 'src/platform/settings/settingsCache.js'
import type { HooksSettings, SettingsJson } from 'src/platform/settings/types.js'
import {
  getInitJsonSchema,
  getRegisteredHooks,
  registerHookCallbacks,
  setInitJsonSchema,
} from 'src/platform/bootstrap/state.js'

// A non-literal specifier: tsc does not resolve a query string, bun does.
const FRESH_INSTANCE: string = 'src/platform/lifecycleHooks/hooksConfigSnapshot.js?cover'
const snapshot: typeof import('src/platform/lifecycleHooks/hooksConfigSnapshot.js') =
  await import(FRESH_INSTANCE)

const MANAGED: HooksSettings = {
  PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'managed.sh' }] }],
}
const MERGED: HooksSettings = {
  PostToolUse: [{ matcher: '', hooks: [{ type: 'command', command: 'merged.sh' }] }],
}

let policySpy: Mock<typeof settingsModule.getSettingsForSource> | undefined
let mergedSpy: Mock<typeof settingsModule.getInitialSettings> | undefined

function setSources({
  policy,
  merged,
}: {
  policy: SettingsJson | null
  merged: SettingsJson
}): void {
  setCachedSettingsForSource('policySettings', policy)
  setSessionSettingsCache({ settings: merged, errors: [] })
  policySpy?.mockRestore()
  mergedSpy?.mockRestore()
  policySpy = spyOn(settingsModule, 'getSettingsForSource').mockImplementation(
    source => (source === 'policySettings' ? policy : null),
  )
  mergedSpy = spyOn(settingsModule, 'getInitialSettings').mockImplementation(
    () => merged,
  )
}

// resetHooksConfigSnapshot also clears the SDK init state (schema and
// registered callback hooks) in the process-wide bootstrap STATE.
let savedInitSchema: Record<string, unknown> | null = null
let savedRegisteredHooks: ReturnType<typeof getRegisteredHooks> = null

beforeEach(() => {
  savedInitSchema = getInitJsonSchema()
  savedRegisteredHooks = getRegisteredHooks()
  resetSettingsCache()
  snapshot.resetHooksConfigSnapshot()
})

afterEach(() => {
  policySpy?.mockRestore()
  mergedSpy?.mockRestore()
  policySpy = undefined
  mergedSpy = undefined
  snapshot.resetHooksConfigSnapshot()
  resetSettingsCache()
  if (savedInitSchema) setInitJsonSchema(savedInitSchema)
  if (savedRegisteredHooks) registerHookCallbacks(savedRegisteredHooks)
})

describe('captureHooksConfigSnapshot gates (getHooksFromAllowedSources)', () => {
  test('no policy: the merged hooks of every source', () => {
    setSources({ policy: null, merged: { hooks: MERGED } })
    snapshot.captureHooksConfigSnapshot()
    expect(snapshot.getHooksConfigFromSnapshot()).toEqual(MERGED)
  })

  test('no policy and no merged hooks: an empty object, not null', () => {
    setSources({ policy: null, merged: {} })
    snapshot.captureHooksConfigSnapshot()
    expect(snapshot.getHooksConfigFromSnapshot()).toEqual({})
  })

  test('policy disableAllHooks: nothing, even the managed hooks', () => {
    setSources({
      policy: { disableAllHooks: true, hooks: MANAGED },
      merged: { hooks: MERGED },
    })
    snapshot.captureHooksConfigSnapshot()
    expect(snapshot.getHooksConfigFromSnapshot()).toEqual({})
  })

  test('policy disableAllHooks wins over allowManagedHooksOnly', () => {
    setSources({
      policy: { disableAllHooks: true, allowManagedHooksOnly: true, hooks: MANAGED },
      merged: { hooks: MERGED },
    })
    snapshot.captureHooksConfigSnapshot()
    expect(snapshot.getHooksConfigFromSnapshot()).toEqual({})
  })

  test('policy allowManagedHooksOnly: only the managed hooks', () => {
    setSources({
      policy: { allowManagedHooksOnly: true, hooks: MANAGED },
      merged: { hooks: MERGED },
    })
    snapshot.captureHooksConfigSnapshot()
    expect(snapshot.getHooksConfigFromSnapshot()).toEqual(MANAGED)
    // The merged settings are never consulted on this path.
    expect(mergedSpy).not.toHaveBeenCalled()
  })

  test('policy allowManagedHooksOnly without managed hooks: empty', () => {
    setSources({ policy: { allowManagedHooksOnly: true }, merged: { hooks: MERGED } })
    snapshot.captureHooksConfigSnapshot()
    expect(snapshot.getHooksConfigFromSnapshot()).toEqual({})
  })

  test("strictPluginOnlyCustomization: true locks hooks to the managed ones", () => {
    setSources({
      policy: { strictPluginOnlyCustomization: true, hooks: MANAGED },
      merged: { hooks: MERGED },
    })
    snapshot.captureHooksConfigSnapshot()
    expect(snapshot.getHooksConfigFromSnapshot()).toEqual(MANAGED)
  })

  test("strictPluginOnlyCustomization: ['hooks'] locks hooks; no managed hooks means empty", () => {
    setSources({
      policy: { strictPluginOnlyCustomization: ['hooks'] },
      merged: { hooks: MERGED },
    })
    snapshot.captureHooksConfigSnapshot()
    expect(snapshot.getHooksConfigFromSnapshot()).toEqual({})
  })

  test("strictPluginOnlyCustomization for another surface leaves hooks merged", () => {
    setSources({
      policy: { strictPluginOnlyCustomization: ['skills'], hooks: MANAGED },
      merged: { hooks: MERGED },
    })
    snapshot.captureHooksConfigSnapshot()
    expect(snapshot.getHooksConfigFromSnapshot()).toEqual(MERGED)
  })

  test('non-managed disableAllHooks: only the managed hooks still run', () => {
    setSources({
      policy: { hooks: MANAGED },
      merged: { disableAllHooks: true, hooks: MERGED },
    })
    snapshot.captureHooksConfigSnapshot()
    expect(snapshot.getHooksConfigFromSnapshot()).toEqual(MANAGED)
  })

  test('non-managed disableAllHooks without a policy: empty', () => {
    setSources({ policy: null, merged: { disableAllHooks: true, hooks: MERGED } })
    snapshot.captureHooksConfigSnapshot()
    expect(snapshot.getHooksConfigFromSnapshot()).toEqual({})
  })

  test('disableAllHooks: false is not a gate', () => {
    setSources({
      policy: { disableAllHooks: false, allowManagedHooksOnly: false, hooks: MANAGED },
      merged: { disableAllHooks: false, hooks: MERGED },
    })
    snapshot.captureHooksConfigSnapshot()
    expect(snapshot.getHooksConfigFromSnapshot()).toEqual(MERGED)
  })
})

describe('shouldAllowManagedHooksOnly', () => {
  test('false with no policy and no disableAllHooks', () => {
    setSources({ policy: null, merged: {} })
    expect(snapshot.shouldAllowManagedHooksOnly()).toBe(false)
  })

  test('true when the policy sets allowManagedHooksOnly', () => {
    setSources({ policy: { allowManagedHooksOnly: true }, merged: {} })
    expect(snapshot.shouldAllowManagedHooksOnly()).toBe(true)
  })

  test('true when disableAllHooks comes from non-managed settings', () => {
    setSources({ policy: null, merged: { disableAllHooks: true } })
    expect(snapshot.shouldAllowManagedHooksOnly()).toBe(true)
  })

  test('false when disableAllHooks comes from the policy itself', () => {
    // The merged view carries the policy's value too; the gate tells the two
    // apart by reading the policy source.
    setSources({ policy: { disableAllHooks: true }, merged: { disableAllHooks: true } })
    expect(snapshot.shouldAllowManagedHooksOnly()).toBe(false)
  })
})

describe('shouldDisableAllHooksIncludingManaged', () => {
  test('only the policy source can disable managed hooks', () => {
    setSources({ policy: { disableAllHooks: true }, merged: {} })
    expect(snapshot.shouldDisableAllHooksIncludingManaged()).toBe(true)

    setSources({ policy: null, merged: { disableAllHooks: true } })
    expect(snapshot.shouldDisableAllHooksIncludingManaged()).toBe(false)

    setSources({ policy: { disableAllHooks: false }, merged: {} })
    expect(snapshot.shouldDisableAllHooksIncludingManaged()).toBe(false)
  })
})

describe('snapshot lifecycle', () => {
  test('getHooksConfigFromSnapshot captures lazily, then keeps the captured value', () => {
    setSources({ policy: null, merged: { hooks: MERGED } })
    const first = snapshot.getHooksConfigFromSnapshot()
    expect(first).toEqual(MERGED)

    // A settings change is NOT seen until the snapshot is refreshed.
    setSources({ policy: null, merged: { hooks: MANAGED } })
    expect(snapshot.getHooksConfigFromSnapshot()).toBe(first)
  })

  test('captureHooksConfigSnapshot re-reads the sources', () => {
    setSources({ policy: null, merged: { hooks: MERGED } })
    snapshot.captureHooksConfigSnapshot()
    setSources({ policy: null, merged: { hooks: MANAGED } })
    snapshot.captureHooksConfigSnapshot()
    expect(snapshot.getHooksConfigFromSnapshot()).toEqual(MANAGED)
  })

  test('updateHooksConfigSnapshot drops the settings cache before re-reading', () => {
    setSources({ policy: null, merged: { hooks: MERGED } })
    snapshot.captureHooksConfigSnapshot()

    // Seed a stale per-source cache entry; update must clear it.
    setCachedSettingsForSource('projectSettings', { hooks: MANAGED })
    setSources({ policy: null, merged: { hooks: MANAGED } })
    // setSources re-seeded the policy entry; the update wipes both.
    snapshot.updateHooksConfigSnapshot()

    expect(snapshot.getHooksConfigFromSnapshot()).toEqual(MANAGED)
    // resetSettingsCache ran: the seeded merged session cache is gone.
    expect(getSessionSettingsCache()).toBeNull()
  })

  test('updateHooksConfigSnapshot respects the policy gates', () => {
    setSources({
      policy: { allowManagedHooksOnly: true, hooks: MANAGED },
      merged: { hooks: MERGED },
    })
    snapshot.updateHooksConfigSnapshot()
    expect(snapshot.getHooksConfigFromSnapshot()).toEqual(MANAGED)
  })

  test('resetHooksConfigSnapshot forgets the snapshot and the SDK init state', () => {
    setSources({ policy: null, merged: { hooks: MERGED } })
    snapshot.captureHooksConfigSnapshot()
    setInitJsonSchema({ type: 'object' })

    snapshot.resetHooksConfigSnapshot()
    expect(getInitJsonSchema()).toBeNull()

    // Next read captures again from the current sources.
    setSources({ policy: null, merged: { hooks: MANAGED } })
    expect(snapshot.getHooksConfigFromSnapshot()).toEqual(MANAGED)
  })
})
