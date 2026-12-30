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
import { rustDeclarationAdapter } from 'src/tools/RefactorTool/declarations/adapters/rust.js'
import { DISK } from 'src/tools/RefactorTool/references/index.js'
import { DEFAULT_RESOLVERS } from 'src/tools/RefactorTool/references/registry.js'
import { hasToolchain } from 'src/tools/RefactorTool/__testutils__/fixtures.js'

beforeAll(() => {
  setOriginalFsImplementation()
})

const CARGO = '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-rs-decl-'))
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
    if (name === 'target') return []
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
  const extracted = extractBlocks(text, 'rust', symbols, from)
  if ('error' in extracted) return extracted
  const word = new RegExp(`\\b(?:${symbols.join('|')})\\b`)
  const candidates = filesUnder(dir)
    .filter(path => path !== source && path !== dest && word.test(readFileSync(path, 'utf8')))
    .map(path => ({ absPath: path, source: readFileSync(path, 'utf8'), lang: detectOutlineLangFromPath(path) }))
  const planned = rustDeclarationAdapter.plan({
    root: dir,
    lang: 'rust',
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

function planned(from: string, symbols: string[], to: string, reexport = false): Planned {
  const result = plan(from, symbols, to, reexport)
  if ('error' in result) throw new Error(result.error)
  return result
}

/** Writes every file the plan touches, for a compiler to read. */
function write(result: Planned, rels: readonly string[]): void {
  for (const rel of rels) writeFileSync(join(dir, rel), result.after(rel))
}

const A_RS = `use std::collections::HashMap;
use std::fmt::{self, Display};

/// Kept here.
pub fn keep() -> usize {
    parse("x").len()
}

fn helper(n: usize) -> usize {
    n + 1
}

/// Parses things.
pub fn parse(s: &str) -> HashMap<String, usize> {
    let mut m = HashMap::new();
    m.insert(s.to_string(), helper(1));
    m
}

pub struct Report;

impl Display for Report {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "report")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn t() {
        assert_eq!(parse("a").len(), 1);
    }
}
`

const BASE = {
  'Cargo.toml': CARGO,
  'src/lib.rs': 'pub mod a;\npub mod b;\nmod user;\n',
  'src/a.rs': A_RS,
  'src/b.rs': 'pub fn other() {}\n',
  'src/user.rs': 'use crate::a::{keep, parse};\n\npub fn go() {\n    keep();\n    parse("y");\n    crate::a::parse("z");\n}\n',
}

describe('rustDeclarationAdapter — into an existing module', () => {
  test('the destination gets the imports the moved code uses and the staying items it calls', () => {
    tree(BASE)
    const result = planned('src/a.rs', ['parse'], 'src/b.rs')
    expect(result.after('src/b.rs')).toBe(
      [
        'use std::collections::HashMap;',
        'use crate::a::helper;',
        '',
        'pub fn other() {}',
        '',
        '/// Parses things.',
        'pub fn parse(s: &str) -> HashMap<String, usize> {',
        '    let mut m = HashMap::new();',
        '    m.insert(s.to_string(), helper(1));',
        '    m',
        '}',
        '',
      ].join('\n'),
    )
  })

  test('the source drops the imports only the moved code used, imports the moved name back and raises what the moved code calls', () => {
    tree(BASE)
    const result = planned('src/a.rs', ['parse'], 'src/b.rs')
    expect(result.after('src/a.rs')).toBe(
      A_RS.replace('use std::collections::HashMap;\nuse std::fmt::{self, Display};\n', 'use std::fmt::{self, Display};\nuse crate::b::parse;\n')
        .replace('fn helper(', 'pub(crate) fn helper(')
        .replace(
          '/// Parses things.\npub fn parse(s: &str) -> HashMap<String, usize> {\n    let mut m = HashMap::new();\n    m.insert(s.to_string(), helper(1));\n    m\n}\n\n',
          '',
        ),
    )
    expect(result.plan.warnings).toEqual(['made helper pub(crate) in src/a.rs: the moved code uses it from crate::b.'])
  })

  test('an importer group is split and a fully qualified call follows', () => {
    tree(BASE)
    const result = planned('src/a.rs', ['parse'], 'src/b.rs')
    expect(result.after('src/user.rs')).toBe(
      'use crate::a::keep;\nuse crate::b::parse;\n\npub fn go() {\n    keep();\n    parse("y");\n    crate::b::parse("z");\n}\n',
    )
    expect(result.plan.importerEdits.every(edit => edit.kind === 'import')).toBe(true)
  })

  test('reexport keeps every importer as it is', () => {
    tree(BASE)
    const result = planned('src/a.rs', ['parse'], 'src/b.rs', true)
    expect(result.plan.importerEdits).toEqual([])
    expect(result.after('src/a.rs').split('\n').slice(0, 3)).toEqual([
      'use std::fmt::{self, Display};',
      'pub use crate::b::parse;',
      '',
    ])
  })
})

const IMPORTERS = {
    'Cargo.toml': CARGO,
    'src/lib.rs': 'pub mod a;\npub mod b;\npub mod c;\n\npub use a::parse;\n',
    'src/a.rs': 'pub mod child;\n\npub fn parse() {}\n\npub fn tidy() {}\n\npub fn keep() {}\n',
    'src/a/child.rs': 'use super::{keep, parse as p};\n\npub fn run() {\n    keep();\n    p();\n    super::tidy();\n}\n',
    'src/b.rs': '',
    'src/c.rs': [
      'use crate::a;',
      'use crate::a::*;',
      'use crate::{a::{keep, parse, tidy}, b};',
      '',
      'pub fn run() {',
      '    a::parse();',
      '    parse();',
      '}',
      '',
    ].join('\n'),
    'src/d.rs': 'use crate::a::*;\n\npub fn run() {\n    keep();\n    parse();\n}\n',
}

describe('rustDeclarationAdapter — importers', () => {
  const files = IMPORTERS

  test('super:: and an alias inside a group are split out, absolute', () => {
    tree(files)
    const result = planned('src/a.rs', ['parse', 'tidy'], 'src/b.rs')
    expect(result.after('src/a/child.rs')).toBe(
      'use super::keep;\nuse crate::b::parse as p;\n\npub fn run() {\n    keep();\n    p();\n    crate::b::tidy();\n}\n',
    )
  })

  test('a module binding, a glob and a nested group in one file', () => {
    tree(files)
    const result = planned('src/a.rs', ['parse', 'tidy'], 'src/b.rs')
    expect(result.after('src/c.rs')).toBe(
      [
        'use crate::a;',
        'use crate::a::*;',
        'use crate::{a::keep, b};',
        'use crate::b::parse;',
        'use crate::b::tidy;',
        '',
        'pub fn run() {',
        '    crate::b::parse();',
        '    parse();',
        '}',
        '',
      ].join('\n'),
    )
  })

  test('a glob of the source gets the moved names the file uses', () => {
    tree(files)
    const result = planned('src/a.rs', ['parse', 'tidy'], 'src/b.rs')
    expect(result.after('src/d.rs')).toBe('use crate::a::*;\nuse crate::b::parse;\n\npub fn run() {\n    keep();\n    parse();\n}\n')
  })

  test('a child-relative re-export keeps its style', () => {
    tree(files)
    const result = planned('src/a.rs', ['parse', 'tidy'], 'src/b.rs')
    expect(result.after('src/lib.rs')).toBe('pub mod a;\npub mod b;\npub mod c;\n\npub use b::parse;\n')
  })
})

const BELOW = {
  'Cargo.toml': CARGO,
  'src/lib.rs': 'mod a;\n',
  'src/a.rs': 'pub fn keep() {\n    parse();\n}\n\nfn parse() {}\n',
}

const CONN = {
  'Cargo.toml': CARGO,
  'src/lib.rs': 'pub mod net;\npub mod util;\n',
  'src/util.rs': 'pub fn pad() {}\n',
  'src/net/mod.rs': 'pub mod conn;\npub mod wire;\n',
  'src/net/wire.rs': '',
  'src/net/conn.rs': [
    'use super::super::util::pad;',
    '',
    'const LIMIT: usize = 4;',
    '',
    '#[derive(Debug)]',
    'pub struct Conn {',
    '    n: usize,',
    '}',
    '',
    'impl Conn {',
    '    pub fn new() -> Self {',
    '        pad();',
    '        self::limit();',
    '        Conn { n: LIMIT }',
    '    }',
    '}',
    '',
    'fn limit() -> usize {',
    '    LIMIT',
    '}',
    '',
  ].join('\n'),
}

describe('rustDeclarationAdapter — a new destination module', () => {
  test('below the source: the source declares it', () => {
    tree(BELOW)
    const result = planned('src/a.rs', ['parse'], 'src/a/text.rs')
    expect(result.after('src/a.rs')).toBe('use crate::a::text::parse;\n\nmod text;\n\npub fn keep() {\n    parse();\n}\n')
    expect(result.after('src/a/text.rs')).toBe('pub(crate) fn parse() {}\n')
    expect(result.plan.warnings).toEqual(['made parse pub(crate): it is used outside crate::a::text.'])
  })

  test('beside the source: its parent declares it when it names a moved item', () => {
    tree({
      'Cargo.toml': CARGO,
      'src/lib.rs': 'pub mod a;\n\npub use a::parse;\n',
      'src/a.rs': 'pub fn parse() {}\n\npub fn keep() {}\n',
    })
    const result = planned('src/a.rs', ['parse'], 'src/text.rs')
    expect(result.after('src/lib.rs')).toBe('pub mod a;\npub mod text;\n\npub use text::parse;\n')
    expect(result.after('src/text.rs')).toBe('pub fn parse() {}\n')
    expect(result.plan.importerEdits.map(edit => edit.kind).sort()).toEqual(['declaration', 'import'])
  })

  test('a parent that does not name it is refused, with what to do instead', () => {
    tree({ 'Cargo.toml': CARGO, 'src/lib.rs': 'mod a;\n', 'src/a.rs': 'pub fn parse() {}\n' })
    expect(plan('src/a.rs', ['parse'], 'src/text.rs')).toEqual({
      error:
        'Refactor: src/text.rs is a new module, and src/lib.rs must declare it (`mod text;`), but that file does not mention parse, so this move cannot edit it. Add `mod text;` to src/lib.rs and create src/text.rs first, then move again — or move into an existing module.',
    })
  })

  test('a parent module with no file is refused', () => {
    tree({ 'Cargo.toml': CARGO, 'src/lib.rs': 'mod a;\n', 'src/a.rs': 'pub fn parse() {}\n' })
    expect(plan('src/a.rs', ['parse'], 'src/x/text.rs')).toEqual({
      error:
        'Refactor: src/x/text.rs would be module crate::x::text, but its parent crate::x has no file (src/x.rs or src/x/mod.rs). Create the parent module first, or move into an existing module.',
    })
  })
})

describe('rustDeclarationAdapter — the moved code itself', () => {
  test('a struct moves with its impls, and super::/self:: paths still name the same items', () => {
    tree(CONN)
    const result = planned('src/net/conn.rs', ['Conn'], 'src/net/wire.rs')
    expect(result.after('src/net/wire.rs')).toBe(
      [
        'use crate::util::pad;',
        'use crate::net::conn::LIMIT;',
        '',
        '#[derive(Debug)]',
        'pub struct Conn {',
        '    n: usize,',
        '}',
        '',
        'impl Conn {',
        '    pub fn new() -> Self {',
        '        pad();',
        '        crate::net::conn::limit();',
        '        Conn { n: LIMIT }',
        '    }',
        '}',
        '',
      ].join('\n'),
    )
    expect(result.after('src/net/conn.rs')).toBe('pub(crate) const LIMIT: usize = 4;\n\npub(crate) fn limit() -> usize {\n    LIMIT\n}\n')
    expect(result.plan.warnings).toEqual([
      'made LIMIT pub(crate) in src/net/conn.rs: the moved code uses it from crate::net::wire.',
      'made limit pub(crate) in src/net/conn.rs: the moved code uses it from crate::net::wire.',
    ])
  })

  test('another crate of the workspace follows through the crate name', () => {
    tree({
      'Cargo.toml': '[workspace]\nmembers = ["core", "cli"]\n',
      'core/Cargo.toml': '[package]\nname = "my-core"\nversion = "0.1.0"\nedition = "2021"\n',
      'core/src/lib.rs': 'pub mod a;\npub mod b;\n',
      'core/src/a.rs': 'pub fn parse() {}\n',
      'core/src/b.rs': '',
      'cli/Cargo.toml': '[package]\nname = "cli"\nversion = "0.1.0"\nedition = "2021"\n',
      'cli/src/main.rs': 'use my_core::a::parse;\n\nfn main() {\n    parse();\n    my_core::a::parse();\n}\n',
    })
    const result = planned('core/src/a.rs', ['parse'], 'core/src/b.rs')
    expect(result.after('cli/src/main.rs')).toBe('use my_core::b::parse;\n\nfn main() {\n    parse();\n    my_core::b::parse();\n}\n')
  })
})

describe('rustDeclarationAdapter — refusals', () => {
  test('between two crates', () => {
    tree({
      'one/Cargo.toml': '[package]\nname = "one"\nedition = "2021"\n',
      'one/src/lib.rs': 'pub fn parse() {}\n',
      'two/Cargo.toml': '[package]\nname = "two"\nedition = "2021"\n',
      'two/src/lib.rs': '',
    })
    expect(plan('one/src/lib.rs', ['parse'], 'two/src/lib.rs')).toEqual({
      error:
        "Refactor: one/src/lib.rs and two/src/lib.rs belong to different crates or targets; a declaration moves within one crate's module tree.",
    })
  })

  test('an integration test is its own crate root', () => {
    tree({ 'Cargo.toml': CARGO, 'src/lib.rs': '', 'tests/it.rs': 'fn parse() {}\n', 'tests/common/mod.rs': '' })
    expect(plan('tests/it.rs', ['parse'], 'tests/common/mod.rs')).toEqual({
      error:
        'Refactor: tests/it.rs is a crate root of its own (tests/, examples/, build.rs): nothing imports its items by path. Move the code with Patch.',
    })
  })
})

describe('rustDeclarationAdapter — through the engine', () => {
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

  test('writes the source, the destination and the importers in one batch', async () => {
    tree(BASE)
    const request = { symbols: ['parse'], from: 'src/a.rs', to: 'src/b.rs', reexport: false }
    const context = makeContext()
    const { output } = await runWithCwdOverride(dir, async () => {
      const decision = await checkMoveDeclarationsPermissions(request, context, [rustDeclarationAdapter])
      if (decision.behavior !== 'allow') throw new Error(decision.behavior)
      return runMoveDeclarations(request, context, randomUUID(), [rustDeclarationAdapter])
    })
    if (output.type !== 'declarations') throw new Error(output.type)
    expect(read('src/user.rs')).toStartWith('use crate::a::keep;\nuse crate::b::parse;\n')
    expect(read('src/b.rs')).toStartWith('use std::collections::HashMap;\nuse crate::a::helper;\n')
    expect(output.text).toContain('Rewrote 3 import(s) in 1 other file(s):')
  })
})

const hasCargo = hasToolchain('cargo')

describe.skipIf(!hasCargo)('rustDeclarationAdapter — cargo check', () => {
  function cargoCheck(): { exit: number | null; stderr: string } {
    const check = Bun.spawnSync(['cargo', 'check', '--quiet', '--all-targets', '--offline'], {
      cwd: dir,
      env: { ...process.env, CARGO_TARGET_DIR: join(dir, 'target') },
    })
    return { exit: check.exitCode, stderr: check.exitCode === 0 ? '' : check.stderr.toString() }
  }

  test(
    'the moved crate compiles, tests included',
    () => {
      tree(BASE)
      write(planned('src/a.rs', ['parse'], 'src/b.rs'), ['src/a.rs', 'src/b.rs', 'src/user.rs'])
      expect(cargoCheck()).toEqual({ exit: 0, stderr: '' })
    },
    120_000,
  )

  test(
    'every importer form compiles after the split',
    () => {
      tree(IMPORTERS)
      write(planned('src/a.rs', ['parse', 'tidy'], 'src/b.rs'), ['src/a.rs', 'src/b.rs', 'src/lib.rs', 'src/a/child.rs', 'src/c.rs', 'src/d.rs'])
      expect(cargoCheck()).toEqual({ exit: 0, stderr: '' })
    },
    120_000,
  )

  test(
    'a struct with its impls, re-based paths and raised items compiles',
    () => {
      tree(CONN)
      write(planned('src/net/conn.rs', ['Conn'], 'src/net/wire.rs'), ['src/net/conn.rs', 'src/net/wire.rs'])
      expect(cargoCheck()).toEqual({ exit: 0, stderr: '' })
    },
    120_000,
  )

  test(
    'a new module below the source compiles',
    () => {
      tree(BELOW)
      const result = planned('src/a.rs', ['parse'], 'src/a/text.rs')
      mkdirSync(join(dir, 'src/a'), { recursive: true })
      write(result, ['src/a.rs', 'src/a/text.rs'])
      expect(cargoCheck()).toEqual({ exit: 0, stderr: '' })
    },
    120_000,
  )
})
