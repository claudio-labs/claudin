import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import {
  checkMoveDeclarationsPermissions,
  type MoveDeclarationsRequest,
  runMoveDeclarations,
} from 'src/tools/RefactorTool/move/moveDeclarations.js'
import type { DeclarationAdapter } from 'src/tools/RefactorTool/declarations/types.js'
import { moduleExports } from 'src/tools/RefactorTool/declarations/adapters/typescript.js'

beforeAll(() => {
  setOriginalFsImplementation()
})

let dir: string

function makeContext(): ToolUseContext {
  const toolPermissionContext = { ...getEmptyToolPermissionContext(), mode: 'bypassPermissions' as const }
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

const read = (rel: string): string => readFileSync(join(dir, rel), 'utf8')

/** Points `from './a.js'` at the destination in every importer, and adds one import line to it. */
const fakeAdapter: DeclarationAdapter = {
  id: 'fake',
  appliesTo: lang => lang === 'typescript',
  plan: params => ({
    source: params.source.afterCut,
    destination: `// moved here\n${params.blockText}`,
    importerEdits: params.candidates.flatMap(file => {
      const at = file.source.indexOf("'./a.js'")
      return at < 0 ? [] : [{ file: file.absPath, offset: at, before: "'./a.js'", after: "'./b.js'", kind: 'import' as const }]
    }),
    skipped: [],
    warnings: params.reexport ? ['re-exported'] : [],
  }),
}

async function move(request: MoveDeclarationsRequest, adapters: DeclarationAdapter[] = [fakeAdapter]) {
  const context = makeContext()
  return runWithCwdOverride(dir, async () => {
    const decision = await checkMoveDeclarationsPermissions(request, context, adapters)
    if (decision.behavior !== 'allow') throw new Error(`not allowed: ${decision.behavior}`)
    return runMoveDeclarations(request, context, randomUUID(), adapters)
  })
}

const SOURCE = 'export function keep() {}\n\nexport function parse() {\n  return 1\n}\n'

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-decl-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('runMoveDeclarations', () => {
  test('cuts the block, writes the new file and points the importers at it', async () => {
    write('src/a.ts', SOURCE)
    write('src/use.ts', "import { parse } from './a.js'\nparse()\n")
    const { output } = await move({ symbols: ['parse'], from: 'src/a.ts', to: 'src/b.ts', reexport: false })

    expect(read('src/a.ts')).toBe('export function keep() {}\n')
    expect(read('src/b.ts')).toBe('// moved here\nexport function parse() {\n  return 1\n}\n')
    expect(read('src/use.ts')).toBe("import { parse } from './b.js'\nparse()\n")
    if (output.type !== 'declarations') throw new Error(output.type)
    expect(output.text).toBe(
      ['Moved parse: src/a.ts → src/b.ts (new file), 3 line(s).', 'Rewrote 1 import(s) in 1 other file(s):', '  src/use.ts  1'].join(
        '\n',
      ),
    )
    expect(output.files.map(file => file.type)).toEqual(['update', 'add', 'update'])
  })

  test('without `from`, the one file declaring the name is the source', async () => {
    write('src/a.ts', SOURCE)
    write('src/other.ts', 'parse()\n')
    await move({ symbols: ['parse'], to: 'src/b.ts', reexport: false })
    expect(read('src/a.ts')).toBe('export function keep() {}\n')
  })

  test('two files declaring the name: the call names both', async () => {
    // c before a: the search returns files in directory order, which the
    // message must not follow.
    write('src/c.ts', SOURCE)
    write('src/a.ts', SOURCE)
    await expect(move({ symbols: ['parse'], to: 'src/b.ts', reexport: false })).rejects.toThrow(
      '2 files declare parse at top level: src/a.ts, src/c.ts. Pass the one to move from as `from`.',
    )
  })

  test('a preview writes nothing and lists the importer sites', async () => {
    write('src/a.ts', SOURCE)
    write('src/use.ts', "import { parse } from './a.js'\n")
    const { output } = await move({ symbols: ['parse'], from: 'src/a.ts', to: 'src/b.ts', reexport: false, mode: 'preview' })
    expect(read('src/a.ts')).toBe(SOURCE)
    expect(existsSync(join(dir, 'src/b.ts'))).toBe(false)
    if (output.type !== 'declarationsPreview') throw new Error(output.type)
    expect(output.text.split('\n').slice(0, 3)).toEqual([
      `Refactor move preview: parse: src/a.ts → src/b.ts (new file), 3 line(s). 1 import(s) to rewrite in 1 other file(s). sitesToken: ${output.sitesToken}`,
      'src/use.ts',
      "  s01  L1  import      './a.js' → './b.js'",
    ])
  })

  test('an existing destination keeps its text and gets the blocks', async () => {
    write('src/a.ts', SOURCE)
    write('src/b.ts', 'export const other = 1\n')
    await move({ symbols: ['parse'], from: 'src/a.ts', to: 'src/b.ts', reexport: false }, [])
    expect(read('src/b.ts')).toBe('export const other = 1\n\nexport function parse() {\n  return 1\n}\n')
  })

  test('a destination that already declares the name is refused', async () => {
    write('src/a.ts', SOURCE)
    write('src/b.ts', 'export function parse() {}\n')
    await expect(move({ symbols: ['parse'], from: 'src/a.ts', to: 'src/b.ts', reexport: false })).rejects.toThrow(
      'src/b.ts already declares parse.',
    )
  })

  test('a directory as `to` is refused: a declaration lands in a file', async () => {
    write('src/a.ts', SOURCE)
    mkdirSync(join(dir, 'lib'))
    await expect(move({ symbols: ['parse'], from: 'src/a.ts', to: 'lib', reexport: false })).rejects.toThrow(
      'a declaration lands in a file; `to` (lib) is a directory',
    )
  })

  test('a language with no import adapter moves the code and lists who uses it', async () => {
    write('lib/a.rb', 'def keep\nend\n\ndef parse\n  1\nend\n')
    write('lib/use.rb', "require_relative 'a'\nparse\n")
    const { output } = await move({ symbols: ['parse'], from: 'lib/a.rb', to: 'lib/b.rb', reexport: false })
    expect(read('lib/a.rb')).toBe('def keep\nend\n')
    expect(read('lib/b.rb')).toBe('def parse\n  1\nend\n')
    if (output.type !== 'declarations') throw new Error(output.type)
    expect(output.notRewritten).toEqual([
      { at: 'lib/use.rb', reason: 'no import adapter for ruby; check it still reaches the moved code', text: 'parse' },
    ])
  })

  test('reexport is refused where no adapter rewrites the imports', async () => {
    write('lib/a.rb', 'def keep\nend\n\ndef parse\n  1\nend\n')
    await expect(move({ symbols: ['parse'], from: 'lib/a.rb', to: 'lib/b.rb', reexport: true })).rejects.toThrow(
      '`reexport` needs a language whose imports Refactor rewrites; ruby is not one.',
    )
  })

  // The fake adapter cuts the blocks and writes no re-export, so the source
  // would stop exporting what `reexport` promised to keep.
  test('a TS batch that would drop a name the source exported is refused, nothing written', async () => {
    write('src/a.ts', SOURCE)
    await expect(
      move(
        {
          entries: [
            { symbols: ['parse'], from: 'src/a.ts', to: 'src/b.ts' },
            { symbols: ['keep'], from: 'src/a.ts', to: 'src/c.ts' },
          ],
          reexport: true,
        },
        // The check reads the export list through the adapter's own reader.
        [{ ...fakeAdapter, exportsOf: moduleExports }],
      ),
    ).rejects.toThrow("after these moves src/a.ts would no longer export keep, parse")
    expect(read('src/a.ts')).toBe(SOURCE)
    expect(existsSync(join(dir, 'src/b.ts'))).toBe(false)
  })

  test("the adapter's warnings reach the result", async () => {
    write('src/a.ts', SOURCE)
    const { output } = await move({ symbols: ['parse'], from: 'src/a.ts', to: 'src/b.ts', reexport: true })
    if (output.type !== 'declarations') throw new Error(output.type)
    expect(output.text).toContain('Warnings:\n  re-exported')
  })
})

describe('the permission pass plans once', () => {
  async function checkThenCall(between: () => void): Promise<number> {
    let plans = 0
    const counting: DeclarationAdapter = { ...fakeAdapter, plan: params => (plans++, fakeAdapter.plan(params)) }
    const context = makeContext()
    const request: MoveDeclarationsRequest = { symbols: ['parse'], from: 'src/a.ts', to: 'src/b.ts', reexport: false }
    await runWithCwdOverride(dir, async () => {
      await checkMoveDeclarationsPermissions(request, context, [counting])
      between()
      await runMoveDeclarations(request, context, randomUUID(), [counting])
    })
    return plans
  }

  test('call() takes the plan while the tree holds, and plans again on an importer edited since', async () => {
    write('src/a.ts', SOURCE)
    write('src/use.ts', "import { parse } from './a.js'\n")
    expect(await checkThenCall(() => {})).toBe(1)
    expect(read('src/use.ts')).toBe("import { parse } from './b.js'\n")

    rmSync(join(dir, 'src/b.ts'))
    write('src/a.ts', SOURCE)
    write('src/use.ts', "import { parse } from './a.js'\n")
    expect(await checkThenCall(() => writeFileSync(join(dir, 'src/use.ts'), "// edited\nimport { parse } from './a.js'\n"))).toBe(2)
    expect(read('src/use.ts')).toBe("// edited\nimport { parse } from './b.js'\n")
  })
})
