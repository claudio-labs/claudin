// Refactor's permission decision as the harness takes it: what a rule written
// for the old `Rename` grants, what a deny rule inside a directory moved as one
// unit still denies, and what a plan that cannot be made does to the decision.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { createAssistantMessage } from 'src/agent/messages/messages.js'
import { hasPermissionsToUseTool } from 'src/permissions/permissions.js'
import * as debug from 'src/shared/debug.js'
import { AbortError } from 'src/shared/errors.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import { getEmptyToolPermissionContext, type ToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'
import { RefactorTool } from 'src/tools/RefactorTool/RefactorTool.js'

beforeAll(() => {
  setOriginalFsImplementation()
})

let dir: string

function write(rel: string, body = 'x\n'): void {
  const abs = join(dir, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body)
}

function context(overrides: Partial<ToolPermissionContext> = {}, abortController = new AbortController()): ToolUseContext {
  const toolPermissionContext = { ...getEmptyToolPermissionContext(), mode: 'default' as const, ...overrides }
  return {
    abortController,
    readFileState: new FileStateCache(100, 10_000_000),
    updateFileHistoryState: () => {},
    agentId: undefined,
    options: { tools: [], isNonInteractiveSession: false },
    getAppState: () => ({ toolPermissionContext }),
    setAppState() {},
  } as unknown as ToolUseContext
}

type Input = Parameters<typeof RefactorTool.checkPermissions>[0]

/** The whole decision: rules, the tool's own check, the mode. */
const decide = (input: Input, ctx: ToolUseContext) =>
  runWithCwdOverride(dir, () =>
    hasPermissionsToUseTool(RefactorTool, input, ctx, createAssistantMessage({ content: 'x' }), 'toolu_x'),
  )

/** The tool's own check alone. */
const check = (input: Input, ctx: ToolUseContext) => runWithCwdOverride(dir, () => RefactorTool.checkPermissions(input, ctx))

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-permissions-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

// Until 2026-12-12 the tool was `Rename`, and it renamed identifiers only.
// Read as `Refactor`, an allow rule written then also moved files and whole
// directories, with their importers, unprompted: nobody granted that.
describe('a rule written for the old Rename', () => {
  beforeEach(() => {
    write('src/lib/a.ts', 'export const a = 1\n')
    write('src/main.ts', "import { a } from './lib/a'\nexport const v = a\n")
  })
  const move = { operation: 'move', from: 'src/lib', to: 'src/core' } as Input
  const rename = { operation: 'rename', symbol: 'a', to: 'b' } as Input

  test('an allow rule still allows a rename, and no longer a move', async () => {
    expect((await decide(move, context())).behavior).toBe('ask')
    const legacy = context({ alwaysAllowRules: { userSettings: ['Rename'] } })
    expect((await decide(rename, legacy)).behavior).toBe('allow')
    expect((await decide(move, legacy)).behavior).toBe('ask')
  })

  test('a deny or an ask rule still covers the whole tool', async () => {
    const denied = context({ mode: 'bypassPermissions', alwaysDenyRules: { userSettings: ['Rename'] } })
    expect((await decide(move, denied)).behavior).toBe('deny')
    const asked = context({ mode: 'bypassPermissions', alwaysAskRules: { userSettings: ['Rename'] } })
    expect((await decide(move, asked)).behavior).toBe('ask')
  })

  test('a rule for Refactor can name one operation', async () => {
    const noMoves = context({ mode: 'bypassPermissions', alwaysDenyRules: { userSettings: ['Refactor(move)'] } })
    expect((await decide(move, noMoves)).behavior).toBe('deny')
    expect((await decide(rename, noMoves)).behavior).toBe('allow')
    const askMoves = context({ mode: 'bypassPermissions', alwaysAskRules: { userSettings: ['Refactor(move)'] } })
    expect((await decide(move, askMoves)).behavior).toBe('ask')
    const renames = context({ alwaysAllowRules: { userSettings: ['Refactor(rename)'] } })
    expect((await decide(rename, renames)).behavior).toBe('allow')
    expect((await decide(move, renames)).behavior).toBe('ask')
  })
})

// A gitignored directory, a .git or a link moves as one unit, never read: the
// permission check saw only the unit's own path, so a rule on a file inside it
// let the whole directory move.
describe('a rule on a file inside a directory moved as one unit', () => {
  beforeEach(() => {
    Bun.spawnSync(['git', 'init', '-q'], { cwd: dir })
    write('config/app.ts', 'export const app = 1\n')
    write('config/secrets/key.txt', 'secret\n')
  })
  const move = { operation: 'move', from: 'config', to: 'settings' } as Input
  const rule = (): string => `Edit(/${dir}/config/secrets/key.txt)`

  test('control: a tracked file under the denied path refuses the move', async () => {
    expect((await check(move, context({ mode: 'acceptEdits', alwaysDenyRules: { cliArg: [rule()] } }))).behavior).toBe('deny')
  })

  test('gitignored, the same file still refuses it, and an ask rule still asks', async () => {
    write('.gitignore', 'config/secrets/\n')
    expect((await check(move, context({ mode: 'acceptEdits', alwaysDenyRules: { cliArg: [rule()] } }))).behavior).toBe('deny')
    expect((await check(move, context({ mode: 'acceptEdits', alwaysAskRules: { cliArg: [rule()] } }))).behavior).toBe('ask')
  })
})

describe('a plan that cannot be made', () => {
  beforeEach(() => {
    write('src/lib/a.ts', 'export const a = 1\n')
    write('src/main.ts', "import { a } from './lib/a'\nexport const v = a\n")
  })

  // Caught with every other failure, an interrupt became an allow: the harness
  // rethrows an AbortError and stops, and read anything else as a decision.
  test('an interrupt stops the decision instead of allowing the call', async () => {
    const interrupted = new AbortController()
    interrupted.abort()
    const move = { operation: 'move', from: 'src/lib/a.ts', to: 'src/core/a.ts' } as Input
    await expect(check(move, context({}, interrupted))).rejects.toBeInstanceOf(AbortError)
  })

  // call() plans again and refuses with the same message, writing nothing: the
  // allow only spares the user a prompt for a call that cannot run. The
  // refusal is logged, not dropped.
  test('a refusal only the plan sees allows the call, and is logged', async () => {
    const logged = spyOn(debug, 'logForDebugging')
    try {
      const decision = await check({ operation: 'move', symbol: 'missing', from: 'src/lib/a.ts', to: 'src/lib/b.ts' } as Input, context())
      expect(decision.behavior).toBe('allow')
      expect(logged.mock.calls.some(([message]) => String(message).includes('missing'))).toBe(true)
    } finally {
      logged.mockRestore()
    }
  })
})
