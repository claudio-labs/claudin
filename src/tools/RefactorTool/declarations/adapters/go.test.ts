import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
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
import { checkMoveDeclarationsPermissions, runMoveDeclarations } from 'src/tools/RefactorTool/move/moveDeclarations.js'
import { goDeclarationAdapter } from 'src/tools/RefactorTool/declarations/adapters/go.js'
import { DISK } from 'src/tools/RefactorTool/references/index.js'
import { DEFAULT_RESOLVERS } from 'src/tools/RefactorTool/references/registry.js'
import { hasToolchain } from 'src/tools/RefactorTool/__testutils__/fixtures.js'

beforeAll(() => {
  setOriginalFsImplementation()
})

const GO_MOD = 'module example.com/app\n\ngo 1.22\n'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-go-decl-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function tree(files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
}

const read = (rel: string): string => readFileSync(join(dir, rel), 'utf8')

function filesUnder(at: string): string[] {
  return readdirSync(at).flatMap(name => {
    const path = join(at, name)
    return statSync(path).isDirectory() ? filesUnder(path) : [path]
  })
}

type Planned = {
  plan: DeclarationPlan
  /** A file's text after the plan: source, destination or an importer. */
  after(rel: string): string
}

/** Cuts the blocks as the engine does and asks the adapter for the plan. */
function plan(from: string, symbols: string[], to: string, reexport = false): Planned | { error: string } {
  const source = join(dir, from)
  const dest = join(dir, to)
  const text = read(from)
  const extracted = extractBlocks(text, 'go', symbols, from)
  if ('error' in extracted) return extracted
  const word = new RegExp(`\\b(?:${symbols.join('|')})\\b`)
  const candidates = filesUnder(dir)
    .filter(path => path !== source && path !== dest && word.test(readFileSync(path, 'utf8')))
    .map(path => ({ absPath: path, source: readFileSync(path, 'utf8'), lang: detectOutlineLangFromPath(path) }))
  const planned = goDeclarationAdapter.plan({
    root: dir,
    lang: 'go',
    source: { absPath: source, text, afterCut: applyEdits(text, cutEdits(text, extracted.blocks)) },
    dest: { absPath: dest, text: existsSync(dest) ? readFileSync(dest, 'utf8') : null },
    blocks: extracted.blocks,
    blockText: joinBlocks(extracted.blocks),
    topLevel: extracted.topLevel,
    moved: symbols,
    reexport,
    candidates,
    fileExists: path => existsSync(path) && statSync(path).isFile(),
    dirExists: DISK.dirExists,
    listDir: DISK.list,
    resolvers: DEFAULT_RESOLVERS,
    readConfig: path => (existsSync(path) && statSync(path).isFile() ? readFileSync(path, 'utf8') : null),
  })
  if ('error' in planned) return planned
  return {
    plan: planned,
    after: rel => {
      const abs = join(dir, rel)
      if (abs === source) return planned.source
      if (abs === dest) return planned.destination
      return applyEdits(read(rel), planned.importerEdits.filter(edit => edit.file === abs))
    },
  }
}

function planned(from: string, symbols: string[], to: string): Planned {
  const result = plan(from, symbols, to)
  if ('error' in result) throw new Error(result.error)
  return result
}

function write(result: Planned, rels: readonly string[]): void {
  for (const rel of rels) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), result.after(rel))
  }
}

const SAME = {
  'go.mod': GO_MOD,
  'a/a.go': [
    '//go:build !windows',
    '',
    'package a',
    '',
    'import (',
    '\t"fmt"',
    '\t"strings"',
    '\t_ "embed"',
    ')',
    '',
    '// Keep stays.',
    'func Keep() string {',
    '\treturn fmt.Sprint(Parse("k"))',
    '}',
    '',
    '// Parse moves.',
    'func Parse(s string) string {',
    '\treturn strings.ToUpper(fmt.Sprint(s))',
    '}',
    '',
  ].join('\n'),
  'a/util.go': 'package a\n\nimport "os"\n\nfunc Exit() {\n\tos.Exit(0)\n}\n',
}

describe('goDeclarationAdapter — within the package', () => {
  test('a new file gets the package clause, the build constraint and the imports the code uses', () => {
    tree(SAME)
    const result = planned('a/a.go', ['Parse'], 'a/parse.go')
    expect(result.after('a/parse.go')).toBe(
      [
        '//go:build !windows',
        '',
        'package a',
        '',
        'import (',
        '\t"fmt"',
        '\t"strings"',
        ')',
        '',
        '// Parse moves.',
        'func Parse(s string) string {',
        '\treturn strings.ToUpper(fmt.Sprint(s))',
        '}',
        '',
      ].join('\n'),
    )
    expect(result.plan.importerEdits).toEqual([])
  })

  test('the source loses the imports only the moved code used; a blank import stays', () => {
    tree(SAME)
    const result = planned('a/a.go', ['Parse'], 'a/parse.go')
    expect(result.after('a/a.go')).toBe(
      [
        '//go:build !windows',
        '',
        'package a',
        '',
        'import (',
        '\t"fmt"',
        '\t_ "embed"',
        ')',
        '',
        '// Keep stays.',
        'func Keep() string {',
        '\treturn fmt.Sprint(Parse("k"))',
        '}',
        '',
      ].join('\n'),
    )
  })

  test('an existing file keeps its imports and gets the missing ones after them', () => {
    tree(SAME)
    const result = planned('a/a.go', ['Parse'], 'a/util.go')
    expect(result.after('a/util.go')).toBe(
      [
        'package a',
        '',
        'import "os"',
        'import "fmt"',
        'import "strings"',
        '',
        'func Exit() {',
        '\tos.Exit(0)',
        '}',
        '',
        '// Parse moves.',
        'func Parse(s string) string {',
        '\treturn strings.ToUpper(fmt.Sprint(s))',
        '}',
        '',
      ].join('\n'),
    )
  })

  test('a single import the source no longer uses goes with its blank line', () => {
    tree({
      'go.mod': GO_MOD,
      'a/a.go': 'package a\n\nimport "strings"\n\nfunc Keep() {}\n\nfunc Up(s string) string {\n\treturn strings.ToUpper(s)\n}\n',
    })
    const result = planned('a/a.go', ['Up'], 'a/up.go')
    expect(result.after('a/a.go')).toBe('package a\n\nfunc Keep() {}\n')
    expect(result.after('a/up.go')).toBe('package a\n\nimport "strings"\n\nfunc Up(s string) string {\n\treturn strings.ToUpper(s)\n}\n')
  })

  test('an external test package in the same directory is refused', () => {
    tree({ ...SAME, 'a/a_test.go': 'package a_test\n' })
    expect(plan('a/a.go', ['Parse'], 'a/a_test.go')).toEqual({
      error:
        'Refactor: a/a_test.go is package a_test and a/a.go is package a: an external test package cannot take the code. Move it into a file of package a.',
    })
  })

  test('reexport is refused: Go has none', () => {
    tree(SAME)
    expect(plan('a/a.go', ['Parse'], 'a/parse.go', true)).toEqual({
      error:
        'Refactor: Go has no re-export: a name belongs to the package that declares it. Move without `reexport`, and the importers are rewritten.',
    })
  })
})

const OTHER = {
  'go.mod': GO_MOD,
  'a/a.go': [
    'package a',
    '',
    'import (',
    '\t"fmt"',
    '\t"strings"',
    ')',
    '',
    'func Keep() string {',
    '\treturn Parse("k")',
    '}',
    '',
    '// Parse moves.',
    'func Parse(s string) string {',
    '\treturn strings.ToUpper(fmt.Sprint(s))',
    '}',
    '',
  ].join('\n'),
  'a/other.go': [
    'package a',
    '',
    'type Options struct {',
    '\tParse bool',
    '}',
    '',
    'type Flag bool',
    '',
    'var defaults = Options{Parse: true}',
    '',
    'func (f Flag) Parse() bool {',
    '\treturn bool(f) && defaults.Parse',
    '}',
    '',
    'func Other() string {',
    '\treturn Parse("o")',
    '}',
    '',
  ].join('\n'),
  'a/a_ext_test.go': 'package a_test\n\nimport (\n\t"testing"\n\n\t"example.com/app/a"\n)\n\nfunc TestParse(t *testing.T) {\n\t_ = a.Parse("t")\n}\n',
  'b/b.go': 'package b\n\nimport "example.com/app/a"\n\nfunc B() string {\n\treturn a.Parse("b")\n}\n',
  'cmd/app/main.go': [
    'package main',
    '',
    'import (',
    '\t"fmt"',
    '',
    '\t"example.com/app/a"',
    ')',
    '',
    'func main() {',
    '\tfmt.Println(a.Parse("x"), a.Keep(), a.Options{Parse: true})',
    '}',
    '',
  ].join('\n'),
  'text/doc.go': '// Package text formats text.\npackage text\n',
}

const USE_GO = 'package text\n\nimport "example.com/app/a"\n\nfunc Use() string {\n\treturn a.Parse("u")\n}\n'

describe('goDeclarationAdapter — into another package', () => {
  test('the moved code lands with its imports under the new package clause', () => {
    tree(OTHER)
    const result = planned('a/a.go', ['Parse'], 'text/parse.go')
    expect(result.after('text/parse.go')).toBe(
      'package text\n\nimport (\n\t"fmt"\n\t"strings"\n)\n\n// Parse moves.\nfunc Parse(s string) string {\n\treturn strings.ToUpper(fmt.Sprint(s))\n}\n',
    )
    expect(result.plan.warnings).toEqual([])
  })

  test('the old package qualifies the moved name and imports the new package', () => {
    tree(OTHER)
    const result = planned('a/a.go', ['Parse'], 'text/parse.go')
    expect(result.after('a/a.go')).toBe('package a\n\nimport "example.com/app/text"\n\nfunc Keep() string {\n\treturn text.Parse("k")\n}\n')
    expect(result.after('a/other.go')).toBe(
      [
        'package a',
        '',
        'import "example.com/app/text"',
        '',
        'type Options struct {',
        '\tParse bool',
        '}',
        '',
        'type Flag bool',
        '',
        'var defaults = Options{Parse: true}',
        '',
        'func (f Flag) Parse() bool {',
        '\treturn bool(f) && defaults.Parse',
        '}',
        '',
        'func Other() string {',
        '\treturn text.Parse("o")',
        '}',
        '',
      ].join('\n'),
    )
  })

  test('importers elsewhere switch packages: in place when the old import served only the moved name', () => {
    tree(OTHER)
    const result = planned('a/a.go', ['Parse'], 'text/parse.go')
    expect(result.after('b/b.go')).toBe('package b\n\nimport "example.com/app/text"\n\nfunc B() string {\n\treturn text.Parse("b")\n}\n')
    expect(result.after('cmd/app/main.go')).toBe(
      [
        'package main',
        '',
        'import (',
        '\t"fmt"',
        '',
        '\t"example.com/app/a"',
        '\t"example.com/app/text"',
        ')',
        '',
        'func main() {',
        '\tfmt.Println(text.Parse("x"), a.Keep(), a.Options{Parse: true})',
        '}',
        '',
      ].join('\n'),
    )
    expect(result.after('a/a_ext_test.go')).toBe(
      'package a_test\n\nimport (\n\t"testing"\n\n\t"example.com/app/text"\n)\n\nfunc TestParse(t *testing.T) {\n\t_ = text.Parse("t")\n}\n',
    )
  })

  test('a file of the new package drops the qualifier and the import', () => {
    tree({ ...OTHER, 'text/use.go': USE_GO })
    const result = planned('a/a.go', ['Parse'], 'text/parse.go')
    expect(result.after('text/use.go')).toBe('package text\n\nfunc Use() string {\n\treturn Parse("u")\n}\n')
  })

  test('a directory with no Go file names the package after itself, and says so', () => {
    const { 'text/doc.go': _doc, ...rest } = OTHER
    tree(rest)
    const result = planned('a/a.go', ['Parse'], 'internal/text-utils/parse.go')
    expect(result.after('internal/text-utils/parse.go').split('\n')[0]).toBe('package textutils')
    expect(result.after('b/b.go')).toContain('import "example.com/app/internal/text-utils"')
    expect(result.plan.warnings).toEqual(['named the new package textutils after its directory.'])
  })
})

describe('goDeclarationAdapter — refused across packages', () => {
  test('an unexported name the old package still uses', () => {
    tree({ 'go.mod': GO_MOD, 'a/a.go': 'package a\n\nfunc Keep() string {\n\treturn parse()\n}\n\nfunc parse() string {\n\treturn ""\n}\n' })
    expect(plan('a/a.go', ['parse'], 'text/parse.go')).toEqual({
      error:
        'Refactor: parse is unexported, and a/a.go (package a) still uses it: from package text only capitalized names are visible. Rename it first ({"operation": "rename", "symbol": "parse", "to": "Parse"}), or move it within package a.',
    })
  })

  test('an unexported helper that only the moved code uses moves along', () => {
    tree({ 'go.mod': GO_MOD, 'a/a.go': 'package a\n\nfunc Parse() string {\n\treturn parse()\n}\n\nfunc parse() string {\n\treturn ""\n}\n' })
    expect(planned('a/a.go', ['Parse', 'parse'], 'text/parse.go').after('a/a.go')).toBe('package a\n')
  })

  test('a type whose methods stay', () => {
    tree({ 'go.mod': GO_MOD, 'a/a.go': 'package a\n\ntype Conn struct{}\n\nfunc (c *Conn) Close() {}\n' })
    expect(plan('a/a.go', ['Conn'], 'net/conn.go')).toEqual({
      error:
        'Refactor: Conn has methods that stay (Close, line 5); Go declares methods in their type\'s package. Move them too: symbol: "Conn, Close".',
    })
  })

  test('moved code that uses what stays', () => {
    tree({ 'go.mod': GO_MOD, 'a/a.go': 'package a\n\nconst limit = 3\n\nfunc Parse() int {\n\treturn limit\n}\n' })
    expect(plan('a/a.go', ['Parse'], 'text/parse.go')).toEqual({
      error:
        'Refactor: the moved code uses limit, which stay in package a: package text would have to import a, and a imports text back for the moved names — an import cycle. Move them too, or move the code within package a.',
    })
  })

  test('a new package that already imports the old one', () => {
    tree({ ...OTHER, 'text/doc.go': 'package text\n\nimport "example.com/app/a"\n\nvar _ = a.Keep\n' })
    expect(plan('a/a.go', ['Parse'], 'text/parse.go')).toEqual({
      error:
        'Refactor: text/doc.go (package text) imports example.com/app/a, and a would import text for the moved names: an import cycle. Move the code somewhere a can import.',
    })
  })
})

describe('goDeclarationAdapter — through the engine', () => {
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

  test('writes the old package, the new file and every importer in one batch', async () => {
    tree(OTHER)
    const request = { symbols: ['Parse'], from: 'a/a.go', to: 'text/parse.go', reexport: false }
    const context = makeContext()
    const { output } = await runWithCwdOverride(dir, async () => {
      const decision = await checkMoveDeclarationsPermissions(request, context, [goDeclarationAdapter])
      if (decision.behavior !== 'allow') throw new Error(decision.behavior)
      return runMoveDeclarations(request, context, randomUUID(), [goDeclarationAdapter])
    })
    if (output.type !== 'declarations') throw new Error(output.type)
    expect(read('a/a.go')).toContain('return text.Parse("k")')
    expect(read('b/b.go')).toContain('import "example.com/app/text"')
    expect(read('text/parse.go')).toStartWith('package text\n')
    expect(output.text.split('\n').slice(0, 2)).toEqual([
      'Moved Parse: a/a.go → text/parse.go (new file), 4 line(s).',
      'Rewrote 8 import(s) in 4 other file(s):',
    ])
  })
})

const hasGo = hasToolchain('go', 'version')

describe.skipIf(!hasGo)('goDeclarationAdapter — go build and vet', () => {
  function goVet(): { exit: number | null; stderr: string } {
    const run = Bun.spawnSync(['go', 'vet', './...'], {
      cwd: dir,
      env: { ...process.env, GOWORK: 'off', GOTOOLCHAIN: 'local', GOFLAGS: '-mod=mod' },
    })
    return { exit: run.exitCode, stderr: run.exitCode === 0 ? '' : run.stderr.toString() }
  }

  test(
    'within the package',
    () => {
      tree(SAME)
      write(planned('a/a.go', ['Parse'], 'a/parse.go'), ['a/a.go', 'a/parse.go'])
      expect(goVet()).toEqual({ exit: 0, stderr: '' })
    },
    120_000,
  )

  test(
    'into another package, every importer and the external test included',
    () => {
      tree(OTHER)
      write(planned('a/a.go', ['Parse'], 'text/parse.go'), ['a/a.go', 'a/other.go', 'a/a_ext_test.go', 'b/b.go', 'cmd/app/main.go', 'text/parse.go'])
      expect(goVet()).toEqual({ exit: 0, stderr: '' })
    },
    120_000,
  )

  test(
    'into a package whose file imported the moved name',
    () => {
      tree({ ...OTHER, 'text/use.go': USE_GO })
      write(planned('a/a.go', ['Parse'], 'text/parse.go'), ['a/a.go', 'a/other.go', 'a/a_ext_test.go', 'b/b.go', 'cmd/app/main.go', 'text/parse.go', 'text/use.go'])
      expect(goVet()).toEqual({ exit: 0, stderr: '' })
    },
    120_000,
  )
})
