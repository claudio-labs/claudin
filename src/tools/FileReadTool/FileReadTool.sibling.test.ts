// Census 12-18 W3: a Read of X.tsx answered "Did you mean X.ts?" when X.ts was
// the only file of that name beside it. dbda1102 (a sub-agent) asked for
// useCancelRequest.tsx (seq 10255) and inkHookHarness.tsx (seq 10876), and each
// took a second call. A missing JS/TS path with exactly ONE same-directory,
// same-name JS/TS sibling is read in its place, and the result names the swap.
// The swap happens in resolveInput, before the permission check, so the check
// is asked about the file actually read.
//
// Everything else keeps the hint: two candidates, a candidate in another
// directory, an extension outside JS/TS, a sibling a deny rule hides. Edit
// shares the hint (missingPathHint) and never follows: editing a file the
// model did not name is worse than an error.
//
// Driven through the real tool loop (runToolUse: parse → resolveInput →
// validateInput → permission → call) with a canUseTool that records the input
// it was asked about. Grep's half is GrepTool.sibling.test.ts.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'

import { runToolUse } from 'src/agent/tools/toolExecution.js'
import { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js'
import { FileEditTool } from 'src/tools/FileEditTool/FileEditTool.js'
import { fixtureDir, useFileReadEnv } from 'src/tools/FileReadTool/__testutils__/fileReadHarness.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import {
  getEmptyToolPermissionContext,
  type Tool,
  type ToolPermissionContext,
  type ToolUseContext,
} from 'src/tools/Tool.js'

useFileReadEnv()

function fixture(rel: string, text: string): string {
  const p = join(fixtureDir(), rel)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, text)
  return p
}

type Run = { text: string; isError: boolean; asked: Record<string, unknown>[] }

async function run(
  tool: Tool,
  input: Record<string, unknown>,
  perms: ToolPermissionContext = getEmptyToolPermissionContext(),
): Promise<Run> {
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
  throw new Error(`${tool.name}: the tool loop produced no tool_result`)
}

/** `name.ts` on its own — not the prefix of `name.tsx`. */
function namesTs(stem: string): RegExp {
  return new RegExp(`${stem}\\.ts(?!x)`)
}

describe('a missing X.tsx with exactly one X.ts beside it is read, and the result says so', () => {
  test('census 12-18: dbda1102 seq 10255 — Read useCancelRequest.tsx reads useCancelRequest.ts', async () => {
    const ts = fixture('hooks/useCancelRequest.ts', 'export function useCancelRequest() {\n  return CANCEL_MARKER\n}\n')
    const r = await run(FileReadTool as never, {
      file_path: join(fixtureDir(), 'hooks/useCancelRequest.tsx'),
      offset: 1,
      limit: 200,
    })
    expect(r.text).not.toContain('Did you mean')
    expect(r.isError).toBe(false)
    expect(r.text).toContain('CANCEL_MARKER')
    expect(r.text).toMatch(namesTs('useCancelRequest'))
    // The permission check was asked about the file actually read.
    expect(r.asked.map(i => i.file_path)).toEqual([ts])
  })

  test('census 12-18: dbda1102 seq 10876 — Read inkHookHarness.tsx reads inkHookHarness.ts', async () => {
    const ts = fixture('__testutils__/inkHookHarness.ts', 'export function mountHook() {}\nexport function lastFrame() {}\n')
    const r = await run(FileReadTool as never, { file_path: join(fixtureDir(), '__testutils__/inkHookHarness.tsx') })
    expect(r.text).not.toContain('Did you mean')
    expect(r.isError).toBe(false)
    expect(r.text).toContain('mountHook')
    expect(r.text).toMatch(namesTs('inkHookHarness'))
    expect(r.asked.map(i => i.file_path)).toEqual([ts])
  })
})

describe('controls', () => {
  test('two candidates (x.ts and x.js) stay an error, and neither is read', async () => {
    fixture('two/x.ts', 'export const TWO_TS = 1\n')
    fixture('two/x.js', 'export const TWO_JS = 1\n')
    const r = await run(FileReadTool as never, { file_path: join(fixtureDir(), 'two/x.tsx') })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('File does not exist.')
    expect(r.text).not.toContain('TWO_')
  })

  test('a same-name file in another directory is not followed', async () => {
    fixture('far/y.ts', 'export const FAR_Y = 1\n')
    mkdirSync(join(fixtureDir(), 'near'), { recursive: true })
    const r = await run(FileReadTool as never, { file_path: join(fixtureDir(), 'near/y.tsx') })
    expect(r.isError).toBe(true)
    expect(r.text).not.toContain('FAR_Y')
  })

  test('an extension outside JS/TS (notes.txt → notes.md) stays an error with its hint', async () => {
    fixture('docs/notes.md', 'NOTES_MD\n')
    const r = await run(FileReadTool as never, { file_path: join(fixtureDir(), 'docs/notes.txt') })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('Did you mean notes.md?')
    expect(r.text).not.toContain('NOTES_MD')
  })

  test('a same-name neighbour outside JS/TS (theme.tsx → theme.css, config.ts → config.json) is not read: the hint stays', async () => {
    fixture('sheet/theme.css', '.THEME_CSS {}\n')
    fixture('data/config.json', '{ "CONFIG_JSON": 1 }\n')
    const css = await run(FileReadTool as never, { file_path: join(fixtureDir(), 'sheet/theme.tsx') })
    expect(css.isError).toBe(true)
    expect(css.text).toContain('Did you mean theme.css?')
    expect(css.text).not.toContain('THEME_CSS')
    const json = await run(FileReadTool as never, { file_path: join(fixtureDir(), 'data/config.ts') })
    expect(json.isError).toBe(true)
    expect(json.text).toContain('Did you mean config.json?')
    expect(json.text).not.toContain('CONFIG_JSON')
  })

  test('a sibling a Read deny rule hides is neither read nor named', async () => {
    const secret = fixture('secret/useKey.ts', 'SECRET_KEY\n')
    const perms = { ...getEmptyToolPermissionContext(), alwaysDenyRules: { cliArg: [`Read(/${secret})`] } }
    const r = await run(FileReadTool as never, { file_path: join(fixtureDir(), 'secret/useKey.tsx') }, perms as never)
    expect(r.isError).toBe(true)
    // "does not exist", not "denied": a denied sibling's existence is not revealed.
    expect(r.text).toStartWith('File does not exist.')
    expect(r.text).not.toContain('SECRET_KEY')
    expect(r.text).not.toMatch(namesTs('useKey'))
    expect(r.asked.map(i => i.file_path)).not.toContain(secret)
  })

  test('a missing extensionless path is not followed (cli → cli.ts stays a hint)', async () => {
    fixture('bare/cli.ts', 'export const BARE_CLI = 1\n')
    const r = await run(FileReadTool as never, { file_path: join(fixtureDir(), 'bare/cli') })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('Did you mean cli.ts?')
    expect(r.text).not.toContain('BARE_CLI')
  })

  test('an existing X.tsx is read as itself, beside its X.ts', async () => {
    fixture('both/view.ts', 'export const VIEW_TS = 1\n')
    const tsx = fixture('both/view.tsx', 'export const VIEW_TSX = 1\n')
    const r = await run(FileReadTool as never, { file_path: tsx })
    expect(r.isError).toBe(false)
    expect(r.text).toContain('VIEW_TSX')
    expect(r.text).not.toContain('does not exist')
    expect(r.asked.map(i => i.file_path)).toEqual([tsx])
  })

  test('Edit of a missing X.tsx never follows to X.ts', async () => {
    const ts = fixture('edit/useEdit.ts', 'export const EDIT_ME = 1\n')
    const r = await run(FileEditTool as never, {
      file_path: join(fixtureDir(), 'edit/useEdit.tsx'),
      old_string: 'EDIT_ME = 1',
      new_string: 'EDIT_ME = 2',
    })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('File does not exist.')
    expect(readFileSync(ts, 'utf8')).toBe('export const EDIT_ME = 1\n')
    expect(r.asked.map(i => i.file_path)).not.toContain(ts)
  })
})

// FileReadTool.ts reads under its coverage target in lcov (its suites load
// fresh `?t=` instances that the report does not add up), so the wiring is
// also pinned as text: resolveInput is no longer behind READ_GLOBS, and a
// single file_path goes through the sibling lookup in missingPath.ts.
describe('wiring', () => {
  const src = readFileSync(join(import.meta.dir, 'FileReadTool.ts'), 'utf8')

  test('resolveInput exists whatever CLAUDIN_READ_GLOBS says', () => {
    expect(typeof FileReadTool.resolveInput).toBe('function')
    expect(src).not.toContain('...(READ_GLOBS && {')
  })

  test('a single file_path is resolved through withSourceSibling, after the globs', () => {
    expect(src).toContain('if (!expanded.ok || expanded.input.file_paths !== undefined) return expanded')
    expect(src).toContain(
      "return withSourceSibling(expanded.input, 'file_path', 'read', context.getAppState().toolPermissionContext)",
    )
  })
})
