// Where a path can stand in each language, as data: one row per language
// family. A row lists the module contexts — the code that may precede a
// specifier — and each context carries the module rules that turn the
// specifier into a file: which directories it is looked up against, the
// extensions and index files tried, aliases, schemes. paths.ts is the one
// resolver that reads them; adding a language is adding a row here.
//
// Every `lead` regex is tested against the MASKED text (strings and comments
// blanked, offsets intact) that ends right before a literal's opening quote,
// so a keyword inside a comment or another string never reads as context.

import type { OutlineLang } from 'src/tools/shared/codeOutline/types.js'
import type { ReferenceKind } from 'src/tools/RefactorTool/references/types.js'

/**
 * A directory a specifier is looked up against.
 *
 *   file     the referencing file's directory
 *   package  the nearest package root (Cargo.toml, package.json, go.mod, pyproject.toml, …)
 *   crate    the nearest Cargo.toml's directory
 *   root     the project root
 *   include  `include/` under the package root and the project root (C/C++ `-I`)
 *   lib      `lib/` under the package root and the project root (Ruby's load path)
 *   lua      the project root, `lua/` and `src/` (Lua's `package.path`, Neovim)
 */
export type BaseId = 'file' | 'package' | 'crate' | 'root' | 'include' | 'lib' | 'lua'

/** How a specifier names a file, once a context says it is one. */
export type ModuleRules = {
  /** Where `./x` and `../x` are looked up, in order. */
  dotBases: readonly BaseId[]
  /** Where any other specifier is looked up, in order (after aliases and schemes). */
  bases: readonly BaseId[]
  /** Suffixes tried after the exact name, in order. */
  extensions: readonly string[]
  /** Basenames that stand for their directory: `index.ts`, `init.lua`, `_index.scss`. */
  indexFiles: readonly string[]
  /** `./x.js` may name `x.ts` — the TypeScript emit rule. */
  jsToTs?: boolean
  /** SCSS partials: `x` names `_x.scss`. */
  partials?: boolean
  /** A directory is itself a target (a Go package, a Terraform module, `COPY dir`). */
  directories?: boolean
  /** Lua: `a.b` spells `a/b`. */
  dotted?: boolean
  /** tsconfig/jsconfig `compilerOptions.paths` and `baseUrl`. */
  tsconfigAliases?: boolean
  /** A specifier only a manifest resolves: a Go import path (go.mod), `package:` (pubspec.yaml). */
  scheme?: 'go-module' | 'dart-package'
  /**
   * What a leading `/` means: the project root (Markdown, CODEOWNERS), the
   * file's directory (`__DIR__ . '/x.php'`), or an absolute path (the default).
   */
  leadingSlash?: 'root' | 'file' | 'absolute'
  /** `?query` and `#hash` stay outside the path, and a URL scheme is never one. */
  urlSuffixes?: boolean
  /**
   * When two bases are the same directory — a file at the project root — the
   * reference reads as relative to the WIDER one: a root-level script's
   * `'src/x.ts'` is a cwd path, and must stay one when the script moves.
   */
  sameDirTakesWidestBase?: boolean
}

type ContextBase = {
  /** For the reader of this table and the tests. */
  name: string
  kind: Extract<ReferenceKind, 'import' | 'path'>
  module: ModuleRules
  /**
   * A shim at the old path cannot stand in for the module here: a mock
   * replaces the module it names, an augmentation extends it, a reference
   * path reads its declarations. The reference follows the move even with
   * `reexport`.
   */
  followsMove?: true
}

export type ModuleContext = ContextBase &
  (
    | {
        /** A string literal whose preceding code (masked text) matches `lead`, anchored at its end. */
        at: 'literal'
        lead: RegExp
      }
    | {
        /** A string literal opening inside a match of `region` (global) over the masked text. */
        at: 'region'
        region: RegExp
      }
    | {
        /**
         * An unquoted or commented specifier: the `spec` group of `pattern`
         * (global, `d` flag) over the source, starting in code, in a comment, or
         * anywhere (a language with no mask). With `within` (global), over each
         * of its matches alone: a lookbehind reaching back to a line's start,
         * tried at every token of a long line, is quadratic.
         */
        at: 'pattern'
        pattern: RegExp
        within?: RegExp
        in: 'code' | 'comment' | 'any'
      }
  )

/** Each `spec` span a `pattern` context finds in `source`, read inside each match of its `within` when it has one. */
export function* patternSpecs(
  context: Extract<ModuleContext, { at: 'pattern' }>,
  source: string,
): Generator<[start: number, end: number]> {
  const regions: Array<[number, string]> = context.within
    ? [...source.matchAll(context.within)].map(match => [match.index, match[0]])
    : [[0, source]]
  for (const [offset, text] of regions) {
    for (const match of text.matchAll(context.pattern)) {
      const span = match.indices?.groups?.spec
      if (span) yield [offset + span[0], offset + span[1]]
    }
  }
}

/** Where a literal stops being static text. */
export type Interpolation = {
  /** The quote characters whose literals interpolate; '' = every quote. */
  quotes: string
  /** A literal prefix that turns interpolation on (Python's `f`, C#'s `$`); null = always on. */
  prefix: RegExp | null
  /** Where the computed part starts. */
  marker: RegExp
}

export type PathRule = {
  id: string
  langs: readonly OutlineLang[]
  contexts: readonly ModuleContext[]
  interpolation: Interpolation | null
  /** Unquoted path tokens in code count too: a shell script runs `./scripts/x.sh`. */
  barePathsInCode?: boolean
}

// ---------------------------------------------------------------------------
// Module rules
// ---------------------------------------------------------------------------

const TS_EXTENSIONS = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '.cjs', '.json']

const TS_MODULE: ModuleRules = {
  dotBases: ['file'],
  // A bare specifier is an alias, a baseUrl path or a package: never looked up
  // against the package or project root, where an npm name could collide with a
  // directory.
  bases: [],
  extensions: TS_EXTENSIONS,
  indexFiles: ['index.ts', 'index.tsx', 'index.d.ts', 'index.js', 'index.jsx', 'index.mjs', 'index.cjs'],
  jsToTs: true,
  tsconfigAliases: true,
  urlSuffixes: true,
}

/** `/// <reference path="…"/>` names a file, relative to the one that holds it. */
const FILE_RELATIVE: ModuleRules = { dotBases: ['file'], bases: ['file'], extensions: [], indexFiles: [] }

const GO_MODULE: ModuleRules = {
  dotBases: [],
  bases: [],
  extensions: [],
  indexFiles: [],
  directories: true,
  scheme: 'go-module',
}

const C_QUOTED_INCLUDE: ModuleRules = {
  dotBases: ['file'],
  bases: ['file', 'include', 'package', 'root'],
  extensions: [],
  indexFiles: [],
}

const C_ANGLE_INCLUDE: ModuleRules = { ...C_QUOTED_INCLUDE, dotBases: [], bases: ['include', 'package', 'root'] }

const RUST_CRATE_RELATIVE: ModuleRules = {
  dotBases: ['crate'],
  bases: ['crate'],
  extensions: [],
  indexFiles: [],
  directories: true,
}

const RUBY_REQUIRE_RELATIVE: ModuleRules = { dotBases: ['file'], bases: ['file'], extensions: ['.rb'], indexFiles: [] }

/** `require 'a/b'` searches the load path; `require './x'` is relative to the process's cwd. */
const RUBY_REQUIRE: ModuleRules = { dotBases: ['root'], bases: ['lib'], extensions: ['.rb'], indexFiles: [] }

const RUBY_LOAD: ModuleRules = { dotBases: ['root', 'file'], bases: ['root', 'file'], extensions: [], indexFiles: [] }

const LUA_REQUIRE: ModuleRules = {
  dotBases: [],
  bases: ['lua'],
  extensions: ['.lua'],
  indexFiles: ['init.lua'],
  dotted: true,
}

/** `dofile`/`loadfile` take a path, relative to the cwd. */
const LUA_FILE: ModuleRules = { dotBases: ['root', 'file'], bases: ['root', 'file'], extensions: [], indexFiles: [] }

const DART_URI: ModuleRules = {
  dotBases: ['file'],
  bases: ['file'],
  extensions: [],
  indexFiles: [],
  scheme: 'dart-package',
}

const SCSS_MODULE: ModuleRules = {
  dotBases: ['file'],
  bases: ['file'],
  extensions: ['.scss', '.sass', '.css'],
  indexFiles: ['_index.scss', 'index.scss', '_index.sass', 'index.sass'],
  partials: true,
}

const URL_RELATIVE: ModuleRules = {
  dotBases: ['file'],
  bases: ['file'],
  extensions: [],
  indexFiles: [],
  urlSuffixes: true,
}

/** `source` reads from the cwd — the project root, in a script run from it — before the script's own directory. */
const SHELL_SOURCE: ModuleRules = { dotBases: ['root', 'file'], bases: ['root', 'file'], extensions: [], indexFiles: [] }

/** A COPY source is relative to the build context: the project root, else the Dockerfile's directory. */
const DOCKER_SOURCE: ModuleRules = { ...SHELL_SOURCE, directories: true }

/** Only `./` and `../` are local; anything else is a registry or a URL. */
const TERRAFORM_SOURCE: ModuleRules = { dotBases: ['file'], bases: [], extensions: [], indexFiles: [], directories: true }

const MARKDOWN_LINK: ModuleRules = {
  dotBases: ['file'],
  bases: ['file'],
  extensions: [],
  indexFiles: [],
  directories: true,
  urlSuffixes: true,
  leadingSlash: 'root',
}

const PHP_INCLUDE: ModuleRules = { dotBases: ['file'], bases: ['file', 'root'], extensions: [], indexFiles: [] }

/** `__DIR__ . '/x.php'`: the string starts with the `/` that joins it to the file's directory. */
const PHP_DIR_RELATIVE: ModuleRules = { ...FILE_RELATIVE, leadingSlash: 'file' }

/**
 * A string in code, or a token in prose or config, outside any module context:
 * it counts only when it names an existing FILE exactly, extension included.
 * A name with no `/` is looked up only beside the file that holds it — from the
 * root it would be a bare file name, which is listed, never rewritten.
 */
export const EXACT_PATH: ModuleRules = {
  dotBases: ['file', 'package', 'root'],
  bases: ['file', 'package', 'root'],
  extensions: [],
  indexFiles: [],
  sameDirTakesWidestBase: true,
}

/** EXACT_PATH for a bare name (no `/`): only the directory beside it. */
export const EXACT_NAME: ModuleRules = { ...EXACT_PATH, dotBases: ['file'], bases: ['file'] }

/** EXACT_PATH for prose and config, where `/x` usually means the project root (CODEOWNERS, .gitignore). */
export const EXACT_PATH_IN_TEXT: ModuleRules = { ...EXACT_PATH, leadingSlash: 'root' }

// ---------------------------------------------------------------------------
// Contexts
// ---------------------------------------------------------------------------

const HTML_ATTRIBUTE_PATTERN = /\b(?:src|href)\s*=\s*(["'])(?<spec>[^"'\n<>]+)\1/dgi

/** In an HTML file the attribute is code (the mask blanks only comments, scripts and styles). */
const HTML_ATTRIBUTE: ModuleContext = {
  name: 'src= / href=',
  kind: 'path',
  module: URL_RELATIVE,
  at: 'pattern',
  pattern: HTML_ATTRIBUTE_PATTERN,
  in: 'code',
}

const TS_CONTEXTS: readonly ModuleContext[] = [
  { name: 'from', kind: 'import', module: TS_MODULE, at: 'literal', lead: /(?<![.\w$])from\s*$/ },
  { name: 'import', kind: 'import', module: TS_MODULE, at: 'literal', lead: /(?<![.\w$])import\s*$/ },
  {
    name: 'declare module',
    kind: 'import',
    module: TS_MODULE,
    at: 'literal',
    lead: /(?<![.\w$])declare\s+module\s*$/,
    followsMove: true,
  },
  { name: 'import(', kind: 'import', module: TS_MODULE, at: 'literal', lead: /(?<![.\w$])import\s*\(\s*$/ },
  {
    name: 'require(',
    kind: 'import',
    module: TS_MODULE,
    at: 'literal',
    lead: /(?<![.\w$])require(?:\.resolve)?\s*\(\s*$/,
  },
  {
    name: 'mock.module(',
    kind: 'import',
    module: TS_MODULE,
    at: 'literal',
    lead: /(?<![.\w$])(?:mock\.module|jest\.(?:mock|doMock|unmock|requireActual|requireMock|createMockFromModule)|vi\.(?:mock|doMock|unmock|importActual|importMock))\s*\(\s*$/,
    followsMove: true,
  },
  {
    name: '/// <reference path>',
    kind: 'import',
    module: FILE_RELATIVE,
    at: 'pattern',
    pattern: /^[ \t]*\/\/\/[ \t]*<reference[ \t]+path[ \t]*=[ \t]*(["'])(?<spec>[^"'\n]+)\1/dgm,
    in: 'comment',
    followsMove: true,
  },
]

export const PATH_RULES: readonly PathRule[] = [
  {
    id: 'typescript',
    langs: ['typescript', 'javascript'],
    contexts: TS_CONTEXTS,
    interpolation: { quotes: '`', prefix: null, marker: /\$\{/ },
  },
  {
    id: 'go',
    langs: ['go'],
    contexts: [
      { name: 'import', kind: 'import', module: GO_MODULE, at: 'literal', lead: /(?<![.\w])import\s+(?:[\w.]+\s+)?$/ },
      { name: 'import ( … )', kind: 'import', module: GO_MODULE, at: 'region', region: /(?<![.\w])import\s*\([^)]*\)/g },
    ],
    interpolation: null,
  },
  {
    id: 'c',
    langs: ['c'],
    contexts: [
      { name: '#include "…"', kind: 'import', module: C_QUOTED_INCLUDE, at: 'literal', lead: /#\s*(?:include|import)\s*$/ },
      {
        name: '#include <…>',
        kind: 'import',
        module: C_ANGLE_INCLUDE,
        at: 'pattern',
        pattern: /#[ \t]*(?:include|import)[ \t]*<(?<spec>[^>\n]+)>/dg,
        in: 'code',
      },
    ],
    interpolation: null,
  },
  {
    id: 'rust',
    langs: ['rust'],
    contexts: [
      {
        name: 'include_str!(',
        kind: 'path',
        module: FILE_RELATIVE,
        at: 'literal',
        lead: /(?<![\w])include_(?:str|bytes)!\s*\(\s*$/,
      },
      { name: '#[path = …]', kind: 'path', module: FILE_RELATIVE, at: 'literal', lead: /#\[\s*path\s*=\s*$/ },
      {
        name: 'sqlx::migrate!(',
        kind: 'path',
        module: RUST_CRATE_RELATIVE,
        at: 'literal',
        lead: /(?<![\w])sqlx::migrate!\s*\(\s*$/,
      },
    ],
    interpolation: null,
  },
  {
    id: 'ruby',
    langs: ['ruby'],
    contexts: [
      {
        name: 'require_relative',
        kind: 'import',
        module: RUBY_REQUIRE_RELATIVE,
        at: 'literal',
        lead: /(?<![.\w])require_relative\s*\(?\s*$/,
      },
      { name: 'require', kind: 'import', module: RUBY_REQUIRE, at: 'literal', lead: /(?<![.\w])require\s*\(?\s*$/ },
      {
        name: 'autoload',
        kind: 'import',
        module: RUBY_REQUIRE,
        at: 'literal',
        lead: /(?<![.\w])autoload\s*\(?\s*:\w+\s*,\s*$/,
      },
      { name: 'load', kind: 'import', module: RUBY_LOAD, at: 'literal', lead: /(?<![.\w])load\s*\(?\s*$/ },
    ],
    interpolation: { quotes: '"`', prefix: null, marker: /#\{/ },
  },
  {
    id: 'lua',
    langs: ['lua'],
    contexts: [
      { name: 'require', kind: 'import', module: LUA_REQUIRE, at: 'literal', lead: /(?<![.\w:])require\s*\(?\s*$/ },
      {
        name: 'dofile(',
        kind: 'import',
        module: LUA_FILE,
        at: 'literal',
        lead: /(?<![.\w:])(?:dofile|loadfile)\s*\(?\s*$/,
      },
    ],
    interpolation: null,
  },
  {
    id: 'dart',
    langs: ['dart'],
    contexts: [
      {
        name: 'import / export / part',
        kind: 'import',
        module: DART_URI,
        at: 'literal',
        lead: /(?<![.\w])(?:import|export|part(?:\s+of)?)\s*$/,
      },
    ],
    interpolation: { quotes: '', prefix: null, marker: /\$[\w{]/ },
  },
  {
    id: 'css',
    langs: ['css'],
    contexts: [
      { name: '@import / @use / @forward', kind: 'import', module: SCSS_MODULE, at: 'literal', lead: /@(?:import|use|forward)\s*$/ },
      { name: 'url("…")', kind: 'path', module: URL_RELATIVE, at: 'literal', lead: /(?<![\w-])url\(\s*$/ },
      {
        name: 'url(…)',
        kind: 'path',
        module: URL_RELATIVE,
        at: 'pattern',
        pattern: /(?<![\w-])url\(\s*(?<spec>[^)'"\s]+)\s*\)/dg,
        in: 'code',
      },
    ],
    interpolation: { quotes: '', prefix: null, marker: /#\{/ },
  },
  {
    id: 'html',
    langs: ['html'],
    contexts: [HTML_ATTRIBUTE],
    interpolation: null,
  },
  {
    id: 'markdown',
    langs: ['markdown'],
    contexts: [
      {
        name: '](…)',
        kind: 'path',
        module: MARKDOWN_LINK,
        at: 'pattern',
        pattern: /\]\([ \t]*<?(?<spec>[^)\s>]+)>?/dg,
        in: 'any',
      },
      {
        name: '[id]: …',
        kind: 'path',
        module: MARKDOWN_LINK,
        at: 'pattern',
        pattern: /^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*<?(?<spec>[^\s>]+)>?/dgm,
        in: 'any',
      },
      {
        name: 'src= / href=',
        kind: 'path',
        module: URL_RELATIVE,
        at: 'pattern',
        pattern: HTML_ATTRIBUTE_PATTERN,
        in: 'any',
      },
    ],
    interpolation: null,
  },
  {
    id: 'shell',
    langs: ['bash'],
    contexts: [
      {
        name: 'source "…"',
        kind: 'import',
        module: SHELL_SOURCE,
        at: 'literal',
        lead: /(?:^|[\n;&|({]|\b(?:then|do|else))[ \t]*(?:source|\.)[ \t]+$/,
      },
      {
        name: 'source …',
        kind: 'import',
        module: SHELL_SOURCE,
        at: 'pattern',
        pattern: /(?:^|[;&|({]|\b(?:then|do|else))[ \t]*(?:source|\.)[ \t]+(?<spec>[^\s;&|"'$`()<>]+)/dgm,
        in: 'code',
      },
    ],
    interpolation: { quotes: '"', prefix: null, marker: /\$/ },
    barePathsInCode: true,
  },
  {
    id: 'dockerfile',
    langs: ['dockerfile'],
    contexts: [
      {
        name: 'COPY / ADD',
        kind: 'path',
        module: DOCKER_SOURCE,
        at: 'pattern',
        // A COPY or ADD line's arguments, then every one but the last (the
        // destination); `--from=…` flags never resolve.
        within: /(?<=^[ \t]*(?:COPY|ADD))[ \t][^\n]*/gim,
        pattern: /(?<=[ \t])(?<spec>[^\s\\]+)(?=[ \t]+\S)/dg,
        in: 'any',
      },
    ],
    interpolation: null,
  },
  // The Terraform mask blanks comments and heredocs only — its scanner reads
  // block labels off the quoted strings — so a string here is code: the module
  // source is a pattern, and a path anywhere else a code token.
  {
    id: 'terraform',
    langs: ['terraform'],
    contexts: [
      {
        name: 'source =',
        kind: 'import',
        module: TERRAFORM_SOURCE,
        at: 'pattern',
        pattern: /(?<![.\w])source\s*=\s*"(?<spec>[^"\n]+)"/dg,
        in: 'code',
      },
    ],
    interpolation: null,
    barePathsInCode: true,
  },
  {
    id: 'php',
    langs: ['php'],
    contexts: [
      {
        name: 'require / include',
        kind: 'import',
        module: PHP_INCLUDE,
        at: 'literal',
        lead: /(?<![.\w$>])(?:require|include)(?:_once)?\s*\(?\s*$/,
      },
      {
        name: "__DIR__ . '/…'",
        kind: 'import',
        module: PHP_DIR_RELATIVE,
        at: 'literal',
        lead: /(?:\b__DIR__|\bdirname\s*\(\s*__FILE__\s*\))\s*\.\s*$/,
      },
    ],
    interpolation: { quotes: '"', prefix: null, marker: /\$|\{\$/ },
  },
  // No path contexts of their own (Python, Rust `mod` and the JVM languages
  // name modules, which the name adapters own); the rows still say where their
  // literals stop being static, so a computed path is listed, not guessed at.
  { id: 'python', langs: ['python'], contexts: [], interpolation: { quotes: '', prefix: /[fF]/, marker: /\{/ } },
  { id: 'kotlin', langs: ['kotlin', 'groovy'], contexts: [], interpolation: { quotes: '"', prefix: null, marker: /\$[\w{]/ } },
  { id: 'scala', langs: ['scala'], contexts: [], interpolation: { quotes: '"', prefix: /[sf]/, marker: /\$[\w{]/ } },
  { id: 'swift', langs: ['swift'], contexts: [], interpolation: { quotes: '"', prefix: null, marker: /\\\(/ } },
  { id: 'csharp', langs: ['csharp'], contexts: [], interpolation: { quotes: '"', prefix: /\$/, marker: /\{/ } },
  { id: 'elixir', langs: ['elixir'], contexts: [], interpolation: { quotes: '"', prefix: null, marker: /#\{/ } },
  { id: 'powershell', langs: ['powershell'], contexts: [], interpolation: { quotes: '"', prefix: null, marker: /\$/ } },
]

const RULE_BY_LANG: ReadonlyMap<OutlineLang, PathRule> = new Map(
  PATH_RULES.flatMap(rule => rule.langs.map(lang => [lang, rule] as const)),
)

export function ruleForLang(lang: OutlineLang | null): PathRule | null {
  return lang ? (RULE_BY_LANG.get(lang) ?? null) : null
}

/**
 * Languages whose unmasked text is prose, markup or config rather than code:
 * a path there is a token in the text, not a string literal.
 */
export const TEXT_LANGS: ReadonlySet<OutlineLang> = new Set<OutlineLang>([
  'markdown',
  'html',
  'xml',
  'yaml',
  'toml',
  'properties',
  'env',
  'dockerfile',
  'makefile',
  'diff',
])
