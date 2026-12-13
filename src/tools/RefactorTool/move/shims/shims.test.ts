import { describe, expect, test } from 'bun:test'
import { join } from 'path'

import { type FakeMove, fakeMove, ROOT } from 'src/tools/RefactorTool/references/__testutils__/moveContext.js'
import { pathReferences } from 'src/tools/RefactorTool/references/paths.js'
import { rustAdapter } from 'src/tools/RefactorTool/references/names/rust.js'
import type { ReferenceScan } from 'src/tools/RefactorTool/references/index.js'
import { dartShim } from 'src/tools/RefactorTool/move/shims/dart.js'
import { goShim } from 'src/tools/RefactorTool/move/shims/go.js'
import { applyShims } from 'src/tools/RefactorTool/move/shims/index.js'
import { kotlinShim, scalaShim } from 'src/tools/RefactorTool/move/shims/jvm.js'
import { phpShim } from 'src/tools/RefactorTool/move/shims/php.js'
import { scssShim } from 'src/tools/RefactorTool/move/shims/scss.js'
import { typescriptShim } from 'src/tools/RefactorTool/move/shims/typescript.js'
import type { ShimImporter, ShimResult, ShimRow } from 'src/tools/RefactorTool/move/shims/types.js'

// `reexport` on a file move: the stub a language's row writes at the old path,
// and the one engine rule — a staying file's import is left on the stub, every
// other rewrite (a mock, a doc mention, the moved file's own imports) is kept.

// Fixture source, not a mock of this suite: split so the mockModuleTargets
// invariant, which reads `mock.module('…'` in test source, does not take it
// for one.
const MOCK_MODULE = 'mock.module'

const abs = (rel: string): string => join(ROOT, rel)

function stubOf(from: string, to: string, text: string, importers: Array<Partial<ShimImporter>>): ShimResult {
  return typescriptShim.shim({
    move: { from: abs(from), to: abs(to) },
    importers: importers.map(importer => ({ file: abs('src/main.ts'), written: '', quote: "'", ...importer })),
    text,
    ctx: fakeMove({}, []).ctx,
  })
}

function content(result: ShimResult): string {
  if ('cannot' in result) throw new Error(result.cannot)
  return result.content
}

describe('typescriptShim', () => {
  test('re-exports every named export, and default on its own line', () => {
    const text = 'export const format = (s: string) => s\nexport default format\n'
    expect(content(stubOf('src/util/format.ts', 'src/text/format.ts', text, [{ written: './util/format.js' }]))).toBe(
      "export * from '../text/format.js'\nexport { default } from '../text/format.js'\n",
    )
  })

  test("spells the new path in the importers' style, quotes and semicolons", () => {
    const text = 'export function f() {}\n'
    expect(content(stubOf('src/a.ts', 'src/b/a.ts', text, [{ written: './a' }]))).toBe("export * from './b/a'\n")
    const semi = 'export const x = 1;\n'
    expect(content(stubOf('src/a.ts', 'src/b/a.ts', semi, [{ written: './a.js', quote: '"' }]))).toBe(
      'export * from "./b/a.js";\n',
    )
  })

  test('a CommonJS module is required and handed on whole', () => {
    const text = "const x = 1\nmodule.exports = { x }\n"
    expect(content(stubOf('lib/a.cjs', 'lib/b/a.cjs', text, [{ written: './a.cjs' }]))).toBe(
      "module.exports = require('./b/a.cjs')\n",
    )
  })

  test('an `export =` module is imported and assigned', () => {
    const text = 'class Server {}\nexport = Server;\n'
    expect(content(stubOf('src/server.ts', 'src/http/server.ts', text, [{ written: './server' }]))).toBe(
      "import m = require('./http/server');\nexport = m;\n",
    )
  })

  test('a declaration file is named by its module, not its .d.ts', () => {
    const text = 'export interface Opts { a: number }\n'
    expect(content(stubOf('src/types.d.ts', 'src/api/types.d.ts', text, [{ written: './types.js' }]))).toBe(
      "export * from './api/types.js'\n",
    )
    expect(content(stubOf('src/types.d.ts', 'src/api/types.d.ts', text, [{ written: './types' }]))).toBe(
      "export * from './api/types'\n",
    )
  })
})

/** A scan as scanReferences builds it, over the path resolver alone. */
function scanOf(move: FakeMove, rels: readonly string[], aliased: string[] = []): ReferenceScan {
  const edits = []
  const sources = new Map<string, string>()
  for (const rel of rels) {
    const candidate = move.candidate(rel)
    edits.push(...pathReferences(candidate, move.ctx).edits)
    sources.set(candidate.absPath, candidate.source)
  }
  return { edits, skipped: [], created: [], warnings: [], aliased, sources, unreadable: [], nonUtf8: [] }
}

describe('applyShims', () => {
  const tree = {
    'src/util/format.ts': "import { pad } from './pad.js'\nexport const format = pad\n",
    'src/util/pad.ts': 'export const pad = (s: string) => s\n',
    'src/main.ts': "import { format } from './util/format.js'\nexport const v = format('x')\n",
    'src/main.test.ts': `${MOCK_MODULE}('./util/format.js', () => ({}))\n`,
    'docs/notes.md': 'See src/util/format.ts.\n',
  }
  const move = fakeMove(tree, [['src/util/format.ts', 'src/text/format.ts']])
  const scan = scanOf(move, Object.keys(tree))

  test('leaves a staying import on the stub and keeps every other rewrite', () => {
    const outcome = applyShims(scan, move.ctx)
    const kept = (rel: string) => outcome.edits.filter(edit => edit.file === abs(rel)).map(edit => edit.after)
    expect(kept('src/main.ts')).toEqual([])
    expect(kept('src/main.test.ts')).toEqual(['./text/format.js'])
    expect(kept('docs/notes.md')).toEqual(['src/text/format.ts'])
    expect(kept('src/util/format.ts')).toEqual(['../util/pad.js'])
    expect(outcome.stubs).toEqual([{ absPath: abs('src/util/format.ts'), content: "export * from '../text/format.js'\n" }])
    expect(outcome.lines).toEqual([
      'Kept the old paths importable:',
      '  src/util/format.ts re-exports src/text/format.ts (1 importer left as they are)',
    ])
  })

  test("a moved file's import of another moved file follows the move, stub or not", () => {
    const pair = fakeMove(
      {
        'src/a.ts': "import { b } from './b.js'\nexport const a = b\n",
        'src/b.ts': 'export const b = 1\n',
        'src/main.ts': "import { b } from './b.js'\nexport const v = b\n",
      },
      [
        ['src/a.ts', 'src/x/a.ts'],
        ['src/b.ts', 'src/y/b.ts'],
      ],
    )
    const outcome = applyShims(scanOf(pair, ['src/a.ts', 'src/main.ts']), pair.ctx)
    expect(outcome.stubs.map(stub => stub.absPath)).toEqual([abs('src/b.ts')])
    expect(outcome.edits.map(edit => [edit.file, edit.after])).toEqual([[abs('src/a.ts'), '../y/b.js']])
  })

  test('writes no stub when no staying file imports the moved file', () => {
    const outcome = applyShims(scanOf(move, ['src/util/format.ts', 'docs/notes.md']), move.ctx)
    expect(outcome.stubs).toEqual([])
    expect(outcome.lines).toEqual([])
  })

  test('a file no row speaks for has its importers rewritten, and the result says so', () => {
    const data = fakeMove(
      { 'src/data.json': '{}\n', 'src/main.ts': "import data from './data.json'\nexport default data\n" },
      [['src/data.json', 'src/assets/data.json']],
    )
    const outcome = applyShims(scanOf(data, ['src/main.ts']), data.ctx)
    expect(outcome.edits.map(edit => edit.after)).toEqual(['./assets/data.json'])
    expect(outcome.stubs).toEqual([])
    expect(outcome.lines).toEqual([
      'Rewritten anyway — no alias for these in their language:',
      '  src/data.json: nothing in its language stands in for a moved file; 1 importer rewritten',
    ])
  })

  test('a module tree that keeps the old path leaves its importers too, with no stub', () => {
    const outcome = applyShims(scanOf(move, ['src/main.ts'], [abs('src/util/format.ts')]), move.ctx)
    expect(outcome.edits).toEqual([])
    expect(outcome.stubs).toEqual([])
    expect(outcome.lines[1]).toBe(
      '  src/util/format.ts → src/text/format.ts: its old module path still resolves (1 importer left as they are)',
    )
  })
})

/** A row's stub, from a fake tree where `files` holds the moved file's text and any config. */
function rowStub(row: ShimRow, files: Record<string, string>, from: string, to: string, written: string[] = [], quote = "'"): ShimResult {
  const fm = fakeMove(files, [[from, to]])
  return row.shim({
    move: { from: abs(from), to: abs(to) },
    importers: written.map(spec => ({ file: abs('main'), written: spec, quote })),
    text: files[from] ?? null,
    ctx: fm.ctx,
  })
}

// No toolchain for these on the test hosts: the stub's text is the pin.
describe('rows without a toolchain here', () => {
  test('Dart exports the new library, and leaves a part file to its library', () => {
    expect(content(rowStub(dartShim, { 'lib/a/fmt.dart': 'String f() => "";\n' }, 'lib/a/fmt.dart', 'lib/b/fmt.dart'))).toBe(
      "export '../b/fmt.dart';\n",
    )
    const part = rowStub(dartShim, { 'lib/a/fmt.dart': "part of '../app.dart';\n" }, 'lib/a/fmt.dart', 'lib/b/fmt.dart')
    expect('cannot' in part && part.cannot).toContain('part of')
  })

  test('Sass forwards the module by its name, CSS imports the file', () => {
    expect(content(rowStub(scssShim, {}, 'styles/_vars.scss', 'styles/theme/_vars.scss'))).toBe("@forward 'theme/vars';\n")
    expect(content(rowStub(scssShim, {}, 'styles/_vars.sass', 'styles/theme/_vars.sass'))).toBe("@forward 'theme/vars'\n")
    expect(content(rowStub(scssShim, {}, 'css/base.css', 'css/core/base.css', ['base.css'], '"'))).toBe('@import "core/base.css";\n')
  })

  test('PHP aliases a PSR-4 class, includes a file included by path, and cannot alias functions', () => {
    const composer = JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'src/' } } })
    const cls = '<?php\n\nnamespace App\\Foo;\n\nfinal class Bar {}\n'
    expect(content(rowStub(phpShim, { 'composer.json': composer, 'src/Foo/Bar.php': cls }, 'src/Foo/Bar.php', 'src/Baz/Bar.php'))).toBe(
      "<?php\n\nclass_alias(\\App\\Baz\\Bar::class, 'App\\Foo\\Bar');\n",
    )
    const lib = '<?php\n\nfunction helper() {}\n'
    expect(content(rowStub(phpShim, { 'lib/helpers.php': lib }, 'lib/helpers.php', 'lib/support/helpers.php', ['lib/helpers.php']))).toBe(
      "<?php\n\nreturn require_once __DIR__ . '/support/helpers.php';\n",
    )
    const fns = rowStub(phpShim, { 'composer.json': composer, 'src/Foo/fns.php': lib }, 'src/Foo/fns.php', 'src/Baz/fns.php', ['App\\Foo\\helper'])
    expect('cannot' in fns && fns.cannot).toContain('cannot alias a function')
  })

  test('Kotlin aliases its classes under the old package, and cannot alias a function', () => {
    const kt = 'package com.acme.util\n\ndata class Point(val x: Int)\n\ninterface Shape\n'
    const rel = 'src/main/kotlin/com/acme/util/Point.kt'
    expect(content(rowStub(kotlinShim, { [rel]: kt }, rel, 'src/main/kotlin/com/acme/geo/Point.kt'))).toBe(
      'package com.acme.util\n\ntypealias Point = com.acme.geo.Point\ntypealias Shape = com.acme.geo.Shape\n',
    )
    const fun = rowStub(kotlinShim, { [rel]: 'package com.acme.util\n\nfun helper() = 1\n' }, rel, 'src/main/kotlin/com/acme/geo/Point.kt')
    expect('cannot' in fun && fun.cannot).toContain('helper')
  })

  test('Scala aliases types and companions in a package object', () => {
    const scala = 'package com.acme.util\n\ncase class Point(x: Int)\n\ntrait Shape\n\nobject Registry\n'
    const rel = 'src/main/scala/com/acme/util/Point.scala'
    expect(content(rowStub(scalaShim, { [rel]: scala }, rel, 'src/main/scala/com/acme/geo/Point.scala'))).toBe(
      'package com.acme\n\npackage object util {\n  type Point = com.acme.geo.Point\n  type Shape = com.acme.geo.Shape\n  val Point = com.acme.geo.Point\n  val Registry = com.acme.geo.Registry\n}\n',
    )
  })
})

describe('Go: what an alias cannot keep', () => {
  function goStub(source: string): ShimResult {
    const fm = fakeMove(
      { 'go.mod': 'module example.com/demo\n', 'internal/util/util.go': source },
      [['internal/util/util.go', 'internal/text/util.go']],
      [['internal/util', 'internal/text']],
    )
    return goShim.shim({
      move: { from: abs('internal/util'), to: abs('internal/text') },
      importers: [{ file: abs('cmd/main.go'), written: 'example.com/demo/internal/util', quote: '"' }],
      text: null,
      ctx: fm.ctx,
    })
  }

  test('a generic function or type needs instantiating, so the importers are rewritten', () => {
    const result = goStub('package util\n\nfunc Map[T any](xs []T) []T { return xs }\n')
    expect('cannot' in result && result.cannot).toContain('generic Map')
  })

  test('files built per platform have no one stub', () => {
    const result = goStub('//go:build linux\n\npackage util\n\nfunc Trim() {}\n')
    expect('cannot' in result && result.cannot).toContain('per platform')
  })

  test('a grouped const and a func make the stub', () => {
    expect(content(goStub('package util\n\nconst (\n\tA = 1\n\tB = "b"\n)\n\nfunc Trim(s string) string { return s }\n'))).toBe(
      'package util\n\nimport moved "example.com/demo/internal/text"\n\nconst A = moved.A\nconst B = moved.B\nvar Trim = moved.Trim\n',
    )
  })

  // `type IDs []string` was read as generic: the stub was refused, every
  // importer rewritten, and the result said the package "exports generic IDs".
  test('a named slice or array type is aliased; a generic type still is not', () => {
    expect(content(goStub('package util\n\ntype IDs []string\n\ntype Grid [4][4]int\n\ntype Buf [Size]byte\n\nconst Size = 8\n'))).toBe(
      'package util\n\nimport moved "example.com/demo/internal/text"\n\ntype IDs = moved.IDs\ntype Grid = moved.Grid\ntype Buf = moved.Buf\nconst Size = moved.Size\n',
    )
    const generic = goStub('package util\n\ntype Pair[K comparable, V any] struct {\n\tKey K\n\tValue V\n}\n')
    expect('cannot' in generic && generic.cannot).toContain('generic Pair')
  })
})

describe('Rust: the old parent keeps the path, where it can', () => {
  const CARGO = '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n'

  function structural(files: Record<string, string>, from: string, to: string) {
    const fm = fakeMove(files, [[from, to]])
    return rustAdapter.structural!({ ...fm.ctx, reexport: true })
  }

  test('a public module becomes a `pub use` of its new place, its attributes kept', () => {
    const result = structural(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': 'pub mod a;\n',
        'src/a.rs': '#[cfg(feature = "db")]\npub mod helper;\n',
        'src/a/helper.rs': 'pub fn help() {}\n',
      },
      'src/a/helper.rs',
      'src/b/helper.rs',
    )
    expect(result.aliased).toEqual([abs('src/a/helper.rs')])
    const alias = result.edits.find(edit => edit.file === abs('src/a.rs'))!
    expect(alias).toMatchObject({ before: 'pub mod helper;', after: 'pub use crate::b::helper;', targets: [abs('src/a/helper.rs')] })
  })

  test('a private module its parent never names keeps no alias: its users are rewritten', () => {
    const result = structural(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': 'pub mod a;\n',
        'src/a.rs': 'mod helper;\nmod other;\n',
        'src/a/helper.rs': 'pub fn help() {}\n',
        'src/a/other.rs': 'use super::helper::help;\n',
      },
      'src/a/helper.rs',
      'src/b/helper.rs',
    )
    expect(result.aliased).toBeUndefined()
    expect(result.edits.find(edit => edit.file === abs('src/a.rs'))).toMatchObject({ before: 'mod helper;\n', after: '' })
  })

  test('a pub(crate) module its parent never names keeps no alias: no other crate can reach it', () => {
    const result = structural(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': 'pub mod a;\n',
        'src/a.rs': 'pub(crate) mod helper;\npub mod other;\n',
        'src/a/helper.rs': 'pub fn help() {}\n',
        'src/a/other.rs': 'use super::helper::help;\n',
      },
      'src/a/helper.rs',
      'src/b/helper.rs',
    )
    expect(result.aliased).toBeUndefined()
  })

  test('a module placed with #[path] keeps no alias: a `use` cannot carry the attribute', () => {
    const result = structural(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': '#[path = "a/helper.rs"]\npub mod helper;\n',
        'src/a/helper.rs': 'pub fn help() {}\n',
      },
      'src/a/helper.rs',
      'src/b/helper.rs',
    )
    expect(result.aliased).toBeUndefined()
  })
})
