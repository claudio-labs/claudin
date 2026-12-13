import { describe, expect, test } from 'bun:test'

import { fakeMove, ROOT } from 'src/tools/RefactorTool/references/__testutils__/moveContext.js'
import { phpAdapter } from 'src/tools/RefactorTool/references/names/php.js'
import type { CandidateFile, FileReferences } from 'src/tools/RefactorTool/references/types.js'

const COMPOSER = String.raw`{
  "autoload": { "psr-4": { "App\\": "src/" } },
  "autoload-dev": { "psr-4": { "Tests\\": ["tests/"] } }
}
`

/** Every edit an adapter returns must splice where it says, and none may overlap. */
function expectWellFormed(file: CandidateFile, refs: FileReferences): void {
  let end = -1
  for (const edit of [...refs.edits].sort((a, b) => a.offset - b.offset || a.before.length - b.before.length)) {
    expect(edit.file).toBe(file.absPath)
    expect(file.source.slice(edit.offset, edit.offset + edit.before.length)).toBe(edit.before)
    expect(edit.offset).toBeGreaterThanOrEqual(end)
    if (edit.before === '') expect(edit.offset === 0 || file.source[edit.offset - 1] === '\n').toBe(true)
    end = edit.offset + edit.before.length
  }
}

function run(move: ReturnType<typeof fakeMove>, rel: string): { refs: FileReferences; text: string } {
  const file = move.candidate(rel)
  expect(phpAdapter.appliesTo(file)).toBe(true)
  const refs = phpAdapter.references(file, move.ctx)
  expectWellFormed(file, refs)
  return { refs, text: move.rewritten(rel, refs) }
}

describe('phpAdapter: a class moved to another namespace', () => {
  const tree = {
    'composer.json': COMPOSER,
    'src/Foo/Bar.php': String.raw`<?php

namespace App\Foo;

use App\Support\Str;

final class Bar
{
    public function helper(): Helper
    {
        return new Helper(Str::upper('x'));
    }
}
`,
    'src/Foo/Helper.php': String.raw`<?php

namespace App\Foo;

final class Helper {}
`,
    'src/Foo/Sibling.php': String.raw`<?php

namespace App\Foo;

final class Sibling
{
    public function make(): Bar
    {
        return new Bar();
    }
}
`,
    'src/Http/Controller.php': String.raw`<?php

namespace App\Http;

use App\Foo\{Bar, Helper as H};
use App\Support\Str;

final class Controller
{
    /** @var \App\Foo\Bar */
    private $bar;

    public function run(): void
    {
        $a = new \App\Foo\Bar();
        $b = 'App\Foo\Bar';
        $c = "App\\Foo\\Bar";
        $d = \App\Foo\Bar::class;
    }
}
`,
    'src/Http/Plain.php': String.raw`<?php

namespace App\Http;

use App\Foo\Bar;
use App\Foo\Bar as B, App\Foo\Helper;
`,
    'config/app.php': String.raw`<?php

return ['bar' => App\Foo\Bar::class];
`,
    'config/services.yaml': String.raw`services:
  App\Foo\Bar: ~
  bar.alias: '@App\Foo\Bar'
`,
  }
  const move = fakeMove(tree, [['src/Foo/Bar.php', 'src/Baz/Bar.php']])

  test('searchTerms name the moved class', () => {
    expect(phpAdapter.searchTerms(move.ctx)).toEqual(['Bar'])
  })

  // `reexport` keeps a reference pointing at a shim when every file it follows got one.
  test('every rewrite that follows the moved class names its file', () => {
    const { refs } = run(move, 'src/Http/Plain.php')
    expect(refs.edits.length).toBeGreaterThan(0)
    for (const edit of refs.edits) expect(edit.targets).toEqual([`${ROOT}/src/Foo/Bar.php`])
  })

  test('the moved file gets its PSR-4 namespace and a use for the old sibling it used bare', () => {
    const { refs, text } = run(move, 'src/Foo/Bar.php')
    expect(text).toBe(String.raw`<?php

namespace App\Baz;

use App\Support\Str;
use App\Foo\Helper;

final class Bar
{
    public function helper(): Helper
    {
        return new Helper(Str::upper('x'));
    }
}
`)
    expect(refs.edits.find(edit => edit.kind === 'declaration')).toMatchObject({ before: 'App\\Foo', after: 'App\\Baz' })
  })

  test('plain and aliased use lines are rewritten', () => {
    expect(run(move, 'src/Http/Plain.php').text).toBe(String.raw`<?php

namespace App\Http;

use App\Baz\Bar;
use App\Baz\Bar as B, App\Foo\Helper;
`)
  })

  test('a grouped use splits: the moved entry leaves for a use line of its own', () => {
    const { text } = run(move, 'src/Http/Controller.php')
    expect(text).toContain('use App\\Foo\\{Helper as H};\nuse App\\Baz\\Bar;\nuse App\\Support\\Str;\n')
  })

  test('a leading-backslash name in code and a docblock, ::class, and both string spellings are rewritten', () => {
    const { refs, text } = run(move, 'src/Http/Controller.php')
    expect(text).toContain('/** @var \\App\\Baz\\Bar */')
    expect(text).toContain('$a = new \\App\\Baz\\Bar();')
    expect(text).toContain(`$b = 'App\\Baz\\Bar';`)
    expect(text).toContain('$c = "App\\\\Baz\\\\Bar";')
    expect(text).toContain('$d = \\App\\Baz\\Bar::class;')
    expect(text).not.toContain('Foo\\Bar')
    expect(refs.edits.map(edit => edit.kind)).toEqual(['import', 'mention', 'import', 'path', 'path', 'import'])
  })

  test('a name with no leading backslash in a file with no namespace is fully qualified', () => {
    expect(run(move, 'config/app.php').text).toBe("<?php\n\nreturn ['bar' => App\\Baz\\Bar::class];\n")
  })

  test('a class of the old namespace that used it bare gets a use line', () => {
    expect(run(move, 'src/Foo/Sibling.php').text).toBe(String.raw`<?php

namespace App\Foo;

use App\Baz\Bar;

final class Sibling
{
    public function make(): Bar
    {
        return new Bar();
    }
}
`)
  })

  test('a service definition in YAML is rewritten', () => {
    expect(run(move, 'config/services.yaml').text).toBe("services:\n  App\\Baz\\Bar: ~\n  bar.alias: '@App\\Baz\\Bar'\n")
  })

  test('a file that does not use the moved class is left alone', () => {
    expect(run(move, 'src/Foo/Helper.php').refs).toEqual({ edits: [], skipped: [] })
  })
})

describe('phpAdapter: relative names', () => {
  test('a name relative to the namespace is written relative when it still can be, and re-based in the moved file', () => {
    const move = fakeMove(
      {
        'composer.json': COMPOSER,
        'src/Foo/Bar.php': '<?php\n\nnamespace App\\Foo;\n\nfinal class Bar\n{\n    public function x() { return new Sub\\Thing(); }\n}\n',
        'src/Foo/Sub/Thing.php': '<?php\n\nnamespace App\\Foo\\Sub;\n\nfinal class Thing {}\n',
        'src/Main.php': '<?php\n\nnamespace App;\n\n$bar = new Foo\\Bar();\n',
      },
      [['src/Foo/Bar.php', 'src/Baz/Bar.php']],
    )
    expect(run(move, 'src/Main.php').text).toBe('<?php\n\nnamespace App;\n\n$bar = new Baz\\Bar();\n')
    expect(run(move, 'src/Foo/Bar.php').text).toContain('return new \\App\\Foo\\Sub\\Thing();')
  })
})

describe('phpAdapter: a namespace directory moved', () => {
  const move = fakeMove(
    {
      'composer.json': COMPOSER,
      'src/Foo/Bar.php': '<?php\n\nnamespace App\\Foo;\n\nfinal class Bar {}\n',
      'src/Foo/Qux.php': '<?php\n\nnamespace App\\Foo;\n\nfinal class Qux {}\n',
      'src/Http/Controller.php': String.raw`<?php

namespace App\Http;

use App\Foo\{Bar, Qux};
use App\Foo;

$x = new Foo\Bar();
`,
    },
    [
      ['src/Foo/Bar.php', 'src/Domain/Bar.php'],
      ['src/Foo/Qux.php', 'src/Domain/Qux.php'],
    ],
    [['src/Foo', 'src/Domain']],
  )

  test('a group whose entries all moved together gets a new prefix; a namespace import keeps its alias', () => {
    expect(run(move, 'src/Http/Controller.php').text).toBe(String.raw`<?php

namespace App\Http;

use App\Domain\{Bar, Qux};
use App\Domain as Foo;

$x = new Foo\Bar();
`)
  })

  test('the namespace is a search term in both spellings', () => {
    expect(phpAdapter.searchTerms(move.ctx).sort()).toEqual(['App\\Foo', 'App\\\\Foo', 'Bar', 'Qux'])
  })
})

describe('phpAdapter: refusals', () => {
  test('a destination outside every PSR-4 root is skipped with no edits anywhere', () => {
    const move = fakeMove(
      {
        'composer.json': COMPOSER,
        'src/Foo/Bar.php': '<?php\n\nnamespace App\\Foo;\n\nfinal class Bar {}\n',
        'src/Http/Plain.php': '<?php\n\nnamespace App\\Http;\n\nuse App\\Foo\\Bar;\n',
      },
      [['src/Foo/Bar.php', 'lib/Bar.php']],
    )
    expect(phpAdapter.searchTerms(move.ctx)).toEqual([])
    const own = run(move, 'src/Foo/Bar.php').refs
    expect(own.edits).toEqual([])
    expect(own.skipped).toEqual([
      {
        file: `${ROOT}/src/Foo/Bar.php`,
        offset: '<?php\n\nnamespace '.length,
        text: 'App\\Foo',
        reason: 'the destination lib is outside every PSR-4 root of composer.json, so it has no namespace',
      },
    ])
    expect(run(move, 'src/Http/Plain.php').refs).toEqual({ edits: [], skipped: [] })
  })

  test('a namespace that is not where PSR-4 puts the file is skipped', () => {
    const move = fakeMove(
      { 'composer.json': COMPOSER, 'src/Foo/Bar.php': '<?php\n\nnamespace App\\Other;\n\nfinal class Bar {}\n' },
      [['src/Foo/Bar.php', 'src/Baz/Bar.php']],
    )
    expect(run(move, 'src/Foo/Bar.php').refs.skipped[0]!.reason).toContain('is not where PSR-4 puts src/Foo (App\\Foo)')
  })

  test('with no composer.json the move is skipped', () => {
    const move = fakeMove(
      { 'src/Foo/Bar.php': '<?php\n\nnamespace App\\Foo;\n\nfinal class Bar {}\n' },
      [['src/Foo/Bar.php', 'src/Baz/Bar.php']],
    )
    expect(run(move, 'src/Foo/Bar.php').refs.skipped[0]!.reason).toBe('no composer.json above it maps PSR-4 namespaces')
  })

  test('a class renamed while it moves is skipped: PSR-4 names it after its file', () => {
    const move = fakeMove(
      { 'composer.json': COMPOSER, 'src/Foo/Bar.php': '<?php\n\nnamespace App\\Foo;\n\nfinal class Bar {}\n' },
      [['src/Foo/Bar.php', 'src/Baz/Qux.php']],
    )
    expect(run(move, 'src/Foo/Bar.php').refs.skipped[0]!.reason).toContain('move Bar under its own name')
  })
})

describe('phpAdapter: overlapping PSR-4 roots', () => {
  test('the most specific root names the namespace, where the file was and where it lands', () => {
    const composer = String.raw`{ "autoload": { "psr-4": { "App\\": "src/", "Admin\\": "src/Admin/" } } }`
    const move = fakeMove(
      { 'composer.json': composer, 'src/Admin/Users/Panel.php': '<?php\n\nnamespace Admin\\Users;\n\nfinal class Panel {}\n' },
      [['src/Admin/Users/Panel.php', 'src/Admin/Panels/Panel.php']],
    )
    const { refs } = run(move, 'src/Admin/Users/Panel.php')
    expect(refs.skipped).toEqual([])
    expect(refs.edits.find(edit => edit.kind === 'declaration')).toMatchObject({ before: 'Admin\\Users', after: 'Admin\\Panels' })
  })
})

describe('phpAdapter: nothing to do', () => {
  test('no PHP file moved: no search terms, no edits', () => {
    const move = fakeMove(
      { 'composer.json': COMPOSER, 'src/a.ts': 'export {}\n', 'src/Http/Plain.php': '<?php\n\nnamespace App\\Http;\n\nuse App\\Foo\\Bar;\n' },
      [['src/a.ts', 'src/b.ts']],
    )
    expect(phpAdapter.searchTerms(move.ctx)).toEqual([])
    expect(run(move, 'src/Http/Plain.php').refs).toEqual({ edits: [], skipped: [] })
  })

  test('a file in no PHP or class-naming language is not read', () => {
    const move = fakeMove({ 'README.md': 'App\\Foo\\Bar\n' }, [])
    expect(phpAdapter.appliesTo(move.candidate('README.md'))).toBe(false)
  })
})
