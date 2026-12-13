import { describe, expect, test } from 'bun:test'
import { join } from 'path'

import { fakeMove, ROOT } from 'src/tools/RefactorTool/references/__testutils__/moveContext.js'
import { rustAdapter } from 'src/tools/RefactorTool/references/names/rust.js'

const CARGO = '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n'

/** Runs the adapter over a fake tree: each file's own references plus the structural edits. */
function run(
  files: Record<string, string>,
  moves: ReadonlyArray<readonly [string, string]>,
  dirs: ReadonlyArray<readonly [string, string]> = [],
) {
  const fm = fakeMove(files, moves, dirs)
  const structural = rustAdapter.structural?.(fm.ctx) ?? { edits: [], skipped: [], created: [] }
  const refs = (rel: string) => rustAdapter.references(fm.candidate(rel), fm.ctx)
  return {
    ctx: fm.ctx,
    structural,
    refs,
    /** The file's text after its references and the structural edits keyed to it. */
    after: (rel: string) => fm.rewritten(rel, { edits: [...refs(rel).edits, ...structural.edits], skipped: [] }),
    created: (rel: string) => structural.created.find(file => file.absPath === join(ROOT, rel))?.content,
  }
}

describe('rustAdapter — file moves within a crate', () => {
  const files = {
    'Cargo.toml': CARGO,
    'src/lib.rs': 'pub mod a;\npub mod b;\n',
    'src/a.rs': 'pub mod helper;\nmod other;\n\npub fn run() {\n    helper::help();\n}\n',
    'src/a/helper.rs': 'pub fn help() {}\n',
    'src/a/other.rs': 'use super::helper::help;\n\npub fn x() { help() }\n',
    'src/b.rs':
      'use crate::a::helper::help;\n\npub fn other() {\n    help();\n    crate::a::helper::help();\n}\n',
  }
  const moved = run(files, [['src/a/helper.rs', 'src/b/helper.rs']])

  test('the mod line leaves the old parent, whose child-relative path goes absolute', () => {
    expect(moved.after('src/a.rs')).toBe('mod other;\n\npub fn run() {\n    crate::b::helper::help();\n}\n')
  })

  test('a sibling reaching it through super:: is re-pointed', () => {
    expect(moved.after('src/a/other.rs')).toBe('use crate::b::helper::help;\n\npub fn x() { help() }\n')
  })

  test('the new parent declares it after its use block, and its paths follow', () => {
    expect(moved.after('src/b.rs')).toBe(
      'use crate::b::helper::help;\n\npub mod helper;\n\npub fn other() {\n    help();\n    crate::b::helper::help();\n}\n',
    )
  })

  test('files that do not name it are untouched, and nothing is created or skipped', () => {
    expect(moved.after('src/lib.rs')).toBe(files['src/lib.rs'])
    expect(moved.after('src/a/helper.rs')).toBe(files['src/a/helper.rs'])
    expect(moved.structural.created).toEqual([])
    expect(moved.structural.skipped).toEqual([])
  })

  // `reexport` keeps a reference pointing at a shim when every file it follows got one.
  test('every rewrite of a path into the moved module names that module as its target', () => {
    const edits = [...moved.refs('src/b.rs').edits, ...moved.refs('src/a/other.rs').edits]
    expect(edits.length).toBeGreaterThan(0)
    for (const edit of edits) expect(edit.targets).toEqual([join(ROOT, 'src/a/helper.rs')])
  })

  test('kinds: mod lines are declarations, paths are imports', () => {
    expect(moved.structural.edits.every(edit => edit.kind === 'declaration')).toBe(true)
    expect(moved.refs('src/b.rs').edits.every(edit => edit.kind === 'import')).toBe(true)
  })

  test('every edit names the text it replaces', () => {
    for (const rel of Object.keys(files)) {
      const source = files[rel as keyof typeof files]
      for (const edit of [...moved.refs(rel).edits, ...moved.structural.edits.filter(e => e.file === join(ROOT, rel))]) {
        expect(source.slice(edit.offset, edit.offset + edit.before.length)).toBe(edit.before)
      }
    }
  })

  test('searchTerms: the moved module and the crate name', () => {
    expect(rustAdapter.searchTerms(moved.ctx).sort()).toEqual(['app', 'helper'])
  })
})

describe('rustAdapter — a stem change renames the module', () => {
  const files = {
    'Cargo.toml': CARGO,
    'src/lib.rs': 'pub mod repositories;\npub mod service;\n',
    'src/repositories/mod.rs':
      'pub(crate) mod client_row_mapper;\npub mod client_repository;\n\npub use client_row_mapper::row_to_client;\n',
    'src/repositories/client_row_mapper.rs': 'pub fn row_to_client() {}\n',
    'src/repositories/client_repository.rs':
      'use super::client_row_mapper;\n\npub fn load() {\n    client_row_mapper::row_to_client();\n}\n',
    'src/service.rs': 'use crate::repositories::client_row_mapper::row_to_client;\n',
  }
  const moved = run(files, [['src/repositories/client_row_mapper.rs', 'src/repositories/client_sql.rs']])

  test('same parent: the mod line is renamed in place, and a child path stays relative', () => {
    expect(moved.after('src/repositories/mod.rs')).toBe(
      'pub(crate) mod client_sql;\npub mod client_repository;\n\npub use client_sql::row_to_client;\n',
    )
  })

  test('an imported module binding is renamed with its uses in the file', () => {
    expect(moved.after('src/repositories/client_repository.rs')).toBe(
      'use crate::repositories::client_sql;\n\npub fn load() {\n    client_sql::row_to_client();\n}\n',
    )
  })

  test('an absolute path follows', () => {
    expect(moved.after('src/service.rs')).toBe('use crate::repositories::client_sql::row_to_client;\n')
  })
})

describe('rustAdapter — a mod.rs directory moves as a whole', () => {
  const files = {
    'Cargo.toml': CARGO,
    'src/lib.rs': 'pub mod database;\npub mod api;\n',
    'src/database/mod.rs': 'pub mod pool;\n\npub use pool::Pool;\n\npub struct Config;\n',
    'src/database/pool.rs': 'use super::Config;\n\npub struct Pool;\n',
    'src/api.rs':
      'use crate::database::{pool::connect, Config};\nuse crate::database;\n\npub fn f() -> database::Pool { database::Pool }\n',
  }
  const moved = run(
    files,
    [
      ['src/database/mod.rs', 'src/storage/mod.rs'],
      ['src/database/pool.rs', 'src/storage/pool.rs'],
    ],
    [['src/database', 'src/storage']],
  )

  test('the root renames its mod line in place', () => {
    expect(moved.after('src/lib.rs')).toBe('pub mod storage;\npub mod api;\n')
  })

  test('paths inside the directory still resolve and are left alone', () => {
    expect(moved.after('src/database/mod.rs')).toBe(files['src/database/mod.rs'])
    expect(moved.after('src/database/pool.rs')).toBe(files['src/database/pool.rs'])
  })

  test('a group keeps its items when only its prefix moved', () => {
    expect(moved.after('src/api.rs')).toBe(
      'use crate::storage::{pool::connect, Config};\nuse crate::storage;\n\npub fn f() -> storage::Pool { storage::Pool }\n',
    )
  })

  test('nothing created, nothing skipped', () => {
    expect(moved.structural.created).toEqual([])
    expect(moved.structural.skipped).toEqual([])
  })
})

describe('rustAdapter — a destination with no parent module', () => {
  test('mod.rs style when the crate nests with mod.rs: the chain is created up to lib.rs', () => {
    const moved = run(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': 'pub mod net;\npub mod util;\n',
        'src/net/mod.rs': 'pub fn connect() {}\n',
        'src/util.rs': 'pub fn trim() {}\n',
      },
      [['src/util.rs', 'src/infra/tools/util.rs']],
    )
    expect(moved.structural.created).toEqual([
      { absPath: join(ROOT, 'src/infra/tools/mod.rs'), content: 'pub mod util;\n' },
      { absPath: join(ROOT, 'src/infra/mod.rs'), content: 'pub mod tools;\n' },
    ])
    expect(moved.after('src/lib.rs')).toBe('pub mod net;\npub mod infra;\n')
  })

  test('<dir>.rs style otherwise, with the moved module visibility kept', () => {
    const moved = run(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': 'pub(crate) mod net;\npub(crate) mod util;\n',
        'src/net.rs': 'pub mod http;\n',
        'src/net/http.rs': 'pub fn get() {}\n',
        'src/util.rs': 'pub fn trim() {}\n',
      },
      [['src/util.rs', 'src/infra/tools/util.rs']],
    )
    expect(moved.structural.created).toEqual([
      { absPath: join(ROOT, 'src/infra/tools.rs'), content: 'pub(crate) mod util;\n' },
      { absPath: join(ROOT, 'src/infra.rs'), content: 'pub(crate) mod tools;\n' },
    ])
    expect(moved.after('src/lib.rs')).toBe('pub(crate) mod net;\npub(crate) mod infra;\n')
  })
})

describe('rustAdapter — attributes and doc comments travel with the mod line', () => {
  const files = {
    'Cargo.toml': CARGO,
    'src/lib.rs': 'pub mod engine;\n\n/// Shared fixtures.\n#[cfg(test)]\nmod test_support;\n',
    'src/engine.rs': 'pub fn run() {}\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n}\n',
    'src/test_support.rs': 'pub fn fixture() {}\n',
  }
  const moved = run(files, [['src/test_support.rs', 'src/engine/test_support.rs']])

  test('the whole block leaves the old parent', () => {
    expect(moved.after('src/lib.rs')).toBe('pub mod engine;\n\n')
  })

  test('and lands above the first item of the new one; an inline module is not a mod line', () => {
    expect(moved.after('src/engine.rs')).toBe(
      '/// Shared fixtures.\n#[cfg(test)]\nmod test_support;\n\npub fn run() {}\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n}\n',
    )
  })

  test('a one-line attribute stays on its line', () => {
    const inline = run(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': 'pub mod engine;\n#[cfg(test)] mod test_support;\n',
        'src/engine.rs': 'pub mod core;\n',
        'src/test_support.rs': '',
      },
      [['src/test_support.rs', 'src/engine/test_support.rs']],
    )
    expect(inline.after('src/lib.rs')).toBe('pub mod engine;\n')
    expect(inline.after('src/engine.rs')).toBe('pub mod core;\n#[cfg(test)] mod test_support;\n')
  })
})

describe('rustAdapter — inside the moved file', () => {
  const files = {
    'Cargo.toml': CARGO,
    'src/lib.rs': 'pub mod jobs;\npub mod queue;\n',
    'src/jobs/mod.rs': 'pub mod runner;\n\npub struct Job;\npub fn schedule() {}\n',
    'src/jobs/runner.rs': [
      'use super::Job;',
      'use super::{schedule, Job as J};',
      '',
      'pub fn run(job: Job) {',
      '    super::schedule();',
      '    self::helper();',
      '}',
      '',
      'fn helper() {}',
      '',
      '#[cfg(test)]',
      'mod tests {',
      '    use super::*;',
      '    use super::super::Job;',
      '}',
      '',
    ].join('\n'),
    'src/queue/mod.rs': 'pub fn push() {}\n',
  }
  const moved = run(files, [['src/jobs/runner.rs', 'src/queue/runner.rs']])

  test('super:: that meant the old parent now names it; self:: and an inline module super:: stay', () => {
    expect(moved.after('src/jobs/runner.rs')).toBe(
      [
        'use crate::jobs::Job;',
        'use crate::jobs::{schedule, Job as J};',
        '',
        'pub fn run(job: Job) {',
        '    crate::jobs::schedule();',
        '    self::helper();',
        '}',
        '',
        'fn helper() {}',
        '',
        '#[cfg(test)]',
        'mod tests {',
        '    use super::*;',
        '    use crate::jobs::Job;',
        '}',
        '',
      ].join('\n'),
    )
  })

  test('parents: removed from the old, declared at the top of the new', () => {
    expect(moved.after('src/jobs/mod.rs')).toBe('pub struct Job;\npub fn schedule() {}\n')
    expect(moved.after('src/queue/mod.rs')).toBe('pub mod runner;\n\npub fn push() {}\n')
  })
})

describe('rustAdapter — the old parent', () => {
  test('`pub use child::X` and `self::child::X` for a child that left go absolute', () => {
    const moved = run(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': 'pub mod shapes;\npub mod geometry;\n',
        'src/shapes/mod.rs': [
          'pub mod circle;',
          'pub mod square;',
          '',
          'pub use circle::Circle;',
          'pub use self::circle::area as circle_area;',
          'pub use square::Square;',
          '',
        ].join('\n'),
        'src/shapes/circle.rs': 'pub struct Circle;\npub fn area() {}\n',
        'src/shapes/square.rs': 'pub struct Square;\n',
        'src/geometry.rs': 'pub fn x() {}\n',
      },
      [['src/shapes/circle.rs', 'src/geometry/circle.rs']],
    )
    expect(moved.after('src/shapes/mod.rs')).toBe(
      [
        'pub mod square;',
        '',
        'pub use crate::geometry::circle::Circle;',
        'pub use crate::geometry::circle::area as circle_area;',
        'pub use square::Square;',
        '',
      ].join('\n'),
    )
    expect(moved.after('src/geometry.rs')).toBe('pub mod circle;\n\npub fn x() {}\n')
  })

  // ferrous-dns #425: auth/mod.rs held `mod sqlite_mfa_repository;` and
  // `pub use sqlite_mfa_repository::…`. After the move that path crosses into
  // persistence::sqlite, where a private `mod` is out of reach (E0603 in the
  // replay of the commit).
  test('a private module its old parent still reaches into becomes pub(crate) there, with a warning', () => {
    const moved = run(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': 'pub mod auth;\npub mod persistence;\n',
        'src/auth/mod.rs': 'mod sqlite_mfa;\n\npub use sqlite_mfa::MfaRepo;\n',
        'src/auth/sqlite_mfa.rs': 'pub struct MfaRepo;\n',
        'src/persistence/mod.rs': 'pub mod other;\n',
        'src/persistence/other.rs': '',
      },
      [['src/auth/sqlite_mfa.rs', 'src/persistence/mfa.rs']],
    )
    expect(moved.after('src/auth/mod.rs')).toBe('pub use crate::persistence::mfa::MfaRepo;\n')
    expect(moved.after('src/persistence/mod.rs')).toBe('pub mod other;\npub(crate) mod mfa;\n')
    expect(moved.structural.warnings).toEqual([
      'src/persistence/mfa.rs: `mod mfa;` is now pub(crate), because src/auth/mod.rs still uses it from outside its new parent',
    ])
  })

  test('a private module nobody outside reaches into keeps its visibility', () => {
    const moved = run(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': 'pub mod a;\npub mod b;\n',
        'src/a.rs': 'mod inner;\n',
        'src/a/inner.rs': 'pub fn f() {}\n',
        'src/b.rs': '',
      },
      [['src/a/inner.rs', 'src/b/inner.rs']],
    )
    expect(moved.after('src/b.rs')).toBe('mod inner;\n')
    expect(moved.structural.warnings).toEqual([])
  })
})

describe('rustAdapter — use groups', () => {
  const files = {
    'Cargo.toml': CARGO,
    'src/lib.rs': 'pub mod a;\npub mod z;\npub mod user;\n',
    'src/a/mod.rs': 'pub mod b;\npub mod c;\n',
    'src/a/b.rs': 'pub struct X;\npub struct Y;\n',
    'src/a/c.rs': '',
    'src/z/mod.rs': 'pub fn z() {}\n',
    'src/user.rs': [
      'use crate::a::{b::X, c};',
      'use crate::{',
      '    a::b::Y,',
      '    z,',
      '};',
      '#[cfg(test)]',
      'use crate::a::{b};',
      '',
    ].join('\n'),
  }
  const moved = run(files, [['src/a/b.rs', 'src/z/b.rs']])

  test('a moved item leaves its group as a use of its own; an emptied group becomes it', () => {
    expect(moved.after('src/user.rs')).toBe(
      [
        'use crate::a::{c};',
        'use crate::z::b::X;',
        'use crate::{',
        '    z,',
        '};',
        'use crate::z::b::Y;',
        '#[cfg(test)]',
        'use crate::z::b;',
        '',
      ].join('\n'),
    )
  })

  test('a split-out statement keeps the attributes of the one it left', () => {
    const tree = run(
      {
        ...files,
        'src/user.rs': '#[cfg(test)]\nuse crate::a::{b::X, c};\n',
      },
      [['src/a/b.rs', 'src/z/b.rs']],
    )
    expect(tree.after('src/user.rs')).toBe('#[cfg(test)]\nuse crate::a::{c};\n#[cfg(test)]\nuse crate::z::b::X;\n')
  })

  test('the last item of a group takes the separator before it', () => {
    const tree = run(
      {
        ...files,
        'src/user.rs': 'use crate::a::{c, b::X};\nuse crate::a::{c, b::X, b::Y,};\n',
      },
      [['src/a/b.rs', 'src/z/b.rs']],
    )
    expect(tree.after('src/user.rs')).toBe(
      'use crate::a::{c};\nuse crate::z::b::X;\nuse crate::a::{c,};\nuse crate::z::b::X;\nuse crate::z::b::Y;\n',
    )
  })
})

describe('rustAdapter — names reached without a path to the module', () => {
  test('a module brought in by a glob of its old parent is named absolutely', () => {
    const moved = run(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': 'pub mod repositories;\npub mod persistence;\n',
        'src/repositories/mod.rs': 'pub mod mapper;\npub mod repo;\n',
        'src/repositories/mapper.rs': 'pub fn map() {}\n',
        'src/repositories/repo.rs': 'use super::*;\n\npub fn load() { mapper::map() }\n',
        'src/persistence/mod.rs': '',
      },
      [['src/repositories/mapper.rs', 'src/persistence/mapper.rs']],
    )
    expect(moved.after('src/repositories/repo.rs')).toBe('use super::*;\n\npub fn load() { crate::persistence::mapper::map() }\n')
    expect(moved.after('src/persistence/mod.rs')).toBe('pub mod mapper;\n')
  })

  test('a glob that still brings the module in after a whole-directory move changes nothing', () => {
    const moved = run(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': 'pub mod db;\n',
        'src/db/mod.rs': 'pub mod pool;\npub mod repo;\n',
        'src/db/pool.rs': 'pub fn get() {}\n',
        'src/db/repo.rs': 'use super::*;\n\npub fn load() { pool::get() }\n',
      },
      [
        ['src/db/mod.rs', 'src/store/mod.rs'],
        ['src/db/pool.rs', 'src/store/pool.rs'],
        ['src/db/repo.rs', 'src/store/repo.rs'],
      ],
      [['src/db', 'src/store']],
    )
    expect(moved.refs('src/db/repo.rs').edits).toEqual([])
    expect(moved.after('src/lib.rs')).toBe('pub mod store;\n')
  })

  test('`$crate::` in a macro keeps its head', () => {
    const moved = run(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': 'pub mod a;\n\n#[macro_export]\nmacro_rules! help {\n    () => { $crate::a::helper::help() };\n}\n',
        'src/a.rs': 'pub mod helper;\n',
        'src/a/helper.rs': 'pub fn help() {}\n',
        'src/b.rs': '',
      },
      [['src/a/helper.rs', 'src/b/helper.rs']],
    )
    expect(moved.refs('src/lib.rs').edits.map(edit => [edit.before, edit.after])).toEqual([
      ['$crate::a::helper', '$crate::b::helper'],
    ])
  })
})

describe('rustAdapter — other crates of the workspace', () => {
  test('`<crate_name>::…` follows, with `-` read as `_`', () => {
    const moved = run(
      {
        'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
        'crates/infra/Cargo.toml': '[package]\nname = "ferrous-infra"\nedition = "2021"\n',
        'crates/infra/src/lib.rs': 'pub mod repositories;\npub mod persistence;\n',
        'crates/infra/src/repositories/mod.rs': 'pub mod client_repository;\n',
        'crates/infra/src/repositories/client_repository.rs': 'pub struct Repo;\n',
        'crates/infra/src/persistence/mod.rs': 'pub mod schema;\n',
        'crates/infra/src/persistence/schema.rs': '',
        'crates/api/Cargo.toml': '[package]\nname = "api"\nedition = "2021"\n',
        'crates/api/src/main.rs': [
          'use ferrous_infra::repositories::client_repository::Repo;',
          '',
          'fn main() {',
          '    let _ = ferrous_infra::repositories::client_repository::Repo;',
          '}',
          '',
        ].join('\n'),
      },
      [['crates/infra/src/repositories/client_repository.rs', 'crates/infra/src/persistence/client_repository.rs']],
    )
    expect(moved.after('crates/api/src/main.rs')).toBe(
      [
        'use ferrous_infra::persistence::client_repository::Repo;',
        '',
        'fn main() {',
        '    let _ = ferrous_infra::persistence::client_repository::Repo;',
        '}',
        '',
      ].join('\n'),
    )
    expect(moved.after('crates/infra/src/persistence/mod.rs')).toBe('pub mod schema;\npub mod client_repository;\n')
    expect(rustAdapter.searchTerms(moved.ctx).sort()).toEqual(['client_repository', 'ferrous_infra'])
  })
})

describe('rustAdapter — what it leaves alone', () => {
  test('strings, comments, doc links and char literals are untouched', () => {
    const files = {
      'Cargo.toml': CARGO,
      'src/lib.rs': 'pub mod a;\npub mod b;\n',
      'src/a.rs': 'pub mod helper;\n',
      'src/a/helper.rs': 'pub fn help() {}\n',
      'src/b.rs': [
        '// crate::a::helper::help is documented here',
        '/// See [`crate::a::helper::help`].',
        "pub fn f() -> &'static str {",
        "    let _c = '{';",
        '    "crate::a::helper::help"',
        '}',
        'pub fn g() { crate::a::helper::help() /* crate::a::helper */ }',
        '',
      ].join('\n'),
    }
    const moved = run(files, [['src/a/helper.rs', 'src/z/helper.rs']])
    expect(moved.refs('src/b.rs').edits.map(edit => [edit.before, edit.after])).toEqual([
      ['crate::a::helper', 'crate::z::helper'],
    ])
  })

  test('a module declared with #[path] is skipped, with no edit', () => {
    const moved = run(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': '#[path = "platform/unix_impl.rs"]\nmod imp;\npub mod other;\n',
        'src/platform/unix_impl.rs': 'pub fn f() {}\n',
        'src/other.rs': 'use crate::imp::f;\n',
      },
      [['src/platform/unix_impl.rs', 'src/sys/unix_impl.rs']],
    )
    expect(moved.structural.edits).toEqual([])
    expect(moved.structural.created).toEqual([])
    expect(moved.structural.skipped).toHaveLength(1)
    expect(moved.structural.skipped[0]?.reason).toContain('#[path]')
    expect(moved.refs('src/other.rs').edits).toEqual([])
    expect(moved.refs('src/platform/unix_impl.rs').edits).toEqual([])
    expect(rustAdapter.searchTerms(moved.ctx)).toEqual([])
  })

  test('a #[path] attribute on the mod line itself is reported with its text', () => {
    const moved = run(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': '#[cfg_attr(unix, path = "unix.rs")]\nmod sys;\n',
        'src/sys.rs': '',
      },
      [['src/sys.rs', 'src/os/sys.rs']],
    )
    expect(moved.structural.edits).toEqual([])
    expect(moved.structural.skipped.map(entry => entry.text)).toEqual(['#[cfg_attr(unix, path = "unix.rs")]\nmod sys;'])
  })

  test('a crate root and a file outside src/ are skipped', () => {
    const moved = run(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': '',
        'tests/common.rs': '',
      },
      [
        ['src/lib.rs', 'src/core.rs'],
        ['tests/common.rs', 'tests/support/common.rs'],
      ],
    )
    expect(moved.structural.edits).toEqual([])
    expect(moved.structural.skipped.map(entry => entry.file)).toEqual([join(ROOT, 'src/lib.rs'), join(ROOT, 'tests/common.rs')])
  })

  test('a moved module whose children stay behind is reported', () => {
    const moved = run(
      {
        'Cargo.toml': CARGO,
        'src/lib.rs': 'pub mod a;\n',
        'src/a.rs': 'pub mod helper;\n',
        'src/a/helper.rs': '',
      },
      [['src/a.rs', 'src/z.rs']],
    )
    expect(moved.after('src/lib.rs')).toBe('pub mod z;\n')
    expect(moved.structural.skipped).toHaveLength(1)
    expect(moved.structural.skipped[0]?.text).toBe('pub mod helper;')
    expect(moved.structural.skipped[0]?.reason).toContain('src/a/helper.rs does not move')
  })

  test('no Rust file moved: no terms, no edits', () => {
    const fm = fakeMove({ 'Cargo.toml': CARGO, 'src/lib.rs': 'pub mod a;\n', 'docs/a.md': '' }, [['docs/a.md', 'docs/b.md']])
    expect(rustAdapter.searchTerms(fm.ctx)).toEqual([])
    expect(rustAdapter.references(fm.candidate('src/lib.rs'), fm.ctx)).toEqual({ edits: [], skipped: [] })
    expect(rustAdapter.structural?.(fm.ctx)).toEqual({ edits: [], skipped: [], created: [], warnings: [] })
  })

  test('appliesTo reads .rs files only', () => {
    const fm = fakeMove({ 'src/a.rs': '', 'src/a.ts': '' }, [])
    expect(rustAdapter.appliesTo(fm.candidate('src/a.rs'))).toBe(true)
    expect(rustAdapter.appliesTo(fm.candidate('src/a.ts'))).toBe(false)
  })
})

describe('rustAdapter — 2015 edition', () => {
  test('with no edition key, a `use` path starts at the crate root', () => {
    const moved = run(
      {
        'Cargo.toml': '[package]\nname = "old"\n',
        'src/lib.rs': 'mod a;\nmod b;\n',
        'src/a.rs': 'pub mod helper;\n',
        'src/a/helper.rs': 'pub fn help() {}\n',
        'src/b.rs': 'use a::helper::help;\n\nfn f() { help() }\n',
      },
      [['src/a/helper.rs', 'src/b/helper.rs']],
    )
    expect(moved.refs('src/b.rs').edits.map(edit => [edit.before, edit.after])).toEqual([['a::helper', 'crate::b::helper']])
  })
})

describe('rustAdapter — ferrous-dns #425 in miniature', () => {
  const INFRA = 'crates/infrastructure'
  const files: Record<string, string> = {
    'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\nresolver = "2"\n',
    [`${INFRA}/Cargo.toml`]: '[package]\nname = "infrastructure"\nversion = "0.1.0"\nedition = "2021"\n',
    [`${INFRA}/src/lib.rs`]: 'pub mod database;\npub mod repositories;\n\npub use database::Pool;\n',
    [`${INFRA}/src/database/mod.rs`]: 'pub mod pool;\n\npub use pool::Pool;\n',
    [`${INFRA}/src/database/pool.rs`]: 'pub struct Pool;\n',
    [`${INFRA}/src/repositories/mod.rs`]: [
      'pub mod blocklist_repository;',
      'pub mod client_repository;',
      'mod client_row_mapper;',
      '',
      'pub use client_repository::SqliteClientRepository;',
      '',
    ].join('\n'),
    [`${INFRA}/src/repositories/client_repository.rs`]: [
      'use super::client_row_mapper::row_to_client;',
      'use crate::database::Pool;',
      '',
      'pub struct SqliteClientRepository {',
      '    pool: Pool,',
      '}',
      '',
      'impl SqliteClientRepository {',
      '    pub fn load(&self) {',
      '        // crate::repositories::client_row_mapper stays in this comment',
      '        row_to_client();',
      '    }',
      '}',
      '',
    ].join('\n'),
    [`${INFRA}/src/repositories/client_row_mapper.rs`]: 'pub(super) fn row_to_client() {}\n',
    [`${INFRA}/src/repositories/blocklist_repository.rs`]:
      'use crate::database::pool::Pool;\n\npub struct SqliteBlocklistRepository(Pool);\n',
    'crates/api/Cargo.toml': '[package]\nname = "api"\nedition = "2021"\n',
    'crates/api/src/handlers.rs': [
      'use infrastructure::database::Pool;',
      'use infrastructure::repositories::client_repository::SqliteClientRepository;',
      '',
      'pub fn handler(_: Pool, _: SqliteClientRepository) {}',
      '',
    ].join('\n'),
  }
  const SQLITE = `${INFRA}/src/persistence/sqlite`
  const moved = run(
    files,
    [
      [`${INFRA}/src/database/mod.rs`, `${SQLITE}/mod.rs`],
      [`${INFRA}/src/database/pool.rs`, `${SQLITE}/pool.rs`],
      [`${INFRA}/src/repositories/client_repository.rs`, `${SQLITE}/client_repository.rs`],
      [`${INFRA}/src/repositories/client_row_mapper.rs`, `${SQLITE}/client_sql.rs`],
    ],
    [[`${INFRA}/src/database`, SQLITE]],
  )

  test('lib.rs drops `database`, declares the new `persistence`, and re-points its re-export', () => {
    expect(moved.after(`${INFRA}/src/lib.rs`)).toBe(
      'pub mod repositories;\npub mod persistence;\n\npub use crate::persistence::sqlite::Pool;\n',
    )
  })

  test('the missing persistence/ is created in the crate mod.rs style', () => {
    expect(moved.structural.created).toEqual([
      { absPath: join(ROOT, INFRA, 'src/persistence/mod.rs'), content: 'pub mod sqlite;\n' },
    ])
  })

  test('the moved database/mod.rs becomes sqlite/mod.rs and declares the repositories, one renamed', () => {
    expect(moved.after(`${INFRA}/src/database/mod.rs`)).toBe(
      'pub mod pool;\npub mod client_repository;\nmod client_sql;\n\npub use pool::Pool;\n',
    )
  })

  test('repositories/mod.rs loses both lines and re-exports from the new place', () => {
    expect(moved.after(`${INFRA}/src/repositories/mod.rs`)).toBe(
      'pub mod blocklist_repository;\n\npub use crate::persistence::sqlite::client_repository::SqliteClientRepository;\n',
    )
  })

  test('the moved repository re-points super:: and crate:: paths; its comment is untouched', () => {
    expect(moved.after(`${INFRA}/src/repositories/client_repository.rs`)).toBe(
      files[`${INFRA}/src/repositories/client_repository.rs`]
        ?.replace('use super::client_row_mapper::row_to_client;', 'use crate::persistence::sqlite::client_sql::row_to_client;')
        .replace('use crate::database::Pool;', 'use crate::persistence::sqlite::Pool;'),
    )
  })

  test('a repository that stays and another crate follow', () => {
    expect(moved.after(`${INFRA}/src/repositories/blocklist_repository.rs`)).toBe(
      'use crate::persistence::sqlite::pool::Pool;\n\npub struct SqliteBlocklistRepository(Pool);\n',
    )
    expect(moved.after('crates/api/src/handlers.rs')).toBe(
      [
        'use infrastructure::persistence::sqlite::Pool;',
        'use infrastructure::persistence::sqlite::client_repository::SqliteClientRepository;',
        '',
        'pub fn handler(_: Pool, _: SqliteClientRepository) {}',
        '',
      ].join('\n'),
    )
  })

  test('files that moved as they are stay as they are; nothing skipped', () => {
    expect(moved.after(`${INFRA}/src/database/pool.rs`)).toBe(files[`${INFRA}/src/database/pool.rs`])
    expect(moved.after(`${INFRA}/src/repositories/client_row_mapper.rs`)).toBe(
      files[`${INFRA}/src/repositories/client_row_mapper.rs`],
    )
    expect(moved.structural.skipped).toEqual([])
  })

  test('searchTerms', () => {
    expect(rustAdapter.searchTerms(moved.ctx).sort()).toEqual([
      'client_repository',
      'client_row_mapper',
      'database',
      'infrastructure',
      'pool',
    ])
  })
})
