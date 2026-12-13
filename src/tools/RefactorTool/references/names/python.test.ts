import { describe, expect, test } from 'bun:test'

import { fakeMove, ROOT } from 'src/tools/RefactorTool/references/__testutils__/moveContext.js'
import { pythonAdapter } from 'src/tools/RefactorTool/references/names/python.js'
import type { FileReferences } from 'src/tools/RefactorTool/references/types.js'

type Tree = Record<string, string>
type Pairs = ReadonlyArray<readonly [string, string]>

/** Every edit replaces exactly the text it names, and no two overlap. */
function expectSound(refs: FileReferences, source: string): void {
  const ordered = [...refs.edits].sort((a, b) => a.offset - b.offset)
  let cursor = 0
  for (const edit of ordered) {
    expect(source.slice(edit.offset, edit.offset + edit.before.length)).toBe(edit.before)
    expect(edit.offset).toBeGreaterThanOrEqual(cursor)
    cursor = edit.offset + edit.before.length
  }
}

function moveOf(files: Tree, moves: Pairs, dirs: Pairs = []) {
  const move = fakeMove(files, moves, dirs)
  const refs = (rel: string): FileReferences => {
    const found = pythonAdapter.references(move.candidate(rel), move.ctx)
    expectSound(found, files[rel] ?? '')
    return found
  }
  return {
    ctx: move.ctx,
    refs,
    after: (rel: string): string => move.rewritten(rel, refs(rel)),
  }
}

const UTIL_TREE: Tree = {
  'app/__init__.py': '',
  'app/util/__init__.py': '',
  'app/util/text.py': 'def slug(s):\n    return s\n',
  'app/core/__init__.py': '',
}

describe('absolute imports', () => {
  test('a module moved between packages: from-imports, plain imports and their dotted uses', () => {
    const files = {
      ...UTIL_TREE,
      'app/views.py':
        'from app.util.text import slug\nimport app.util.text\nimport os\n\nprint(app.util.text.slug("x"), slug("y"))\n',
    }
    const move = moveOf(files, [['app/util/text.py', 'app/core/text.py']])
    expect(move.after('app/views.py')).toBe(
      'from app.core.text import slug\nimport app.core.text\nimport os\n\nprint(app.core.text.slug("x"), slug("y"))\n',
    )
    expect(new Set(move.refs('app/views.py').edits.map(edit => edit.kind))).toEqual(new Set(['import']))
    // `reexport` keeps a reference pointing at a shim when every file it follows got one.
    for (const edit of move.refs('app/views.py').edits) expect(edit.targets).toEqual([`${ROOT}/app/util/text.py`])
  })

  test('`import a.b.c as x` rewrites the name and leaves uses of the alias alone', () => {
    const files = { ...UTIL_TREE, 'app/views.py': 'import app.util.text as t\nt.slug("x")\n' }
    const move = moveOf(files, [['app/util/text.py', 'app/core/text.py']])
    expect(move.after('app/views.py')).toBe('import app.core.text as t\nt.slug("x")\n')
  })

  test('a renamed module keeps the local name its importers bound', () => {
    const files = {
      ...UTIL_TREE,
      'app/views.py':
        'from app.util import text\nfrom app.util import text as T\nimport app.util.text\n\napp.util.text.slug(1)\n',
    }
    const move = moveOf(files, [['app/util/text.py', 'app/core/strings.py']])
    expect(move.after('app/views.py')).toBe(
      'from app.core import strings as text\nfrom app.core import strings as T\nimport app.core.strings\n\napp.core.strings.slug(1)\n',
    )
  })

  test('`from a.b import c` follows the submodule c', () => {
    const files = { ...UTIL_TREE, 'app/views.py': 'from app.util import text\n' }
    const move = moveOf(files, [['app/util/text.py', 'app/core/text.py']])
    expect(move.after('app/views.py')).toBe('from app.core import text\n')
  })

  test('a parenthesized multi-line from-import, comments inside left alone', () => {
    const files = {
      ...UTIL_TREE,
      'app/views.py':
        'from app.util.text import (\n    slug,  # app.util.text is where slug lives\n    title as t,\n)\n',
    }
    const move = moveOf(files, [['app/util/text.py', 'app/core/text.py']])
    expect(move.after('app/views.py')).toBe(
      'from app.core.text import (\n    slug,  # app.util.text is where slug lives\n    title as t,\n)\n',
    )
  })

  test('names that now come from two modules split the statement, at its indentation', () => {
    const files = {
      ...UTIL_TREE,
      'app/util/other.py': '',
      'app/views.py': 'def f():\n    from app.util import text, other as o\n    return text, o\n',
    }
    const move = moveOf(files, [['app/util/text.py', 'app/core/text.py']])
    expect(move.after('app/views.py')).toBe(
      'def f():\n    from app.core import text\n    from app.util import other as o\n    return text, o\n',
    )
  })

  test('star imports, backslash continuations and statements after a colon', () => {
    const files = {
      ...UTIL_TREE,
      'app/views.py':
        'from app.util.text import *\nfrom app.util.text \\\n    import slug\nif True: import app.util.text as t\n',
    }
    const move = moveOf(files, [['app/util/text.py', 'app/core/text.py']])
    expect(move.after('app/views.py')).toBe(
      'from app.core.text import *\nfrom app.core.text \\\n    import slug\nif True: import app.core.text as t\n',
    )
  })

  test('a module that only shares the moved one\'s last name is not touched', () => {
    const files = {
      ...UTIL_TREE,
      'other/__init__.py': '',
      'other/text.py': '',
      'app/views.py': 'from other.text import slug\nimport other.text\nimport text\nfrom app.util import other\n',
    }
    const move = moveOf(files, [['app/util/text.py', 'app/core/text.py']])
    expect(move.refs('app/views.py')).toEqual({ edits: [], skipped: [] })
  })

  test('a destination no import root can name is skipped with the reason', () => {
    const files = { ...UTIL_TREE, 'app/views.py': 'from app.util.text import slug\nimport app.util.text\n' }
    const move = moveOf(files, [['app/util/text.py', 'scripts/my-tools/text.py']])
    const refs = move.refs('app/views.py')
    expect(refs.edits).toEqual([])
    expect(refs.skipped.map(skip => skip.text)).toEqual([
      'from app.util.text import slug',
      'app.util.text',
    ])
    expect(refs.skipped[1]!.reason).toContain('scripts/my-tools/text')
  })
})

describe('relative imports', () => {
  const tree: Tree = {
    'pkg/__init__.py': '',
    'pkg/a/__init__.py': '',
    'pkg/a/mod.py': 'from .helpers import h\nfrom ..shared import s\nfrom . import helpers\n',
    'pkg/a/helpers.py': '',
    'pkg/shared.py': '',
    'pkg/a/user.py': 'from .mod import thing\nfrom . import mod, helpers\n',
    'pkg/b/__init__.py': '',
  }

  test('an importer keeps its relative imports relative', () => {
    const move = moveOf(tree, [['pkg/a/mod.py', 'pkg/b/mod.py']])
    expect(move.after('pkg/a/user.py')).toBe(
      'from ..b.mod import thing\nfrom ..b import mod\nfrom . import helpers\n',
    )
  })

  test('the moved file re-bases its own relative imports from its new package', () => {
    const move = moveOf(tree, [['pkg/a/mod.py', 'pkg/b/mod.py']])
    expect(move.after('pkg/a/mod.py')).toBe(
      'from ..a.helpers import h\nfrom ..shared import s\nfrom ..a import helpers\n',
    )
  })

  test('a relative import turns absolute when the target leaves the top-level package', () => {
    const files = { ...tree, 'tools/__init__.py': '' }
    const move = moveOf(files, [['pkg/a/mod.py', 'tools/mod.py']])
    expect(move.after('pkg/a/user.py')).toBe(
      'from tools.mod import thing\nfrom tools import mod\nfrom . import helpers\n',
    )
    expect(move.after('pkg/a/mod.py')).toBe(
      'from pkg.a.helpers import h\nfrom pkg.shared import s\nfrom pkg.a import helpers\n',
    )
  })

  test('`from .import x` gains the space a dotted name needs', () => {
    const files = { ...tree, 'tools/__init__.py': '', 'pkg/a/user.py': 'from .import mod\n' }
    const move = moveOf(files, [['pkg/a/mod.py', 'tools/mod.py']])
    expect(move.after('pkg/a/user.py')).toBe('from tools import mod\n')
  })

  test('a non-moved importer with relative imports to unmoved modules is left alone', () => {
    const files = { ...tree, 'pkg/a/other.py': 'from .helpers import h\nfrom .. import shared\n' }
    const move = moveOf(files, [['pkg/a/mod.py', 'pkg/b/mod.py']])
    expect(move.refs('pkg/a/other.py')).toEqual({ edits: [], skipped: [] })
  })
})

describe('package moves', () => {
  const tree: Tree = {
    'app/__init__.py': '',
    'app/config.py': '',
    'app/core/__init__.py': '',
    'app/services/__init__.py': 'from .languages import LANGS\n',
    'app/services/languages.py': 'from ..config import settings\nLANGS = []\n',
    'app/main.py':
      'from app.services.languages import LANGS\nfrom app.services import languages\nfrom app import services\nimport app.services.languages\n\napp.services.languages.LANGS\n',
    'app/api.py': 'from .services import languages\n',
  }
  const moves: Pairs = [
    ['app/services/__init__.py', 'app/core/services/__init__.py'],
    ['app/services/languages.py', 'app/core/services/languages.py'],
  ]
  const dirs: Pairs = [['app/services', 'app/core/services']]

  test('every name under the package gets the new prefix', () => {
    const move = moveOf(tree, moves, dirs)
    expect(move.after('app/main.py')).toBe(
      'from app.core.services.languages import LANGS\nfrom app.core.services import languages\nfrom app.core import services\nimport app.core.services.languages\n\napp.core.services.languages.LANGS\n',
    )
    expect(move.after('app/api.py')).toBe('from .core.services import languages\n')
  })

  test('files inside the package keep imports between them and re-base the ones leaving it', () => {
    const move = moveOf(tree, moves, dirs)
    expect(move.refs('app/services/__init__.py').edits).toEqual([])
    expect(move.after('app/services/languages.py')).toBe('from ...config import settings\nLANGS = []\n')
  })

  test('without the directory listed, the package still follows its __init__.py', () => {
    const move = moveOf(tree, moves)
    expect(move.after('app/main.py')).toBe(
      'from app.core.services.languages import LANGS\nfrom app.core.services import languages\nfrom app.core import services\nimport app.core.services.languages\n\napp.core.services.languages.LANGS\n',
    )
  })

  test('search terms name the package, not each file under it', () => {
    expect(pythonAdapter.searchTerms(fakeMove(tree, moves, dirs).ctx)).toEqual(['services'])
  })

  test('a namespace package (no __init__.py) follows its directory', () => {
    const files: Tree = {
      'app/__init__.py': '',
      'app/core/__init__.py': '',
      'app/plugins/csv.py': '',
      'app/main.py': 'from app.plugins import csv\nimport app.plugins.csv\n',
    }
    const move = moveOf(files, [['app/plugins/csv.py', 'app/core/plugins/csv.py']], [
      ['app/plugins', 'app/core/plugins'],
    ])
    expect(move.after('app/main.py')).toBe('from app.core.plugins import csv\nimport app.core.plugins.csv\n')
  })

  test('a moved directory without Python is not a package', () => {
    const files: Tree = {
      'assets/icons/a.svg': '',
      'app/__init__.py': '',
      'app/text.py': '',
      'app/views.py': 'ICONS = "assets.icons"\nfrom app.text import slug\n',
    }
    const move = moveOf(
      files,
      [
        ['assets/icons/a.svg', 'static/icons/a.svg'],
        ['app/text.py', 'app/strings.py'],
      ],
      [['assets', 'static']],
    )
    expect(move.after('app/views.py')).toBe('ICONS = "assets.icons"\nfrom app.strings import slug\n')
  })
})

describe('import roots', () => {
  test('a src layout names modules from src/, in code, in strings and in pyproject.toml', () => {
    const files: Tree = {
      'pyproject.toml':
        '[project]\nname = "pkg"\n# "pkg.cli:main" in a comment\n[project.scripts]\npkg-cli = "pkg.cli:main"\n',
      'src/pkg/__init__.py': '',
      'src/pkg/cli.py': 'def main():\n    pass\n',
      'src/pkg/commands/__init__.py': '',
      'tests/test_cli.py':
        'from unittest import mock\nfrom pkg.cli import main\n\n@mock.patch("pkg.cli.main")\ndef test(m):\n    pass\n',
    }
    const move = moveOf(files, [['src/pkg/cli.py', 'src/pkg/commands/cli.py']])
    expect(move.after('tests/test_cli.py')).toBe(
      'from unittest import mock\nfrom pkg.commands.cli import main\n\n@mock.patch("pkg.commands.cli.main")\ndef test(m):\n    pass\n',
    )
    expect(move.after('pyproject.toml')).toBe(
      '[project]\nname = "pkg"\n# "pkg.cli:main" in a comment\n[project.scripts]\npkg-cli = "pkg.commands.cli:main"\n',
    )
    expect(move.refs('pyproject.toml').edits.map(edit => edit.kind)).toEqual(['path'])
  })

  test('a project in a subdirectory resolves from its own pyproject.toml', () => {
    const files: Tree = {
      'backend/pyproject.toml': '',
      'backend/api/__init__.py': '',
      'backend/api/db.py': '',
      'backend/api/store/__init__.py': '',
      'backend/api/routes.py': 'from api.db import connect\n',
    }
    const move = moveOf(files, [['backend/api/db.py', 'backend/api/store/db.py']])
    expect(move.after('backend/api/routes.py')).toBe('from api.store.db import connect\n')
  })
})

describe('strings', () => {
  test('mock targets, import_module and entry points naming the module exactly are rewritten as paths', () => {
    const files = {
      ...UTIL_TREE,
      'tests/test_views.py':
        'import importlib\nfrom unittest import mock\n\n' +
        '@mock.patch("app.util.text.slug")\ndef test(m):\n    importlib.import_module("app.util.text")\n' +
        'SETUP = {"console_scripts": ["slug=app.util.text:main"]}\nAPP = "app.util.text:app"\n',
    }
    const move = moveOf(files, [['app/util/text.py', 'app/core/text.py']])
    expect(move.after('tests/test_views.py')).toBe(
      'import importlib\nfrom unittest import mock\n\n' +
        '@mock.patch("app.core.text.slug")\ndef test(m):\n    importlib.import_module("app.core.text")\n' +
        'SETUP = {"console_scripts": ["slug=app.core.text:main"]}\nAPP = "app.core.text:app"\n',
    )
    expect(new Set(move.refs('tests/test_views.py').edits.map(edit => edit.kind))).toEqual(new Set(['path']))
  })

  test('a module name built at run time is skipped with its reason, not guessed', () => {
    const files: Tree = {
      'app/__init__.py': '',
      'app/plugins/__init__.py': '',
      'app/plugins/csv.py': '',
      'app/formats/__init__.py': '',
      'app/loader.py':
        'import csv\nimport importlib\n\n' +
        'def load(name):\n    return importlib.import_module(f"app.plugins.{name}")\n\n' +
        'def load2(name):\n    return __import__("app.plugins." + name)\n\n' +
        'STATIC = importlib.import_module("app.plugins.csv")\n' +
        'OTHER = importlib.import_module(f"app.other.{x}")\n',
    }
    const move = moveOf(files, [['app/plugins/csv.py', 'app/formats/csv.py']])
    const refs = move.refs('app/loader.py')
    expect(refs.skipped.map(skip => skip.text)).toEqual([
      'f"app.plugins.{name}"',
      '"app.plugins." + name',
    ])
    expect(refs.skipped.every(skip => skip.reason.startsWith('computed module name'))).toBe(true)
    expect(move.after('app/loader.py')).toContain('STATIC = importlib.import_module("app.formats.csv")\n')
    expect(refs.edits).toHaveLength(1)
  })

  test('strings and comments that only contain the name are untouched', () => {
    const files = {
      ...UTIL_TREE,
      'app/views.py':
        '"""Docs: from app.util.text import slug"""\n# see app.util.text for slug\n' +
        'MSG = "text"\nLOG = "moved app.util.text today"\nFILE = "text.py"\nF = f"app.util.text.{x}"\n' +
        'from app.util.text import slug\ntext = slug\ntext.upper()\n',
    }
    const move = moveOf(files, [['app/util/text.py', 'app/core/text.py']])
    const refs = move.refs('app/views.py')
    expect(refs.edits.map(edit => edit.after)).toEqual(['app.core.text'])
    expect(refs.skipped).toEqual([])
  })

  test('a file name in a string is not read as a module and an attribute', () => {
    const files: Tree = {
      'config.py': '',
      'app/__init__.py': '',
      'run.py': 'open("config.py")\nload("config.toml")\nimport config\n\nconfig.load()\n',
    }
    const move = moveOf(files, [['config.py', 'app/config.py']])
    expect(move.after('run.py')).toBe('open("config.py")\nload("config.toml")\nimport app.config\n\napp.config.load()\n')
  })
})

describe('legendarr: app/services/languages.py moved up to app/languages.py', () => {
  const files: Tree = {
    'app/__init__.py': '',
    'app/config.py': 'settings = {}\n',
    'app/services/__init__.py': '',
    'app/services/base.py': 'class Base: ...\n',
    'app/services/languages.py':
      'from .base import Base\nfrom ..config import settings\n\nclass Languages(Base):\n    pass\n',
    'app/services/catalog.py': 'from .languages import Languages, detect\n\nLANGS = Languages()\n',
    'app/api/__init__.py': '',
    'app/api/routes.py':
      'from fastapi import APIRouter\nfrom app.services.languages import Languages\n\nrouter = APIRouter()\n',
    'app/main.py': 'from app.services import languages\n',
    'tests/test_languages.py':
      'from unittest.mock import patch\n\n@patch("app.services.languages.Languages")\ndef test(m):\n    pass\n',
  }
  const move = moveOf(files, [['app/services/languages.py', 'app/languages.py']])

  test('absolute importers name the new module', () => {
    expect(move.after('app/api/routes.py')).toBe(
      'from fastapi import APIRouter\nfrom app.languages import Languages\n\nrouter = APIRouter()\n',
    )
    expect(move.after('app/main.py')).toBe('from app import languages\n')
    expect(move.after('tests/test_languages.py')).toBe(
      'from unittest.mock import patch\n\n@patch("app.languages.Languages")\ndef test(m):\n    pass\n',
    )
  })

  test('a sibling\'s relative import climbs one more package', () => {
    expect(move.after('app/services/catalog.py')).toBe(
      'from ..languages import Languages, detect\n\nLANGS = Languages()\n',
    )
  })

  test('the moved module re-bases its own relative imports', () => {
    expect(move.after('app/services/languages.py')).toBe(
      'from .services.base import Base\nfrom .config import settings\n\nclass Languages(Base):\n    pass\n',
    )
  })

  test('files that do not refer to it are left alone', () => {
    expect(move.refs('app/config.py')).toEqual({ edits: [], skipped: [] })
    expect(move.refs('app/services/base.py')).toEqual({ edits: [], skipped: [] })
  })
})

describe('adapter surface', () => {
  test('nothing is rewritten when no Python file moved', () => {
    const files: Tree = {
      'docs/a.md': '',
      'app/__init__.py': '',
      'app/views.py': 'import app.docs\nX = "docs.a"\n',
    }
    const move = fakeMove(files, [['docs/a.md', 'docs/b.md']])
    expect(pythonAdapter.searchTerms(move.ctx)).toEqual([])
    expect(pythonAdapter.references(move.candidate('app/views.py'), move.ctx)).toEqual({
      edits: [],
      skipped: [],
    })
  })

  test('search terms are each moved module\'s last name; a package __init__.py counts as its directory', () => {
    const move = fakeMove(
      { ...UTIL_TREE, 'app/util/README.md': '' },
      [
        ['app/util/text.py', 'app/core/text.py'],
        ['app/util/__init__.py', 'app/tools/__init__.py'],
        ['app/util/README.md', 'app/core/README.md'],
      ],
    )
    expect(pythonAdapter.searchTerms(move.ctx).sort()).toEqual(['text', 'util'])
  })

  test('applies to Python sources, stubs and pyproject.toml only', () => {
    const move = fakeMove({}, [])
    expect(pythonAdapter.appliesTo(move.candidate('a/b.py'))).toBe(true)
    expect(pythonAdapter.appliesTo(move.candidate('a/b.pyi'))).toBe(true)
    expect(pythonAdapter.appliesTo(move.candidate('pyproject.toml'))).toBe(true)
    expect(pythonAdapter.appliesTo(move.candidate('setup.cfg'))).toBe(false)
    expect(pythonAdapter.appliesTo(move.candidate('a/b.ts'))).toBe(false)
  })

  test('a file it does not apply to yields nothing, even when it reads like Python', () => {
    const files = { ...UTIL_TREE, 'web/a.ts': 'import app.util.text\n' }
    const move = fakeMove(files, [['app/util/text.py', 'app/core/text.py']])
    expect(pythonAdapter.references(move.candidate('web/a.ts'), move.ctx)).toEqual({ edits: [], skipped: [] })
  })

  test('edits are keyed to the file at its path before the move', () => {
    const files = { ...UTIL_TREE, 'app/util/text.py': 'from . import other\n', 'app/util/other.py': '' }
    const move = moveOf(files, [['app/util/text.py', 'app/core/text.py']])
    expect(move.refs('app/util/text.py').edits).toEqual([
      { file: `${ROOT}/app/util/text.py`, offset: 5, before: '.', after: '..util', kind: 'import' },
    ])
  })
})
