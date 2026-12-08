/**
 * The hooks in a Claude Code project's `.claude/settings.json`, run in place.
 *
 * Claude Code and openclaude write our own hook format, so the `hooks` key of
 * their project settings runs as it is. Nothing else in those files is read:
 * a key we do not share must not reach our settings, and their permissions
 * already go through `/import`. The files answer to the same switches as ours
 * — `projectSettings` for `settings.json`, `localSettings` for
 * `settings.local.json` — and are merged behind every hook policy gate, so
 * `disableAllHooks`, `allowManagedHooksOnly` and plugin-only mode cut them
 * too. Every hook read here is marked, so it runs with Claude Code's
 * project-dir variable (`claudeVars.ts`).
 */
import { readFileSync } from 'fs'
import { join } from 'path'

import { markClaudeHooks } from 'src/platform/foreignConfig/claudeVars.js'
import {
  getEnabledForeignAgents,
  isProjectDir,
} from 'src/platform/foreignConfig/inPlace.js'
import { ADAPTERS } from 'src/platform/import/registry.js'
import type { ForeignAgentId } from 'src/platform/import/types.js'
import {
  isSettingSourceEnabled,
  type SettingSource,
} from 'src/platform/settings/constants.js'
import { HooksSchema, type HooksSettings } from 'src/platform/settings/types.js'
import { logForDebugging } from 'src/shared/debug.js'
import { isENOENT } from 'src/shared/errors.js'

const FILES: ReadonlyArray<{ name: string; source: SettingSource }> = [
  { name: 'settings.json', source: 'projectSettings' },
  { name: 'settings.local.json', source: 'localSettings' },
]

export type ForeignHooksFile = {
  path: string
  agent: ForeignAgentId
  source: SettingSource
  hooks: HooksSettings
}

function readHooks(path: string): HooksSettings | null {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf-8'))
  } catch (e: unknown) {
    if (!isENOENT(e)) logForDebugging(`[foreign-config] cannot read ${path}: ${e}`)
    return null
  }
  if (typeof raw !== 'object' || raw === null || !('hooks' in raw)) return null
  // The file's own switch: Claude Code would run none of these either.
  if ((raw as { disableAllHooks?: unknown }).disableAllHooks === true) return null
  const parsed = HooksSchema().safeParse((raw as { hooks: unknown }).hooks)
  if (!parsed.success) {
    logForDebugging(`[foreign-config] invalid hooks in ${path}: ${parsed.error.message}`)
    return null
  }
  return parsed.data
}

/** Each enabled agent's project settings file under `root` that has hooks. */
export function readForeignProjectHooks(
  root: string,
  enabled: readonly ForeignAgentId[] = getEnabledForeignAgents(),
): ForeignHooksFile[] {
  const found: ForeignHooksFile[] = []
  if (!isProjectDir(root)) return found
  for (const adapter of ADAPTERS) {
    const agent = adapter.id
    const dir = adapter.project.claudeCode?.settingsDir
    if (!enabled.includes(agent) || !dir) continue
    for (const { name, source } of FILES) {
      if (!isSettingSourceEnabled(source)) continue
      const path = join(root, dir, name)
      const hooks = readHooks(path)
      if (hooks && Object.values(hooks).some(matchers => matchers && matchers.length > 0)) {
        found.push({ path, agent, source, hooks: markClaudeHooks(hooks) })
      }
    }
  }
  return found
}

/** `base` with each event's matchers from `extra` appended after its own. */
export function mergeHooks(
  base: HooksSettings,
  extra: readonly HooksSettings[],
): HooksSettings {
  if (extra.length === 0) return base
  const merged: Record<string, unknown[]> = {}
  for (const hooks of [base, ...extra]) {
    for (const [event, matchers] of Object.entries(hooks)) {
      merged[event] = [...(merged[event] ?? []), ...(matchers ?? [])]
    }
  }
  return merged as HooksSettings
}
