import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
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
import {
  checkMoveDeclarationsPermissions,
  type MoveDeclarationsRequest,
  runMoveDeclarations,
} from 'src/tools/RefactorTool/move/moveDeclarations.js'
import { kotlinDeclarationAdapter } from 'src/tools/RefactorTool/declarations/adapters/kotlin.js'
import { DISK } from 'src/tools/RefactorTool/references/index.js'
import { DEFAULT_RESOLVERS } from 'src/tools/RefactorTool/references/registry.js'

beforeAll(() => {
  setOriginalFsImplementation()
})

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-decl-kt-'))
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
const lines = (...text: string[]): string => text.join('\n')

function planOf(from: string, to: string, symbols: string[], options: { reexport?: boolean; candidates?: string[] } = {}) {
  const text = read(from)
  const extracted = extractBlocks(text, 'kotlin', symbols, from)
  if ('error' in extracted) throw new Error(extracted.error)
  const destPath = join(dir, to)
  return kotlinDeclarationAdapter.plan({
    root: dir,
    lang: 'kotlin',
    source: { absPath: join(dir, from), text, afterCut: applyEdits(text, cutEdits(text, extracted.blocks)) },
    dest: { absPath: destPath, text: existsSync(destPath) ? read(to) : null },
    blocks: extracted.blocks,
    blockText: joinBlocks(extracted.blocks),
    topLevel: extracted.topLevel,
    moved: symbols,
    reexport: options.reexport ?? false,
    candidates: (options.candidates ?? []).map(rel => ({ absPath: join(dir, rel), source: read(rel), lang: detectOutlineLangFromPath(rel) })),
    fileExists: path => existsSync(path),
    dirExists: DISK.dirExists,
    listDir: DISK.list,
    resolvers: DEFAULT_RESOLVERS,
    readConfig: path => (existsSync(path) ? readFileSync(path, 'utf8') : null),
  })
}

function plan(from: string, to: string, symbols: string[], options: { reexport?: boolean; candidates?: string[] } = {}) {
  const result = planOf(from, to, symbols, options)
  if ('error' in result) throw new Error(result.error)
  return {
    ...result,
    importer: (rel: string): string => applyEdits(read(rel), result.importerEdits.filter(edit => edit.file === join(dir, rel))),
    skippedIn: (rel: string) => result.skipped.filter(s => s.file === join(dir, rel)).map(s => [s.text, s.reason]),
  }
}

const KT = 'src/main/kotlin/com/acme'
const SOURCE = lines(
  'package com.acme.text',
  '',
  'import com.acme.io.Reader',
  'import kotlin.math.max as mx',
  '',
  '/** Parses [s]. */',
  'fun parse(s: String): Int = mx(s.length, LIMIT) + Reader.size() + helper()',
  '',
  'private const val LIMIT = 3',
  '',
  'class Opts(val width: Int = LIMIT)',
  '',
  'fun keep(): Int = parse("x")',
  '',
)

function writeTree(): void {
  write(`${KT}/text/Text.kt`, SOURCE)
  write(`${KT}/text/Helper.kt`, 'package com.acme.text\n\nfun helper() = 1\n\nprivate fun hidden() = 2\n')
  write(
    `${KT}/app/App.kt`,
    'package com.acme.app\n\nimport com.acme.text.Opts\nimport com.acme.text.keep\nimport com.acme.text.parse as p\n\nfun main() = p(Opts().toString()) + keep()\n',
  )
  write(`${KT}/text/Use.kt`, 'package com.acme.text\n\nfun use() = parse("y")\n')
  write(
    'src/main/java/com/acme/app/Caller.java',
    'package com.acme.app;\n\nimport com.acme.text.Opts;\nimport com.acme.text.TextKt;\n\nclass Caller {\n  int run() { return TextKt.parse("z") + new Opts(1).getWidth(); }\n}\n',
  )
  write('src/main/resources/beans.xml', '<bean class="com.acme.text.Opts"/>\n')
}

const IMPORTERS = [`${KT}/app/App.kt`, `${KT}/text/Use.kt`, 'src/main/java/com/acme/app/Caller.java', 'src/main/resources/beans.xml']

describe('kotlin declaration moves', () => {
  test('to another package: imports follow the code, old-package names get imported, importers re-pointed', () => {
    writeTree()
    const result = plan(`${KT}/text/Text.kt`, `${KT}/parse/Parse.kt`, ['parse', 'Opts'], { candidates: IMPORTERS })

    expect(result.destination).toBe(
      lines(
        'package com.acme.parse',
        '',
        'import com.acme.io.Reader',
        'import com.acme.text.LIMIT',
        'import com.acme.text.helper',
        'import kotlin.math.max as mx',
        '',
        '/** Parses [s]. */',
        'fun parse(s: String): Int = mx(s.length, LIMIT) + Reader.size() + helper()',
        '',
        'class Opts(val width: Int = LIMIT)',
        '',
      ),
    )
    expect(result.source).toBe(
      lines('package com.acme.text', '', 'import com.acme.parse.parse', '', 'internal const val LIMIT = 3', '', 'fun keep(): Int = parse("x")', ''),
    )
    expect(result.importer(`${KT}/app/App.kt`)).toBe(
      'package com.acme.app\n\nimport com.acme.parse.Opts\nimport com.acme.text.keep\nimport com.acme.parse.parse as p\n\nfun main() = p(Opts().toString()) + keep()\n',
    )
    expect(result.importer(`${KT}/text/Use.kt`)).toBe('package com.acme.text\n\nimport com.acme.parse.parse\n\nfun use() = parse("y")\n')
    expect(result.importer('src/main/java/com/acme/app/Caller.java')).toContain('import com.acme.parse.Opts;\nimport com.acme.text.TextKt;')
    expect(result.importer('src/main/resources/beans.xml')).toBe('<bean class="com.acme.parse.Opts"/>\n')
    expect(result.skippedIn('src/main/java/com/acme/app/Caller.java')).toEqual([
      ['TextKt.parse', `Java calls parse through the file class TextKt; after the move it is ParseKt.parse (${KT}/parse/Parse.kt)`],
    ])
    expect(result.warnings).toEqual([`LIMIT was private to ${KT}/text/Text.kt; it is internal now, so the moved code still reaches it.`])
  })

  test('within the package: only the imports move; Java still loses the file class', () => {
    writeTree()
    const result = plan(`${KT}/text/Text.kt`, `${KT}/text/Parsing.kt`, ['parse'], { candidates: IMPORTERS })
    expect(result.destination).toBe(
      lines(
        'package com.acme.text',
        '',
        'import com.acme.io.Reader',
        'import kotlin.math.max as mx',
        '',
        '/** Parses [s]. */',
        'fun parse(s: String): Int = mx(s.length, LIMIT) + Reader.size() + helper()',
        '',
      ),
    )
    expect(result.source).toBe(
      lines('package com.acme.text', '', 'internal const val LIMIT = 3', '', 'class Opts(val width: Int = LIMIT)', '', 'fun keep(): Int = parse("x")', ''),
    )
    expect(result.importerEdits).toEqual([])
    expect(result.skippedIn('src/main/java/com/acme/app/Caller.java').map(([text]) => text)).toEqual(['TextKt.parse'])
  })

  test('a moved private declaration the source still uses becomes internal', () => {
    write(`${KT}/text/Text.kt`, 'package com.acme.text\n\nprivate fun util() = 1\n\nfun keep() = util()\n')
    const result = plan(`${KT}/text/Text.kt`, `${KT}/text/Util.kt`, ['util'])
    expect(result.destination).toBe('package com.acme.text\n\ninternal fun util() = 1\n')
    expect(result.source).toBe('package com.acme.text\n\nfun keep() = util()\n')
    expect(result.warnings).toEqual([`util was private to ${KT}/text/Text.kt, which still uses it; it is internal now.`])
  })

  test('an existing destination: its import of the moved name goes, the missing ones join its import block', () => {
    writeTree()
    write(`${KT}/parse/Parse.kt`, 'package com.acme.parse\n\nimport com.acme.io.Reader\nimport com.acme.text.parse\n\nfun other() = parse("o") + Reader.size()\n')
    const result = plan(`${KT}/text/Text.kt`, `${KT}/parse/Parse.kt`, ['parse'])
    expect(result.destination).toBe(
      lines(
        'package com.acme.parse',
        '',
        'import com.acme.io.Reader',
        'import com.acme.text.LIMIT',
        'import com.acme.text.helper',
        'import kotlin.math.max as mx',
        '',
        'fun other() = parse("o") + Reader.size()',
        '',
        '/** Parses [s]. */',
        'fun parse(s: String): Int = mx(s.length, LIMIT) + Reader.size() + helper()',
        '',
      ),
    )
  })

  test('a new file in a directory off the source root takes the package of the files already there', () => {
    write('lib/text.kt', 'package com.acme.text\n\nfun parse() = 1\n\nfun keep() = 2\n')
    write('other/Existing.kt', 'package com.acme.other\n\nfun x() = 1\n')
    const result = plan('lib/text.kt', 'other/parse.kt', ['parse'])
    expect(result.destination).toBe('package com.acme.other\n\nfun parse() = 1\n')
  })

  test('refused: a re-export, and a destination whose package cannot be told', () => {
    write('lib/text.kt', 'package com.acme.text\n\nfun parse() = 1\n')
    expect(planOf('lib/text.kt', 'lib/other.kt', ['parse'], { reexport: true })).toEqual({
      error: 'Refactor: Kotlin has no re-export: code imports a declaration from where it is. Move without `reexport`, and the files that import it are rewritten.',
    })
    expect(planOf('lib/text.kt', 'elsewhere/other.kt', ['parse'])).toEqual({
      error: "Refactor: cannot tell which package elsewhere/other.kt belongs to: elsewhere is not under lib/text.kt's source root and holds no Kotlin or Java file. Create it with its package clause first.",
    })
  })
})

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

async function move(request: MoveDeclarationsRequest) {
  const context = makeContext()
  return runWithCwdOverride(dir, async () => {
    const decision = await checkMoveDeclarationsPermissions(request, context, [kotlinDeclarationAdapter])
    if (decision.behavior !== 'allow') throw new Error(`not allowed: ${decision.behavior}`)
    return runMoveDeclarations(request, context, randomUUID(), [kotlinDeclarationAdapter])
  })
}

test('kotlin, end to end through the engine', async () => {
  writeTree()
  const { output } = await move({ symbols: ['Opts'], from: `${KT}/text/Text.kt`, to: `${KT}/parse/Opts.kt`, reexport: false })
  expect(read(`${KT}/parse/Opts.kt`)).toBe('package com.acme.parse\n\nimport com.acme.text.LIMIT\n\nclass Opts(val width: Int = LIMIT)\n')
  expect(read(`${KT}/app/App.kt`)).toContain('import com.acme.parse.Opts\n')
  expect(read('src/main/java/com/acme/app/Caller.java')).toContain('import com.acme.parse.Opts;\n')
  if (output.type !== 'declarations') throw new Error(output.type)
  expect(output.text.split('\n')[0]).toBe(`Moved Opts: ${KT}/text/Text.kt → ${KT}/parse/Opts.kt (new file), 1 line(s).`)
  expect(output.warnings).toEqual([`LIMIT was private to ${KT}/text/Text.kt; it is internal now, so the moved code still reaches it.`])
})
