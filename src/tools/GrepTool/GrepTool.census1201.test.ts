// B3 of the 2026-11-29..12-01 census: "which files lack X" had no Grep mode —
// ~10 sub-agent hunts, one of them ~19 calls through Grep, where `grep -L`
// answers in one. The mode is ripgrep's own `files_without_match` (`-L`).
// An empty answer means "every file has it", so unlike files_with_matches it
// must not be retried into the files .gitignore/.ignore hides.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
// GlobTool re-exports GrepTool's renderer; loading it first keeps the import
// cycle in the order the tool registry loads them.
import 'src/tools/GlobTool/GlobTool.js'
import { GrepTool } from 'src/tools/GrepTool/GrepTool.js'

let mixed = ''
let allMatch = ''
const globals = globalThis as unknown as { MACRO?: { VERSION: string } }
const priorMacro = globals.MACRO

function writeTree(root: string, files: ReadonlyArray<readonly [string, string]>): void {
  for (const [file, body] of files) {
    mkdirSync(join(root, file, '..'), { recursive: true })
    writeFileSync(join(root, file), body)
  }
}

beforeAll(() => {
  globals.MACRO = { ...priorMacro, VERSION: priorMacro?.VERSION ?? 'test' }
  mixed = mkdtempSync(join(tmpdir(), 'census1201-grep-mixed-'))
  writeTree(mixed, [
    ['rules/testing.md', '---\npaths: src/**\n---\n# Testing\n'],
    ['rules/cache.md', '# Cache, no frontmatter\n'],
    ['rules/git.md', '# Git, no frontmatter either\n'],
  ])
  // Every file the search sees has the pattern — `.ignore` included, since
  // Grep searches hidden files. Only the ignored one lacks it.
  allMatch = mkdtempSync(join(tmpdir(), 'census1201-grep-all-'))
  writeTree(allMatch, [
    ['.ignore', '# export-free build output\ngen/\n'],
    ['a.ts', 'export const a = 1\n'],
    ['b.ts', 'export const b = 2\n'],
    ['gen/c.ts', 'const generated = 3\n'],
  ])
})

afterAll(() => {
  if (priorMacro === undefined) delete globals.MACRO
  else globals.MACRO = priorMacro
  rmSync(mixed, { recursive: true, force: true })
  rmSync(allMatch, { recursive: true, force: true })
})

const emptyPermissionContext = {
  mode: 'default' as const,
  additionalWorkingDirectories: new Map(),
  alwaysAllowRules: {},
  alwaysDenyRules: {},
  alwaysAskRules: {},
  isBypassPermissionsModeAvailable: false,
}

function context(): ToolUseContext {
  return {
    abortController: new AbortController(),
    getAppState: () => ({ toolPermissionContext: emptyPermissionContext }),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

type GrepData = { mode?: string; filenames: string[]; numFiles: number; ignoredOnly?: boolean }

async function grep(root: string, input: Record<string, unknown>): Promise<GrepData> {
  const { data } = await runWithCwdOverride(root, () => GrepTool.call(input as never, context()))
  return data as GrepData
}

describe('B3 the files that lack a pattern', () => {
  test("census 12-01 B3: Grep's schema accepts output_mode `files_without_match`", () => {
    expect(GrepTool.inputSchema.safeParse({ pattern: '^---', output_mode: 'files_without_match' }).success).toBe(true)
  })

  test('census 12-01 B3: `files_without_match` returns the files lacking the pattern', async () => {
    const data = await grep(mixed, { pattern: '^---', output_mode: 'files_without_match' })
    expect(data.mode).toBe('files_without_match')
    expect([...data.filenames].sort()).toEqual(['rules/cache.md', 'rules/git.md'])
    expect(data.numFiles).toBe(2)
  })

  test('census 12-01 B3: an empty `files_without_match` is not retried into ignored files', async () => {
    const data = await grep(allMatch, { pattern: 'export', output_mode: 'files_without_match' })
    expect(data.mode).toBe('files_without_match')
    expect(data.filenames).toEqual([])
    expect(data.ignoredOnly).toBeUndefined()
  })

  test('B3 control: files_with_matches lists the files that have it', async () => {
    const data = await grep(mixed, { pattern: '^---', output_mode: 'files_with_matches' })
    expect(data.mode).toBe('files_with_matches')
    expect(data.filenames).toEqual(['rules/testing.md'])
  })

  test('B3 control: an empty files_with_matches is still retried into ignored files', async () => {
    const data = await grep(allMatch, { pattern: 'generated', output_mode: 'files_with_matches' })
    expect(data.filenames).toEqual(['gen/c.ts'])
    expect(data.ignoredOnly).toBe(true)
  })
})
