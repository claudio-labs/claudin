import { randomUUID } from 'crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import { DESCRIPTION } from 'src/tools/RefactorTool/prompt.js'
import { RefactorTool } from 'src/tools/RefactorTool/RefactorTool.js'
import { type RenameOutput, summarizeRename } from 'src/tools/RefactorTool/rename/rename.js'

// The tool definition around rename.ts: what the harness reads off it (name,
// deferral, schema, flags) and the four calls it makes in order — validate,
// permission, call, map the result.

beforeAll(() => {
  setOriginalFsImplementation()
})

let dir: string

function makeContext(mode?: 'bypassPermissions'): ToolUseContext {
  const toolPermissionContext = {
    ...getEmptyToolPermissionContext(),
    ...(mode ? { mode } : {}),
  }
  return {
    abortController: new AbortController(),
    readFileState: new FileStateCache(100, 10_000_000),
    updateFileHistoryState: () => {},
    agentId: undefined,
    getAppState: () => ({ toolPermissionContext }),
  } as unknown as ToolUseContext
}

function write(rel: string, body: string): string {
  const abs = join(dir, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body)
  return abs
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rename-tool-'))
})

afterEach(() => {
  setOriginalFsImplementation()
  rmSync(dir, { recursive: true, force: true })
})

describe('RefactorTool definition', () => {
  test('is the deferred Refactor tool, still answering to Rename', () => {
    expect(RefactorTool.name).toBe('Refactor')
    expect(RefactorTool.aliases).toEqual(['Rename'])
    expect(RefactorTool.shouldDefer).toBe(true)
    expect(RefactorTool.searchHint).toBe('refactor move rename file directory symbol function class imports references codemod')
    expect(RefactorTool.maxResultSizeChars).toBe(60_000)
    expect(RefactorTool.callForm).toEqual([
      'Refactor({"operation": "move", "from": "<file, directory or glob>", "to": "<path>"})',
      'Refactor({"operation": "move", "moves": [{"from": "<path>", "to": "<path>"}, {"from": "<path>", "to": "<path>"}], "reexport": <true to keep the old paths importable>})',
      'Refactor({"operation": "move", "symbol": "<names, comma-separated>", "from": "<file>", "to": "<file>", "reexport": <true to keep the old file exporting them>})',
      'Refactor({"operation": "move", "from": "<file>", "moves": [{"symbol": "<names, comma-separated>", "to": "<file>"}, {"symbol": "<names>", "to": "<file>"}], "reexport": <true to keep the old file exporting them>})',
      'Refactor({"operation": "rename", "renames": [{"symbol": "<name>", "to": "<new name>"}]})',
    ])
  })

  test('describes itself in one line and prompts with the full text', async () => {
    expect(await RefactorTool.description()).toBe(
      'Move files, directories or declarations, or rename an identifier, rewriting every import and reference in one atomic call.',
    )
    const says = (input: unknown) => RefactorTool.getActivityDescription?.(input as never)
    expect(says({ operation: 'move', from: 'a.ts', to: 'b.ts' })).toBe('Refactoring a.ts → b.ts')
    expect(says({ operation: 'rename', renames: [{ symbol: 'x', to: 'y' }, { symbol: 'p', to: 'q' }] })).toBe('Refactoring x → y (+1 more)')
    for (const unreadable of [undefined, {}]) expect(says(unreadable)).toBe('Refactoring')
    expect(says({ operation: 'move', moves: [null] })).toBe('Refactoring ? → ?')
    expect(await RefactorTool.prompt()).toBe(DESCRIPTION)
  })

  test('writes, one call at a time', () => {
    expect(RefactorTool.isEnabled()).toBe(true)
    expect(RefactorTool.isReadOnly()).toBe(false)
    expect(RefactorTool.isConcurrencySafe()).toBe(false)
  })

  test('the schema takes the two operations on one object, and nothing else', async () => {
    const schema = RefactorTool.inputSchema
    expect(
      schema.safeParse({
        operation: 'rename',
        symbol: 'a',
        to: 'b',
        scope: 'src/**',
        mode: 'preview',
        exclude: ['s01'],
        sitesToken: 't',
      }).success,
    ).toBe(true)
    expect(schema.safeParse({ operation: 'move', from: 'a.ts', to: 'b.ts' }).success).toBe(true)
    expect(
      schema.safeParse({ operation: 'move', symbol: 'f, g', from: 'a.ts', to: 'b.ts', reexport: true }).success,
    ).toBe(true)
    // `replacement` was the rename's field until the tool became Refactor.
    expect(schema.safeParse({ operation: 'rename', symbol: 'a', replacement: 'b', to: 'b' }).success).toBe(false)
    expect(schema.safeParse({ symbol: 'a', to: 'b' }).success).toBe(false)
    expect(schema.safeParse({ operation: 'rename', symbol: 'a', to: 'b', mode: 'dry' }).success).toBe(false)
    // `to` is optional in the schema, since a batch's entries carry it; a
    // single call without one is refused by the tool, not the schema.
    expect(schema.safeParse({ operation: 'rename', symbol: 'a' }).success).toBe(true)
    const refused = await RefactorTool.validateInput!({ operation: 'rename', symbol: 'a' } as never)
    expect(refused).toMatchObject({ result: false, message: expect.stringContaining('`to` is required') })
  })

  test('the auto-mode classifier sees old -> new, and a move as one', () => {
    expect(RefactorTool.toAutoClassifierInput({ operation: 'rename', symbol: 'cfg', to: 'config' })).toBe('cfg -> config')
    expect(RefactorTool.toAutoClassifierInput({ operation: 'move', from: 'a.ts', to: 'b/' })).toBe('move a.ts -> b/')
    expect(RefactorTool.toAutoClassifierInput({ operation: 'move', symbol: 'f', from: 'a.ts', to: 'b.ts' })).toBe(
      'move f from a.ts -> b.ts',
    )
  })

  test('validateInput refuses what is not an identifier, and a move with nothing to move', async () => {
    const result = await RefactorTool.validateInput?.({ operation: 'rename', symbol: 'a.b', to: 'c' })
    expect(result?.result).toBe(false)
    expect(await RefactorTool.validateInput?.({ operation: 'rename', symbol: 'a', to: 'c' })).toEqual({
      result: true,
    })
    const move = await runWithCwdOverride(dir, () =>
      RefactorTool.validateInput?.({ operation: 'move', from: 'nowhere.ts', to: 'elsewhere.ts' }),
    )
    expect(move?.result === false && move.message).toContain('there is nothing to move, nor a move to repair')
  })

  test('a preview needs no permission and keeps its input', async () => {
    const input = { operation: 'rename' as const, symbol: 'a', to: 'b', mode: 'preview' as const }
    expect(await RefactorTool.checkPermissions(input, makeContext())).toEqual({
      behavior: 'allow',
      updatedInput: input,
    })
  })

  test('call renames on disk after the permission pass, and maps the summary', async () => {
    const file = write('src/a.ts', 'export const cfg = 1\nexport const two = cfg + 1\n')
    const ctx = makeContext('bypassPermissions')
    const input = { operation: 'rename' as const, symbol: 'cfg', to: 'config' }

    const result = await runWithCwdOverride(dir, async () => {
      const decision = await RefactorTool.checkPermissions(input, ctx)
      expect(decision.behavior).toBe('allow')
      expect(decision.behavior === 'allow' && decision.updatedInput).toEqual(input)
      return RefactorTool.call(input, ctx, (() => {}) as never, { uuid: randomUUID() } as never)
    })

    expect(readFileSync(file, 'utf8')).toBe('export const config = 1\nexport const two = config + 1\n')
    const output = result.data as RenameOutput
    expect(output.type).toBe('apply')
    expect(output.type === 'apply' && output.siteCount).toBe(2)
    expect(RefactorTool.mapToolResultToToolResultBlockParam(output, 'tool-1')).toEqual({
      tool_use_id: 'tool-1',
      type: 'tool_result',
      content: summarizeRename(output),
    })
  })

  test('the tool-use line names the rename or the move, its scope and a preview', () => {
    const render = RefactorTool.renderToolUseMessage as (input: Record<string, unknown>) => string
    expect(render({ operation: 'rename', symbol: 'a', to: 'b' })).toBe('a → b')
    expect(render({ operation: 'rename', symbol: 'a', to: 'b', scope: 'src/**', mode: 'preview' })).toBe(
      'a → b in src/** (preview)',
    )
    expect(render({ operation: 'move', from: 'src/a.ts', to: 'src/b/' })).toBe('src/a.ts → src/b/')
    expect(render({ operation: 'move', symbol: 'f', from: 'a.ts', to: 'b.ts', then: ['bun test'] })).toBe(
      'f: a.ts → b.ts · then bun test',
    )
    expect(render({})).toBe('? → ?')
  })
})
