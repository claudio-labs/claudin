/**
 * A search asked again runs again. Results used to be kept for 30 s under the
 * tool and its input, with no cwd: a repeat could answer from before a change,
 * or from the main checkout to a sub-agent in a worktree.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
// GlobTool re-exports GrepTool's renderer; loading it first keeps the import
// cycle in the order the tool registry loads them.
import { GlobTool } from 'src/tools/GlobTool/GlobTool.js'
import { GrepTool } from 'src/tools/GrepTool/GrepTool.js'

let main = ''
let worktree = ''
const globals = globalThis as unknown as { MACRO?: { VERSION: string } }
const priorMacro = globals.MACRO

function tree(name: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `grep-rerun-${name}-`)))
  mkdirSync(join(root, 'src'))
  return root
}

beforeAll(() => {
  globals.MACRO = { ...priorMacro, VERSION: priorMacro?.VERSION ?? 'test' }
  main = tree('main')
  worktree = tree('worktree')
})

afterAll(() => {
  if (priorMacro === undefined) delete globals.MACRO
  else globals.MACRO = priorMacro
  rmSync(main, { recursive: true, force: true })
  rmSync(worktree, { recursive: true, force: true })
})

function context(): ToolUseContext {
  const toolPermissionContext = {
    mode: 'default',
    additionalWorkingDirectories: new Map([main, worktree].map(path => [path, { path, source: 'cliArg' }])),
    alwaysAllowRules: {},
    alwaysDenyRules: {},
    alwaysAskRules: {},
    isBypassPermissionsModeAvailable: false,
  }
  return {
    abortController: new AbortController(),
    getAppState: () => ({ toolPermissionContext }),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

type SearchInput = Parameters<typeof GrepTool.call>[0]

async function grep(cwd: string, input: SearchInput): Promise<string> {
  const { data } = await runWithCwdOverride(cwd, () => GrepTool.call(input, context()))
  return String(GrepTool.mapToolResultToToolResultBlockParam(data, 'toolu_rerun').content)
}

test('the same Grep answers from the file as it is now', async () => {
  const search = { pattern: 'const \\w+ = 1', output_mode: 'content' as const }
  const file = join(main, 'src', 'a.ts')
  writeFileSync(file, 'const before = 1\n')
  expect(await grep(main, search)).toContain('const before = 1')

  writeFileSync(file, 'const after = 1\n')

  const again = await grep(main, search)
  expect(again).toContain('const after = 1')
  expect(again).not.toContain('const before = 1')
})

test('the same Glob lists a file made since', async () => {
  const list = async () => {
    const { data } = await runWithCwdOverride(main, () => GlobTool.call({ pattern: '**/*.md' }, context()))
    return data.filenames
  }
  writeFileSync(join(main, 'src', 'one.md'), 'one\n')
  expect(await list()).toHaveLength(1)

  writeFileSync(join(main, 'src', 'two.md'), 'two\n')

  expect(await list()).toHaveLength(2)
})

test('the same search from a worktree answers from the worktree', async () => {
  const search = { pattern: 'const side = ', output_mode: 'content' as const }
  writeFileSync(join(main, 'src', 'side.ts'), "const side = 'main'\n")
  writeFileSync(join(worktree, 'src', 'side.ts'), "const side = 'worktree'\n")

  expect(await grep(main, search)).toContain("const side = 'main'")
  const fromWorktree = await grep(worktree, search)

  expect(fromWorktree).toContain("const side = 'worktree'")
  expect(fromWorktree).not.toContain("const side = 'main'")
})
