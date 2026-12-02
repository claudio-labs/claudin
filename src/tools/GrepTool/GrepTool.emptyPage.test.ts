// files_without_match renders an empty result as "every file searched has
// one". That holds for a whole search, not for a page past its end, nor for a
// search cut short.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import 'src/tools/GlobTool/GlobTool.js'
import { GrepTool } from 'src/tools/GrepTool/GrepTool.js'

let root = ''
const globals = globalThis as unknown as { MACRO?: { VERSION: string } }
const priorMacro = globals.MACRO

beforeAll(() => {
  globals.MACRO = { ...priorMacro, VERSION: priorMacro?.VERSION ?? 'test' }
  root = mkdtempSync(join(tmpdir(), 'grep-lacking-page-'))
  writeFileSync(join(root, 'has.ts'), 'export const a = 1\n')
  writeFileSync(join(root, 'lacks1.ts'), 'const b = 2\n')
  writeFileSync(join(root, 'lacks2.ts'), 'const c = 3\n')
  mkdirSync(join(root, 'all'))
  writeFileSync(join(root, 'all', 'one.ts'), 'export const d = 4\n')
})

afterAll(() => {
  if (priorMacro === undefined) delete globals.MACRO
  else globals.MACRO = priorMacro
  rmSync(root, { recursive: true, force: true })
})

function context(): ToolUseContext {
  return {
    abortController: new AbortController(),
    getAppState: () => ({
      toolPermissionContext: {
        mode: 'default',
        additionalWorkingDirectories: new Map(),
        alwaysAllowRules: {},
        alwaysDenyRules: {},
        alwaysAskRules: {},
        isBypassPermissionsModeAvailable: false,
      },
    }),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

async function lacking(input: Record<string, unknown>): Promise<string> {
  const { data } = await runWithCwdOverride(root, () =>
    GrepTool.call({ pattern: 'export', output_mode: 'files_without_match', ...input } as never, context()),
  )
  return String(GrepTool.mapToolResultToToolResultBlockParam(data as never, 't1').content)
}

describe('files_without_match: an empty result', () => {
  test('a page past the files lacking the pattern says only that the page is empty', async () => {
    // Two files lack `export`; the page is empty only because of offset=5.
    expect(await lacking({ offset: 5 })).toBe('No files without a match (offset: 5)')
  })

  test('a search cut short does not claim every file has it', () => {
    const content = String(
      GrepTool.mapToolResultToToolResultBlockParam(
        { mode: 'files_without_match', numFiles: 0, filenames: [], incomplete: 'timeout' } as never,
        't1',
      ).content,
    )
    expect(content).not.toContain('every file searched has one')
    expect(content).toStartWith('No files without a match\n\nINCOMPLETE: ripgrep was stopped')
  })

  test('control: a whole search where every file has it says so', async () => {
    expect(await lacking({ path: join(root, 'all') })).toBe('No files without a match: every file searched has one')
  })
})
