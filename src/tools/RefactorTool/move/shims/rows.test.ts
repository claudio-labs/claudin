// Each language's `reexport` row end to end: a file (or a Go package) moves,
// its importers stay as they were, and the project still builds or runs with
// its own toolchain — skipped where the toolchain is not installed.

import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'

import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import { RefactorTool } from 'src/tools/RefactorTool/RefactorTool.js'
import { hasToolchain } from 'src/tools/RefactorTool/__testutils__/fixtures.js'

// Each test compiles or runs a toolchain over a fresh fixture: a cold cache on
// a CI runner takes past the 5 s default (go vet did, PR #404).
setDefaultTimeout(120_000)

beforeAll(() => {
  setOriginalFsImplementation()
})

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-shims-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function makeContext(): ToolUseContext {
  const toolPermissionContext = { ...getEmptyToolPermissionContext(), mode: 'bypassPermissions' as const }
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

async function moveWithReexport(from: string, to: string): Promise<string> {
  const input = { operation: 'move', moves: [{ from, to }], reexport: true } as unknown as Input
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

/** Runs a toolchain in the fixture at nice 19; '' on success, its output otherwise. */
function run(cmd: string[], env: Record<string, string> = {}): string {
  const result = Bun.spawnSync(['nice', '-n', '19', ...cmd], { cwd: dir, env: { ...process.env, ...env } })
  return result.exitCode === 0 ? '' : `${result.stdout.toString()}${result.stderr.toString()}`
}

describe.skipIf(!hasToolchain('python3', '--version'))('Python', () => {
  test('a stub module imports the new one, private names and __all__ included', async () => {
    write('app/__init__.py', '')
    write('app/util/__init__.py', '')
    write('app/text/__init__.py', '')
    write(
      'app/util/format.py',
      '__all__ = ["shout"]\n\n_CACHE: dict[str, int] = {}\n\n\ndef shout(s: str) -> str:\n    return s.upper()\n\n\ndef _helper() -> int:\n    return 1\n',
    )
    const main = 'from app.util.format import shout, _helper\nfrom app.util.format import *\n\nprint(shout("hi"), _helper())\n'
    write('app/main.py', main)

    const text = await moveWithReexport('app/util/format.py', 'app/text/format.py')

    expect(read('app/main.py')).toBe(main)
    expect(read('app/util/format.py')).toBe(
      'from app.text.format import *  # noqa: F401,F403\nfrom app.text.format import _CACHE as _CACHE, _helper as _helper  # noqa: F401\nfrom app.text.format import __all__ as __all__  # noqa: F401\n',
    )
    expect(text).toContain('app/util/format.py re-exports app/text/format.py')
    expect(run(['python3', '-I', '-c', 'import sys; sys.path.insert(0, "."); import app.main'])).toBe('')
    // Strict re-exports: a name imported `as` itself is re-exported, so the importers type-check too.
    if (hasToolchain('mypy', '--version')) {
      expect(run(['mypy', '--no-implicit-reexport', '--cache-dir', join(dir, '.mypy_cache'), 'app'])).toBe('')
    }
  })
})

describe.skipIf(!hasToolchain('go', 'version'))('Go', () => {
  const GO_MOD = 'module example.com/demo\n\ngo 1.21\n'
  /** The shared build cache, as go.test.ts runs go: a fresh one compiles the standard library first. */
  const GO_ENV = { GOFLAGS: '-mod=mod', GOWORK: 'off', GOTOOLCHAIN: 'local' }

  test('a stub package at the old path aliases the moved API, and the module builds', async () => {
    write('go.mod', GO_MOD)
    write(
      'internal/util/util.go',
      'package util\n\nimport "strings"\n\nconst Max = 3\n\ntype Opts struct{ N int }\n\nfunc (o Opts) Twice() int { return o.N * 2 }\n\nfunc Trim(s string) string { return strings.TrimSpace(s) }\n',
    )
    const main = 'package main\n\nimport (\n\t"fmt"\n\n\t"example.com/demo/internal/util"\n)\n\nfunc main() {\n\tfmt.Println(util.Trim(" x "), util.Max, util.Opts{N: 2}.Twice())\n}\n'
    write('cmd/app/main.go', main)

    const text = await moveWithReexport('internal/util', 'internal/text')

    expect(read('cmd/app/main.go')).toBe(main)
    expect(read('internal/util/util.go')).toBe(
      'package util\n\nimport moved "example.com/demo/internal/text"\n\ntype Opts = moved.Opts\nconst Max = moved.Max\nvar Trim = moved.Trim\n',
    )
    expect(text).toContain('internal/util/util.go aliases internal/text')
    expect(run(['go', 'build', './...'], GO_ENV)).toBe('')
  })

  test('a package exporting a variable has its importers rewritten instead', async () => {
    write('go.mod', GO_MOD)
    write('internal/util/util.go', 'package util\n\nvar Counter int\n')
    write('cmd/app/main.go', 'package main\n\nimport "example.com/demo/internal/util"\n\nfunc main() { util.Counter++ }\n')

    const text = await moveWithReexport('internal/util', 'internal/text')

    expect(read('cmd/app/main.go')).toContain('"example.com/demo/internal/text"')
    expect(existsSync(join(dir, 'internal/util'))).toBe(false)
    expect(text).toContain('it exports variables (Counter), which an alias would copy')
    expect(run(['go', 'build', './...'], GO_ENV)).toBe('')
  })
})

describe.skipIf(!hasToolchain('gcc', '--version'))('C', () => {
  test('a header stub includes the new header', async () => {
    write('include/util/format.h', '#pragma once\nstatic inline int twice(int x) { return 2 * x; }\n')
    const main = '#include "../include/util/format.h"\n\nint main(void) { return twice(0); }\n'
    write('src/main.c', main)

    await moveWithReexport('include/util/format.h', 'include/text/format.h')

    expect(read('src/main.c')).toBe(main)
    expect(read('include/util/format.h')).toBe('#include "../text/format.h"\n')
    expect(run(['gcc', '-fsyntax-only', 'src/main.c'])).toBe('')
  })
})

describe.skipIf(!hasToolchain('ruby', '--version'))('Ruby', () => {
  test('a stub requires the new file relative to itself', async () => {
    write('lib/app/format.rb', "module Fmt\n  def self.go\n    'ok'\n  end\nend\n")
    const main = "require_relative 'format'\nputs Fmt.go\n"
    write('lib/app/main.rb', main)

    await moveWithReexport('lib/app/format.rb', 'lib/app/text/format.rb')

    expect(read('lib/app/main.rb')).toBe(main)
    expect(read('lib/app/format.rb')).toBe("require_relative 'text/format'\n")
    expect(run(['ruby', 'lib/app/main.rb'])).toBe('')
  })
})

describe.skipIf(!hasToolchain('lua', '-v'))('Lua', () => {
  test('a stub returns the new module, named under the same root', async () => {
    write('app/util/format.lua', 'return { go = function() return "ok" end }\n')
    const main = 'local format = require("app.util.format")\nassert(format.go() == "ok")\n'
    write('app/main.lua', main)

    await moveWithReexport('app/util/format.lua', 'app/text/format.lua')

    expect(read('app/main.lua')).toBe(main)
    expect(read('app/util/format.lua')).toBe('return require("app.text.format")\n')
    expect(run(['lua', '-e', 'package.path = "./?.lua;" .. package.path', 'app/main.lua'])).toBe('')
  })
})

describe.skipIf(!hasToolchain('javac', '-version'))('Java', () => {
  test('no alias exists: the importers are rewritten, the result says why, and it compiles', async () => {
    const J = 'src/main/java/com/acme'
    write(`${J}/util/Strings.java`, 'package com.acme.util;\n\npublic class Strings {\n  public static String trim(String s) { return s.trim(); }\n}\n')
    write(`${J}/app/App.java`, 'package com.acme.app;\n\nimport com.acme.util.Strings;\n\npublic class App {\n  String v = Strings.trim(" x ");\n}\n')

    const text = await moveWithReexport(`${J}/util/Strings.java`, `${J}/text/Strings.java`)

    expect(read(`${J}/app/App.java`)).toContain('import com.acme.text.Strings;')
    expect(existsSync(join(dir, `${J}/util/Strings.java`))).toBe(false)
    expect(text).toContain('Java and Groovy have no alias for a class in another package; 1 importer rewritten')
    expect(run(['javac', '-d', join(dir, 'out'), `${J}/app/App.java`, `${J}/text/Strings.java`])).toBe('')
  })
})

describe.skipIf(!hasToolchain('bash', '--version'))('shell', () => {
  test('a stub sources the new file from its own directory', async () => {
    write('scripts/lib/util.sh', 'greet() { echo hi; }\n')
    const run_sh = 'source scripts/lib/util.sh\ngreet\n'
    write('scripts/run.sh', run_sh)

    await moveWithReexport('scripts/lib/util.sh', 'scripts/common/util.sh')

    expect(read('scripts/run.sh')).toBe(run_sh)
    expect(read('scripts/lib/util.sh')).toBe('source "$(dirname "${BASH_SOURCE[0]}")/../common/util.sh"\n')
    expect(run(['bash', 'scripts/run.sh'])).toBe('')
  })
})
