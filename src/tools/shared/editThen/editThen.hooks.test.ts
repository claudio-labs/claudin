// `then` and the lifecycle hooks. thenSkipReason drops the commands when "a
// PreToolUse or PostToolUse hook is configured, and it would not see them".
// The lookup behind it, hasHookForEvent, is true for ANY matcher of the event
// (matching.ts: "Intentionally over-approximates"), so the most common hook
// there is — a formatter on PostToolUse `Write` — turned `then` off for the
// whole session, although no hook would have seen a Bash call either way.
//
// Nothing is mocked: the hook is a real session hook in the app state the
// context hands out (addSessionHook), and the hook lookup and the Bash
// permission check are the defaults (no deps argument). The config dir points
// at an empty directory for the file, so the developer's own settings.json
// hooks are not what the controls read.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  getInitJsonSchema,
  getRegisteredHooks,
  getSessionId,
  registerHookCallbacks,
  setInitJsonSchema,
} from 'src/platform/bootstrap/state.js'
import type { HookInput } from 'src/platform/entrypoints/agentSdkTypes.js'
import { resetHooksConfigSnapshot } from 'src/platform/lifecycleHooks/hooksConfigSnapshot.js'
import { getMatchingHooks, hasHookForEvent } from 'src/platform/lifecycleHooks/matching.js'
import { addSessionHook, type SessionHooksState } from 'src/platform/lifecycleHooks/sessionHooks.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js'
import type { AppState } from 'src/terminal/state/AppState.js'
import { makePermissionContext, resetPermissionState } from 'src/tools/BashTool/__testutils__/permissionContext.js'
import { thenSkipReason } from 'src/tools/shared/editThen/editThen.js'
import type { ToolUseContext } from 'src/tools/Tool.js'

const HOOK_REASON = 'a PreToolUse or PostToolUse hook is configured, and it would not see them'

type MacroGlobal = { MACRO?: { VERSION: string } }
const macroHolder = globalThis as unknown as MacroGlobal

let configDir = ''
const priorConfigDir = process.env.CLAUDIN_CONFIG_DIR
const priorMacro = macroHolder.MACRO
let priorInitSchema: ReturnType<typeof getInitJsonSchema> = null
let priorRegisteredHooks: ReturnType<typeof getRegisteredHooks> = null

/** Drop what the process read of settings and hooks, so the next read sees the current config dir. */
function forgetSettings(): void {
  resetSettingsCache()
  // Also clears the SDK init state (bootstrap STATE); put back in afterAll.
  resetHooksConfigSnapshot()
}

beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), 'editThen-hooks-config-'))
  priorInitSchema = getInitJsonSchema()
  priorRegisteredHooks = getRegisteredHooks()
  process.env.CLAUDIN_CONFIG_DIR = configDir
  forgetSettings()
  // bashToolHasPermission reads MACRO.VERSION, absent under `bun test`.
  macroHolder.MACRO = { ...macroHolder.MACRO, VERSION: macroHolder.MACRO?.VERSION ?? 'test' }
})

afterEach(resetPermissionState)

afterAll(() => {
  if (priorConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = priorConfigDir
  forgetSettings()
  if (priorInitSchema) setInitJsonSchema(priorInitSchema)
  if (priorRegisteredHooks) registerHookCallbacks(priorRegisteredHooks)
  if (priorMacro === undefined) delete macroHolder.MACRO
  else macroHolder.MACRO = priorMacro
  rmSync(configDir, { recursive: true, force: true })
})

type Session = { context: ToolUseContext; appState: () => AppState }

/**
 * A main-thread context in default mode whose rules allow `bun test`, with
 * the session hooks of `hooks` — each `[event, matcher]` a command hook.
 */
function sessionWith(hooks: Array<['PreToolUse' | 'PostToolUse', string]>): Session {
  const sessionHooks: SessionHooksState = new Map()
  let state = {
    toolPermissionContext: makePermissionContext({ allow: ['Bash(bun test:*)'] }),
    sessionHooks,
  } as unknown as AppState
  const setAppState = (update: (prev: AppState) => AppState): void => {
    state = update(state)
  }
  for (const [event, matcher] of hooks) {
    addSessionHook(setAppState, getSessionId(), event, matcher, {
      type: 'command',
      command: 'prettier --write "$CLAUDE_FILE_PATH"',
    })
  }
  const context = {
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(10),
    options: { isNonInteractiveSession: false },
    getAppState: () => state,
    setAppState,
  } as unknown as ToolUseContext
  return { context, appState: () => state }
}

/** The hooks that would fire for a Bash call of `command`, as the hook runner asks. */
async function hooksSeeingBash(session: Session, event: 'PreToolUse' | 'PostToolUse', command: string) {
  const input = {
    hook_event_name: event,
    session_id: getSessionId(),
    transcript_path: '',
    cwd: process.cwd(),
    tool_name: 'Bash',
    tool_input: { command },
    tool_use_id: 'toolu_then',
    ...(event === 'PostToolUse' ? { tool_response: {} } : {}),
  } as unknown as HookInput
  return getMatchingHooks(session.appState(), getSessionId(), event, input)
}

describe('`then` and a hook that would not see a Bash call', () => {
  test('with no hook configured, an allowed `bun test` may run', async () => {
    const session = sessionWith([])
    expect(hasHookForEvent('PreToolUse', session.appState(), getSessionId())).toBe(false)
    expect(hasHookForEvent('PostToolUse', session.appState(), getSessionId())).toBe(false)
    expect(await thenSkipReason(['bun test'], session.context)).toBeNull()
  })

  test('a PostToolUse hook that only matches Write does not drop `then`', async () => {
    const session = sessionWith([['PostToolUse', 'Write']])
    // The premise, on the real matching path: no hook fires for the Bash call
    // `then` stands in for, before or after it.
    expect(await hooksSeeingBash(session, 'PreToolUse', 'bun test')).toEqual([])
    expect(await hooksSeeingBash(session, 'PostToolUse', 'bun test')).toEqual([])
    expect(await thenSkipReason(['bun test'], session.context)).toBeNull()
  })

  test('a PreToolUse hook that only matches Edit|Write does not drop `then`', async () => {
    const session = sessionWith([['PreToolUse', 'Edit|Write']])
    expect(await hooksSeeingBash(session, 'PreToolUse', 'bun test')).toEqual([])
    expect(await thenSkipReason(['bun test'], session.context)).toBeNull()
  })

  test('a hook that matches Bash drops `then`, on either event and by any matcher form', async () => {
    const matchers: Array<['PreToolUse' | 'PostToolUse', string]> = [
      ['PreToolUse', 'Bash'],
      ['PostToolUse', 'Bash'],
      ['PostToolUse', 'Write|Bash'],
      ['PostToolUse', '*'],
      ['PreToolUse', ''],
      ['PostToolUse', '^Ba.*'],
    ]
    for (const [event, matcher] of matchers) {
      const session = sessionWith([[event, matcher]])
      expect(await hooksSeeingBash(session, event, 'bun test')).toHaveLength(1)
      expect(await thenSkipReason(['bun test'], session.context)).toBe(HOOK_REASON)
    }
  })

  test('without the allow rule the same command is dropped for its prompt, not for a hook', async () => {
    const session = sessionWith([])
    expect(await thenSkipReason(['bun run deploy'], session.context)).toBe(
      '`bun run deploy` would need a permission prompt',
    )
  })
})
