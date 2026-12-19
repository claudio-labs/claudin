/**
 * Several searches in one Grep call (`queries`, grepQueries.ts).
 *
 * In the 12-13..18 census half the greps run through Bash chained two or
 * more (51% | 54%), and 511 | 367 of them were several (pattern, path) pairs
 * that one Grep could not take. Each query is the Grep it stands for — same
 * call(), same mapper — under a header of its own.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { zodToJsonSchema } from 'src/shared/data/zodToJsonSchema.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import type { ToolPermissionContext, ToolUseContext } from 'src/tools/Tool.js'
// GlobTool re-exports GrepTool's renderer; loading it first keeps the import
// cycle in the order the tool registry loads them.
import 'src/tools/GlobTool/GlobTool.js'
import { GrepTool } from 'src/tools/GrepTool/GrepTool.js'

let root = ''
const globals = globalThis as unknown as { MACRO?: { VERSION: string } }
const priorMacro = globals.MACRO

beforeAll(() => {
  globals.MACRO = { ...priorMacro, VERSION: priorMacro?.VERSION ?? 'test' }
  root = mkdtempSync(join(tmpdir(), 'grep-queries-'))
  mkdirSync(join(root, 'compact'))
  mkdirSync(join(root, 'sessions'))
  writeFileSync(join(root, 'compact', 'registry.ts'), 'export function resetClippedIds() {}\nconst saveClipState = 1\n')
  writeFileSync(join(root, 'compact', 'notes.md'), 'resetClippedIds is documented here\n')
  writeFileSync(join(root, 'sessions', 'metadata.ts'), 'export function saveClipState() {}\n')
})

afterAll(() => {
  if (priorMacro === undefined) delete globals.MACRO
  else globals.MACRO = priorMacro
  rmSync(root, { recursive: true, force: true })
})

function permissionContext(overrides: Partial<ToolPermissionContext> = {}): ToolPermissionContext {
  return {
    mode: 'default',
    additionalWorkingDirectories: new Map([[root, { path: root, source: 'cliArg' as const }]]),
    alwaysAllowRules: {},
    alwaysDenyRules: {},
    alwaysAskRules: {},
    isBypassPermissionsModeAvailable: false,
    ...overrides,
  } as ToolPermissionContext
}

function context(permissions = permissionContext()): ToolUseContext {
  return {
    abortController: new AbortController(),
    getAppState: () => ({ toolPermissionContext: permissions }),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

async function resultText(input: Record<string, unknown>): Promise<string> {
  const { data } = await runWithCwdOverride(root, () => GrepTool.call(input as never, context()))
  const block = GrepTool.mapToolResultToToolResultBlockParam(data as never, 'toolu_q')
  return typeof block.content === 'string' ? block.content : JSON.stringify(block.content)
}

describe('Grep — several queries in one call', () => {
  test('each query is the Grep it stands for, under its own header', async () => {
    const queries = [
      { pattern: 'resetClippedIds', path: 'compact' },
      { pattern: 'saveClipState\\(', path: 'sessions' },
    ]
    const text = await resultText({ queries, output_mode: 'content' })
    const first = await resultText({ pattern: 'resetClippedIds', path: 'compact', output_mode: 'content' })
    const second = await resultText({ pattern: 'saveClipState\\(', path: 'sessions', output_mode: 'content' })
    expect(text).toBe(
      `==> resetClippedIds in compact <==\n${first}\n\n==> saveClipState\\( in sessions <==\n${second}`,
    )
  })

  test('the call’s path and glob are each query’s unless it names its own', async () => {
    const text = await resultText({
      queries: [{ pattern: 'resetClippedIds' }, { pattern: 'saveClipState', path: 'sessions', glob: '*.ts' }],
      path: 'compact',
      glob: '*.ts',
    })
    expect(text).toContain('==> resetClippedIds in compact (glob *.ts) <==\nFound 1 file')
    expect(text).not.toContain('notes.md')
    expect(text).toContain('==> saveClipState in sessions (glob *.ts) <==\nFound 1 file')
  })

  test('a query that finds nothing says so in its own section', async () => {
    const text = await resultText({ queries: [{ pattern: 'resetClippedIds' }, { pattern: 'NOWHERE_TO_BE_FOUND' }] })
    expect(text).toContain('==> NOWHERE_TO_BE_FOUND <==\nNo files found')
  })

  test('the result counts every query’s files once', async () => {
    const { data } = await runWithCwdOverride(root, () =>
      GrepTool.call({ queries: [{ pattern: 'resetClippedIds' }, { pattern: 'saveClipState' }] } as never, context()),
    )
    expect((data as { queries?: boolean }).queries).toBe(true)
    expect(data.numFiles).toBe(4)
    expect([...data.filenames].sort()).toEqual(['compact/notes.md', 'compact/registry.ts', 'sessions/metadata.ts'])
  })
})

describe('Grep — what is checked before several queries run', () => {
  async function validate(input: Record<string, unknown>) {
    return runWithCwdOverride(root, () => GrepTool.validateInput!(input as never, context()))
  }

  test('pattern or queries, exactly one', async () => {
    expect(await validate({ pattern: 'a', queries: [{ pattern: 'b' }, { pattern: 'c' }] })).toMatchObject({
      result: false,
      message: 'Give pattern or queries, not both.',
    })
    expect(await validate({ path: 'compact' })).toMatchObject({
      result: false,
      message: 'Grep needs pattern, or queries to run several searches.',
    })
  })

  test('each query’s path must exist, and the refusal names the query', async () => {
    const result = await validate({ queries: [{ pattern: 'a', path: 'compact' }, { pattern: 'b', path: 'nowhere' }] })
    expect(result.result).toBe(false)
    if (result.result === false) expect(result.message).toStartWith('==> b in nowhere <==: Path does not exist: nowhere.')
    expect(await validate({ queries: [{ pattern: 'a', path: 'compact' }, { pattern: 'b' }] })).toEqual({ result: true })
  })

  test('a deny on one query’s path refuses the call; an allow echoes the whole input', async () => {
    const queries = [
      { pattern: 'a', path: join(root, 'compact') },
      { pattern: 'b', path: join(root, 'sessions') },
    ]
    const denied = await GrepTool.checkPermissions(
      { queries } as never,
      context(permissionContext({ alwaysDenyRules: { cliArg: [`Read(/${root}/sessions/**)`] } })),
    )
    expect(denied.behavior).toBe('deny')
    const allowed = await GrepTool.checkPermissions({ queries } as never, context())
    expect(allowed).toMatchObject({ behavior: 'allow', updatedInput: { queries } })
  })

  test('a rule condition fires on any query’s pattern; the classifier and the dialog see each search', async () => {
    const input = { queries: [{ pattern: 'TODO', path: 'compact' }, { pattern: 'password' }], path: 'sessions' }
    const matches = await GrepTool.preparePermissionMatcher!(input as never)
    expect(matches('password')).toBe(true)
    expect(matches('nothing')).toBe(false)
    expect(GrepTool.toAutoClassifierInput(input as never)).toBe('TODO in compact\npassword in sessions')
    expect(GrepTool.getPath(input as never)).toBe('compact')
  })
})

describe('Grep — the schema', () => {
  type JsonRecord = Record<string, unknown>
  const propertiesOf = (schema: JsonRecord) => schema.properties as Record<string, JsonRecord>

  test('queries is a 2-10 list of a pattern with its own path and glob, and neither field is required', () => {
    const schema = zodToJsonSchema(GrepTool.inputSchema) as JsonRecord
    const queries = propertiesOf(schema).queries!
    expect(queries).toMatchObject({ type: 'array', minItems: 2, maxItems: 10 })
    expect(Object.keys(propertiesOf(queries.items as JsonRecord))).toEqual(['pattern', 'path', 'glob'])
    expect(schema.required ?? []).toEqual([])
  })

  test('CLAUDIN_GREP_QUERIES=0 restores the one-pattern schema: pattern required, no queries, the rest as is', async () => {
    const prior = process.env.CLAUDIN_GREP_QUERIES
    process.env.CLAUDIN_GREP_QUERIES = '0'
    let off: JsonRecord
    try {
      // A fresh instance reads the flag at its own load; only that module is re-evaluated.
      const specifier = 'src/tools/GrepTool/GrepTool.js?grepqueries=off'
      const fresh = (await import(specifier)) as typeof import('src/tools/GrepTool/GrepTool.js')
      off = zodToJsonSchema(fresh.GrepTool.inputSchema) as JsonRecord
    } finally {
      if (prior === undefined) delete process.env.CLAUDIN_GREP_QUERIES
      else process.env.CLAUDIN_GREP_QUERIES = prior
    }
    const on = zodToJsonSchema(GrepTool.inputSchema) as JsonRecord
    expect(off.required).toEqual(['pattern'])
    expect(propertiesOf(off).pattern).toEqual({ type: 'string', description: 'Regex to search file contents for' })
    const { pattern: _offPattern, ...offRest } = propertiesOf(off)
    const { pattern: _onPattern, queries: _queries, ...onRest } = propertiesOf(on)
    expect(Object.keys(offRest)).toEqual(Object.keys(onRest))
    expect(offRest).toEqual(onRest)
  })
})

describe('Grep — how several queries are shown', () => {
  test('the tool row lists each search, the summary its patterns', async () => {
    const { renderToolUseMessage, getToolUseSummary } = await import('src/tools/GrepTool/UI.js')
    const input = { queries: [{ pattern: 'TODO', path: '/r/compact' }, { pattern: 'password' }], path: '/r/sessions' }
    expect(renderToolUseMessage(input, { verbose: true })).toBe('"TODO" in "/r/compact", "password" in "/r/sessions"')
    expect(getToolUseSummary(input)).toBe('TODO, password')
  })
})
