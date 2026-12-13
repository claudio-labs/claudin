import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import { detectOutlineLangFromPath } from 'src/tools/shared/codeOutline/scanSymbols.js'
import { applyEdits } from 'src/tools/RefactorTool/plan.js'
import { cutEdits, extractBlocks, joinBlocks } from 'src/tools/RefactorTool/declarations/blocks.js'
import type { DeclarationPlan } from 'src/tools/RefactorTool/declarations/types.js'
import {
  checkMoveDeclarationsPermissions,
  runMoveDeclarations,
} from 'src/tools/RefactorTool/move/moveDeclarations.js'
import {
  extensionStyleOf,
  relativeSpecifier,
  typescriptDeclarationAdapter,
} from 'src/tools/RefactorTool/declarations/adapters/typescript.js'
import { DISK } from 'src/tools/RefactorTool/references/index.js'
import { DEFAULT_RESOLVERS } from 'src/tools/RefactorTool/references/registry.js'

beforeAll(() => {
  setOriginalFsImplementation()
})

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-ts-decl-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function write(rel: string, body: string): string {
  const abs = join(dir, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body)
  return abs
}

const read = (rel: string): string => readFileSync(join(dir, rel), 'utf8')

const lines = (...text: string[]): string => `${text.join('\n')}\n`

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

type Options = { reexport?: boolean; importers?: string[] }

/** The adapter's answer for moving `symbols`, from params built the way the engine builds them. */
function attempt(symbols: string[], from: string, to: string, options: Options = {}): DeclarationPlan | { error: string } {
  const sourcePath = join(dir, from)
  const destPath = join(dir, to)
  const text = read(from)
  const lang = detectOutlineLangFromPath(sourcePath)
  if (lang === null) throw new Error(`no language for ${from}`)
  const extracted = extractBlocks(text, lang, symbols, from)
  if ('error' in extracted) throw new Error(extracted.error)
  return typescriptDeclarationAdapter.plan({
    root: dir,
    lang,
    source: { absPath: sourcePath, text, afterCut: applyEdits(text, cutEdits(text, extracted.blocks)) },
    dest: { absPath: destPath, text: existsSync(destPath) ? read(to) : null },
    blocks: extracted.blocks,
    blockText: joinBlocks(extracted.blocks),
    topLevel: extracted.topLevel,
    moved: symbols,
    reexport: options.reexport ?? false,
    candidates: (options.importers ?? []).map(rel => ({
      absPath: join(dir, rel),
      source: read(rel),
      lang: detectOutlineLangFromPath(rel),
    })),
    fileExists: isFile,
    dirExists: DISK.dirExists,
    listDir: DISK.list,
    resolvers: DEFAULT_RESOLVERS,
    readConfig: path => (isFile(path) ? readFileSync(path, 'utf8') : null),
  })
}

function plan(symbols: string[], from: string, to: string, options: Options = {}): DeclarationPlan {
  const result = attempt(symbols, from, to, options)
  if ('error' in result) throw new Error(result.error)
  return result
}

function refusal(symbols: string[], from: string, to: string): string {
  const result = attempt(symbols, from, to)
  if (!('error' in result)) throw new Error('expected a refusal')
  return result.error
}

/** An importer's text once the plan's edits for it apply. */
function importer(result: DeclarationPlan, rel: string): string {
  return applyEdits(
    read(rel),
    result.importerEdits.filter(edit => edit.file === join(dir, rel)),
  )
}

const ALIAS_TSCONFIG = JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { 'src/*': ['./src/*'] } } })

// Fixture source, not a mock of this suite: split so the mockModuleTargets
// invariant, which reads `mock.module('…'` in test source, does not take it
// for one.
const MOCK_MODULE = 'mock.module'

describe('typescriptDeclarationAdapter: the destination', () => {
  test('a function lands in a new file with its relative, aliased and package imports; the source keeps what it still uses', () => {
    write('tsconfig.json', ALIAS_TSCONFIG)
    write('src/pad.ts', 'export function pad(s: string): string {\n  return s\n}\n')
    write('src/lib/log.ts', 'export const log = (m: string): string => m\n')
    write(
      'src/a.ts',
      lines(
        "import { pad } from './pad.js'",
        "import { log } from 'src/lib/log.js'",
        "import { readFileSync } from 'fs'",
        '',
        'export function keep(): string {',
        "  return log('keep')",
        '}',
        '',
        'export function parse(path: string): string {',
        "  return log(pad(readFileSync(path, 'utf8')))",
        '}',
      ),
    )
    write('src/use.ts', "import { parse } from './a.js'\n\nparse('x')\n")

    const result = plan(['parse'], 'src/a.ts', 'src/text/parse.ts', { importers: ['src/use.ts'] })

    expect(result.source).toBe(
      lines("import { log } from 'src/lib/log.js'", '', 'export function keep(): string {', "  return log('keep')", '}'),
    )
    expect(result.destination).toBe(
      lines(
        "import { pad } from '../pad.js'",
        "import { log } from 'src/lib/log.js'",
        "import { readFileSync } from 'fs'",
        '',
        'export function parse(path: string): string {',
        "  return log(pad(readFileSync(path, 'utf8')))",
        '}',
      ),
    )
    expect(importer(result, 'src/use.ts')).toBe("import { parse } from './text/parse.js'\n\nparse('x')\n")
    expect(result.warnings).toEqual([])
    expect(result.skipped).toEqual([])
  })

  test('type-only imports stay type-only, an inline `type` becomes `import type`, and an unused import stays', () => {
    write('src/types.ts', 'export type Opts = { n: number }\nexport type Unused = 1\n')
    // ./out.js resolves to nothing on disk: re-based as a path, not copied as it is.
    write(
      'src/a.ts',
      lines(
        "import type { Opts, Unused } from './types.js'",
        "import { type Out, helper } from './out.js'",
        '',
        'export function keep(o: Opts): number {',
        '  return helper(o.n)',
        '}',
        '',
        'export function run(o: Opts): Out {',
        '  return { v: o.n }',
        '}',
      ),
    )

    const result = plan(['run'], 'src/a.ts', 'src/run/run.ts')

    expect(result.source).toBe(
      lines(
        "import type { Opts, Unused } from './types.js'",
        "import { helper } from './out.js'",
        '',
        'export function keep(o: Opts): number {',
        '  return helper(o.n)',
        '}',
      ),
    )
    expect(result.destination).toBe(
      lines(
        "import type { Opts } from '../types.js'",
        "import type { Out } from '../out.js'",
        '',
        'export function run(o: Opts): Out {',
        '  return { v: o.n }',
        '}',
      ),
    )
  })

  test('a declaration that stays is imported from the source, and exported there when it was not', () => {
    write(
      'src/a.ts',
      lines(
        'const LIMIT = 3',
        '',
        'function clamp(n: number): number {',
        '  return Math.min(n, LIMIT)',
        '}',
        '',
        'export interface Box { n: number }',
        '',
        'export function parse(b: Box): number {',
        '  return clamp(b.n)',
        '}',
      ),
    )

    const result = plan(['parse'], 'src/a.ts', 'src/parse.ts')

    expect(result.source).toBe(
      lines(
        'const LIMIT = 3',
        '',
        'export function clamp(n: number): number {',
        '  return Math.min(n, LIMIT)',
        '}',
        '',
        'export interface Box { n: number }',
      ),
    )
    expect(result.destination).toBe(
      lines(
        "import { clamp, type Box } from './a.js'",
        '',
        'export function parse(b: Box): number {',
        '  return clamp(b.n)',
        '}',
      ),
    )
    expect(result.warnings).toEqual(['exported clamp from src/a.ts so the moved code can import it'])
  })

  test('an existing destination merges into its own import of the same module, and skips a name it already has', () => {
    write(
      'src/a.ts',
      lines(
        "import { pad, trim } from './pad.js'",
        '',
        'export function keep(): string {',
        "  return trim('k')",
        '}',
        '',
        'export function parse(): string {',
        "  return pad(trim('p'))",
        '}',
      ),
    )
    write('src/b.ts', lines("import { pad } from './pad.js'", '', 'export function other(): string {', "  return pad('o')", '}'))

    const result = plan(['parse'], 'src/a.ts', 'src/b.ts')

    expect(result.source).toBe(lines("import { trim } from './pad.js'", '', 'export function keep(): string {', "  return trim('k')", '}'))
    expect(result.destination).toBe(
      lines(
        "import { pad, trim } from './pad.js'",
        '',
        'export function other(): string {',
        "  return pad('o')",
        '}',
        '',
        'export function parse(): string {',
        "  return pad(trim('p'))",
        '}',
      ),
    )
  })

  test("an existing destination stops importing the moved name from the source, and takes the staying one in that statement", () => {
    write('src/a.ts', lines('export const LIMIT = 3', '', 'export function parse(): number {', '  return LIMIT', '}'))
    write('src/b.ts', lines("import { parse } from './a.js'", '', 'export function twice(): number {', '  return parse() * 2', '}'))

    const result = plan(['parse'], 'src/a.ts', 'src/b.ts')

    expect(result.source).toBe('export const LIMIT = 3\n')
    expect(result.destination).toBe(
      lines(
        "import { LIMIT } from './a.js'",
        '',
        'export function twice(): number {',
        '  return parse() * 2',
        '}',
        '',
        'export function parse(): number {',
        '  return LIMIT',
        '}',
      ),
    )
    expect(result.warnings).toEqual([])
  })

  test('an existing destination with no imports gets them under its header comment', () => {
    write('src/a.ts', lines("import { pad } from './pad.js'", '', 'export function parse(): string {', "  return pad('p')", '}'))
    write('src/b.ts', lines('// Text helpers.', '', 'export const other = 1'))

    const result = plan(['parse'], 'src/a.ts', 'src/b.ts')

    expect(result.source).toBe('')
    expect(result.destination).toBe(
      lines(
        '// Text helpers.',
        '',
        "import { pad } from './pad.js'",
        '',
        'export const other = 1',
        '',
        'export function parse(): string {',
        "  return pad('p')",
        '}',
      ),
    )
  })
})

describe('typescriptDeclarationAdapter: the source', () => {
  test('a moved name the source still calls is imported back, exported where it lands, and the cycle is reported', () => {
    write(
      'src/a.ts',
      lines(
        "import { log } from './log.js'",
        '',
        'function helper(): number {',
        '  return 1',
        '}',
        '',
        'function parse(): number {',
        '  return helper()',
        '}',
        '',
        'export function run(): void {',
        '  log(String(parse()))',
        '}',
      ),
    )

    const result = plan(['parse'], 'src/a.ts', 'src/b.ts')

    expect(result.source).toBe(
      lines(
        "import { log } from './log.js'",
        "import { parse } from './b.js'",
        '',
        'export function helper(): number {',
        '  return 1',
        '}',
        '',
        'export function run(): void {',
        '  log(String(parse()))',
        '}',
      ),
    )
    expect(result.destination).toBe(
      lines("import { helper } from './a.js'", '', 'export function parse(): number {', '  return helper()', '}'),
    )
    expect(result.warnings).toEqual([
      'exported helper from src/a.ts so the moved code can import it',
      'exported parse from src/b.ts so src/a.ts can import it',
      'src/a.ts and src/b.ts now import each other (a circular import); check neither reads the other at load time',
    ])
  })

  test('reexport splits a barrel: the source re-exports the moved names and no importer changes', () => {
    write(
      'src/a.ts',
      lines(
        "import { pad } from './pad.js'",
        '',
        'export type Parsed = string',
        '',
        'export function keep(): string {',
        '  return pad(parse())',
        '}',
        '',
        'export function parse(): string {',
        "  return pad('p')",
        '}',
      ),
    )
    write('src/use.ts', "import { parse, type Parsed } from './a.js'\n")

    const result = plan(['parse', 'Parsed'], 'src/a.ts', 'src/parse.ts', { reexport: true, importers: ['src/use.ts'] })

    expect(result.source).toBe(
      lines(
        "import { pad } from './pad.js'",
        "import { parse } from './parse.js'",
        "export { parse, type Parsed } from './parse.js'",
        '',
        'export function keep(): string {',
        '  return pad(parse())',
        '}',
      ),
    )
    expect(result.destination).toBe(
      lines(
        "import { pad } from './pad.js'",
        '',
        'export type Parsed = string',
        '',
        'export function parse(): string {',
        "  return pad('p')",
        '}',
      ),
    )
    expect(result.importerEdits).toEqual([])
  })

  test('imports only the moved code used go; a multi-line list keeps its shape', () => {
    write(
      'src/a.ts',
      lines(
        'import {',
        '  alpha,',
        '  beta,',
        '  gamma,',
        "} from './greek.js'",
        "import { only } from './only.js'",
        '',
        'export function keep(): number {',
        '  return alpha + gamma',
        '}',
        '',
        'export function parse(): number {',
        '  return beta + only',
        '}',
      ),
    )

    const result = plan(['parse'], 'src/a.ts', 'src/b.ts')

    expect(result.source).toBe(
      lines('import {', '  alpha,', '  gamma,', "} from './greek.js'", '', 'export function keep(): number {', '  return alpha + gamma', '}'),
    )
    expect(result.destination).toBe(
      lines(
        "import { beta } from './greek.js'",
        "import { only } from './only.js'",
        '',
        'export function parse(): number {',
        '  return beta + only',
        '}',
      ),
    )
  })

  test('a property read (`list.size`) is not a use of an import with that name', () => {
    write(
      'src/a.ts',
      lines(
        "import { size } from './size.js'",
        '',
        'export function keep(): number {',
        '  return size',
        '}',
        '',
        'export function count(list: Set<string>): number {',
        '  return list.size',
        '}',
      ),
    )

    const result = plan(['count'], 'src/a.ts', 'src/b.ts')

    expect(result.source).toBe(lines("import { size } from './size.js'", '', 'export function keep(): number {', '  return size', '}'))
    expect(result.destination).toBe(lines('export function count(list: Set<string>): number {', '  return list.size', '}'))
  })

  test("a name exported through the source's `export { … }` leaves the list and is exported where it lands", () => {
    write('src/a.ts', lines('function keep(): void {}', '', 'function parse(): void {}', '', 'export { keep, parse }'))

    const result = plan(['parse'], 'src/a.ts', 'src/b.ts')

    expect(result.source).toBe(lines('function keep(): void {}', '', 'export { keep }'))
    expect(result.destination).toBe('export function parse(): void {}\n')
    expect(result.warnings).toEqual([])
  })
})

describe('typescriptDeclarationAdapter: a new import names the other file the way the file names its modules', () => {
  const SOURCE = (...imports: string[]): string =>
    lines(
      ...imports,
      '',
      'export function helper(): string {',
      "  return log('h')",
      '}',
      '',
      'export function parse(): string {',
      '  return helper()',
      '}',
      '',
      'export function run(): string {',
      '  return parse()',
      '}',
    )
  const SOURCE_AFTER = (...imports: string[]): string =>
    lines(...imports, '', 'export function helper(): string {', "  return log('h')", '}', '', 'export function run(): string {', '  return parse()', '}')
  const PARSE = ['export function parse(): string {', '  return helper()', '}']

  beforeEach(() => {
    write('tsconfig.json', ALIAS_TSCONFIG)
    write('src/lib/log.ts', 'export const log = (m: string): string => m\n')
    write('src/lib/pad.ts', 'export const pad = (m: string): string => m\n')
  })

  test('a file that imports in-project modules only through the alias gets the alias, both ways and in the re-export', () => {
    write('src/a/a.ts', SOURCE("import { log } from 'src/lib/log.js'"))

    const result = plan(['parse'], 'src/a/a.ts', 'src/b/parse.ts')

    expect(result.source).toBe(SOURCE_AFTER("import { log } from 'src/lib/log.js'", "import { parse } from 'src/b/parse.js'"))
    expect(result.destination).toBe(lines("import { helper } from 'src/a/a.js'", '', ...PARSE))
    expect(plan(['parse'], 'src/a/a.ts', 'src/b/parse.ts', { reexport: true }).source).toBe(
      SOURCE_AFTER(
        "import { log } from 'src/lib/log.js'",
        "import { parse } from 'src/b/parse.js'",
        "export { parse } from 'src/b/parse.js'",
      ),
    )
  })

  test('a file with a relative import of an in-project module stays relative', () => {
    write('src/a/a.ts', SOURCE("import { log } from 'src/lib/log.js'", "import { pad } from '../lib/pad.js'"))

    const result = plan(['parse'], 'src/a/a.ts', 'src/b/parse.ts')

    expect(result.source).toBe(
      SOURCE_AFTER("import { log } from 'src/lib/log.js'", "import { pad } from '../lib/pad.js'", "import { parse } from '../b/parse.js'"),
    )
    expect(result.destination).toBe(lines("import { helper } from '../a/a.js'", '', ...PARSE))
  })

  test("an existing destination's own aliased imports set the spelling, extension style included", () => {
    write('src/a/a.ts', SOURCE("import { log } from 'src/lib/log.js'"))
    write('src/b/parse.ts', lines("import { log } from 'src/lib/log'", '', "export const other = log('o')"))

    const result = plan(['parse'], 'src/a/a.ts', 'src/b/parse.ts')

    expect(result.source).toBe(SOURCE_AFTER("import { log } from 'src/lib/log.js'", "import { parse } from 'src/b/parse.js'"))
    expect(result.destination).toBe(
      lines("import { log } from 'src/lib/log'", "import { helper } from 'src/a/a'", '', "export const other = log('o')", '', ...PARSE),
    )
  })
})

describe('typescriptDeclarationAdapter: importers', () => {
  test('a statement mixing moved and staying names is split, in its own quotes and semicolons', () => {
    write('src/a.ts', lines('export function keep(): void {}', '', 'export function parse(): void {}'))
    write('src/use.ts', lines('import { keep, parse as p } from "./a";', '', 'keep(); p();'))

    const result = plan(['parse'], 'src/a.ts', 'src/b.ts', { importers: ['src/use.ts'] })

    expect(importer(result, 'src/use.ts')).toBe(
      lines('import { keep } from "./a";', 'import { parse as p } from "./b";', '', 'keep(); p();'),
    )
  })

  test('a barrel: `export { … } from` is pointed or split, and `export *` gains the new file', () => {
    write('src/a.ts', lines('export function keep(): void {}', '', 'export function parse(): void {}'))
    write(
      'src/index.ts',
      lines(
        "export { parse } from './a.js'",
        "export { keep, parse as parseAgain } from './a.js'",
        "export * from './a.js'",
      ),
    )

    const result = plan(['parse'], 'src/a.ts', 'src/text/parse.ts', { importers: ['src/index.ts'] })

    expect(importer(result, 'src/index.ts')).toBe(
      lines(
        "export { parse } from './text/parse.js'",
        "export { keep } from './a.js'",
        "export { parse as parseAgain } from './text/parse.js'",
        "export * from './a.js'",
        "export * from './text/parse.js'",
      ),
    )
  })

  test('an aliased importer stays aliased', () => {
    write('tsconfig.json', ALIAS_TSCONFIG)
    write('src/a.ts', lines('export function keep(): void {}', '', 'export function parse(): void {}'))
    write('src/deep/use.ts', lines("import { keep, parse } from 'src/a.js'", '', 'keep()', 'parse()'))

    const result = plan(['parse'], 'src/a.ts', 'src/text/parse.ts', { importers: ['src/deep/use.ts'] })

    expect(importer(result, 'src/deep/use.ts')).toBe(
      lines("import { keep } from 'src/a.js'", "import { parse } from 'src/text/parse.js'", '', 'keep()', 'parse()'),
    )
  })

  test('a namespace import read through, a mock and a dynamic import of the source are listed, not rewritten', () => {
    write('src/a.ts', lines('export function keep(): void {}', '', 'export function parse(): void {}'))
    write('src/ns.ts', lines("import * as A from './a.js'", '', 'A.parse()', 'A.keep()'))
    write('src/onlyKeep.ts', lines("import * as K from './a.js'", '', 'K.keep() // parse'))
    write(
      'src/a.test.ts',
      lines(
        "import { mock } from 'bun:test'",
        '',
        `${MOCK_MODULE}('./a.js', () => ({ parse: () => 1 }))`,
        "const late = await import('./a.js')",
        'late.parse()',
      ),
    )

    const result = plan(['parse'], 'src/a.ts', 'src/b.ts', { importers: ['src/ns.ts', 'src/onlyKeep.ts', 'src/a.test.ts'] })

    expect(result.importerEdits).toEqual([])
    expect(result.skipped.map(s => ({ file: s.file.slice(dir.length + 1), text: s.text, reason: s.reason }))).toEqual([
      {
        file: 'src/ns.ts',
        text: "import * as A from './a.js'",
        reason: 'a namespace import of the source reads parse; point it at src/b.ts by hand',
      },
      {
        file: 'src/a.test.ts',
        text: `${MOCK_MODULE}('./a.js', () => ({ parse: () => 1 }))`,
        reason: 'mocks the source module; the moved names now live in src/b.ts',
      },
      {
        file: 'src/a.test.ts',
        text: "const late = await import('./a.js')",
        reason: 'a dynamic import of the source; the moved names now live in src/b.ts',
      },
    ])
  })
})

// permissionSetup.ts in the #216 split: the block took the `eslint-disable`
// above its declaration and left the `eslint-enable` after it, so the barrel
// kept a stray enable and the sibling had the rule off to its end; and the
// barrel got 170-column `export { … } from` lines among lists broken one name
// per line.
describe('typescriptDeclarationAdapter: lint directives and long lists', () => {
  test('an eslint-disable closed right after the declaration moves with its enable', () => {
    write(
      'src/a.ts',
      lines(
        '/* eslint-disable no-console */',
        'export function shout(s: string) { console.log(s) }',
        '/* eslint-enable no-console */',
        '',
        'export const keep = 1',
      ),
    )
    const result = plan(['shout'], 'src/a.ts', 'src/shout.ts')
    expect(result.source).toBe(lines('export const keep = 1'))
    expect(result.destination).toBe(
      lines('/* eslint-disable no-console */', 'export function shout(s: string) { console.log(s) }', '/* eslint-enable no-console */'),
    )
  })

  test('a disable that also covers code that stays stays, and the moved declaration takes a closed copy', () => {
    write(
      'src/a.ts',
      lines(
        '/* eslint-disable no-console */',
        'export function shout(s: string) { console.log(s) }',
        'export function whisper(s: string) { console.log(s.toLowerCase()) }',
        '/* eslint-enable no-console */',
      ),
    )
    const result = plan(['shout'], 'src/a.ts', 'src/shout.ts')
    expect(result.source).toBe(
      lines('/* eslint-disable no-console */', 'export function whisper(s: string) { console.log(s.toLowerCase()) }', '/* eslint-enable no-console */'),
    )
    expect(result.destination).toBe(
      lines('/* eslint-disable no-console */', 'export function shout(s: string) { console.log(s) }', '/* eslint-enable no-console */'),
    )
  })

  // The #216 source's pair wrapped the const that moved and imports the split
  // left unused: the barrel kept the pair around nothing.
  test('a pair left around nothing goes; one the file had stays', () => {
    write('src/dep.ts', lines('export const dep = 1'))
    write(
      'src/a.ts',
      lines(
        '/* eslint-disable no-console */',
        'export function shout(s: string) { console.log(s, dep) }',
        '',
        "import { dep } from './dep.js'",
        '/* eslint-enable no-console */',
        '',
        '/* eslint-disable no-empty */',
        '/* eslint-enable no-empty */',
        'export const keep = 1',
      ),
    )
    const result = plan(['shout'], 'src/a.ts', 'src/shout.ts')
    expect(result.source).toBe(lines('/* eslint-disable no-empty */', '/* eslint-enable no-empty */', 'export const keep = 1'))
  })

  test('a new list past the print width breaks as the file breaks its lists; one name stays on its line', () => {
    write('src/ab.ts', lines('export const alpha = 1', 'export const beta = 2'))
    write(
      'src/big.ts',
      lines(
        'import {',
        '    alpha,',
        '    beta',
        "} from './ab.js'",
        '',
        'export function firstLongFunctionName() { return alpha }',
        'export function secondLongFunctionName() { return beta }',
        'export function thirdLongFunctionName() { return 3 }',
        'export function fourthLongFunctionNameThatStaysAloneInItsList() { return 4 }',
      ),
    )
    const three = plan(
      ['firstLongFunctionName', 'secondLongFunctionName', 'thirdLongFunctionName'],
      'src/big.ts',
      'src/big/functionsWithALongModuleName.ts',
      { reexport: true },
    )
    expect(three.source).toContain(
      lines('export {', '    firstLongFunctionName,', '    secondLongFunctionName,', '    thirdLongFunctionName', "} from './big/functionsWithALongModuleName.js'"),
    )
    const one = plan(['fourthLongFunctionNameThatStaysAloneInItsList'], 'src/big.ts', 'src/big/functionsWithALongModuleName.ts', {
      reexport: true,
    })
    expect(one.source).toContain("export { fourthLongFunctionNameThatStaysAloneInItsList } from './big/functionsWithALongModuleName.js'\n")
  })
})

describe('typescriptDeclarationAdapter: refusals', () => {
  test('a CommonJS source', () => {
    write('src/a.js', lines('function keep() {}', '', 'function parse() {}', '', 'module.exports = { keep, parse }'))
    expect(refusal(['parse'], 'src/a.js', 'src/b.js')).toBe(
      'Refactor: src/a.js exports through CommonJS (module.exports or export =); Refactor moves ES module declarations only. Convert it to `export` first, or move the code with Patch.',
    )
  })

  test('a moved name that is the default export elsewhere in the source', () => {
    write('src/a.ts', lines('function parse(): void {}', '', 'export default parse'))
    expect(refusal(['parse'], 'src/a.ts', 'src/b.ts')).toBe(
      'Refactor: parse is the default export of src/a.ts; move the whole file, or make it a named export first.',
    )
  })

  test('a moved name exported under another name', () => {
    write('src/a.ts', lines('function parse(): void {}', '', 'export { parse as read }'))
    expect(refusal(['parse'], 'src/a.ts', 'src/b.ts')).toBe(
      'Refactor: src/a.ts exports parse as read (`export { parse as read }`); rename the export to parse first, or move the whole file.',
    )
  })
})

describe('relativeSpecifier', () => {
  test('mirrors the extension style', () => {
    expect(relativeSpecifier('/r/src/a.ts', '/r/src/text/parse.ts', 'js')).toBe('./text/parse.js')
    expect(relativeSpecifier('/r/src/text/parse.tsx', '/r/src/a.tsx', 'js')).toBe('../a.js')
    expect(relativeSpecifier('/r/src/a.ts', '/r/src/b.ts', 'none')).toBe('./b')
    expect(relativeSpecifier('/r/src/a.ts', '/r/src/b.ts', 'ts')).toBe('./b.ts')
    expect(relativeSpecifier('/r/src/a.mts', '/r/src/b.mts', 'js')).toBe('./b.mjs')
    expect(relativeSpecifier('/r/src/a.mts', '/r/src/b.mts', 'none')).toBe('./b.mjs')
  })

  test('reads the style off relative specifiers first, then aliased ones', () => {
    expect(extensionStyleOf(['./a.js', './b', '../c.js', 'react'])).toBe('js')
    expect(extensionStyleOf(['./a', './b', 'src/c.js'])).toBe('none')
    expect(extensionStyleOf(['./a.ts', './b.tsx'])).toBe('ts')
    expect(extensionStyleOf(['react', 'src/x.js'])).toBe('js')
    expect(extensionStyleOf(['react', 'zod/v4'])).toBeNull()
  })
})

describe('typescriptDeclarationAdapter through runMoveDeclarations', () => {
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

  test('writes the three sides in one batch', async () => {
    write('src/pad.ts', 'export const pad = (s: string): string => s\n')
    write(
      'src/a.ts',
      lines(
        "import { pad } from './pad.js'",
        '',
        'export function keep(): string {',
        "  return 'k'",
        '}',
        '',
        'export function parse(): string {',
        "  return pad('p')",
        '}',
      ),
    )
    write('src/use.ts', lines("import { keep, parse } from './a.js'", '', 'keep()', 'parse()'))
    const request = { symbols: ['parse'], from: 'src/a.ts', to: 'src/text/parse.ts', reexport: false }
    const context = makeContext()

    const { output } = await runWithCwdOverride(dir, async () => {
      const decision = await checkMoveDeclarationsPermissions(request, context, [typescriptDeclarationAdapter])
      if (decision.behavior !== 'allow') throw new Error(`not allowed: ${decision.behavior}`)
      return runMoveDeclarations(request, context, randomUUID(), [typescriptDeclarationAdapter])
    })

    expect(read('src/a.ts')).toBe(lines('export function keep(): string {', "  return 'k'", '}'))
    expect(read('src/text/parse.ts')).toBe(
      lines("import { pad } from '../pad.js'", '', 'export function parse(): string {', "  return pad('p')", '}'),
    )
    expect(read('src/use.ts')).toBe(
      lines("import { keep } from './a.js'", "import { parse } from './text/parse.js'", '', 'keep()', 'parse()'),
    )
    if (output.type !== 'declarations') throw new Error(output.type)
    expect(output.text).toBe(
      [
        'Moved parse: src/a.ts → src/text/parse.ts (new file), 3 line(s).',
        'Rewrote 1 import(s) in 1 other file(s):',
        '  src/use.ts  1',
      ].join('\n'),
    )
  })
})
