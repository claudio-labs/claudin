import { randomUUID } from 'crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import * as applyPatchModule from 'src/tools/ApplyPatchTool/applyPatch.js'
import { type ApplyPatchOutput, summarizeApplyPatch } from 'src/tools/ApplyPatchTool/applyPatch.js'
import { ApplyPatchTool } from 'src/tools/ApplyPatchTool/ApplyPatchTool.js'
import { DESCRIPTION } from 'src/tools/ApplyPatchTool/prompt.js'

// The tool definition around applyPatch.ts: what the harness reads off it and
// the calls it makes in order — resolve, validate, permission, advise, call,
// map the result.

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

function addFilePatch(path: string, lines: string[]): string {
  return ['*** Begin Patch', `*** Add File: ${path}`, ...lines.map(line => `+${line}`), '*** End Patch'].join('\n')
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'patch-tool-'))
})

afterEach(() => {
  setOriginalFsImplementation()
  rmSync(dir, { recursive: true, force: true })
})

describe('ApplyPatchTool definition', () => {
  test('is Patch, answers to apply_patch, and clears its patch text from old turns', () => {
    expect(ApplyPatchTool.name).toBe('Patch')
    expect(ApplyPatchTool.aliases).toEqual(['apply_patch'])
    expect(ApplyPatchTool.userFacingName?.()).toBe('Patch')
    expect(ApplyPatchTool.searchHint).toBe('multi-file patch add update delete rename atomic')
    expect(ApplyPatchTool.maxResultSizeChars).toBe(100_000)
    expect(ApplyPatchTool.clearableInputFields).toEqual(['patchText'])
  })

  test('describes itself in one line and prompts with the full text', async () => {
    expect(await ApplyPatchTool.description()).toBe(
      'Apply a multi-file patch (Codex apply_patch envelope).',
    )
    const patch = (...files: string[]) => `*** Begin Patch\n${files.map(f => `*** Delete File: ${f}\n`).join('')}*** End Patch`
    const says = (patchText?: unknown) => ApplyPatchTool.getActivityDescription?.({ patchText } as never)
    expect(says(patch('/repo/a.ts'))).toBe('Patching /repo/a.ts')
    expect(says(patch('/repo/a.ts', '/repo/b.ts'))).toBe('Patching 2 files')
    for (const unreadable of [undefined, '*** Begin Patch', 7, ['x']]) expect(says(unreadable)).toBe('Applying patch')
    expect(await ApplyPatchTool.prompt()).toBe(DESCRIPTION)
  })

  test('writes, one call at a time', () => {
    expect(ApplyPatchTool.isEnabled()).toBe(true)
    expect(ApplyPatchTool.isReadOnly()).toBe(false)
    expect(ApplyPatchTool.isConcurrencySafe()).toBe(false)
  })

  test('the schema takes the patch text, strictly', () => {
    expect(ApplyPatchTool.inputSchema.safeParse({ patchText: '*** Begin Patch' }).success).toBe(true)
    expect(ApplyPatchTool.inputSchema.safeParse({ patchText: 'x', extra: 1 }).success).toBe(false)
    expect(ApplyPatchTool.inputSchema.safeParse({}).success).toBe(false)
  })

  test('the auto-mode classifier sees the patch text', () => {
    expect(ApplyPatchTool.toAutoClassifierInput({ patchText: 'PATCH' })).toBe('PATCH')
  })

  test('resolveInput hands back a patch with no checks unchanged', async () => {
    const input = { patchText: 'PATCH' }
    expect(await ApplyPatchTool.resolveInput?.(input, makeContext())).toEqual({ ok: true, input })
  })

  test('validateInput refuses a patch it cannot parse', async () => {
    const result = await ApplyPatchTool.validateInput?.({ patchText: 'not a patch' }, makeContext())
    expect(result?.result).toBe(false)
  })

  test('the permission pass keeps the real input under bypass', async () => {
    const input = { patchText: addFilePatch(join(dir, 'a.ts'), ['x']) }
    const decision = await ApplyPatchTool.checkPermissions(input, makeContext('bypassPermissions'))
    expect(decision.behavior).toBe('allow')
    expect(decision.behavior === 'allow' && decision.updatedInput).toEqual(input)
  })

  test('a patch of plain source files gets no advice', async () => {
    expect(await ApplyPatchTool.advise?.({ patchText: addFilePatch(join(dir, 'a.ts'), ['x']) }, {} as never)).toBeNull()
  })

  // What the notes say is memoryWriteNotes.test.ts's; here, that they reach the advice.
  test('the memory notes for what it writes come back as its advice', async () => {
    const note = { message: 'memory note' }
    const spy = spyOn(applyPatchModule, 'applyPatchMemoryNotes').mockReturnValue(note)
    try {
      expect(await ApplyPatchTool.advise?.({ patchText: addFilePatch(join(dir, 'a.md'), ['x']) }, {} as never)).toEqual(note)
    } finally {
      spy.mockRestore()
    }
  })

  test('call applies the patch and maps the summary', async () => {
    const target = join(dir, 'new.ts')
    const input = { patchText: addFilePatch(target, ['export const a = 1']) }
    const ctx = makeContext('bypassPermissions')
    const result = await runWithCwdOverride(dir, () =>
      ApplyPatchTool.call(input, ctx, (() => {}) as never, { uuid: randomUUID() } as never),
    )

    expect(existsSync(target)).toBe(true)
    expect(readFileSync(target, 'utf8')).toBe('export const a = 1\n')
    const output = result.data as ApplyPatchOutput
    expect('then' in output).toBe(false)
    expect(ApplyPatchTool.mapToolResultToToolResultBlockParam(output, 'tool-1')).toEqual({
      tool_use_id: 'tool-1',
      type: 'tool_result',
      content: summarizeApplyPatch(output),
    })
  })

  test('the mapped result carries the checks that ran', () => {
    const output = {
      files: [],
      then: [{ command: 'bun test', ran: true, exitCode: 0, output: 'ok' }],
    } as unknown as ApplyPatchOutput
    const block = ApplyPatchTool.mapToolResultToToolResultBlockParam(output, 'tool-2') as { content: string }
    expect(block.content.startsWith(summarizeApplyPatch(output))).toBe(true)
    expect(block.content).toContain('bun test')
  })
})
