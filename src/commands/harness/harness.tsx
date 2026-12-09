/**
 * `/harness`: which other agent's project config Claudin reads, changed
 * without a restart. The picker is the one the startup question shows; an
 * argument (`/harness gemini`, `all`, `none`) skips it.
 */
import * as React from 'react'

import type { SetAppState } from 'src/agent/Task.js'
import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import {
  describeHarnessContents,
  detectProjectHarnesses,
  estimateAllTokens,
  type ProjectHarness,
  saveHarness,
} from 'src/platform/foreignConfig/harnesses.js'
import { getHarness } from 'src/platform/foreignConfig/inPlace.js'
import { HarnessPicker } from 'src/platform/foreignConfig/ui/HarnessPicker.js'
import { getAdapter } from 'src/platform/import/registry.js'
import { HARNESS_CHOICES, type Harness } from 'src/platform/import/types.js'
import { applySettingsChange } from 'src/platform/settings/applySettingsChange.js'
import type { SettingSource } from 'src/platform/settings/constants.js'
import { getSettingsForSource } from 'src/platform/settings/settings.js'
import type { LocalJSXCommandCall } from 'src/shared/types/command.js'
import { findGitRoot } from 'src/vcs/git/git.js'

/** The settings that outrank `.claudin/settings.local.json`, as a message names them. */
const OUTRANKING: ReadonlyArray<[SettingSource, string]> = [
  ['policySettings', 'managed policy'],
  ['flagSettings', '--settings'],
]

export function parseHarnessArg(arg: string): Harness | null {
  const value = arg.trim().toLowerCase()
  return (HARNESS_CHOICES as readonly string[]).includes(value) ? (value as Harness) : null
}

/** What the session reads from now on, in one line. */
export function describeChoice(
  harness: Harness,
  harnesses: readonly ProjectHarness[],
  cwd: string,
): string {
  if (harness === 'all') return "Reading every agent's project config"
  if (harness === 'none') {
    return "Reading no other agent's project config: only .claudin/, AGENTS.md or CLAUDE.md, and .agents/skills"
  }
  const found = harnesses.find(candidate => candidate.id === harness)
  if (!found) {
    return `Reading ${getAdapter(harness)?.label ?? harness}'s project config (none in this project yet)`
  }
  return `Reading ${found.label}: ${describeHarnessContents(found, cwd)}`
}

/**
 * Saves the choice and applies it the way an edit of the settings file is
 * applied, which re-reads the agents' config when the harness changed. A
 * setting that outranks the local file keeps its value, and the message says
 * so rather than naming a choice that is not in effect.
 */
export function applyHarness(
  harness: Harness,
  harnesses: readonly ProjectHarness[],
  cwd: string,
  setAppState: SetAppState,
): string {
  const error = saveHarness(harness)
  if (error) return `Could not save the harness: ${error.message}`
  applySettingsChange('localSettings', setAppState)
  const effective = getHarness()
  if (effective === harness || effective === undefined) {
    return `${describeChoice(harness, harnesses, cwd)} (saved to .claudin/settings.local.json)`
  }
  const by =
    OUTRANKING.find(([source]) => getSettingsForSource(source)?.harness !== undefined)?.[1] ??
    'another settings file'
  return `Saved "${harness}" to .claudin/settings.local.json, but ${by} sets harness to "${effective}", which wins. ${describeChoice(effective, harnesses, cwd)}`
}

export const call: LocalJSXCommandCall = async (onDone, context, args) => {
  // The session's directory: the one the setting is saved in and read for.
  const cwd = getOriginalCwd()
  const harnesses = await detectProjectHarnesses(cwd, findGitRoot(cwd) ?? cwd)

  if (args.trim()) {
    const harness = parseHarnessArg(args)
    onDone(
      harness
        ? applyHarness(harness, harnesses, cwd, context.setAppState)
        : `Unknown harness "${args.trim()}". Use one of: ${HARNESS_CHOICES.join(', ')}`,
      { display: 'system' },
    )
    return null
  }

  if (harnesses.length === 0) {
    onDone("No other agent's project config here: nothing to choose.", { display: 'system' })
    return null
  }

  return (
    <HarnessPicker
      cwd={cwd}
      harnesses={harnesses}
      allTokens={estimateAllTokens(cwd, harnesses)}
      current={getHarness()}
      onChoose={harness =>
        onDone(applyHarness(harness, harnesses, cwd, context.setAppState), { display: 'system' })
      }
      onCancel={() => onDone('Harness unchanged', { display: 'system' })}
    />
  )
}
