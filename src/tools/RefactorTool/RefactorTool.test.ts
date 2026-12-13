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
    expect(RefactorTool.searchHint).toBe('rename identifier symbol across files codemod')
    expect(RefactorTool.maxResultSizeChars).toBe(60_000)
  })

  test('describes itself in one line and prompts with the full text', async () => {
    expect(await RefactorTool.description()).toBe(
      'Rename an identifier across the project, whole-word and skipping strings/comments.',
    )
    expect(RefactorTool.getActivityDescription?.()).toBe('Renaming')
    expect(await RefactorTool.prompt()).toBe(DESCRIPTION)
  })

  test('writes, one call at a time', () => {
    expect(RefactorTool.isEnabled()).toBe(true)
    expect(RefactorTool.isReadOnly()).toBe(false)
    expect(RefactorTool.isConcurrencySafe()).toBe(false)
  })

  test('the schema takes the six fields and nothing else', () => {
    const schema = RefactorTool.inputSchema
    expect(
      schema.safeParse({
        symbol: 'a',
        replacement: 'b',
        scope: 'src/**',
        mode: 'preview',
        exclude: ['s01'],
        sitesToken: 't',
      }).success,
    ).toBe(true)
    expect(schema.safeParse({ symbol: 'a', replacement: 'b', extra: 1 }).success).toBe(false)
    expect(schema.safeParse({ symbol: 'a' }).success).toBe(false)
    expect(schema.safeParse({ symbol: 'a', replacement: 'b', mode: 'dry' }).success).toBe(false)
  })

  test('the auto-mode classifier sees the rename as old -> new', () => {
    expect(RefactorTool.toAutoClassifierInput({ symbol: 'cfg', replacement: 'config' })).toBe('cfg -> config')
  })

  test('validateInput refuses what is not an identifier', async () => {
    const result = await RefactorTool.validateInput?.({ symbol: 'a.b', replacement: 'c' })
    expect(result?.result).toBe(false)
    expect(await RefactorTool.validateInput?.({ symbol: 'a', replacement: 'c' })).toEqual({
      result: true,
    })
  })

  test('a preview needs no permission and keeps its input', async () => {
    const input = { symbol: 'a', replacement: 'b', mode: 'preview' as const }
    expect(await RefactorTool.checkPermissions(input, makeContext())).toEqual({
      behavior: 'allow',
      updatedInput: input,
    })
  })

  test('call renames on disk after the permission pass, and maps the summary', async () => {
    const file = write('src/a.ts', 'export const cfg = 1\nexport const two = cfg + 1\n')
    const ctx = makeContext('bypassPermissions')
    const input = { symbol: 'cfg', replacement: 'config' }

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

  test('the tool-use line names the rename, its scope and a preview', () => {
    const render = RefactorTool.renderToolUseMessage as (input: Record<string, unknown>) => string
    expect(render({ symbol: 'a', replacement: 'b' })).toBe('a → b')
    expect(render({ symbol: 'a', replacement: 'b', scope: 'src/**', mode: 'preview' })).toBe(
      'a → b in src/** (preview)',
    )
    expect(render({})).toBe('? → ?')
  })
})
