/**
 * Several searches in one Grep call (`queries`, grepQueries.ts).
 *
 * In the 12-13..18 census half the greps run through Bash chained two or
 * more (51% | 54%), and 511 | 367 of them were several (pattern, path) pairs
 * that one Grep could not take. Each query is the Grep it stands for — same
 * call(), same mapper — under a header of its own.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { zodToJsonSchema } from 'src/shared/data/zodToJsonSchema.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import type { Tool, ToolPermissionContext, ToolUseContext } from 'src/tools/Tool.js'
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
  // 200 matching lines of ~130 chars: one content-mode section passes the 20,000-char budget alone.
  mkdirSync(join(root, 'big'))
  writeFileSync(
    join(root, 'big', 'load.txt'),
    Array.from({ length: 200 }, (_, i) => `LOAD line ${i} ${'w'.repeat(110)}`).join('\n') + '\n',
  )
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

  test('the result counts every file once, however many queries found it', async () => {
    // registry.ts matches both patterns: 3 files, not 4.
    const { data } = await runWithCwdOverride(root, () =>
      GrepTool.call({ queries: [{ pattern: 'resetClippedIds' }, { pattern: 'saveClipState' }] } as never, context()),
    )
    expect((data as { queries?: boolean }).queries).toBe(true)
    expect(data.numFiles).toBe(3)
    expect([...data.filenames].sort()).toEqual(['compact/notes.md', 'compact/registry.ts', 'sessions/metadata.ts'])
  })

  test('the hooks after the call hear each query that ran, with what that Grep alone returned', async () => {
    const result = await runWithCwdOverride(root, () =>
      GrepTool.call(
        { queries: [{ pattern: 'resetClippedIds', path: 'compact' }, { pattern: 'saveClipState', path: 'sessions' }] } as never,
        context(),
      ),
    )
    const units = (result as { unitResults?: Array<{ input: Record<string, unknown>; output: { numFiles: number } }> }).unitResults
    expect(units?.map(u => [u.input.pattern, u.input.path, u.output.numFiles])).toEqual([
      ['resetClippedIds', 'compact', 2],
      ['saveClipState', 'sessions', 1],
    ])
  })
})

// One Grep's result past 20,000 chars is saved to a file (maxResultSizeChars);
// up to 20 queries share that one budget instead of each having it.
describe('Grep — the result budget several queries share', () => {
  test('a query whose section would pass the budget is not shown, nor any after it, and the result names them', async () => {
    const result = await runWithCwdOverride(root, () =>
      GrepTool.call(
        {
          queries: [
            { pattern: 'resetClippedIds', path: 'compact' },
            { pattern: 'LOAD', path: 'big' },
            { pattern: 'saveClipState', path: 'sessions', glob: '*.ts' },
          ],
          output_mode: 'content',
        } as never,
        context(),
      ),
    )
    const block = GrepTool.mapToolResultToToolResultBlockParam(result.data as never, 'toolu_budget')
    const text = String(block.content)
    expect(text).toContain('==> resetClippedIds in compact <==')
    expect(text).not.toContain('==> LOAD in big <==')
    expect(text).toEndWith(
      'Not shown — past the 20,000 chars this call returns; run them in another call:\n- "LOAD" in big\n- "saveClipState" in sessions (glob *.ts)',
    )
    const units = (result as { unitResults?: Array<{ input: Record<string, unknown> }> }).unitResults
    expect(units?.map(u => u.input.pattern)).toEqual(['resetClippedIds'])
  })

  test('the first query is shown whatever its size: one Grep of it would have returned as much', async () => {
    const { data } = await runWithCwdOverride(root, () =>
      GrepTool.call(
        { queries: [{ pattern: 'LOAD', path: 'big' }, { pattern: 'resetClippedIds', path: 'compact' }], output_mode: 'content' } as never,
        context(),
      ),
    )
    const text = String(GrepTool.mapToolResultToToolResultBlockParam(data as never, 'toolu_first').content)
    expect(text).toStartWith('==> LOAD in big <==\n')
    expect(text).toEndWith('run them in another call:\n- "resetClippedIds" in compact')
  })
})

// A call of several searches is, to every hook, the Greps it makes — as the
// batch Read is the Reads it makes (Tool.hookUnits, hookUnits.ts). A hook
// that answers by path or pattern sees each one, never the `queries` list.
describe('Grep — what the hooks see of several queries', () => {
  const unitsOf = (input: unknown) => (GrepTool as unknown as Tool).hookUnits?.(input as Record<string, unknown>)
  const input = {
    queries: [{ pattern: 'TODO', path: 'compact' }, { pattern: 'password', glob: '*.ts' }],
    path: 'sessions',
    output_mode: 'content',
  }

  test('each query is a unit: the Grep it stands for, labelled by its pattern and path', () => {
    const units = unitsOf(input)!
    expect(units.inputs).toEqual([
      { pattern: 'TODO', path: 'compact', output_mode: 'content' },
      { pattern: 'password', path: 'sessions', glob: '*.ts', output_mode: 'content' },
    ])
    expect([units.label(0), units.label(1)]).toEqual(['"TODO" in compact', '"password" in sessions (glob *.ts)'])
    expect(units.merge([undefined, undefined])).toEqual({ input })
  })

  test('a hook that changes a query’s pattern, path or glob changes that query', () => {
    const units = unitsOf(input)!
    const merged = units.merge([
      { pattern: 'TODO', path: 'compact/inner', output_mode: 'content' },
      { pattern: 'secret', path: 'sessions', glob: '*.ts', output_mode: 'content' },
    ])
    expect(merged).toEqual({
      input: {
        ...input,
        queries: [
          { pattern: 'TODO', path: 'compact/inner' },
          { pattern: 'secret', glob: '*.ts' },
        ],
      },
    })
  })

  test('a change one query cannot carry alone is refused, naming the query', () => {
    const units = unitsOf(input)!
    expect(units.merge([{ pattern: 'TODO', path: 'compact', output_mode: 'count' }, undefined])).toEqual({
      refusal:
        'A hook changed the search "TODO" in compact in a way one search of several cannot carry — run it in a Grep of its own.',
    })
  })

  test('a Grep of one pattern has no units: its hooks see it as it is', () => {
    expect(unitsOf({ pattern: 'TODO' })).toBeUndefined()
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
    if (result.result === false) expect(result.message).toStartWith('"b" in nowhere: Path does not exist: nowhere.')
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

  test('a query outside the working directories asks, though the first query is allowed', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'grep-queries-outside-'))
    try {
      const decision = await GrepTool.checkPermissions(
        { queries: [{ pattern: 'a', path: join(root, 'compact') }, { pattern: 'b', path: outside }] } as never,
        context(),
      )
      expect(decision.behavior).toBe('ask')
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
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

  test('queries is a 2-20 list of a pattern with its own path and glob, and neither field is required', () => {
    // 20 takes 99.8% of the grep chains in the 12-13..18 census; 10 took 98.0%.
    const schema = zodToJsonSchema(GrepTool.inputSchema) as JsonRecord
    const queries = propertiesOf(schema).queries!
    expect(queries).toMatchObject({ type: 'array', minItems: 2, maxItems: 20 })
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
    // What main sent before queries existed (b230e11d), recorded from a
    // checkout of it: the off arm is that schema, byte for byte.
    const main = readFileSync(join(import.meta.dir, '__fixtures__', 'inputSchema.main.json'), 'utf8')
    expect(`${JSON.stringify(off, null, 2)}\n`).toBe(main)
    const on = zodToJsonSchema(GrepTool.inputSchema) as JsonRecord
    const { pattern: _offPattern, ...offRest } = propertiesOf(off)
    const { pattern: _onPattern, queries: _queries, ...onRest } = propertiesOf(on)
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
