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
import { phpDeclarationAdapter } from 'src/tools/RefactorTool/declarations/adapters/php.js'
import { DISK } from 'src/tools/RefactorTool/references/index.js'
import { DEFAULT_RESOLVERS } from 'src/tools/RefactorTool/references/registry.js'

beforeAll(() => {
  setOriginalFsImplementation()
})

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-decl-php-'))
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
  const extracted = extractBlocks(text, 'php', symbols, from)
  if ('error' in extracted) throw new Error(extracted.error)
  const destPath = join(dir, to)
  return phpDeclarationAdapter.plan({
    root: dir,
    lang: 'php',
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
  }
}

const SOURCE = lines(
  '<?php',
  '',
  'declare(strict_types=1);',
  '',
  'namespace App;',
  '',
  'use App\\Io\\Reader;',
  'use function App\\Io\\read;',
  '',
  'const LIMIT = 3;',
  '',
  '/**',
  ' * Parses $s.',
  ' */',
  'function parse(string $s): int',
  '{',
  '    return read($s) + LIMIT + helper() + Sub\\depth() + (new Reader())->size() + (new Opts())->width;',
  '}',
  '',
  'function helper(): int',
  '{',
  '    return 1;',
  '}',
  '',
  'function keep(): int',
  '{',
  "    return parse('x');",
  '}',
  '',
)

const PARSE_BLOCK = [
  '/**',
  ' * Parses $s.',
  ' */',
  'function parse(string $s): int',
  '{',
  '    return read($s) + LIMIT + helper() + \\App\\Sub\\depth() + (new Reader())->size() + (new Opts())->width;',
  '}',
  '',
]

function writeTree(): void {
  write('composer.json', JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'src/' }, files: ['src/text.php'] } }))
  write('src/text.php', SOURCE)
  write('src/Opts.php', '<?php\n\nnamespace App;\n\nclass Opts\n{\n    public int $width = 1;\n}\n')
  write(
    'src/Http/Controller.php',
    "<?php\n\nnamespace App\\Http;\n\nuse function App\\parse;\nuse function App\\keep;\n\nfunction handle(): int\n{\n    return parse('a') + keep() + \\App\\parse('b');\n}\n",
  )
  write('src/boot.php', "<?php\n\nnamespace App;\n\nfunction boot(): int\n{\n    return parse('c');\n}\n")
  write('src/Hooks.php', "<?php\n\nnamespace App\\Hooks;\n\n$cb = 'App\\parse';\n")
  write('config/services.yaml', 'handler: App\\parse\n')
}

const IMPORTERS = ['src/Http/Controller.php', 'src/boot.php', 'src/Hooks.php', 'config/services.yaml']

describe('php declaration moves', () => {
  test('to another namespace: the uses it needs, its relative names qualified, importers re-pointed', () => {
    writeTree()
    const result = plan('src/text.php', 'src/Parse/functions.php', ['parse'], { candidates: IMPORTERS })
    expect(result.destination).toBe(
      lines(
        '<?php',
        '',
        'declare(strict_types=1);',
        '',
        'namespace App\\Parse;',
        '',
        'use App\\Io\\Reader;',
        'use App\\Opts;',
        'use function App\\helper;',
        'use function App\\Io\\read;',
        'use const App\\LIMIT;',
        '',
        ...PARSE_BLOCK,
      ),
    )
    expect(result.source).toBe(
      lines(
        '<?php',
        '',
        'declare(strict_types=1);',
        '',
        'namespace App;',
        '',
        'use function App\\Parse\\parse;',
        '',
        'const LIMIT = 3;',
        '',
        'function helper(): int',
        '{',
        '    return 1;',
        '}',
        '',
        'function keep(): int',
        '{',
        "    return parse('x');",
        '}',
        '',
      ),
    )
    expect(result.importer('src/Http/Controller.php')).toBe(
      "<?php\n\nnamespace App\\Http;\n\nuse function App\\Parse\\parse;\nuse function App\\keep;\n\nfunction handle(): int\n{\n    return parse('a') + keep() + \\App\\Parse\\parse('b');\n}\n",
    )
    expect(result.importer('src/boot.php')).toBe(
      "<?php\n\nnamespace App;\n\nuse function App\\Parse\\parse;\n\nfunction boot(): int\n{\n    return parse('c');\n}\n",
    )
    expect(result.importer('src/Hooks.php')).toBe("<?php\n\nnamespace App\\Hooks;\n\n$cb = 'App\\Parse\\parse';\n")
    expect(result.importer('config/services.yaml')).toBe('handler: App\\Parse\\parse\n')
    expect(result.warnings).toEqual([
      'PSR-4 does not autoload functions: add src/Parse/functions.php to "autoload.files" in composer.json, next to src/text.php, then run composer dump-autoload.',
    ])
  })

  test('within the namespace: only the uses move, and no importer changes', () => {
    writeTree()
    const result = plan('src/text.php', 'src/parsing.php', ['parse'], { candidates: IMPORTERS })
    expect(result.destination).toBe(
      lines(
        '<?php',
        '',
        'declare(strict_types=1);',
        '',
        'namespace App;',
        '',
        'use App\\Io\\Reader;',
        'use function App\\Io\\read;',
        '',
        ...PARSE_BLOCK.map(line => line.replace('\\App\\Sub\\depth', 'Sub\\depth')),
      ),
    )
    expect(result.source).not.toContain('use ')
    expect(result.importerEdits).toEqual([])
  })

  test('an existing destination: its use of the moved function goes, the missing uses join its block', () => {
    writeTree()
    write(
      'src/Parse/functions.php',
      "<?php\n\nnamespace App\\Parse;\n\nuse App\\Opts;\nuse function App\\parse;\n\nfunction other(): int\n{\n    return parse('o');\n}\n",
    )
    const result = plan('src/text.php', 'src/Parse/functions.php', ['parse'])
    expect(result.destination).toBe(
      lines(
        '<?php',
        '',
        'namespace App\\Parse;',
        '',
        'use App\\Opts;',
        'use App\\Io\\Reader;',
        'use function App\\helper;',
        'use function App\\Io\\read;',
        'use const App\\LIMIT;',
        '',
        'function other(): int',
        '{',
        "    return parse('o');",
        '}',
        '',
        ...PARSE_BLOCK,
      ),
    )
  })

  test('global functions stay global, and the warning says how the new file gets loaded', () => {
    write('lib/helpers.php', '<?php\n\nfunction slug(string $s): string\n{\n    return $s;\n}\n\nfunction keep(): int\n{\n    return 1;\n}\n')
    write('lib/use.php', "<?php\n\necho slug('x');\n")
    const result = plan('lib/helpers.php', 'lib/strings.php', ['slug'], { candidates: ['lib/use.php'] })
    expect(result.destination).toBe('<?php\n\nfunction slug(string $s): string\n{\n    return $s;\n}\n')
    expect(result.source).toBe('<?php\n\nfunction keep(): int\n{\n    return 1;\n}\n')
    expect(result.importerEdits).toEqual([])
    expect(result.warnings).toEqual([
      'PSR-4 does not autoload functions: make sure lib/strings.php is loaded (a require, or composer.json "autoload.files") wherever lib/helpers.php was.',
    ])
  })

  test('refused: a re-export, and a function leaving the global namespace', () => {
    write('lib/helpers.php', '<?php\n\nfunction slug(): int\n{\n    return 1;\n}\n')
    write('lib/Text.php', '<?php\n\nnamespace Lib;\n\nfunction other(): int\n{\n    return 1;\n}\n')
    expect(planOf('lib/helpers.php', 'lib/strings.php', ['slug'], { reexport: true })).toEqual({
      error: 'Refactor: PHP has no re-export: a function is imported from the namespace it is declared in. Move without `reexport`, and the files that import it are rewritten.',
    })
    expect(planOf('lib/helpers.php', 'lib/Text.php', ['slug'])).toEqual({
      error: 'Refactor: the moved functions would go from the global namespace to Lib, and every unqualified call to them would change meaning; give lib/helpers.php a namespace first.',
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
    const decision = await checkMoveDeclarationsPermissions(request, context, [phpDeclarationAdapter])
    if (decision.behavior !== 'allow') throw new Error(`not allowed: ${decision.behavior}`)
    return runMoveDeclarations(request, context, randomUUID(), [phpDeclarationAdapter])
  })
}

test('php, end to end through the engine', async () => {
  writeTree()
  const { output } = await move({ symbols: ['parse'], from: 'src/text.php', to: 'src/Parse/functions.php', reexport: false })
  expect(read('src/Parse/functions.php')).toBe(
    lines('<?php', '', 'declare(strict_types=1);', '', 'namespace App\\Parse;', '', 'use App\\Io\\Reader;', 'use App\\Opts;', 'use function App\\helper;', 'use function App\\Io\\read;', 'use const App\\LIMIT;', '', ...PARSE_BLOCK),
  )
  expect(read('src/boot.php')).toContain('use function App\\Parse\\parse;\n')
  expect(read('src/Http/Controller.php')).toContain("use function App\\Parse\\parse;\nuse function App\\keep;\n")
  if (output.type !== 'declarations') throw new Error(output.type)
  expect(output.text.split('\n').slice(0, 2)).toEqual([
    'Moved parse: src/text.php → src/Parse/functions.php (new file), 7 line(s).',
    'Rewrote 5 import(s) in 4 other file(s):',
  ])
})
