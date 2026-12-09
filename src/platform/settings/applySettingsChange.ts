import type { AppState } from 'src/terminal/state/AppState.js'
import { logForDebugging } from 'src/shared/debug.js'
import { updateHooksConfigSnapshot } from 'src/platform/lifecycleHooks/hooksConfigSnapshot.js'
import {
  createDisabledBypassPermissionsContext,
  isBypassPermissionsModeDisabled,
  transitionPlanAutoMode,
} from 'src/permissions/permissionSetup.js'
import { syncPermissionRulesFromDisk } from 'src/permissions/permissions.js'
import { loadAllPermissionRulesFromDisk } from 'src/permissions/permissionsLoader.js'
import type { SettingSource } from 'src/platform/settings/constants.js'
import { getInitialSettings } from 'src/platform/settings/settings.js'
import { getProjectEffortPin } from 'src/providers/effort/effort.js'
import { logError } from 'src/shared/log.js'

/**
 * Apply a settings change to app state. Re-reads settings from disk,
 * reloads permissions and hooks, and pushes the new state.
 *
 * Used by both the interactive path (AppState.tsx via useSettingsChange) and
 * the headless/SDK path (print.ts direct subscribe) so that managed-settings
 * / policy changes are fully applied in both modes.
 *
 * The settings cache is reset by the notifier (changeDetector.fanOut) before
 * listeners are iterated, so getInitialSettings() here reads fresh disk
 * state. Previously this function reset the cache itself, which — combined
 * with useSettingsChange's own reset — caused N disk reloads per notification
 * for N subscribers.
 *
 * Side-effects like clearing auth caches and applying env vars are handled by
 * `onChangeAppState` which fires when `settings` changes in state.
 */
export function applySettingsChange(
  source: SettingSource,
  setAppState: (f: (prev: AppState) => AppState) => void,
): void {
  const newSettings = getInitialSettings()

  logForDebugging(`Settings changed from ${source}, updating app state`)

  const updatedRules = loadAllPermissionRulesFromDisk()
  updateHooksConfigSnapshot()

  let harnessChanged = false
  setAppState(prev => {
    harnessChanged = prev.settings.harness !== newSettings.harness
    let newContext = syncPermissionRulesFromDisk(
      prev.toolPermissionContext,
      updatedRules,
    )

    if (
      newContext.isBypassPermissionsModeAvailable &&
      isBypassPermissionsModeDisabled()
    ) {
      newContext = createDisabledBypassPermissionsContext(newContext)
    }

    newContext = transitionPlanAutoMode(newContext)

    // Sync effortLevel from settings to top-level AppState when it changes
    // (e.g. via applyFlagSettings from IDE). Only propagate if the setting
    // itself changed — otherwise unrelated settings churn (e.g. tips dismissal
    // on startup) would clobber a --effort CLI flag value held in AppState.
    const prevEffort = prev.settings.effortLevel
    const newEffort = newSettings.effortLevel
    const effortChanged = prevEffort !== newEffort
    // A project pin (config.json → projects[].activeEffortForProject) outranks
    // the global setting, so global churn must not push its value into
    // AppState. The pin's own writers update AppState themselves.
    const hasProjectPin = getProjectEffortPin() !== undefined

    return {
      ...prev,
      settings: newSettings,
      toolPermissionContext: newContext,
      // Only propagate a defined new value — when the disk key is absent
      // (e.g. /effort max for non-ants writes undefined; --effort CLI flag),
      // prev.settings.effortLevel can be stale (internal writes suppress the
      // watcher that would resync AppState.settings), so effortChanged would
      // be true and we'd wipe a session-scoped value held in effortValue.
      ...(effortChanged && newEffort !== undefined && !hasProjectPin
        ? { effortValue: newEffort }
        : {}),
    }
  })

  // Another `harness` changes what other agents' directories contribute:
  // their skills, agents, rules and instruction file are read again. Imported
  // on demand: refresh.ts pulls in the command registry and the agent loader,
  // which a settings change otherwise never needs.
  if (harnessChanged) {
    void import('src/platform/foreignConfig/refresh.js')
      .then(({ refreshForeignAgents }) => refreshForeignAgents(setAppState))
      .catch(logError)
  }
}
