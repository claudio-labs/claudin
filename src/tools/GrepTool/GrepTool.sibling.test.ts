// Census 12-18 W3, Grep's half: dbda1102 (a sub-agent, seq 10165) grepped
// `path: …/inkHookHarness.tsx` and got "Path does not exist … Did you mean
// inkHookHarness.ts?" — one extra call. A missing JS/TS `path` with exactly
// ONE same-directory, same-name JS/TS sibling is searched in its place, and the
// result names the swap. The swap happens in resolveInput, before the
// permission check, so the check is asked about the path actually searched.
// Two candidates, a candidate elsewhere, and a sibling a deny rule hides stay
// errors. Read's half (and the Edit control) is FileReadTool.sibling.test.ts.
//
// Driven through the real tool loop (runToolUse) with a canUseTool that
// records the input it was asked about.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import { runToolUse } from 'src/agent/tools/toolExecution.js'
import { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js'
import {
  getEmptyToolPermissionContext,
  type Tool,
  type ToolPermissionContext,
  type ToolUseContext,
} from 'src/tools/Tool.js'
// GlobTool re-exports GrepTool's renderer; loading it first keeps the import
// cycle in the order the tool registry loads them.
import 'src/tools/GlobTool/GlobTool.js'
import { GrepTool } from 'src/tools/GrepTool/GrepTool.js'

let root = ''
// Skill discovery is irrelevant here (CLAUDIN_SIMPLE), and the result cache
// would short-circuit a repeated call.
const MANAGED_ENV = ['CLAUDIN_SIMPLE', 'CLAUDIN_DISABLE_TOOL_RESULT_CACHE'] as const
const priorEnv: Record<string, string | undefined> = {}
// The permission path reaches MACRO.VERSION (bundledSkillsRoot.ts), which only
// the build defines.
const globals = globalThis as unknown as { MACRO?: { VERSION: string } }
const priorMacro = globals.MACRO

beforeAll(() => {
  for (const key of MANAGED_ENV) priorEnv[key] = process.env[key]
  process.env.CLAUDIN_SIMPLE = '1'
  process.env.CLAUDIN_DISABLE_TOOL_RESULT_CACHE = '1'
  globals.MACRO = { ...priorMacro, VERSION: priorMacro?.VERSION ?? 'test' }
  root = mkdtempSync(join(tmpdir(), 'grep-sibling-'))
})

afterAll(() => {
  if (priorMacro === undefined) delete globals.MACRO
  else globals.MACRO = priorMacro
  for (const key of MANAGED_ENV) {
    if (priorEnv[key] === undefined) delete process.env[key]
    else process.env[key] = priorEnv[key]
  }
  rmSync(root, { recursive: true, force: true })
})

function fixture(rel: string, text: string): string {
  const p = join(root, rel)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, text)
  return p
}

type Run = { text: string; isError: boolean; asked: Record<string, unknown>[] }

async function grep(
  input: Record<string, unknown>,
  perms: ToolPermissionContext = getEmptyToolPermissionContext(),
): Promise<Run> {
  const tool = GrepTool as unknown as Tool
  const toolUse = { type: 'tool_use' as const, id: `toolu_sibling_${crypto.randomUUID()}`, name: tool.name, input }
  const assistant = {
    type: 'assistant',
    uuid: 'a-sibling',
    message: { id: 'msg_sibling', role: 'assistant', content: [toolUse] },
  }
  const appState = { toolPermissionContext: perms, sessionHooks: new Map() }
  const ctx = {
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(50),
    messages: [],
    nestedMemoryAttachmentTriggers: new Set<string>(),
    options: { tools: [tool], mcpClients: [], isNonInteractiveSession: true, mainLoopModel: 'claude-opus-5-5' },
    getAppState: () => appState,
    setAppState: () => {},
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
  } as unknown as ToolUseContext
  const asked: Record<string, unknown>[] = []
  const canUseTool = (async (_t: unknown, i: Record<string, unknown>) => {
    asked.push(i)
    return { behavior: 'allow', updatedInput: i }
  }) as never
  for await (const update of runToolUse(toolUse as never, assistant as never, canUseTool, ctx)) {
    const m = (update as { message?: { type?: string; message?: { content?: unknown } } }).message
    if (m?.type !== 'user' || !Array.isArray(m.message?.content)) continue
    const result = (m.message.content as Record<string, unknown>[]).find(b => b.type === 'tool_result')
    if (!result) continue
    const c = result.content
    const text = typeof c === 'string' ? c : Array.isArray(c) ? (c as { text?: string }[]).map(x => x.text ?? '').join('') : ''
    return { text, isError: result.is_error === true, asked }
  }
  throw new Error('Grep: the tool loop produced no tool_result')
}

/** `name.ts` on its own — not the prefix of `name.tsx`. */
function namesTs(stem: string): RegExp {
  return new RegExp(`${stem}\\.ts(?!x)`)
}

describe('a missing X.tsx path with exactly one X.ts beside it is searched, and the result says so', () => {
  test('census 12-18: dbda1102 seq 10165 — Grep in inkHookHarness.tsx searches inkHookHarness.ts', async () => {
    const ts = fixture('__testutils__/inkHookHarness.ts', 'export function mountHook() {}\nexport function lastFrame() {}\n')
    const r = await grep({
      pattern: 'export (async )?function (lastFrame|mountHook|waitForCondition)',
      path: join(root, '__testutils__/inkHookHarness.tsx'),
      output_mode: 'content',
    })
    expect(r.text).not.toContain('Did you mean')
    expect(r.isError).toBe(false)
    expect(r.text).toContain('mountHook')
    expect(r.text).toMatch(namesTs('inkHookHarness'))
    // The permission check was asked about the path actually searched.
    expect(r.asked.map(i => i.path)).toEqual([ts])
  })
})

describe('controls', () => {
  test('two candidates (x.ts and x.js) keep "Path does not exist", and neither is searched', async () => {
    fixture('two/x.ts', 'export const TWO_TS = 1\n')
    fixture('two/x.js', 'export const TWO_JS = 1\n')
    const r = await grep({ pattern: 'TWO_', path: join(root, 'two/x.tsx'), output_mode: 'content' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('Path does not exist')
    expect(r.text).not.toContain('= 1')
  })

  test('a same-name file in another directory is not followed', async () => {
    fixture('far/y.ts', 'export const FAR_Y = 1\n')
    mkdirSync(join(root, 'near'), { recursive: true })
    const r = await grep({ pattern: 'FAR_Y', path: join(root, 'near/y.tsx'), output_mode: 'content' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('Path does not exist')
    expect(r.text).not.toContain('= 1')
  })

  test('a sibling a Read deny rule hides is neither searched nor named', async () => {
    const secret = fixture('secret/useKey.ts', 'SECRET_KEY\n')
    const perms = { ...getEmptyToolPermissionContext(), alwaysDenyRules: { cliArg: [`Read(/${secret})`] } }
    const r = await grep({ pattern: 'SECRET', path: join(root, 'secret/useKey.tsx'), output_mode: 'content' }, perms as never)
    expect(r.isError).toBe(true)
    expect(r.text).toContain('Path does not exist')
    expect(r.text).not.toContain('SECRET_KEY')
    expect(r.text).not.toMatch(namesTs('useKey'))
    expect(r.asked.map(i => i.path)).not.toContain(secret)
  })

  // Pins today's behaviour: resolveInput leaves a `queries` call alone, so its
  // top-level path (the default of every query) is not swapped for the sibling.
  test('a queries call keeps a missing top-level X.tsx path, even with one X.ts beside it', async () => {
    fixture('queries/hook.ts', 'export const QUERIES_HOOK = 1\n')
    const input = {
      queries: [{ pattern: 'QUERIES_HOOK' }, { pattern: 'export' }],
      path: join(root, 'queries/hook.tsx'),
    }
    const toolPermissionContext = getEmptyToolPermissionContext()
    const ctx = { getAppState: () => ({ toolPermissionContext }) } as unknown as ToolUseContext
    expect(await GrepTool.resolveInput!(input as never, ctx)).toEqual({ ok: true, input })
  })
})
