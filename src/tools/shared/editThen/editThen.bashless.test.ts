// Found by the 12-20 review round, red before its fix: a Bash hook scoped with
// an `if` condition does not see a chained command when the calling context's
// tool list has no Bash — a sub-agent whose tools are Read/Edit/Write
// (statusline-setup, or any custom agent that leaves Bash out). The hook
// runner evaluates `if` through `findToolByName(options.tools, 'Bash')`
// (matching.ts prepareIfConditionMatcher); with no Bash there it answers "no
// match" and the hook is skipped, so a deny guard like
// `{ matcher: 'Bash', if: 'Bash(rm:*)' }` let the command run. Before this
// branch any PreToolUse hook dropped `then` outright. An agent with no Bash
// runs no chained command either: `then` is dropped when it resolves.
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
import { resetHooksConfigSnapshot } from 'src/platform/lifecycleHooks/hooksConfigSnapshot.js'
import { addSessionHook, type SessionHooksState } from 'src/platform/lifecycleHooks/sessionHooks.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js'
import type { AppState } from 'src/terminal/state/AppState.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { makePermissionContext, resetPermissionState } from 'src/tools/BashTool/__testutils__/permissionContext.js'
import { FileEditTool } from 'src/tools/FileEditTool/FileEditTool.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import { FileWriteTool } from 'src/tools/FileWriteTool/FileWriteTool.js'
import { DEFAULT_EDIT_THEN_DEPS, type EditThenDeps, resolveThen, runThen } from 'src/tools/shared/editThen/editThen.js'
import { thenCommands } from 'src/tools/shared/editThen/editThenShape.js'
import type { Tool, ToolUseContext } from 'src/tools/Tool.js'

type MacroGlobal = { MACRO?: { VERSION: string } }
const macroHolder = globalThis as unknown as MacroGlobal
let configDir = ''
const priorConfigDir = process.env.CLAUDIN_CONFIG_DIR
const priorMacro = macroHolder.MACRO
let priorInitSchema: ReturnType<typeof getInitJsonSchema> = null
let priorRegisteredHooks: ReturnType<typeof getRegisteredHooks> = null

beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), 'thenHooks-review-'))
  priorInitSchema = getInitJsonSchema()
  priorRegisteredHooks = getRegisteredHooks()
  process.env.CLAUDIN_CONFIG_DIR = configDir
  resetSettingsCache()
  resetHooksConfigSnapshot()
  macroHolder.MACRO = { ...macroHolder.MACRO, VERSION: macroHolder.MACRO?.VERSION ?? 'test' }
})
afterEach(() => resetPermissionState())
afterAll(() => {
  if (priorConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = priorConfigDir
  resetSettingsCache()
  resetHooksConfigSnapshot()
  if (priorInitSchema) setInitJsonSchema(priorInitSchema)
  if (priorRegisteredHooks) registerHookCallbacks(priorRegisteredHooks)
  if (priorMacro === undefined) delete macroHolder.MACRO
  else macroHolder.MACRO = priorMacro
  rmSync(configDir, { recursive: true, force: true })
})

const DENY = `printf '%s' '${JSON.stringify({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'guarded' },
})}'`

/** Bypass mode (where `then` runs unprompted), a PreToolUse Bash deny hook scoped by `if`, and `tools` as the context's tool list. */
function contextWith(tools: Tool[]): ToolUseContext {
  let state = {
    toolPermissionContext: { ...makePermissionContext({}), mode: 'bypassPermissions' },
    sessionHooks: new Map() as SessionHooksState,
  } as unknown as AppState
  const setAppState = (update: (prev: AppState) => AppState): void => {
    state = update(state)
  }
  addSessionHook(setAppState, getSessionId(), 'PreToolUse', 'Bash', {
    type: 'command',
    command: DENY,
    if: 'Bash(bun test:*)',
  } as never)
  return {
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(10),
    options: { isNonInteractiveSession: false, tools },
    messages: [],
    toolUseId: 'toolu_then',
    getAppState: () => state,
    setAppState,
  } as unknown as ToolUseContext
}

function recordingDeps(): EditThenDeps & { ran: string[] } {
  const ran: string[] = []
  return {
    ...DEFAULT_EDIT_THEN_DEPS,
    ran,
    runCommand: async command => {
      ran.push(command)
      return { exitCode: 0, output: '', data: { stdout: '', stderr: '' } }
    },
  }
}

describe('an `if`-scoped Bash hook and a chained command', () => {
  test('control: with Bash in the tool list the guard denies it', async () => {
    const deps = recordingDeps()
    const { runs } = await runThen(['bun test'], contextWith([BashTool as unknown as Tool]), deps)
    expect(deps.ran).toEqual([])
    expect(runs[0]).toMatchObject({ ran: false, blocked: true })
  })

  test("in a Bash-less agent's context (Read, Edit, Write) the commands are dropped when the Write resolves, and nothing runs", async () => {
    const deps = recordingDeps()
    const context = contextWith([FileReadTool, FileEditTool, FileWriteTool] as unknown as Tool[])
    // The production sequence: resolveInput, then call().
    const resolved = await resolveThen({ file_path: '/r/a.ts', content: 'x', then: ['bun test'] }, context, 'Write', deps)
    const commands = thenCommands((resolved as { then?: string[] }).then)
    if (commands.length > 0) await runThen(commands, context, deps)
    expect(deps.ran).toEqual([])
    expect('then' in resolved).toBe(false)
  })
})
