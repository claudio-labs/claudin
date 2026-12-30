// Refactor end to end — validateInput, checkPermissions, call() — over the
// edge cases the 2026-12-13 review round wrote: each test states one thing a
// rename or a move must keep, and the toolchain ones (tsc, cargo, go,
// python3) check that the project still builds after it.

import { randomUUID } from 'crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import { RefactorTool } from 'src/tools/RefactorTool/RefactorTool.js'
import { hasToolchain } from 'src/tools/RefactorTool/__testutils__/fixtures.js'

beforeAll(() => {
  setOriginalFsImplementation()
})

const hasCargo = hasToolchain('cargo')
const hasGo = hasToolchain('go', 'version')
const hasPython3 = hasToolchain('python3')

let dir: string

function makeContext(mode: 'default' | 'bypassPermissions' = 'bypassPermissions'): ToolUseContext {
  const toolPermissionContext = { ...getEmptyToolPermissionContext(), mode }
  return {
    abortController: new AbortController(),
    readFileState: new FileStateCache(100, 10_000_000),
    updateFileHistoryState: () => {},
    agentId: undefined,
    options: { tools: [] },
    getAppState: () => ({ toolPermissionContext }),
  } as unknown as ToolUseContext
}

function write(rel: string, body: string): void {
  const abs = join(dir, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body)
}

const read = (rel: string): string => readFileSync(join(dir, rel), 'utf8')

type Input = Parameters<typeof RefactorTool.call>[0]

async function refactor(input: Input): Promise<string> {
  const context = makeContext()
  return runWithCwdOverride(dir, async () => {
    const valid = await RefactorTool.validateInput!(input)
    if (!valid.result) throw new Error(valid.message)
    const decision = await RefactorTool.checkPermissions(input, context)
    if (decision.behavior !== 'allow') throw new Error(`not allowed: ${decision.behavior}`)
    const result = await RefactorTool.call(input, context, (async () => ({ behavior: 'allow' })) as never, {
      uuid: randomUUID(),
    } as never)
    return String(RefactorTool.mapToolResultToToolResultBlockParam(result.data, 'toolu_1').content)
  })
}

/** The default-mode flow: checkPermissions asks, the user says yes, the harness calls call(). */
async function refactorApprovedAtPrompt(input: Input): Promise<string> {
  const context = makeContext('default')
  return runWithCwdOverride(dir, async () => {
    const valid = await RefactorTool.validateInput!(input)
    if (!valid.result) throw new Error(valid.message)
    const decision = await RefactorTool.checkPermissions(input, context)
    expect(decision.behavior).toBe('ask')
    const result = await RefactorTool.call(input, context, (async () => ({ behavior: 'allow' })) as never, {
      uuid: randomUUID(),
    } as never)
    return String(RefactorTool.mapToolResultToToolResultBlockParam(result.data, 'toolu_1').content)
  })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-review-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('permission prompt (default mode)', () => {
  test('a file move the user approves at the prompt is written', async () => {
    write('src/a.ts', 'export const a = 1\n')
    write('src/main.ts', "import { a } from './a.js'\n")
    await refactorApprovedAtPrompt({ operation: 'move', from: 'src/a.ts', to: 'src/b.ts' })
    expect(existsSync(join(dir, 'src/b.ts'))).toBe(true)
  })

  test('a declaration move the user approves at the prompt is written', async () => {
    write('src/a.ts', 'export function foo() {\n  return 1\n}\n\nexport const keep = 2\n')
    await refactorApprovedAtPrompt({ operation: 'move', symbol: 'foo', from: 'src/a.ts', to: 'src/b.ts' })
    expect(read('src/b.ts')).toContain('function foo')
  })

  test('(pre-existing on main) a rename the user approves at the prompt is written', async () => {
    write('src/a.ts', 'export const cfg = 1\n')
    await refactorApprovedAtPrompt({ operation: 'rename', symbol: 'cfg', to: 'config' })
    expect(read('src/a.ts')).toContain('config')
  })
})

describe('path resolver', () => {
  test('a directory import follows an index file renamed in place', async () => {
    write('src/util/index.ts', 'export const x = 1\n')
    write('src/main.ts', "import { x } from './util'\n")
    await refactor({ operation: 'move', from: 'src/util/index.ts', to: 'src/util/main.ts' })
    expect(read('src/main.ts')).toBe("import { x } from './util/main'\n")
  })

  test('a .js specifier naming a .tsx follows the move', async () => {
    write('src/Comp.tsx', 'export const C = 1\n')
    write('src/main.ts', "import { C } from './Comp.js'\n")
    await refactor({ operation: 'move', from: 'src/Comp.tsx', to: 'src/ui/Comp.tsx' })
    expect(read('src/main.ts')).toBe("import { C } from './ui/Comp.js'\n")
  })

  test('a CRLF importer keeps its line endings', async () => {
    write('src/a.ts', 'export const a = 1\n')
    write('src/main.ts', "import { a } from './a.js'\r\nconsole.log(a)\r\n")
    await refactor({ operation: 'move', from: 'src/a.ts', to: 'src/lib/a.ts' })
    expect(read('src/main.ts')).toBe("import { a } from './lib/a.js'\r\nconsole.log(a)\r\n")
  })

  test('a prose mention of a sibling with a longer name is left alone', async () => {
    write('src/util/format.ts', 'export const f = 1\n')
    write('src/util/format.tsx', 'export const g = 1\n')
    write('docs/notes.md', 'See src/util/format.tsx and src/util/format.ts.\n')
    await refactor({ operation: 'move', from: 'src/util/format.ts', to: 'src/text/format.ts' })
    expect(read('docs/notes.md')).toBe('See src/util/format.tsx and src/text/format.ts.\n')
  })

  test('an alias that no longer covers the destination is not spelled through it', async () => {
    write('tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }))
    write('src/util/format.ts', 'export const f = 1\n')
    write('src/main.ts', "import { f } from '@/util/format'\n")
    await refactor({ operation: 'move', from: 'src/util/format.ts', to: 'lib/format.ts' })
    const spec = /from '([^']+)'/.exec(read('src/main.ts'))![1]!
    expect(spec.startsWith('@/..')).toBe(false)
    expect(['../lib/format', 'lib/format']).toContain(spec)
  })
})

describe('directory moves', () => {
  test('a nested repository moves with its .git directory', async () => {
    write('vendor/lib/a.ts', 'export const a = 1\n')
    write('vendor/lib/.git/HEAD', 'ref: refs/heads/main\n')
    write('src/main.ts', "import { a } from '../vendor/lib/a.js'\n")
    await refactor({ operation: 'move', from: 'vendor/lib', to: 'third_party/lib' })
    expect(existsSync(join(dir, 'third_party/lib/a.ts'))).toBe(true)
    // `mv` and `git mv` both carry it; a checkout split from its .git is broken.
    expect(existsSync(join(dir, 'third_party/lib/.git/HEAD'))).toBe(true)
    expect(existsSync(join(dir, 'vendor/lib'))).toBe(false)
  })

  test('a directory holding a symlink to a directory moves', async () => {
    write('src/util/a.ts', 'export const a = 1\n')
    write('shared/x.ts', 'export const x = 1\n')
    symlinkSync(join(dir, 'shared'), join(dir, 'src/util/shared'))
    await refactor({ operation: 'move', from: 'src/util', to: 'src/lib' })
    expect(existsSync(join(dir, 'src/lib/a.ts'))).toBe(true)
    expect(lstatSync(join(dir, 'src/lib/shared')).isSymbolicLink()).toBe(true)
  })

  test('an empty subdirectory that was there before the move is kept', async () => {
    write('src/util/a.ts', 'export const a = 1\n')
    mkdirSync(join(dir, 'src/util/cache'))
    await refactor({ operation: 'move', from: 'src/util', to: 'src/lib' })
    expect(existsSync(join(dir, 'src/lib/a.ts'))).toBe(true)
    expect(existsSync(join(dir, 'src/lib/cache'))).toBe(true)
  })

  test('gitignored content moves as it is, unread', async () => {
    Bun.spawnSync(['git', 'init', '-q'], { cwd: dir })
    write('.gitignore', 'dist/\n')
    write('src/pkg/index.ts', 'export const a = 1\n')
    write('src/shared/x.js', 'module.exports = 1\n')
    // A read would re-base this one: build output is regenerated, not edited.
    write('src/pkg/dist/bundle.js', "require('../../shared/x.js')\n")
    const text = await refactor({ operation: 'move', from: 'src/pkg', to: 'lib/pkg' })
    expect(read('lib/pkg/dist/bundle.js')).toBe("require('../../shared/x.js')\n")
    expect(existsSync(join(dir, 'lib/pkg/index.ts'))).toBe(true)
    expect(existsSync(join(dir, 'src/pkg'))).toBe(false)
    expect(text).toContain('unread')
    // File history keeps no copy of what it never read: a rewind leaves it at lib/pkg.
    expect(text).toContain('rewind')
  })
})

describe('declaration moves, TypeScript', () => {
  test('a declaration exported by a separate `export { }` leaves no dangling export', async () => {
    write('src/a.ts', 'function foo() {\n  return 1\n}\n\nexport const keep = 2\n\nexport { foo }\n')
    write('src/main.ts', "import { foo } from './a.js'\nconsole.log(foo())\n")
    await refactor({ operation: 'move', symbol: 'foo', from: 'src/a.ts', to: 'src/b.ts' })
    const source = read('src/a.ts')
    // Either the export list re-exports from b, or foo is gone from it.
    const dangling = /export \{ foo \}\n/.test(source) && !/import \{[^}]*\bfoo\b[^}]*\} from '\.\/b/.test(source)
    expect(dangling).toBe(false)
    expect(read('src/main.ts')).toContain("from './b.js'")
  })

  test('overload signatures move with the implementation', async () => {
    write(
      'src/a.ts',
      'export function parse(a: string): number\nexport function parse(a: number): number\nexport function parse(a: string | number): number {\n  return Number(a)\n}\n\nexport const keep = 1\n',
    )
    await refactor({ operation: 'move', symbol: 'parse', from: 'src/a.ts', to: 'src/parse.ts' })
    expect(read('src/a.ts')).not.toContain('function parse')
    expect(read('src/parse.ts').match(/function parse/g)?.length).toBe(3)
  })

  test('a decorated class takes its decorator and the decorator import', async () => {
    write('src/dec.ts', 'export const dec = () => (t: unknown) => t\n')
    write('src/a.ts', "import { dec } from './dec.js'\n\n@dec()\nexport class Foo {}\n\nexport const keep = 1\n")
    await refactor({ operation: 'move', symbol: 'Foo', from: 'src/a.ts', to: 'src/foo.ts' })
    const dest = read('src/foo.ts')
    expect(dest).toContain('@dec()')
    expect(dest).toContain("import { dec } from './dec.js'")
    expect(read('src/a.ts')).not.toContain('@dec()')
  })
})

describe('Python', () => {
  test('`from pkg import module` follows the module', async () => {
    write('pyproject.toml', '[project]\nname = "app"\n')
    write('app/__init__.py', '')
    write('app/services/__init__.py', '')
    write('app/services/languages.py', 'X = 1\n')
    write('app/main.py', 'from app.services import languages\nprint(languages.X)\n')
    await refactor({ operation: 'move', from: 'app/services/languages.py', to: 'app/languages.py' })
    expect(read('app/main.py')).toBe('from app import languages\nprint(languages.X)\n')
  })

  test('a decorated function moves with its decorator and import', async () => {
    write('pyproject.toml', '[project]\nname = "app"\n')
    write('app/__init__.py', '')
    write('app/a.py', 'import functools\n\n\n@functools.cache\ndef foo():\n    return 1\n\n\ndef keep():\n    return foo()\n')
    await refactor({ operation: 'move', symbol: 'foo', from: 'app/a.py', to: 'app/b.py' })
    const dest = read('app/b.py')
    expect(dest).toContain('@functools.cache')
    expect(dest).toContain('import functools')
    expect(read('app/a.py')).toMatch(/from (app\.b|\.b) import foo/)
  })
})

describe('directory moves, more', () => {
  test('a directory moves down into its own new subdirectory, with its references', async () => {
    write('migrations/0001.sql', 'create table a();\n')
    write('migrations/old/0000.sql', 'create table z();\n')
    write('src/db.ts', "export const m = Bun.file('migrations/0001.sql')\nexport const dir = 'migrations/old/0000.sql'\n")
    await refactor({ operation: 'move', from: 'migrations', to: 'migrations/sqlite' })
    expect(existsSync(join(dir, 'migrations/sqlite/0001.sql'))).toBe(true)
    expect(existsSync(join(dir, 'migrations/sqlite/old/0000.sql'))).toBe(true)
    expect(existsSync(join(dir, 'migrations/old'))).toBe(false)
    expect(read('src/db.ts')).toBe(
      "export const m = Bun.file('migrations/sqlite/0001.sql')\nexport const dir = 'migrations/sqlite/old/0000.sql'\n",
    )
  })

  test('a repair after `git mv src/util src/lib/` into an existing directory', async () => {
    write('src/lib/other.ts', 'export const o = 1\n')
    write('src/lib/util/format.ts', 'export const f = 1\n')
    write('src/main.ts', "import { f } from './util/format.js'\n")
    await refactor({ operation: 'move', from: 'src/util', to: 'src/lib/' })
    expect(read('src/main.ts')).toBe("import { f } from './lib/util/format.js'\n")
  })

  test('a sibling directory sharing the name as a prefix is not rewritten', async () => {
    write('src/util/a.ts', 'export const a = 1\n')
    write('src/utils/b.ts', 'export const b = 1\n')
    write('docs/notes.md', 'See src/utils/b.ts and src/util/a.ts.\n')
    await refactor({ operation: 'move', from: 'src/util', to: 'src/lib' })
    expect(read('docs/notes.md')).toBe('See src/utils/b.ts and src/lib/a.ts.\n')
  })
})

describe('Python, more', () => {
  beforeEach(() => {
    write('pyproject.toml', '[project]\nname = "app"\n')
    write('app/__init__.py', '')
    write('app/services/__init__.py', '')
    write('app/services/languages.py', 'X = 1\n')
  })

  test('`import a.b.c` and its dotted uses follow the module', async () => {
    write('app/main.py', 'import app.services.languages\n\nprint(app.services.languages.X)\n')
    await refactor({ operation: 'move', from: 'app/services/languages.py', to: 'app/languages.py' })
    expect(read('app/main.py')).toBe('import app.languages\n\nprint(app.languages.X)\n')
  })

  test('`from . import module` in a sibling follows the module', async () => {
    write('app/services/use.py', 'from . import languages\n')
    await refactor({ operation: 'move', from: 'app/services/languages.py', to: 'app/languages.py' })
    expect(read('app/services/use.py')).toBe('from .. import languages\n')
  })
})

describe('JVM', () => {
  test('a Java class moved to another package: package clause, and same-package users on both sides', async () => {
    write('src/main/java/com/x/a/Foo.java', 'package com.x.a;\n\npublic class Foo {\n  Bar bar;\n}\n')
    write('src/main/java/com/x/a/Bar.java', 'package com.x.a;\n\npublic class Bar {\n  Foo foo;\n}\n')
    await refactor({
      operation: 'move',
      from: 'src/main/java/com/x/a/Foo.java',
      to: 'src/main/java/com/x/b/Foo.java',
    })
    const foo = read('src/main/java/com/x/b/Foo.java')
    expect(foo).toContain('package com.x.b;')
    expect(foo).toContain('import com.x.a.Bar;')
    expect(read('src/main/java/com/x/a/Bar.java')).toContain('import com.x.b.Foo;')
  })
})

describe('PHP', () => {
  test('a PSR-4 class moved: namespace and use lines', async () => {
    write('composer.json', JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'src/' } } }))
    write('src/Models/User.php', '<?php\n\nnamespace App\\Models;\n\nclass User {}\n')
    write('src/Http/Controller.php', '<?php\n\nnamespace App\\Http;\n\nuse App\\Models\\User;\n\nclass Controller { public function u(): User { return new User(); } }\n')
    await refactor({ operation: 'move', from: 'src/Models/User.php', to: 'src/Domain/User.php' })
    expect(read('src/Domain/User.php')).toContain('namespace App\\Domain;')
    expect(read('src/Http/Controller.php')).toContain('use App\\Domain\\User;')
  })
})

describe('Go', () => {
  test('a package directory moved: importers follow', async () => {
    write('go.mod', 'module example.com/m\n\ngo 1.22\n')
    write('internal/a/a.go', 'package a\n\nconst X = 1\n')
    write('cmd/main.go', 'package main\n\nimport "example.com/m/internal/a"\n\nfunc main() { _ = a.X }\n')
    await refactor({ operation: 'move', from: 'internal/a', to: 'pkg/a' })
    expect(read('cmd/main.go')).toContain('import "example.com/m/pkg/a"')
  })
})

// cargo check on a fresh target dir runs past bun's 5 s default on a CI runner.
describe.skipIf(!hasCargo)('Rust', () => {
  test('a module moved under a new parent stays reachable from where it was used', async () => {
    write('Cargo.toml', '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n')
    write('src/lib.rs', 'mod foo;\npub use foo::X;\n')
    write('src/foo.rs', 'pub struct X;\n')
    await refactor({ operation: 'move', from: 'src/foo.rs', to: 'src/util/foo.rs' })
    const lib = read('src/lib.rs')
    expect(lib).toMatch(/pub use (crate::)?util::foo::X;/)
    expect(lib).toMatch(/mod util;/)
    // The crate still builds.
    const check = Bun.spawnSync(['nice', '-n', '19', 'cargo', 'check', '-q', '-j', '2', '--offline'], {
      cwd: dir,
      env: { ...process.env, CARGO_TARGET_DIR: join(dir, 'target') },
    })
    expect(check.stderr.toString()).toBe('')
    expect(check.exitCode).toBe(0)
  }, 120_000)
})

const TSC = join(import.meta.dir, '../../../node_modules/.bin/tsc')

/** tsc over the fixture: '' when it compiles. */
function tscErrors(): string {
  write(
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        paths: { 'src/*': ['./src/*'] },
        module: 'esnext',
        moduleResolution: 'bundler',
        target: 'es2022',
        strict: true,
        noEmit: true,
        experimentalDecorators: true,
        types: [],
      },
      include: ['src'],
    }),
  )
  const run = Bun.spawnSync([TSC, '-p', join(dir, 'tsconfig.json')], { cwd: dir })
  return run.stdout.toString() + run.stderr.toString()
}

describe('declaration moves, TypeScript, more', () => {
  test('an importer through the src/* alias follows the moved declaration', async () => {
    write('src/a.ts', 'export function foo() {\n  return 1\n}\n\nexport const keep = 2\n')
    write('src/main.ts', "import { foo, keep } from 'src/a.js'\nexport const v = foo() + keep\n")
    expect(tscErrors()).toBe('')
    await refactor({ operation: 'move', symbol: 'foo', from: 'src/a.ts', to: 'src/b.ts' })
    expect(tscErrors()).toBe('')
    expect(read('src/main.ts')).toContain("from 'src/b.js'")
  })

  test('a barrel that re-exports the source with `export *` still exports the moved name', async () => {
    write('src/a.ts', 'export function foo() {\n  return 1\n}\n\nexport const keep = 2\n')
    write('src/index.ts', "export * from './a.js'\n")
    write('src/main.ts', "import { foo } from './index.js'\nexport const v = foo()\n")
    expect(tscErrors()).toBe('')
    const text = await refactor({ operation: 'move', symbol: 'foo', from: 'src/a.ts', to: 'src/b.ts' })
    expect(text).toContain('src/index.ts')
    expect(tscErrors()).toBe('')
  })

  test('a default export naming the moved declaration keeps compiling, or the move is refused', async () => {
    write('src/a.ts', 'export function foo() {\n  return 1\n}\n\nexport const keep = 2\n\nexport default foo\n')
    write('src/main.ts', "import f from './a.js'\nexport const v = f()\n")
    expect(tscErrors()).toBe('')
    await refactor({ operation: 'move', symbol: 'foo', from: 'src/a.ts', to: 'src/b.ts' }).catch(() => undefined)
    expect(tscErrors()).toBe('')
  })

  test('a declaration using a private helper and used by what stays', async () => {
    write(
      'src/a.ts',
      "import { join } from './path.js'\n\nconst SEP = '/'\n\nexport function foo(a: string) {\n  return join(a, SEP)\n}\n\nexport function keep() {\n  return foo('x')\n}\n",
    )
    write('src/path.ts', 'export const join = (a: string, b: string) => a + b\n')
    expect(tscErrors()).toBe('')
    await refactor({ operation: 'move', symbol: 'foo', from: 'src/a.ts', to: 'src/b.ts' })
    expect(tscErrors()).toBe('')
  })

  test('a type-only importer and an aliased import follow', async () => {
    write('src/a.ts', 'export type Opts = { a: number }\n\nexport const keep = 2\n')
    write('src/main.ts', "import type { Opts as O } from './a.js'\nimport { keep } from './a.js'\nexport const v: O = { a: keep }\n")
    expect(tscErrors()).toBe('')
    await refactor({ operation: 'move', symbol: 'Opts', from: 'src/a.ts', to: 'src/types.ts' })
    expect(tscErrors()).toBe('')
  })

  test('reexport keeps every importer compiling with no importer edit', async () => {
    write('src/a.ts', 'export function foo() {\n  return 1\n}\n\nexport function keep() {\n  return foo()\n}\n')
    write('src/main.ts', "import { foo } from './a.js'\nexport const v = foo()\n")
    await refactor({ operation: 'move', symbol: 'foo', from: 'src/a.ts', to: 'src/b.ts', reexport: true })
    expect(read('src/main.ts')).toBe("import { foo } from './a.js'\nexport const v = foo()\n")
    expect(tscErrors()).toBe('')
  })
})

describe('declaration moves, TypeScript, re-exporters', () => {
  test('a named re-export `export { foo } from` follows the moved declaration', async () => {
    write('src/a.ts', 'export function foo() {\n  return 1\n}\n\nexport const keep = 2\n')
    write('src/index.ts', "export { foo, keep } from './a.js'\n")
    write('src/main.ts', "import { foo } from './index.js'\nexport const v = foo()\n")
    expect(tscErrors()).toBe('')
    await refactor({ operation: 'move', symbol: 'foo', from: 'src/a.ts', to: 'src/b.ts' })
    expect(tscErrors()).toBe('')
  })

  test('a namespace importer is at least reported', async () => {
    write('src/a.ts', 'export function foo() {\n  return 1\n}\n\nexport const keep = 2\n')
    write('src/main.ts', "import * as A from './a.js'\nexport const v = A.foo()\n")
    const text = await refactor({ operation: 'move', symbol: 'foo', from: 'src/a.ts', to: 'src/b.ts' }).catch(e => String(e))
    const compiles = tscErrors() === ''
    expect(compiles || /src\/main\.ts/.test(text)).toBe(true)
  })
})

describe('case-only rename on a case-insensitive disk (macOS, Windows)', () => {
  test('resolveMove lets it through (sameFile), and the commit writes it', async () => {
    const { getFsImplementation, setFsImplementation } = await import('src/shared/fs/fsOperations.js')
    const { readdirSync } = await import('fs')
    const { basename, dirname } = await import('path')
    write('src/Foo.ts', 'export const a = 1\n')
    write('src/main.ts', "import { a } from './Foo.js'\n")
    // What APFS answers: a name that differs only in case exists, and is the
    // same file (the same inode).
    const real = getFsImplementation()
    const caseVariant = (path: string): string | undefined => {
      try {
        const name = readdirSync(dirname(path)).find(n => n.toLowerCase() === basename(path).toLowerCase())
        return name === undefined ? undefined : join(dirname(path), name)
      } catch {
        return undefined
      }
    }
    setFsImplementation({
      ...real,
      existsSync(path: string): boolean {
        return real.existsSync(path) || caseVariant(path) !== undefined
      },
      statSync(path: string) {
        return real.existsSync(path) ? real.statSync(path) : real.statSync(caseVariant(path) ?? path)
      },
    })
    try {
      await refactor({ operation: 'move', from: 'src/Foo.ts', to: 'src/foo.ts' })
    } finally {
      setOriginalFsImplementation()
    }
    expect(readdirSync(join(dir, 'src')).sort()).toEqual(['foo.ts', 'main.ts'])
    expect(read('src/main.ts')).toBe("import { a } from './foo.js'\n")
  })
})

/**
 * `go vet` over the fixture, on the shared build cache as go.test.ts runs it:
 * a fresh cache compiles the standard library first, past 5 s on a CI runner.
 */
function goVet(): { exitCode: number | null; stderr: string } {
  const run = Bun.spawnSync(['go', 'vet', './...'], {
    cwd: dir,
    env: { ...process.env, GOWORK: 'off', GOTOOLCHAIN: 'local', GOFLAGS: '-mod=mod' },
  })
  return { exitCode: run.exitCode, stderr: run.stderr.toString() }
}

describe('declaration moves, Go and Python, compiled', () => {
  test.skipIf(!hasGo)('Go, same package: the imports on both sides still compile', async () => {
    write('go.mod', 'module example.com/m\n\ngo 1.22\n')
    write(
      'a/a.go',
      'package a\n\nimport (\n\t"fmt"\n\t"strings"\n)\n\n// Upper shouts.\nfunc Upper(s string) string {\n\treturn strings.ToUpper(s)\n}\n\nfunc Show(s string) string {\n\treturn fmt.Sprint(Upper(s))\n}\n',
    )
    await refactor({ operation: 'move', symbol: 'Upper', from: 'a/a.go', to: 'a/upper.go' })
    expect(goVet()).toEqual({ exitCode: 0, stderr: '' })
  }, 120_000)

  test.skipIf(!hasGo)('Go, another package: callers follow and it compiles', async () => {
    write('go.mod', 'module example.com/m\n\ngo 1.22\n')
    write('a/a.go', 'package a\n\nimport "strings"\n\nfunc Upper(s string) string {\n\treturn strings.ToUpper(s)\n}\n\nfunc Keep() {}\n')
    write('b/b.go', 'package b\n\nfunc init() {}\n')
    write('main.go', 'package main\n\nimport "example.com/m/a"\n\nfunc main() {\n\t_ = a.Upper("x")\n\ta.Keep()\n}\n')
    await refactor({ operation: 'move', symbol: 'Upper', from: 'a/a.go', to: 'b/upper.go' })
    expect(goVet()).toEqual({ exitCode: 0, stderr: '' })
  }, 120_000)

  test.skipIf(!hasPython3)('Python: a function used by what stays, moved to a new module, still imports', async () => {
    write('app/__init__.py', '')
    write('app/a.py', 'import os\n\n\ndef foo():\n    return os.sep\n\n\ndef keep():\n    return foo()\n')
    write('app/main.py', 'from app.a import foo, keep\n\nprint(foo(), keep())\n')
    await refactor({ operation: 'move', symbol: 'foo', from: 'app/a.py', to: 'app/b.py' })
    const run = Bun.spawnSync(['python3', '-c', 'import app.main'], { cwd: dir })
    expect(run.stderr.toString()).toBe('')
    expect(run.exitCode).toBe(0)
  })

  // The move used to take `def items(⏎    page=1,` alone: the decorator stayed
  // to decorate `health`, and the body stayed headless in the source.
  test.skipIf(!hasPython3)('Python: a route with its decorator and signature over several lines runs on both sides', async () => {
    const head = ['ROUTES = {}', '', '', 'def route(path, methods=("GET",)):', '    def add(fn):', '        ROUTES[path] = fn', '        return fn', '', '    return add', '', '']
    const items = ['@route(', '    "/items",', '    methods=("GET", "HEAD"),', ')', 'def items(', '    page=1,', '):', '    """One page of them."""', '    return page', '']
    const health = ['', '', '@route("/health")', 'def health():', '    return "ok"', '']
    write('app/__init__.py', '')
    write('app/routes.py', [...head, ...items, ...health].join('\n'))
    await refactor({ operation: 'move', symbol: 'items', from: 'app/routes.py', to: 'app/items.py' })
    expect(read('app/items.py')).toContain(items.join('\n'))
    const check = 'import app.items, app.routes as r; print(sorted((p, f()) for p, f in r.ROUTES.items()))'
    const run = Bun.spawnSync(['python3', '-c', check], { cwd: dir })
    expect(run.stderr.toString()).toBe('')
    expect(run.stdout.toString()).toBe("[('/health', 'ok'), ('/items', 1)]\n")
  })
})

describe('declaration moves, attributes', () => {
  test.skipIf(!hasCargo)('Rust: a struct takes its #[derive] along and the crate builds', async () => {
    write('Cargo.toml', '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n')
    write('src/lib.rs', 'pub mod a;\npub mod b;\n')
    write('src/a.rs', '/// A point.\n#[derive(Debug, Clone)]\npub struct Point {\n    pub x: i32,\n}\n\npub fn keep() -> Point {\n    Point { x: 1 }.clone()\n}\n')
    write('src/b.rs', '')
    await refactor({ operation: 'move', symbol: 'Point', from: 'src/a.rs', to: 'src/b.rs' })
    expect(read('src/b.rs')).toContain('#[derive(Debug, Clone)]')
    expect(read('src/a.rs')).not.toContain('#[derive')
    const check = Bun.spawnSync(['nice', '-n', '19', 'cargo', 'check', '-q', '-j', '2', '--offline'], {
      cwd: dir,
      env: { ...process.env, CARGO_TARGET_DIR: join(dir, 'target') },
    })
    expect(check.stderr.toString()).toBe('')
  }, 120_000)

  test('TypeScript: a documented, decorated class takes doc and decorator', async () => {
    write('src/a.ts', "const dec = () => (t: unknown) => t\n\n/** Foo. */\n@dec()\nexport class Foo {}\n\nexport const keep = 1\n")
    await refactor({ operation: 'move', symbol: 'Foo', from: 'src/a.ts', to: 'src/foo.ts' }).catch(() => undefined)
    // Moved whole, or refused and left as it was.
    const source = read('src/a.ts')
    expect(source.includes('@dec()') === source.includes('class Foo')).toBe(true)
  })
})

describe('preview, exclude and approval drift', () => {
  test('a site excluded by id from a preview stays as it was', async () => {
    write('src/a.ts', 'export const a = 1\n')
    write('src/m1.ts', "import { a } from './a.js'\n")
    write('src/m2.ts', "import { a } from './a.js'\n")
    const preview = await refactor({ operation: 'move', from: 'src/a.ts', to: 'src/lib/a.ts', mode: 'preview' })
    const token = /sitesToken[^\w]*(\w+)/.exec(preview)![1]!
    const id = /(s\d+)[^\n]*src\/m1\.ts/.exec(preview)?.[1] ?? /src\/m1\.ts[^\n]*\n[^\n]*?(s\d+)/.exec(preview)![1]!
    await refactor({ operation: 'move', from: 'src/a.ts', to: 'src/lib/a.ts', exclude: [id], sitesToken: token })
    expect(read('src/m1.ts')).toBe("import { a } from './a.js'\n")
    expect(read('src/m2.ts')).toBe("import { a } from './lib/a.js'\n")
  })

  test('an importer that appears between the permission check and the call is refused', async () => {
    write('src/a.ts', 'export const a = 1\n')
    write('src/m1.ts', "import { a } from './a.js'\n")
    const context = makeContext()
    const input = { operation: 'move', from: 'src/a.ts', to: 'src/lib/a.ts' } as Input
    await runWithCwdOverride(dir, async () => {
      expect((await RefactorTool.checkPermissions(input, context)).behavior).toBe('allow')
      write('src/m2.ts', "import { a } from './a.js'\n")
      await expect(
        RefactorTool.call(input, context, (async () => ({ behavior: 'allow' })) as never, { uuid: randomUUID() } as never),
      ).rejects.toThrow('started referring')
    })
    expect(existsSync(join(dir, 'src/a.ts'))).toBe(true)
  })
})

describe('refusals before the permission prompt', () => {
  test('a declaration move the engine refuses asks nothing, and the call answers with the refusal', async () => {
    write('src/a.ts', 'export default function foo() {\n  return 1\n}\n\nexport const keep = 2\n')
    const input = { operation: 'move', symbol: 'foo', from: 'src/a.ts', to: 'src/b.ts' } as Input
    const context = makeContext('default')
    // checkPermissions threw "foo is the default export…": the harness logged
    // it, read it as passthrough, and in default mode asked the user for a
    // call that then failed with the same refusal.
    await runWithCwdOverride(dir, async () => {
      expect((await RefactorTool.checkPermissions(input, context)).behavior).toBe('allow')
      await expect(
        RefactorTool.call(input, context, (async () => ({ behavior: 'allow' })) as never, { uuid: randomUUID() } as never),
      ).rejects.toThrow('default export')
    })
    expect(read('src/a.ts')).toContain('export default function foo')
    expect(existsSync(join(dir, 'src/b.ts'))).toBe(false)
  })
})
