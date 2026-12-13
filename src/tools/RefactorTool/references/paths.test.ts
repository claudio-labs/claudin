import { describe, expect, test } from 'bun:test'

import { type FakeMove, fakeMove, ROOT } from 'src/tools/RefactorTool/references/__testutils__/moveContext.js'
import { pathReferences, pathSearchTerms, SKIP_REASONS } from 'src/tools/RefactorTool/references/paths.js'
import type { FileReferences } from 'src/tools/RefactorTool/references/types.js'

const TSCONFIG = '{ "compilerOptions": { "paths": { "src/*": ["./src/*"] } } }'

// Fixture source, not a mock of this suite: split so the mockModuleTargets
// invariant, which reads `mock.module('…'` in test source, does not take it
// for one.
const MOCK_MODULE = 'mock.module'

/** Every edit names the text it replaces, and none overlaps the next. */
function expectWellFormed(source: string, refs: FileReferences): void {
  let cursor = 0
  for (const edit of refs.edits) {
    expect(source.slice(edit.offset, edit.offset + edit.before.length)).toBe(edit.before)
    expect(edit.offset).toBeGreaterThanOrEqual(cursor)
    cursor = edit.offset + edit.before.length
  }
}

/** The file's text after the move, with its references checked for shape on the way. */
function after(move: FakeMove, rel: string): string {
  const candidate = move.candidate(rel)
  const refs = pathReferences(candidate, move.ctx)
  expectWellFormed(candidate.source, refs)
  return move.rewritten(rel, refs)
}

function refsOf(move: FakeMove, rel: string): FileReferences {
  return pathReferences(move.candidate(rel), move.ctx)
}

describe('TS/JS specifiers', () => {
  test('an unmoved importer follows a moved file', () => {
    const move = fakeMove(
      { 'src/a/x.ts': 'export const x = 1\n', 'src/main.ts': "import { x } from './a/x.js'\n" },
      [['src/a/x.ts', 'src/b/x.ts']],
    )
    expect(after(move, 'src/main.ts')).toBe("import { x } from './b/x.js'\n")
    expect(refsOf(move, 'src/main.ts').edits.map(e => e.kind)).toEqual(['import'])
    // `reexport` keeps a reference pointing at a shim when every file it follows got one.
    expect(refsOf(move, 'src/main.ts').edits.map(e => e.targets)).toEqual([[`${ROOT}/src/a/x.ts`]])
  })

  test("a moved file's own relative imports are re-based from where it lands", () => {
    const move = fakeMove(
      {
        'src/a/x.ts': "import { y } from '../shared/y.js'\nimport { z } from './z.js'\nimport { w } from 'react'\n",
        'src/shared/y.ts': '',
        'src/a/z.ts': '',
      },
      [['src/a/x.ts', 'src/a/deep/x.ts']],
    )
    expect(after(move, 'src/a/x.ts')).toBe(
      "import { y } from '../../shared/y.js'\nimport { z } from '../z.js'\nimport { w } from 'react'\n",
    )
    // A moved file re-basing a path to what stays follows nothing that moved.
    expect(refsOf(move, 'src/a/x.ts').edits.every(e => e.targets === undefined)).toBe(true)
  })

  test('two files moving together keep the relative import between them', () => {
    const move = fakeMove(
      { 'src/a/x.ts': "import { y } from './y.js'\n", 'src/a/y.ts': '' },
      [
        ['src/a/x.ts', 'src/b/x.ts'],
        ['src/a/y.ts', 'src/b/y.ts'],
      ],
      [['src/a', 'src/b']],
    )
    expect(refsOf(move, 'src/a/x.ts').edits).toEqual([])
  })

  test('the src/ alias follows a tsconfig with comments, trailing commas and extends', () => {
    const files = {
      'tsconfig.base.json': '{\n  // shared\n  "compilerOptions": { "paths": { "src/*": ["./src/*"], }, },\n}\n',
      'tsconfig.json': '{ "extends": "./tsconfig.base", /* strict */ "compilerOptions": { "strict": true, }, }',
      'src/shared/y.ts': '',
      'src/tools/t.ts': "import { y } from 'src/shared/y.js'\n",
    }
    expect(after(fakeMove(files, [['src/shared/y.ts', 'src/common/y.ts']]), 'src/tools/t.ts')).toBe(
      "import { y } from 'src/common/y.js'\n",
    )
    // Out from under the alias's target, the specifier becomes relative.
    expect(after(fakeMove(files, [['src/shared/y.ts', 'lib/y.ts']]), 'src/tools/t.ts')).toBe(
      "import { y } from '../../lib/y.js'\n",
    )
  })

  test('an alias import in a moving file stays as it is', () => {
    const move = fakeMove(
      { 'tsconfig.json': TSCONFIG, 'src/shared/y.ts': '', 'src/tools/t.ts': "import { y } from 'src/shared/y.js'\n" },
      [['src/tools/t.ts', 'src/agent/t.ts']],
    )
    expect(refsOf(move, 'src/tools/t.ts').edits).toEqual([])
  })

  test('an alias that can no longer spell the target becomes relative from where the importer lands', () => {
    const move = fakeMove(
      { 'tsconfig.json': TSCONFIG, 'src/shared/y.ts': '', 'src/tools/t.ts': "import { y } from 'src/shared/y.js'\n" },
      [
        ['src/tools/t.ts', 'lib/tools/t.ts'],
        ['src/shared/y.ts', 'lib/shared/y.ts'],
      ],
    )
    expect(after(move, 'src/tools/t.ts')).toBe("import { y } from '../shared/y.js'\n")
  })

  test('a bare specifier names a package, never a file at the root', () => {
    const move = fakeMove(
      { 'events.ts': 'export {}\n', 'src/a.ts': "import { EventEmitter } from 'events'\n" },
      [['events.ts', 'lib/events.ts']],
    )
    expect(refsOf(move, 'src/a.ts').edits).toEqual([])
  })

  test('a directory move keeps .js, extensionless and index imports in their style', () => {
    const move = fakeMove(
      {
        'src/ui/index.ts': '',
        'src/ui/button.tsx': '',
        'src/main.ts':
          "import ui from './ui'\nimport { B } from './ui/button.js'\nimport { C } from './ui/button'\nimport x from './ui/index.js'\nimport d from './ui/'\n",
      },
      [
        ['src/ui/index.ts', 'src/view/index.ts'],
        ['src/ui/button.tsx', 'src/view/button.tsx'],
      ],
      [['src/ui', 'src/view']],
    )
    expect(after(move, 'src/main.ts')).toBe(
      "import ui from './view'\nimport { B } from './view/button.js'\nimport { C } from './view/button'\nimport x from './view/index.js'\nimport d from './view/'\n",
    )
  })

  test('a renamed index is named as a file, and an explicit .ts stays .ts', () => {
    const move = fakeMove(
      { 'src/ui/index.ts': '', 'src/a.ts': "import ui from './ui'\nimport u from './ui/index.ts'\n" },
      [['src/ui/index.ts', 'src/ui/main.ts']],
    )
    expect(after(move, 'src/a.ts')).toBe("import ui from './ui/main'\nimport u from './ui/main.ts'\n")
  })

  test('a .ts that becomes a .mts is spelled .mjs', () => {
    const move = fakeMove({ 'src/x.ts': '', 'src/a.ts': "import x from './x.js'\n" }, [['src/x.ts', 'src/esm/x.mts']])
    expect(after(move, 'src/a.ts')).toBe("import x from './esm/x.mjs'\n")
  })

  test('import(), require, export * from, typeof import() and mock.module keep their relative form', () => {
    const move = fakeMove(
      {
        'src/a/x.ts': '',
        'src/a/x.test.ts': [
          "export * from './x.js'",
          "const m = await import('./x.js')",
          "const r = require('./x.js')",
          "const p = require.resolve('./x.js')",
          "type T = typeof import('./x.js')",
          `${MOCK_MODULE}('./x.js', () => ({}))`,
          "jest.mock('./x.js')",
          "declare module './x.js' {}",
          '',
        ].join('\n'),
      },
      [['src/a/x.ts', 'src/b/x.ts']],
    )
    const text = after(move, 'src/a/x.test.ts')
    expect(text).not.toContain("'./x.js'")
    expect(text.match(/'\.\.\/b\/x\.js'/g)).toHaveLength(8)
  })

  test('a query suffix stays outside the rewrite', () => {
    const move = fakeMove({ 'src/logo.svg': '', 'src/a.ts': "import url from './logo.svg?url'\n" }, [
      ['src/logo.svg', 'src/assets/logo.svg'],
    ])
    expect(after(move, 'src/a.ts')).toBe("import url from './assets/logo.svg?url'\n")
  })

  test('a template specifier is listed as computed, never rewritten', () => {
    const source = 'const m = await import(`./x.js?t=${Date.now()}`)\n'
    const move = fakeMove({ 'src/x.ts': '', 'src/x.test.ts': source }, [['src/x.ts', 'src/b/x.ts']])
    const refs = refsOf(move, 'src/x.test.ts')
    expect(refs.edits).toEqual([])
    expect(refs.skipped).toEqual([
      { file: `${ROOT}/src/x.test.ts`, offset: source.indexOf('./x.js'), text: './x.js?t=${Date.now()}', reason: SKIP_REASONS.computed },
    ])
  })

  test('a template that cannot reach a moved file is not listed', () => {
    const move = fakeMove({ 'src/x.ts': '', 'src/a.ts': 'const m = await import(`./plugins/${name}.js`)\n' }, [
      ['src/x.ts', 'src/b/x.ts'],
    ])
    expect(refsOf(move, 'src/a.ts').skipped).toEqual([])
  })

  test('a .d.ts-only module keeps its relative specifier, even under the src/ alias', () => {
    const move = fakeMove(
      {
        'tsconfig.json': TSCONFIG,
        'src/stubs/missing.d.ts': '',
        'src/tools/t.ts': "import type { M } from '../stubs/missing.js'\n",
      },
      [['src/stubs/missing.d.ts', 'src/types/missing.d.ts']],
    )
    expect(after(move, 'src/tools/t.ts')).toBe("import type { M } from '../types/missing.js'\n")
  })

  test('a quote in a comment does not swallow the import after it', () => {
    const move = fakeMove(
      { 'src/a/x.ts': '', 'src/main.ts': "// don't touch\nimport { x } from './a/x.js'\n" },
      [['src/a/x.ts', 'src/b/x.ts']],
    )
    expect(after(move, 'src/main.ts')).toBe("// don't touch\nimport { x } from './b/x.js'\n")
  })

  test('a specifier inside a comment is not an import', () => {
    const source = "// import { x } from './a/x.js'\nexport {}\n"
    const move = fakeMove({ 'src/a/x.ts': '', 'src/main.ts': source }, [['src/a/x.ts', 'src/b/x.ts']])
    expect(refsOf(move, 'src/main.ts').edits).toEqual([])
  })

  test('/// <reference path> follows the declaration file', () => {
    const move = fakeMove(
      { 'src/types/globals.d.ts': '', 'src/main.ts': '/// <reference path="./types/globals.d.ts" />\n' },
      [['src/types/globals.d.ts', 'src/env/globals.d.ts']],
    )
    expect(after(move, 'src/main.ts')).toBe('/// <reference path="./env/globals.d.ts" />\n')
  })
})

describe('paths in code strings', () => {
  test('a string naming the file exactly keeps the base it resolved from', () => {
    const move = fakeMove(
      {
        'src/a/x.ts': '',
        'src/a/x.test.ts':
          "const text = readFileSync(join(import.meta.dir, 'x.ts'), 'utf8')\nconst f = Bun.file('src/a/x.ts')\nconst list = ['src/a/x.ts', 'src/a/y.ts']\n",
      },
      [['src/a/x.ts', 'src/b/x.ts']],
    )
    expect(after(move, 'src/a/x.test.ts')).toBe(
      "const text = readFileSync(join(import.meta.dir, '../b/x.ts'), 'utf8')\nconst f = Bun.file('src/b/x.ts')\nconst list = ['src/b/x.ts', 'src/a/y.ts']\n",
    )
    expect(refsOf(move, 'src/a/x.test.ts').edits.map(e => e.kind)).toEqual(['path', 'path', 'path'])
  })

  test("a root-level script's paths are cwd paths: they stay when the script moves", () => {
    const move = fakeMove(
      { 'build.ts': "const raw = readFileSync('src/data.json', 'utf8')\n", 'src/data.json': '{}' },
      [['build.ts', 'scripts/build.ts']],
    )
    expect(refsOf(move, 'build.ts').edits).toEqual([])
  })

  test('a path from the package root follows the file it names, relative to that root', () => {
    const files = {
      'packages/app/package.json': '{}',
      'packages/app/assets/logo.png': '',
      'packages/app/src/view.ts': "const logo = 'assets/logo.png'\n",
    }
    expect(after(fakeMove(files, [['packages/app/assets/logo.png', 'packages/app/static/logo.png']]), 'packages/app/src/view.ts')).toBe(
      "const logo = 'static/logo.png'\n",
    )
    // The holder moving inside its package leaves a package-relative path alone.
    expect(refsOf(fakeMove(files, [['packages/app/src/view.ts', 'packages/app/src/ui/view.ts']]), 'packages/app/src/view.ts').edits).toEqual([])
  })

  test('Python: an exact path beside the file, an f-string listed, a docstring mention', () => {
    const source = [
      '"""Reads src/data/x.json."""',
      "DATA = os.path.join(os.path.dirname(__file__), 'data/x.json')",
      "OTHER = f'data/{name}.json'",
      '',
    ].join('\n')
    const move = fakeMove({ 'src/data/x.json': '', 'src/load.py': source }, [['src/data/x.json', 'src/fixtures/x.json']], [
      ['src/data', 'src/fixtures'],
    ])
    const refs = refsOf(move, 'src/load.py')
    expect(after(move, 'src/load.py')).toBe(
      [
        '"""Reads src/fixtures/x.json."""',
        "DATA = os.path.join(os.path.dirname(__file__), 'fixtures/x.json')",
        "OTHER = f'data/{name}.json'",
        '',
      ].join('\n'),
    )
    expect(refs.skipped.map(s => s.reason)).toEqual([SKIP_REASONS.computed])
  })

  // Dogfooding a directory move in this repo listed 23 of these: slash
  // commands (`/${name}`), URL paths, regex fragments. A prefix of separators
  // and dots names no part of a moved path; only the moved file's own relative
  // literal can still break, since its base moves.
  test('a computed literal whose prefix names no segment is not listed', () => {
    const files = {
      'src/a/x.ts': 'const own = await import(`./${name}.js`)\n',
      'src/cmd.ts': 'const usage = `/${commandName} ${args}`\nconst sibling = `./${part}`\n',
    }
    const move = fakeMove(files, [['src/a/x.ts', 'src/b/x.ts']])
    expect(refsOf(move, 'src/cmd.ts').skipped).toEqual([])
    expect(refsOf(move, 'src/a/x.ts').skipped.map(s => s.reason)).toEqual([SKIP_REASONS.computed])
  })

  test('a computed path whose prefix reaches a moved directory is listed', () => {
    const source = 'const f = Bun.file(`src/a/${name}.ts`)\n'
    const move = fakeMove({ 'src/a/x.ts': '', 'scripts/s.ts': source }, [['src/a/x.ts', 'src/b/x.ts']], [['src/a', 'src/b']])
    const refs = refsOf(move, 'scripts/s.ts')
    expect(refs.edits).toEqual([])
    expect(refs.skipped.map(s => s.reason)).toEqual([SKIP_REASONS.computed])
  })
})

describe('mentions and bare names', () => {
  test('a full path is rewritten in Markdown, JSON and a code comment, with line suffixes kept', () => {
    const files = {
      'src/a/x.ts': '',
      'README.md': 'See `src/a/x.ts:89` and src/a/x.ts#L10.\nNot src/a/x.tsx, nor lib/src/a/x.ts.\n',
      'config.json': '{ "entry": "src/a/x.ts" }\n',
      'src/other.ts': '// moved from src/a/x.ts:12-30\nexport const path = "/repo/src/a/x.ts"\n',
    }
    const move = fakeMove(files, [['src/a/x.ts', 'src/b/x.ts']])
    expect(after(move, 'README.md')).toBe(
      'See `src/b/x.ts:89` and src/b/x.ts#L10.\nNot src/a/x.tsx, nor lib/src/a/x.ts.\n',
    )
    expect(after(move, 'config.json')).toBe('{ "entry": "src/b/x.ts" }\n')
    expect(after(move, 'src/other.ts')).toBe('// moved from src/b/x.ts:12-30\nexport const path = "/repo/src/b/x.ts"\n')
    expect(refsOf(move, 'README.md').edits.map(e => e.kind)).toEqual(['mention', 'mention'])
  })

  test('a moved directory rewrites only the prefix of a longer path, and never a bare word', () => {
    const move = fakeMove(
      {
        'docs/guide.md': '',
        'notes.md': 'Read docs/guide.md, the docs/ folder, docs/old.md; the docs are fine. ./docs/guide.md too.\n',
      },
      [['docs/guide.md', 'documentation/guide.md']],
      [['docs', 'documentation']],
    )
    expect(after(move, 'notes.md')).toBe(
      'Read documentation/guide.md, the documentation/ folder, documentation/old.md; the docs are fine. ./documentation/guide.md too.\n',
    )
  })

  test("a renamed file's bare name is listed, not rewritten", () => {
    const source = 'x.ts holds the parser; see also prefix.ts and x.tsx.\n'
    const move = fakeMove({ 'src/a/x.ts': '', 'README.md': source }, [['src/a/x.ts', 'src/a/y.ts']])
    const refs = refsOf(move, 'README.md')
    expect(refs.edits).toEqual([])
    expect(refs.skipped).toEqual([
      { file: `${ROOT}/README.md`, offset: 0, text: 'x.ts', reason: SKIP_REASONS.bareName },
    ])
  })

  test('a bare name that does not change is not listed', () => {
    const move = fakeMove({ 'src/a/x.ts': '', 'README.md': 'x.ts holds the parser.\n' }, [['src/a/x.ts', 'src/b/x.ts']])
    expect(refsOf(move, 'README.md').skipped).toEqual([])
  })

  test('a bare name in code is listed only inside strings and comments', () => {
    const source = '// see x.ts\nconst ts = config.x.ts\n'
    const move = fakeMove({ 'src/x.ts': '', 'src/a.ts': source }, [['src/x.ts', 'src/y.ts']])
    expect(refsOf(move, 'src/a.ts').skipped.map(s => s.offset)).toEqual([source.indexOf('x.ts')])
  })
})

describe('markup and config', () => {
  test('a Markdown link follows its target, anchor kept', () => {
    const move = fakeMove(
      { 'src/a/x.ts': '', 'docs/guide.md': '[parser](../src/a/x.ts#L3) and [root](/src/a/x.ts)\n' },
      [['src/a/x.ts', 'src/b/x.ts']],
    )
    expect(after(move, 'docs/guide.md')).toBe('[parser](../src/b/x.ts#L3) and [root](/src/b/x.ts)\n')
  })

  test('a link inside a moved Markdown file is re-based', () => {
    const move = fakeMove({ 'docs/guide.md': '[api](./api.md)\n', 'docs/api.md': '' }, [
      ['docs/guide.md', 'docs/how-to/guide.md'],
    ])
    expect(after(move, 'docs/guide.md')).toBe('[api](../api.md)\n')
  })

  test('HTML src/href follow the file', () => {
    const move = fakeMove(
      {
        'public/index.html': '<script src="./js/app.js"></script>\n<link href="css/site.css" rel="stylesheet">\n',
        'public/js/app.js': '',
        'public/css/site.css': '',
      },
      [['public/js/app.js', 'public/scripts/app.js']],
    )
    expect(after(move, 'public/index.html')).toBe(
      '<script src="./scripts/app.js"></script>\n<link href="css/site.css" rel="stylesheet">\n',
    )
  })

  test('Dockerfile COPY sources follow, the destination does not', () => {
    const move = fakeMove(
      {
        Dockerfile: 'FROM oven/bun\nCOPY src/server.ts package.json /app/\nCOPY --from=build /out /app/out\n',
        'src/server.ts': '',
        'package.json': '{}',
      },
      [['src/server.ts', 'src/app/server.ts']],
    )
    expect(after(move, 'Dockerfile')).toBe(
      'FROM oven/bun\nCOPY src/app/server.ts package.json /app/\nCOPY --from=build /out /app/out\n',
    )
  })

  // Past 32 targets the mentions are found in one walk over the text (a trie),
  // not a search per target: 2,000 moved files cost 1.3 s over 200 candidates.
  test('mentions of many moved files are found in one walk, with the same boundaries', () => {
    const files: Record<string, string> = {}
    const moves: Array<[string, string]> = []
    for (let i = 0; i < 40; i++) {
      files[`docs/old/n${i}.md`] = ''
      moves.push([`docs/old/n${i}.md`, `docs/new/n${i}.md`])
    }
    // In code, a comment is read by the mention pass alone.
    files['src/notes.ts'] = '// At docs/old/n3.md:12, (./docs/old/n12.md#L4) and docs/old/n39.md; not xdocs/old/n1.md nor docs/old/n1.mdx.\n'
    const move = fakeMove(files, moves)
    expect(after(move, 'src/notes.ts')).toBe(
      '// At docs/new/n3.md:12, (./docs/new/n12.md#L4) and docs/new/n39.md; not xdocs/old/n1.md nor docs/old/n1.mdx.\n',
    )
  })

  // The COPY/ADD context was a lookbehind over the whole line, tried again at
  // every token: a long RUN chain, as generated Dockerfiles have, took seconds.
  test('a long instruction line costs linear time', () => {
    const run = `RUN ${'echo x && '.repeat(3_000)}true\n`
    const move = fakeMove(
      { Dockerfile: `FROM oven/bun\n${run}COPY src/server.ts /app/\n`, 'src/server.ts': '' },
      [['src/server.ts', 'src/app/server.ts']],
    )
    const started = performance.now()
    expect(after(move, 'Dockerfile')).toBe(`FROM oven/bun\n${run}COPY src/app/server.ts /app/\n`)
    expect(performance.now() - started).toBeLessThan(500)
  }, 30_000)
})

describe('other languages', () => {
  test('Go: a package directory move rewrites single and block imports', () => {
    const files = {
      'go.mod': 'module example.com/app\n\ngo 1.22\n',
      'internal/store/store.go': 'package store\n',
      'internal/store/store_test.go': 'package store\n',
      'cmd/main.go':
        'package main\n\nimport (\n\t"fmt"\n\tst "example.com/app/internal/store"\n)\n\nimport "example.com/app/internal/store"\n',
    }
    const moves = [
      ['internal/store/store.go', 'internal/db/store.go'],
      ['internal/store/store_test.go', 'internal/db/store_test.go'],
    ] as const
    const expected =
      'package main\n\nimport (\n\t"fmt"\n\tst "example.com/app/internal/db"\n)\n\nimport "example.com/app/internal/db"\n'
    expect(after(fakeMove(files, moves, [['internal/store', 'internal/db']]), 'cmd/main.go')).toBe(expected)
    // The files moved one by one, all to one directory: the package moved.
    expect(after(fakeMove(files, moves), 'cmd/main.go')).toBe(expected)
  })

  test('Go: a package whose files scatter is listed', () => {
    const move = fakeMove(
      {
        'go.mod': 'module example.com/app\n',
        'internal/store/a.go': '',
        'internal/store/b.go': '',
        'cmd/main.go': 'package main\n\nimport "example.com/app/internal/store"\n',
      },
      [
        ['internal/store/a.go', 'internal/x/a.go'],
        ['internal/store/b.go', 'internal/y/b.go'],
      ],
    )
    const refs = refsOf(move, 'cmd/main.go')
    expect(refs.edits).toEqual([])
    expect(refs.skipped.map(s => s.reason)).toEqual([SKIP_REASONS.goSplit])
  })

  test('C: a quoted #include follows the header, a system one is left alone', () => {
    const move = fakeMove(
      { 'src/main.c': '#include <stdio.h>\n#include "util.h"\n', 'src/util.h': '' },
      [['src/util.h', 'src/lib/util.h']],
    )
    expect(after(move, 'src/main.c')).toBe('#include <stdio.h>\n#include "lib/util.h"\n')
  })

  test('Rust: include_str! in a moved file is re-based', () => {
    const move = fakeMove(
      {
        'crates/dns/Cargo.toml': '[package]\nname = "dns"\n',
        'crates/dns/migrations/001_init.sql': '',
        'crates/dns/src/db/queries.rs': 'const INIT: &str = include_str!("../../migrations/001_init.sql");\n',
      },
      [['crates/dns/src/db/queries.rs', 'crates/dns/src/persistence/sqlite/queries.rs']],
    )
    expect(after(move, 'crates/dns/src/db/queries.rs')).toBe(
      'const INIT: &str = include_str!("../../../migrations/001_init.sql");\n',
    )
  })

  test('Rust: sqlx::migrate! is crate-relative and follows a moved migrations directory', () => {
    const move = fakeMove(
      {
        'crates/dns/Cargo.toml': '[package]\nname = "dns"\n',
        'crates/dns/migrations/001_init.sql': '',
        'crates/dns/src/lib.rs': 'pub async fn up(pool: &Pool) {\n    sqlx::migrate!("./migrations").run(pool).await;\n}\n',
        'crates/dns/src/db/queries.rs': 'const INIT: &str = include_str!("../../migrations/001_init.sql");\n',
      },
      [['crates/dns/migrations/001_init.sql', 'crates/dns/db/migrations/001_init.sql']],
      [['crates/dns/migrations', 'crates/dns/db/migrations']],
    )
    expect(after(move, 'crates/dns/src/lib.rs')).toBe(
      'pub async fn up(pool: &Pool) {\n    sqlx::migrate!("./db/migrations").run(pool).await;\n}\n',
    )
    expect(after(move, 'crates/dns/src/db/queries.rs')).toBe(
      'const INIT: &str = include_str!("../../db/migrations/001_init.sql");\n',
    )
  })

  // ferrous-dns #425: the workspace's migrations/ went into migrations/sqlite/,
  // and eighteen `sqlx::migrate!("../../migrations")` were listed as outside
  // their crate instead of rewritten — the model then patched them by hand.
  // A specifier that climbed out of its base keeps climbing.
  test('Rust: sqlx::migrate! climbing out of its crate follows a workspace migrations directory', () => {
    const move = fakeMove(
      {
        'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
        'migrations/001_init.sql': '',
        'crates/api/Cargo.toml': '[package]\nname = "api"\n',
        'crates/api/tests/helpers/app.rs': 'sqlx::migrate!("../../migrations").run(&pool).await.unwrap();\n',
      },
      [['migrations/001_init.sql', 'migrations/sqlite/001_init.sql']],
      [['migrations', 'migrations/sqlite']],
    )
    expect(after(move, 'crates/api/tests/helpers/app.rs')).toBe('sqlx::migrate!("../../migrations/sqlite").run(&pool).await.unwrap();\n')
  })

  test('Ruby: require_relative and a load-path require', () => {
    const move = fakeMove(
      { 'lib/app/cli.rb': "require_relative 'util'\nrequire 'app/util'\nrequire 'json'\n", 'lib/app/util.rb': '' },
      [['lib/app/util.rb', 'lib/app/support/util.rb']],
    )
    expect(after(move, 'lib/app/cli.rb')).toBe("require_relative 'support/util'\nrequire 'app/support/util'\nrequire 'json'\n")
  })

  test('Ruby: a load-path require cannot climb out of lib/, so it is listed', () => {
    const move = fakeMove({ 'lib/app/cli.rb': "require 'app/util'\n", 'lib/app/util.rb': '' }, [['lib/app/util.rb', 'vendor/util.rb']])
    const refs = refsOf(move, 'lib/app/cli.rb')
    expect(refs.edits).toEqual([])
    expect(refs.skipped.map(s => s.reason)).toEqual([SKIP_REASONS.outsideBase])
  })

  test('Lua: a dotted require keeps its dots', () => {
    const move = fakeMove(
      { 'lua/app/util.lua': '', 'init.lua': 'local util = require("app.util")\n' },
      [['lua/app/util.lua', 'lua/app/core/util.lua']],
    )
    expect(after(move, 'init.lua')).toBe('local util = require("app.core.util")\n')
  })

  test('Lua: a directory name with a dot cannot be spelled and is listed', () => {
    const move = fakeMove(
      { 'lua/app/util.lua': '', 'init.lua': 'local util = require("app.util")\n' },
      [['lua/app/util.lua', 'lua/app/v1.2/util.lua']],
    )
    expect(refsOf(move, 'init.lua').skipped.map(s => s.reason)).toEqual([SKIP_REASONS.dottedName])
  })

  test('Dart: a package: import stays a package: import', () => {
    const move = fakeMove(
      {
        'pubspec.yaml': 'name: my_app\n',
        'lib/src/a.dart': '',
        'bin/main.dart': "import 'package:my_app/src/a.dart';\nimport 'package:flutter/material.dart';\n",
      },
      [['lib/src/a.dart', 'lib/src/models/a.dart']],
    )
    expect(after(move, 'bin/main.dart')).toBe(
      "import 'package:my_app/src/models/a.dart';\nimport 'package:flutter/material.dart';\n",
    )
  })

  test('SCSS: a partial @use keeps its partial spelling; url() follows an asset', () => {
    const move = fakeMove(
      {
        'styles/base/_colors.scss': '',
        'img/logo.png': '',
        'styles/main.scss': "@use 'base/colors';\n.logo { background: url(../img/logo.png); }\n",
      },
      [
        ['styles/base/_colors.scss', 'styles/theme/_colors.scss'],
        ['img/logo.png', 'assets/logo.png'],
      ],
    )
    expect(after(move, 'styles/main.scss')).toBe(
      "@use 'theme/colors';\n.logo { background: url(../assets/logo.png); }\n",
    )
  })

  test('shell: source, quoted and not, and a script path in code', () => {
    const move = fakeMove(
      {
        'scripts/run.sh': '#!/bin/bash\n# source ./lib/common.sh\nsource ./lib/common.sh\n. "./lib/common.sh"\nbash scripts/lib/common.sh\n',
        'scripts/lib/common.sh': '',
      },
      [['scripts/lib/common.sh', 'scripts/shared/common.sh']],
    )
    expect(after(move, 'scripts/run.sh')).toBe(
      '#!/bin/bash\n# source ./lib/common.sh\nsource ./shared/common.sh\n. "./shared/common.sh"\nbash scripts/shared/common.sh\n',
    )
  })

  test('Terraform: a local module source follows a moved directory, a file() path its file', () => {
    const move = fakeMove(
      {
        'infra/main.tf':
          'module "net" {\n  source = "./modules/network"\n}\nuser_data = file("scripts/init.sh")\n# see modules/network\n',
        'infra/modules/network/main.tf': '',
        'infra/scripts/init.sh': '',
      },
      [
        ['infra/modules/network/main.tf', 'infra/modules/vpc/main.tf'],
        ['infra/scripts/init.sh', 'infra/boot/init.sh'],
      ],
      [['infra/modules/network', 'infra/modules/vpc']],
    )
    expect(after(move, 'infra/main.tf')).toBe(
      'module "net" {\n  source = "./modules/vpc"\n}\nuser_data = file("boot/init.sh")\n# see modules/network\n',
    )
  })

  test("PHP: __DIR__ . '/…' stays joined to the file's directory", () => {
    const move = fakeMove(
      { 'src/index.php': "<?php\nrequire_once __DIR__ . '/lib/db.php';\n", 'src/lib/db.php': '' },
      [['src/lib/db.php', 'src/data/db.php']],
    )
    expect(after(move, 'src/index.php')).toBe("<?php\nrequire_once __DIR__ . '/data/db.php';\n")
  })
})

describe('nothing to do', () => {
  test('nothing moved: nothing rewritten', () => {
    const move = fakeMove({ 'src/a/x.ts': '', 'src/main.ts': "import { x } from './a/x.js'\n// src/a/x.ts\n" }, [])
    expect(refsOf(move, 'src/main.ts')).toEqual({ edits: [], skipped: [] })
  })

  test('an import of a file that stays, from a file that stays, is left alone', () => {
    const move = fakeMove(
      { 'src/a/x.ts': '', 'src/a/y.ts': '', 'src/main.ts': "import { y } from './a/y.js'\n" },
      [['src/a/x.ts', 'src/b/x.ts']],
    )
    expect(refsOf(move, 'src/main.ts').edits).toEqual([])
  })

  test('an empty file', () => {
    const move = fakeMove({ 'src/a/x.ts': '', 'src/e.ts': '' }, [['src/a/x.ts', 'src/b/x.ts']])
    expect(refsOf(move, 'src/e.ts')).toEqual({ edits: [], skipped: [] })
  })
})

describe('pathSearchTerms', () => {
  test('basenames, stems, partials, index and Go directories, moved directories — deduped', () => {
    const move = fakeMove(
      {},
      [
        ['src/a/x.test.ts', 'src/b/x.test.ts'],
        ['src/a/x.d.ts', 'src/b/x.d.ts'],
        ['src/ui/index.ts', 'src/view/index.ts'],
        ['styles/_colors.scss', 'theme/_colors.scss'],
        ['internal/store/store.go', 'internal/db/store.go'],
      ],
      [['src/ui', 'src/view']],
    )
    const terms = pathSearchTerms(move.ctx)
    expect(terms).toEqual(
      expect.arrayContaining(['x.test.ts', 'x.test', 'x.d.ts', 'x', 'index.ts', 'index', 'ui', '_colors.scss', 'colors', 'store.go', 'store']),
    )
    expect(new Set(terms).size).toBe(terms.length)
  })

  test('no moves: no terms', () => {
    expect(pathSearchTerms(fakeMove({}, []).ctx)).toEqual([])
  })
})
