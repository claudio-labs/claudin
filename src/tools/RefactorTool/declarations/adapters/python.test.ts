import { spawnSync } from 'child_process'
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
import { pythonDeclarationAdapter } from 'src/tools/RefactorTool/declarations/adapters/python.js'
import { DISK } from 'src/tools/RefactorTool/references/index.js'
import { DEFAULT_RESOLVERS } from 'src/tools/RefactorTool/references/registry.js'

beforeAll(() => {
  setOriginalFsImplementation()
})

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-decl-py-'))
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

/** The adapter's plan for moving `symbols` from `from` to `to`, built the way the engine builds it. */
function plan(from: string, to: string, symbols: string[], options: { reexport?: boolean; candidates?: string[] } = {}) {
  const text = read(from)
  const extracted = extractBlocks(text, 'python', symbols, from)
  if ('error' in extracted) throw new Error(extracted.error)
  const destPath = join(dir, to)
  const result = pythonDeclarationAdapter.plan({
    root: dir,
    lang: 'python',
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
  if ('error' in result) throw new Error(result.error)
  return {
    ...result,
    importer: (rel: string): string => applyEdits(read(rel), result.importerEdits.filter(edit => edit.file === join(dir, rel))),
    skippedIn: (rel: string) => result.skipped.filter(s => s.file === join(dir, rel)).map(s => s.reason),
  }
}

const SOURCE = lines(
  '"""Text helpers."""',
  'from __future__ import annotations',
  '',
  'import os',
  'from typing import Any',
  'from .pad import pad',
  '',
  '__all__ = ["keep"]',
  '',
  'LIMIT = 10',
  '',
  '',
  'def parse(s: str) -> Any:',
  '    """Parse s."""',
  '    return pad(os.sep + s)[:LIMIT]',
  '',
  '',
  'class Opts:',
  '    width: int = LIMIT',
  '',
  '',
  'def keep():',
  '    return parse("x")',
  '',
)

function writeApp(): void {
  write('pyproject.toml', '[project]\nname = "app"\n')
  write('app/__init__.py', '')
  write('app/pad.py', 'def pad(s):\n    return s\n')
  write('app/a.py', SOURCE)
}

describe('python declaration moves', () => {
  test('a new module in another package: imports copied and re-based, leftovers cleaned, importers re-pointed', () => {
    writeApp()
    write('app/use.py', 'from app.a import parse, keep\n\nprint(parse("y"), keep())\n')
    write('app/views.py', 'from .a import Opts as O\n\nO()\n')
    write('app/mod.py', 'import app.a\n\napp.a.parse("z")\napp.a.keep()\n')
    write('tests/test_a.py', 'from unittest import mock\n\n\n@mock.patch("app.a.parse")\n@mock.patch("app.a.keep")\ndef test(k, p):\n    pass\n')
    const result = plan('app/a.py', 'app/text/parse.py', ['parse', 'Opts'], {
      candidates: ['app/use.py', 'app/views.py', 'app/mod.py', 'tests/test_a.py'],
    })

    expect(result.destination).toBe(
      lines(
        'from __future__ import annotations',
        '',
        'import os',
        'from typing import Any',
        'from ..pad import pad',
        'from ..a import LIMIT',
        '',
        '',
        'def parse(s: str) -> Any:',
        '    """Parse s."""',
        '    return pad(os.sep + s)[:LIMIT]',
        '',
        '',
        'class Opts:',
        '    width: int = LIMIT',
        '',
      ),
    )
    expect(result.source).toBe(
      lines(
        '"""Text helpers."""',
        'from __future__ import annotations',
        '',
        'from .text.parse import parse',
        '',
        '__all__ = ["keep"]',
        '',
        'LIMIT = 10',
        '',
        '',
        'def keep():',
        '    return parse("x")',
        '',
      ),
    )
    expect(result.importer('app/use.py')).toBe('from app.a import keep\nfrom app.text.parse import parse\n\nprint(parse("y"), keep())\n')
    expect(result.importer('app/views.py')).toBe('from .text.parse import Opts as O\n\nO()\n')
    expect(result.importer('app/mod.py')).toBe('import app.a\nimport app.text.parse\n\napp.text.parse.parse("z")\napp.a.keep()\n')
    expect(result.importer('tests/test_a.py')).toBe(
      'from unittest import mock\n\n\n@mock.patch("app.text.parse.parse")\n@mock.patch("app.a.keep")\ndef test(k, p):\n    pass\n',
    )
    expect(new Set(result.importerEdits.map(edit => edit.kind))).toEqual(new Set(['import', 'path']))
    expect(result.warnings).toEqual([
      'circular import: app/text/parse.py imports LIMIT from app/a.py, which imports parse from app/text/parse.py; whichever is imported first fails. Move LIMIT too, or import inside the functions that use them.',
    ])
  })

  test('what an importer binds whole is listed, not guessed: a star import, the module itself, an alias', () => {
    writeApp()
    write('app/star.py', 'from app.a import *\n\nparse("x")\n')
    write('app/whole.py', 'from app import a\n\na.parse("x")\n')
    write('app/aliased.py', 'import app.a as m\n\nm.parse("x")\nm.keep()\n')
    const result = plan('app/a.py', 'app/text.py', ['parse'], { candidates: ['app/star.py', 'app/whole.py', 'app/aliased.py'] })
    expect(result.importerEdits).toEqual([])
    expect(result.skippedIn('app/star.py')).toEqual(['a star import from app/a.py, and parse moved to app/text.py: import from there'])
    expect(result.skippedIn('app/whole.py')).toEqual(['binds the module a, and a.parse moved to app/text.py: import from there'])
    expect(result.skippedIn('app/aliased.py')).toEqual(['m.parse moved to app/text.py: import from there'])
  })

  test('`import pkg.src` used only for moved names re-points the import itself', () => {
    writeApp()
    write('app/mod.py', 'import app.a\n\napp.a.parse("z")\n')
    const result = plan('app/a.py', 'app/text.py', ['parse'], { candidates: ['app/mod.py'] })
    expect(result.importer('app/mod.py')).toBe('import app.text\n\napp.text.parse("z")\n')
  })

  test('reexport: the source imports every moved name back from the destination, and no importer changes', () => {
    writeApp()
    write('app/use.py', 'from app.a import parse, keep\n')
    const result = plan('app/a.py', 'app/text.py', ['parse', 'Opts'], { reexport: true, candidates: ['app/use.py'] })
    expect(result.source.split('\n').slice(0, 5)).toEqual([
      '"""Text helpers."""',
      'from __future__ import annotations',
      '',
      'from .text import parse, Opts  # re-exported',
      '',
    ])
    expect(result.importerEdits).toEqual([])
  })

  test('an existing destination: its import of the moved name goes, what it already binds is not repeated', () => {
    write('app/__init__.py', '')
    write('app/pad.py', 'def pad(s):\n    return s\n')
    write('app/a.py', 'import os\nfrom .pad import pad\n\n\ndef parse(s):\n    return pad(os.sep + s)\n\n\ndef keep():\n    return 1\n')
    write('app/text.py', 'import os\nfrom .a import parse\n\n\ndef other():\n    return parse(os.sep)\n')
    const result = plan('app/a.py', 'app/text.py', ['parse'])
    expect(result.destination).toBe(
      lines(
        'import os',
        'from .pad import pad',
        '',
        '',
        'def other():',
        '    return parse(os.sep)',
        '',
        '',
        'def parse(s):',
        '    return pad(os.sep + s)',
        '',
      ),
    )
    expect(result.source).toBe('def keep():\n    return 1\n')
    expect(result.warnings).toEqual([])
  })

  test('a name imported under a condition is not copied; the result says so', () => {
    write('app/__init__.py', '')
    write(
      'app/a.py',
      'from typing import TYPE_CHECKING\n\nif TYPE_CHECKING:\n    from app.model import Row\n\n\ndef parse(row: "Row"):\n    return row\n\n\ndef keep(row: Row):\n    return row\n',
    )
    const result = plan('app/a.py', 'app/b.py', ['parse'])
    expect(result.destination).toBe('def parse(row: "Row"):\n    return row\n')
    const masked = plan('app/a.py', 'app/b.py', ['keep'])
    expect(masked.warnings).toEqual(['the moved code uses Row, which app/a.py imports inside a block; import it in app/b.py by hand.'])
  })

  test('a module that only shares the source\'s name is left alone', () => {
    writeApp()
    write('lib/a.py', 'def parse():\n    pass\n')
    write('lib/use.py', 'from lib.a import parse\n')
    const result = plan('app/a.py', 'app/text.py', ['parse'], { candidates: ['lib/use.py'] })
    expect(result.importerEdits).toEqual([])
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
    const decision = await checkMoveDeclarationsPermissions(request, context, [pythonDeclarationAdapter])
    if (decision.behavior !== 'allow') throw new Error(`not allowed: ${decision.behavior}`)
    return runMoveDeclarations(request, context, randomUUID(), [pythonDeclarationAdapter])
  })
}

const PYTHON3 = Bun.which('python3')

describe('python declaration moves, end to end', () => {
  function writeGeometry(): void {
    write('app/__init__.py', '')
    write('app/a.py', 'import math\n\nSCALE = 2\n\n\ndef area(r):\n    return math.pi * r * r * SCALE\n\n\ndef keep():\n    return 1\n')
    write('app/use.py', 'from app.a import area, keep\n\n\ndef main():\n    return round(area(1), 2), keep()\n')
  }

  test('through the engine: the files written and the importer site reported', async () => {
    writeGeometry()
    const { output } = await move({ symbols: ['area'], from: 'app/a.py', to: 'app/geo/shapes.py', reexport: false })
    expect(read('app/a.py')).toBe('SCALE = 2\n\n\ndef keep():\n    return 1\n')
    expect(read('app/geo/shapes.py')).toBe('import math\nfrom app.a import SCALE\n\n\ndef area(r):\n    return math.pi * r * r * SCALE\n')
    expect(read('app/use.py')).toBe('from app.a import keep\nfrom app.geo.shapes import area\n\n\ndef main():\n    return round(area(1), 2), keep()\n')
    if (output.type !== 'declarations') throw new Error(output.type)
    expect(output.text.split('\n').slice(0, 3)).toEqual([
      'Moved area: app/a.py → app/geo/shapes.py (new file), 2 line(s).',
      'Rewrote 1 import(s) in 1 other file(s):',
      '  app/use.py  1',
    ])
  })

  test.skipIf(PYTHON3 === null)('the moved code runs under python3', async () => {
    writeGeometry()
    await move({ symbols: ['area'], from: 'app/a.py', to: 'app/geo/shapes.py', reexport: false })
    const run = spawnSync(PYTHON3!, ['-c', 'from app.use import main; print(main())'], { cwd: dir, encoding: 'utf8' })
    expect(run.stderr).toBe('')
    expect(run.stdout).toBe('(6.28, 1)\n')
  })
})
