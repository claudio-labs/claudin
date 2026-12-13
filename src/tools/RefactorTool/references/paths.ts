// The path resolver of a Refactor move, for every text file of every
// language: the references that ARE paths — a TS/JS specifier, a Go import, a
// C include, a Rust `include_str!`, a Markdown link, a full path in a comment.
//
// One pass per candidate file, in this order, each claiming the text it reads
// so the later ones never touch it twice:
//
//   1. pattern contexts — unquoted or commented specifiers (`url(x)`,
//      `/// <reference path>`, `COPY src dst`, a Markdown link);
//   2. string literals (code only), found off the language's string/comment
//      mask: in a module context (rules.ts) a literal resolves with that
//      language's module rules; anywhere else only when it names a file
//      exactly; with interpolation it is listed as computed, never rewritten;
//   3. path-like tokens of prose and config (and shell code);
//   4. mentions — the full path of a moved file or directory, anywhere left;
//   5. a moved file's bare name, listed: without its path it cannot be placed.
//
// Everything resolves against the tree BEFORE the move, and a reference is
// rewritten only when the file holding it or the file it names moves. The new
// text is computed from where the holder LANDS to where the target lands, in
// the style it was written in: relative stays relative, an alias stays an
// alias while the target stays under it, a `.js` naming a `.ts` keeps `.js`.

import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'path'

import { maskSourceForLang, SCAN_MAX_BYTES } from 'src/tools/shared/codeOutline/scanSymbols.js'
import {
  type BaseId,
  EXACT_NAME,
  EXACT_PATH,
  EXACT_PATH_IN_TEXT,
  type Interpolation,
  type ModuleContext,
  type ModuleRules,
  type PathRule,
  patternSpecs,
  ruleForLang,
  TEXT_LANGS,
} from 'src/tools/RefactorTool/references/rules.js'
import {
  type AliasConfig,
  type AliasMatch,
  aliasMatches,
  nearestAliasConfig,
  specifierThroughAlias,
} from 'src/tools/RefactorTool/references/tsconfig.js'
import type {
  CandidateFile,
  FileReferences,
  MoveContext,
  ReferenceEdit,
  ReferenceKind,
  SkippedReference,
} from 'src/tools/RefactorTool/references/types.js'

/** Why a reference was found and left alone — shown to the model as is. */
export const SKIP_REASONS = {
  computed: 'computed specifier',
  bareName: 'a file name without its path',
  goSplit: 'a Go package whose files move to different directories',
  outsideGoModule: 'the new directory is outside its Go module',
  outsideBase: 'the new path is outside the directory the specifier resolves from',
  dottedName: 'a dotted module name cannot spell a directory name with a dot in it',
} as const

/**
 * How much code before a literal is read for its module context: the blanks
 * right before it (a masked comment counts as blank), then this many characters
 * — the longest context, `jest.createMockFromModule(`, is 26. A lead regex is
 * anchored at its end, but the engine still tries every start in the window,
 * once per literal of the file.
 */
const LEAD_TEXT = 64
const LEAD_BLANKS = 400

const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]+:/i
const QUERY_OR_HASH_RE = /[?#]/
/** A basename with an extension: what makes a slash-less token a file name. */
const EXT_RE = /\.[A-Za-z0-9]{1,10}$/
/** Every character of a token that can be a path outside a module context. */
const EXACT_TOKEN_RE = /^[\w@~+\-./]+$/
const TEXT_TOKEN_RE = /[\w@~+\-./]+/g
const TRAILING_DOTS_RE = /\.+$/
const JS_EXT_RE = /\.(?:jsx?|mjs|cjs)$/
const GO_MODULE_RE = /^\s*module\s+"?([^\s"]+)"?/m
const PUBSPEC_NAME_RE = /^name:\s*["']?(\w+)/m
const DART_PACKAGE_RE = /^package:(\w+)\/(.+)$/
/** A literal whose prefix the mask blanks with it: Rust `r#"…"#`/`br"…"`, C# `@"…"`/`$@"…"`. */
const RAW_PREFIX_RE = /(?:b?r(#*)|\$?@\$?)"/y
const PREFIX_CHAR_RE = /[A-Za-z$@]/
const WORD_CHAR_RE = /\w/
/** A character that would make a mention part of a longer path when it precedes it. */
const PATH_CHAR_RE = /[\w\-.@~+/\\]/
/** The same after it, `.` aside: a sentence may end right after a path. */
const PATH_CONTINUE_RE = /[\w\-@~+/\\]/
/** The words of a path, between its separators (`/`, `.`, `-`, `_` …): what a specifier must share with a moved name. */
const PATH_WORD_RE = /[^/\\.\-_@~+:\s]+/g
/** Up to this many mention targets a search per target (native indexOf) beats one walk over the text. */
const MAX_SEARCHED_MENTIONS = 32

const QUOTES = '"\'`'

/** Longest first, so `x.d.ts` loses `.d.ts` and not `.ts`. */
const SOURCE_EXTENSIONS = ['.d.mts', '.d.cts', '.d.ts', '.tsx', '.mts', '.cts', '.ts', '.jsx', '.mjs', '.cjs', '.js']

/** What a `.js`-family specifier may name on disk (the TypeScript emit rule). */
const JS_TO_TS: Readonly<Record<string, readonly string[]>> = {
  '.js': ['.ts', '.tsx', '.d.ts'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts', '.d.mts'],
  '.cjs': ['.cts', '.d.cts'],
}

/** The `.js`-family extension that names a file with this extension. */
const TS_TO_JS: Readonly<Record<string, string>> = {
  '.ts': '.js',
  '.tsx': '.js',
  '.d.ts': '.js',
  '.mts': '.mjs',
  '.d.mts': '.mjs',
  '.cts': '.cjs',
  '.d.cts': '.cjs',
}

const PACKAGE_MANIFESTS = ['package.json', 'Cargo.toml', 'go.mod', 'pyproject.toml', 'pubspec.yaml', 'composer.json']
const CARGO_MANIFEST = ['Cargo.toml']
const GO_MANIFEST = ['go.mod']
const DART_MANIFEST = ['pubspec.yaml']

/** Stems of files a language names by their directory. */
const DIRECTORY_INDEX_STEMS = new Set(['index', '_index', 'init', 'mod', '__init__'])

/**
 * Masked spans that are block comments (or Lua long strings): skipped to their
 * closer, so a quote inside never reads as a literal. Any other masked span
 * that is not a literal is taken as a line comment, ending at the newline.
 */
const BLOCK_SPANS: ReadonlyArray<readonly [string, string]> = [
  ['/*', '*/'],
  ['<!--', '-->'],
  ['--[[', ']]'],
  ['[[', ']]'],
  ['=begin', '=end'],
  ['<#', '#>'],
]

// ---------------------------------------------------------------------------
// The move, indexed once per MoveContext
// ---------------------------------------------------------------------------

type GoModule = { dir: string; module: string }
type Pubspec = { dir: string; name: string }

type MentionTarget = {
  text: string
  to: string
  dir: boolean
  /** Root-relative (so `./src/x` is the same path); otherwise absolute. */
  rootRelative: boolean
  /** A single-segment directory (`docs`): only as the head of a longer path, never as a word. */
  prefixOnly: boolean
}

type World = {
  ctx: MoveContext
  /** Directory moves, deepest first. */
  dirMoves: ReadonlyArray<readonly [string, string]>
  destinations: ReadonlySet<string>
  /** Basenames of the moved files: an exact path can only reach one through its own name. */
  movedNames: ReadonlySet<string>
  /** Basenames that change with the move: a bare mention of one is stale and is listed. */
  renamedNames: ReadonlySet<string>
  mentions: readonly MentionTarget[]
  /** The mentions' texts as a trie: every target spelled from a point, in one walk. */
  mentionTrie: TrieNode
  /** The words of every moved file's and directory's name (pathSearchTerms): a specifier naming one shares a word. */
  nameWords: ReadonlySet<string>
  manifests: Map<string, string | null>
  aliases: Map<string, AliasConfig | null>
  goModules: Map<string, GoModule | null>
  pubspecs: Map<string, Pubspec | null>
  goPackages: Map<string, string | 'split' | null>
}

const worlds = new WeakMap<MoveContext, World>()

/** A trie over the mention texts by UTF-16 unit; `ends` holds the indexes of the targets spelled up to here. */
type TrieNode = { next: Map<string, TrieNode>; ends: number[] }

function trieOf(targets: readonly MentionTarget[]): TrieNode {
  const root: TrieNode = { next: new Map(), ends: [] }
  for (const [i, target] of targets.entries()) {
    let node = root
    for (let k = 0; k < target.text.length; k++) {
      const ch = target.text[k]!
      let child = node.next.get(ch)
      if (!child) {
        child = { next: new Map(), ends: [] }
        node.next.set(ch, child)
      }
      node = child
    }
    node.ends.push(i)
  }
  return root
}

function slash(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/')
}

function escapes(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
}

function rootRelative(root: string, path: string): string | null {
  const rel = relative(root, path)
  return rel === '' || escapes(rel) ? null : slash(rel)
}

function underDir(path: string, dir: string): boolean {
  return path.startsWith(`${dir}${sep}`)
}

function mentionTargets(ctx: MoveContext, dirMoves: World['dirMoves']): MentionTarget[] {
  const targets: MentionTarget[] = []
  const add = (from: string, to: string, dir: boolean): void => {
    if (from === to) return
    targets.push({ text: slash(from), to: slash(to), dir, rootRelative: false, prefixOnly: false })
    const rel = rootRelative(ctx.root, from)
    const relTo = rootRelative(ctx.root, to)
    if (rel === null || relTo === null) return
    const single = !rel.includes('/')
    // A root-level file's full path is its bare name: listed, never rewritten.
    if (single && !dir) return
    targets.push({ text: rel, to: relTo, dir, rootRelative: true, prefixOnly: single })
  }
  for (const [from, to] of dirMoves) add(from, to, true)
  for (const { from, to } of ctx.moves) {
    if (!dirMoves.some(([dir]) => underDir(from, dir))) add(from, to, false)
  }
  // Longest first: an absolute path claims its text before the relative one inside it.
  return targets.sort((a, b) => b.text.length - a.text.length)
}

function worldOf(ctx: MoveContext): World {
  const known = worlds.get(ctx)
  if (known) return known
  const dirMoves = [...ctx.movedDirs].sort(([a], [b]) => b.length - a.length)
  const renamed = new Set<string>()
  for (const { from, to } of ctx.moves) {
    const name = basename(from)
    if (name !== basename(to) && EXT_RE.test(name)) renamed.add(name)
  }
  const mentions = mentionTargets(ctx, dirMoves)
  const world: World = {
    ctx,
    dirMoves,
    destinations: new Set(ctx.moves.map(move => move.to)),
    movedNames: new Set(ctx.moves.map(move => basename(move.from))),
    renamedNames: renamed,
    mentions,
    mentionTrie: trieOf(mentions),
    nameWords: new Set(pathSearchTerms(ctx).flatMap(term => term.match(PATH_WORD_RE) ?? [])),
    manifests: new Map(),
    aliases: new Map(),
    goModules: new Map(),
    pubspecs: new Map(),
    goPackages: new Map(),
  }
  worlds.set(ctx, world)
  return world
}

/** Where a path inside a moved directory lands, or null. */
function dirTarget(world: World, path: string): string | null {
  for (const [from, to] of world.dirMoves) {
    if (path === from) return to
    if (underDir(path, from)) return to + path.slice(from.length)
  }
  return null
}

function movedTo(world: World, path: string): string | null {
  return world.ctx.destinationOf.get(path) ?? dirTarget(world, path)
}

/** Whether a file exists once the move is done. */
function existsAfter(world: World, path: string): boolean {
  return world.destinations.has(path) || (world.ctx.fileExists(path) && movedTo(world, path) === null)
}

/** The nearest directory from `fromDir` up to the project root holding one of `names`. */
function nearestManifest(world: World, fromDir: string, names: readonly string[]): string | null {
  const key = `${names.join(',')}\0`
  const visited: string[] = []
  let found: string | null = null
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const cached = world.manifests.get(key + dir)
    if (cached !== undefined) {
      found = cached
      break
    }
    visited.push(dir)
    if (names.some(name => world.ctx.fileExists(join(dir, name)))) {
      found = dir
      break
    }
    if (dir === world.ctx.root || dirname(dir) === dir) break
  }
  for (const dir of visited) world.manifests.set(key + dir, found)
  return found
}

/** nearestManifest over the tree after the move — for a file that moves with a package base. */
function nearestManifestAfter(world: World, fromDir: string, names: readonly string[]): string | null {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    if (names.some(name => existsAfter(world, join(dir, name)))) return dir
    if (dir === world.ctx.root || dirname(dir) === dir) return null
  }
}

function goModuleFor(world: World, fromDir: string): GoModule | null {
  const dir = nearestManifest(world, fromDir, GO_MANIFEST)
  if (dir === null) return null
  const cached = world.goModules.get(dir)
  if (cached !== undefined) return cached
  const match = GO_MODULE_RE.exec(world.ctx.readConfig(join(dir, 'go.mod')) ?? '')
  const mod = match ? { dir, module: match[1]! } : null
  world.goModules.set(dir, mod)
  return mod
}

function pubspecFor(world: World, fromDir: string): Pubspec | null {
  const dir = nearestManifest(world, fromDir, DART_MANIFEST)
  if (dir === null) return null
  const cached = world.pubspecs.get(dir)
  if (cached !== undefined) return cached
  const match = PUBSPEC_NAME_RE.exec(world.ctx.readConfig(join(dir, 'pubspec.yaml')) ?? '')
  const pubspec = match ? { dir, name: match[1]! } : null
  world.pubspecs.set(dir, pubspec)
  return pubspec
}

/**
 * Where a Go package directory lands when its files are moved one by one: the
 * one directory all its moved `.go` files go to, `'split'` when they scatter,
 * null when none leaves. A Go import names the directory, so the package moves
 * only as a whole — the move itself refuses a single file into another package.
 */
function goPackageLanding(world: World, dir: string): string | 'split' | null {
  const cached = world.goPackages.get(dir)
  if (cached !== undefined) return cached
  let landing: string | 'split' | null = null
  for (const { from, to } of world.ctx.moves) {
    if (dirname(from) !== dir || !from.endsWith('.go')) continue
    const toDir = dirname(to)
    if (landing === null) landing = toDir
    else if (landing !== toDir) landing = 'split'
  }
  if (landing === dir) landing = null
  world.goPackages.set(dir, landing)
  return landing
}

// ---------------------------------------------------------------------------
// Search terms
// ---------------------------------------------------------------------------

/** `x.d.ts` → `x`, `x.test.ts` → `x.test`, `Makefile` → `Makefile`. */
function stemOf(name: string): string {
  const source = SOURCE_EXTENSIONS.find(ext => name.endsWith(ext) && name.length > ext.length)
  if (source) return name.slice(0, -source.length)
  const ext = extname(name)
  return ext ? name.slice(0, -ext.length) : name
}

/**
 * Fixed strings (ripgrep -F) one of which every file that refers to a moved
 * path by its path contains: each moved file's basename and stem (an
 * extensionless or `.js` specifier spells only the stem; a SCSS partial drops
 * its `_`), the directory name of a file its language names by directory
 * (`index.ts`, `init.lua`, a Go package), and each moved directory's name.
 * A moved file's own relative imports are found by reading it, so the caller
 * always reads the moved files themselves.
 */
export function pathSearchTerms(ctx: MoveContext): string[] {
  const terms = new Set<string>()
  for (const { from } of ctx.moves) {
    const name = basename(from)
    const stem = stemOf(name)
    terms.add(name)
    terms.add(stem)
    if (stem.startsWith('_') && stem.length > 1) terms.add(stem.slice(1))
    if (DIRECTORY_INDEX_STEMS.has(stem) || name.endsWith('.go')) terms.add(basename(dirname(from)))
  }
  for (const from of ctx.movedDirs.keys()) terms.add(basename(from))
  terms.delete('')
  return [...terms]
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/** How a specifier's last segment matched a file. */
type Form =
  /** The name as written. */
  | 'exact'
  /** `x.js` naming `x.ts`. */
  | 'js'
  /** An extension added (`./x` → `x.ts`, `require 'x'` → `x.rb`). */
  | 'appended'
  /** A directory standing for its index file. */
  | 'index'
  /** A SCSS partial: `x` → `_x.scss`. */
  | 'partial'
  /** The directory itself. */
  | 'dir'

/** How the specifier reached its base: what its rewrite has to spell again. */
type Via =
  | {
      kind: 'base'
      base: BaseId
      dir: string
      /** What the specifier starts with: `./` (or `../`), `/`, or nothing. */
      lead: '' | './' | '/'
    }
  | { kind: 'alias'; match: AliasMatch }
  | { kind: 'baseUrl'; dir: string }
  | { kind: 'go'; module: GoModule }
  | { kind: 'dart'; libDir: string; name: string }
  | { kind: 'absolute' }

type Found = { target: string; form: Form }
type Resolved = Found & { via: Via }

/** What a rewrite keeps from how the specifier was written. */
type SpecStyle = {
  trailingSlash: boolean
  /** The `.js`-family extension written, if any. */
  jsExt: string
  /** Lua's `a.b`: the rewrite joins segments with dots. */
  dottedName: boolean
}

function styleOf(spec: string, rules: ModuleRules): SpecStyle {
  return {
    trailingSlash: spec.length > 1 && spec.endsWith('/'),
    jsExt: JS_EXT_RE.exec(spec)?.[0] ?? '',
    dottedName: rules.dotted === true && !spec.includes('/'),
  }
}

function isDotRelative(spec: string): boolean {
  return spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')
}

function stripTrailingSeparator(path: string): string {
  return path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path
}

/** The file (or directory) `path` names under `rules`, in their lookup order. */
function lookup(world: World, rawPath: string, rules: ModuleRules): Found | null {
  const { fileExists, dirExists } = world.ctx
  const path = stripTrailingSeparator(rawPath)
  if (fileExists(path)) return { target: path, form: 'exact' }
  const js = rules.jsToTs ? JS_EXT_RE.exec(path) : null
  if (js) {
    const stem = path.slice(0, -js[0].length)
    for (const ext of JS_TO_TS[js[0]] ?? []) {
      if (fileExists(stem + ext)) return { target: stem + ext, form: 'js' }
    }
  }
  for (const ext of rules.extensions) {
    if (fileExists(path + ext)) return { target: path + ext, form: 'appended' }
  }
  if (rules.partials && !basename(path).startsWith('_')) {
    for (const ext of ['', ...rules.extensions]) {
      const partial = join(dirname(path), `_${basename(path)}${ext}`)
      if (fileExists(partial)) return { target: partial, form: 'partial' }
    }
  }
  if (dirExists(path)) {
    if (rules.directories) return { target: path, form: 'dir' }
    for (const index of rules.indexFiles) {
      if (fileExists(join(path, index))) return { target: join(path, index), form: 'index' }
    }
  }
  return null
}

/** Per-file state: the candidate, where it lands, and what has been claimed so far. */
type Scan = {
  world: World
  file: CandidateFile
  /** Where the file lands; its own path when it stays. */
  landing: string
  moves: boolean
  masked: string | null
  /** Whether the unmasked text is code, where a path lives in a string literal. */
  code: boolean
  edits: ReferenceEdit[]
  skipped: SkippedReference[]
  /** One flag per offset of the source: read by an earlier pass, never read again. */
  claimed: Uint8Array
}

function baseDirs(scan: Scan, base: BaseId): string[] {
  const { world } = scan
  const root = world.ctx.root
  const fileDir = dirname(scan.file.absPath)
  const pkg = (): string | null => nearestManifest(world, fileDir, PACKAGE_MANIFESTS)
  const under = (name: string): string[] => {
    const dirs = [pkg(), root].filter((dir): dir is string => dir !== null).map(dir => join(dir, name))
    return [...new Set(dirs)]
  }
  switch (base) {
    case 'file':
      return [fileDir]
    case 'root':
      return [root]
    case 'package': {
      const dir = pkg()
      return dir === null ? [] : [dir]
    }
    case 'crate': {
      const dir = nearestManifest(world, fileDir, CARGO_MANIFEST)
      return dir === null ? [] : [dir]
    }
    case 'include':
      return under('include')
    case 'lib':
      return under('lib')
    case 'lua':
      return [root, join(root, 'lua'), join(root, 'src')]
  }
}

function tryBases(
  scan: Scan,
  bases: readonly BaseId[],
  spec: string,
  lead: '' | './' | '/',
  rules: ModuleRules,
): Resolved | null {
  // Same directory under two bases: the first label wins, unless the rules
  // read a shared directory as the wider base (see `sameDirTakesWidestBase`).
  const labels = new Map<string, BaseId>()
  for (const base of bases) {
    for (const dir of baseDirs(scan, base)) {
      if (rules.sameDirTakesWidestBase || !labels.has(dir)) labels.set(dir, base)
    }
  }
  for (const [dir, base] of labels) {
    const found = lookup(scan.world, join(dir, spec), rules)
    if (found) return { ...found, via: { kind: 'base', base, dir, lead } }
  }
  return null
}

function resolveGo(scan: Scan, spec: string): Resolved | null {
  const mod = goModuleFor(scan.world, dirname(scan.file.absPath))
  if (!mod) return null
  let rel: string
  if (spec === mod.module) rel = ''
  else if (spec.startsWith(`${mod.module}/`)) rel = spec.slice(mod.module.length + 1)
  else return null
  const dir = rel ? join(mod.dir, rel) : mod.dir
  if (!scan.world.ctx.dirExists(dir)) return null
  return { target: dir, form: 'dir', via: { kind: 'go', module: mod } }
}

function resolveDart(scan: Scan, spec: string, rules: ModuleRules): Resolved | null {
  const match = DART_PACKAGE_RE.exec(spec)
  if (!match) return null
  const pubspec = pubspecFor(scan.world, dirname(scan.file.absPath))
  if (!pubspec || pubspec.name !== match[1]) return null
  const libDir = join(pubspec.dir, 'lib')
  const found = lookup(scan.world, join(libDir, match[2]!), rules)
  return found && { ...found, via: { kind: 'dart', libDir, name: pubspec.name } }
}

function resolveAlias(scan: Scan, spec: string, rules: ModuleRules): Resolved | null {
  const config = nearestAliasConfig(dirname(scan.file.absPath), scan.world.ctx, scan.world.aliases)
  if (!config) return null
  for (const match of aliasMatches(spec, config)) {
    const found = lookup(scan.world, match.path, rules)
    if (found) return { ...found, via: { kind: 'alias', match } }
  }
  if (config.baseUrl) {
    const found = lookup(scan.world, join(config.baseUrl, spec), rules)
    if (found) return { ...found, via: { kind: 'baseUrl', dir: config.baseUrl } }
  }
  return null
}

/** What `spec` (its path part) names in the tree before the move, or null. */
function resolveSpec(scan: Scan, spec: string, rules: ModuleRules, style: SpecStyle): Resolved | null {
  if (spec === '') return null
  if (rules.scheme === 'go-module') return resolveGo(scan, spec)
  if (rules.scheme === 'dart-package' && spec.startsWith('package:')) return resolveDart(scan, spec, rules)
  if (URL_SCHEME_RE.test(spec) || spec.startsWith('//')) return null
  const root = scan.world.ctx.root
  if (spec.startsWith('/')) {
    if (rules.leadingSlash === 'file') return tryBases(scan, ['file'], spec.slice(1), '/', rules)
    if (underDir(spec, root)) {
      const found = lookup(scan.world, spec, rules)
      return found && { ...found, via: { kind: 'absolute' } }
    }
    return rules.leadingSlash === 'root' ? tryBases(scan, ['root'], spec.slice(1), '/', rules) : null
  }
  if (isDotRelative(spec)) return tryBases(scan, rules.dotBases, spec, './', rules)
  if (rules.tsconfigAliases) {
    const aliased = resolveAlias(scan, spec, rules)
    if (aliased) return aliased
  }
  const name = style.dottedName ? spec.replaceAll('.', '/') : spec
  return tryBases(scan, rules.bases, name, '', rules)
}

// ---------------------------------------------------------------------------
// Rewrite
// ---------------------------------------------------------------------------

/** The longest of `extensions` that `path` ends with (never its whole name), or ''. */
function extensionIn(path: string, extensions: readonly string[]): string {
  const name = basename(path)
  let best = ''
  for (const ext of extensions) {
    if (ext.length > best.length && name.length > ext.length && name.endsWith(ext)) best = ext
  }
  return best
}

function stripExtension(path: string, extensions: readonly string[]): string {
  const ext = extensionIn(path, extensions)
  return ext ? path.slice(0, -ext.length) : path
}

/** Where the resolved target lands: a path, `'split'` (a scattered Go package), or null when it stays. */
function targetLanding(world: World, resolved: Resolved): string | 'split' | null {
  if (resolved.form !== 'dir') return movedTo(world, resolved.target)
  const moved = dirTarget(world, resolved.target)
  if (moved !== null) return moved
  return resolved.via.kind === 'go' ? goPackageLanding(world, resolved.target) : null
}

/** The new target spelled the way the specifier spelled the old one, still absolute. */
function styledPath(resolved: Resolved, newTarget: string, rules: ModuleRules, style: SpecStyle): string {
  switch (resolved.form) {
    case 'exact':
    case 'dir':
      return newTarget
    case 'js': {
      const oldExt = extensionIn(resolved.target, SOURCE_EXTENSIONS)
      const newExt = extensionIn(newTarget, SOURCE_EXTENSIONS) || extname(newTarget)
      const jsExt = newExt === oldExt ? style.jsExt : (TS_TO_JS[newExt] ?? newExt)
      return newTarget.slice(0, newTarget.length - newExt.length) + jsExt
    }
    case 'appended':
      return stripExtension(newTarget, rules.extensions)
    case 'partial': {
      const name = stripExtension(basename(newTarget), rules.extensions)
      return join(dirname(newTarget), name.startsWith('_') ? name.slice(1) : name)
    }
    case 'index':
      // Still an index (the directory moved, or the file kept its name): name
      // its directory again. Renamed: name the file.
      return rules.indexFiles.includes(basename(newTarget))
        ? dirname(newTarget)
        : stripExtension(newTarget, rules.extensions)
  }
}

function withLead(rel: string, lead: '' | './' | '/'): string {
  if (lead === '/') return `/${rel}`
  if (rel === '') return '.'
  if (lead === '' || rel === '..' || rel.startsWith('../')) return rel
  return `./${rel}`
}

function fromFile(scan: Scan, styled: string, lead: '' | './'): string {
  return withLead(slash(relative(dirname(scan.landing), styled)), lead)
}

/** The base directory a `base` specifier resolves against once the move is done. */
function baseDirAfter(scan: Scan, via: Extract<Via, { kind: 'base' }>): string | null {
  if (via.base === 'file') return dirname(scan.landing)
  if (!scan.moves) return via.dir
  if (via.base === 'package') return nearestManifestAfter(scan.world, dirname(scan.landing), PACKAGE_MANIFESTS)
  if (via.base === 'crate') return nearestManifestAfter(scan.world, dirname(scan.landing), CARGO_MANIFEST)
  return via.dir
}

type Formatted = { text: string } | { skip: string }

function formatSpec(
  scan: Scan,
  resolved: Resolved,
  styled: string,
  rules: ModuleRules,
  style: SpecStyle,
): Formatted {
  const { via } = resolved
  let text: string
  switch (via.kind) {
    case 'absolute':
      text = slash(styled)
      break
    case 'go': {
      const rel = relative(via.module.dir, styled)
      if (escapes(rel)) return { skip: SKIP_REASONS.outsideGoModule }
      text = rel ? `${via.module.module}/${slash(rel)}` : via.module.module
      break
    }
    case 'dart': {
      const rel = relative(via.libDir, styled)
      text = escapes(rel) || rel === '' ? fromFile(scan, styled, '') : `package:${via.name}/${slash(rel)}`
      break
    }
    case 'alias':
      text = specifierThroughAlias(via.match.alias, via.match.target, styled) ?? fromFile(scan, styled, './')
      break
    case 'baseUrl': {
      const rel = relative(via.dir, styled)
      text = escapes(rel) || rel === '' ? fromFile(scan, styled, './') : slash(rel)
      break
    }
    case 'base': {
      const dir = baseDirAfter(scan, via)
      const rel = dir === null ? null : relative(dir, styled)
      // A `./` or `../` specifier is a path from its base and may climb out
      // of it (`sqlx::migrate!("../../migrations")` in a workspace crate).
      if (rel === null || (escapes(rel) && via.base !== 'file' && via.lead !== './')) {
        // A bare name out of a load path, an include dir or a package: only a
        // language that also reads the file's own directory can still name it.
        if (!rules.bases.includes('file') && !rules.dotBases.includes('file')) {
          return { skip: SKIP_REASONS.outsideBase }
        }
        text = fromFile(scan, styled, via.lead === './' ? './' : '')
      } else {
        text = withLead(slash(rel), via.lead)
      }
      break
    }
  }
  if (style.dottedName) {
    const segments = text.split('/')
    if (segments.some(segment => segment === '' || segment.includes('.'))) return { skip: SKIP_REASONS.dottedName }
    text = segments.join('.')
  }
  if (style.trailingSlash && !text.endsWith('/')) text += '/'
  return { text }
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

function isClaimed(scan: Scan, start: number, end: number): boolean {
  for (let k = start; k < end; k++) if (scan.claimed[k]) return true
  return false
}

function claim(scan: Scan, start: number, end: number): void {
  scan.claimed.fill(1, start, end)
}

function addEdit(
  scan: Scan,
  offset: number,
  before: string,
  after: string,
  kind: ReferenceKind,
  reaches?: { target: string; followsMove: boolean },
): void {
  scan.edits.push({
    file: scan.file.absPath,
    offset,
    before,
    after,
    kind,
    ...(reaches !== undefined && { targets: [reaches.target] }),
    ...(reaches?.followsMove && { followsMove: true as const }),
  })
}

function addSkip(scan: Scan, offset: number, text: string, reason: string): void {
  scan.skipped.push({ file: scan.file.absPath, offset, text, reason })
}

/**
 * Records the rewrite of one resolved reference, if the move changes it,
 * naming the moved file it reaches; `followsMove` marks one a shim at the old
 * path cannot stand in for (rules.ts).
 */
function emitResolved(
  scan: Scan,
  offset: number,
  written: string,
  resolved: Resolved,
  rules: ModuleRules,
  kind: ReferenceKind,
  style: SpecStyle,
  followsMove = false,
): void {
  claim(scan, offset, offset + written.length)
  const landing = targetLanding(scan.world, resolved)
  if (landing === 'split') {
    addSkip(scan, offset, written, SKIP_REASONS.goSplit)
    return
  }
  if (landing === null && !scan.moves) return
  const styled = styledPath(resolved, landing ?? resolved.target, rules, style)
  const formatted = formatSpec(scan, resolved, styled, rules, style)
  if ('skip' in formatted) addSkip(scan, offset, written, formatted.skip)
  else if (formatted.text !== written) {
    addEdit(scan, offset, written, formatted.text, kind, landing === null ? undefined : { target: resolved.target, followsMove })
  }
}

/** A specifier in a module context. `raw` may carry a `?query`/`#hash`, which stays as is. */
function handleModuleSpec(scan: Scan, offset: number, raw: string, context: ModuleContext): void {
  const rules = context.module
  const cut = rules.urlSuffixes ? raw.search(QUERY_OR_HASH_RE) : -1
  const spec = cut >= 0 ? raw.slice(0, cut) : raw
  if (!spec || isClaimed(scan, offset, offset + spec.length)) return
  if (!scan.moves && !sharesMovedWord(scan.world, spec)) return
  const style = styleOf(spec, rules)
  const resolved = resolveSpec(scan, spec, rules, style)
  if (resolved) emitResolved(scan, offset, spec, resolved, rules, context.kind, style, context.followsMove === true)
}

/**
 * A token outside any module context: it counts only when it names an existing
 * file exactly. `kind` null reads prose, where a path from the project root is
 * a mention and one from the file's own directory or package a path.
 */
function handleExact(scan: Scan, offset: number, token: string, rules: ModuleRules, kind: ReferenceKind | null): void {
  if (!EXACT_TOKEN_RE.test(token) || token.startsWith('//')) return
  const hasSlash = token.includes('/')
  if (!hasSlash && !EXT_RE.test(token)) return
  // An exact path reaches a moved file only through that file's own name; a
  // holder that moves re-bases every path it resolves, so it reads them all.
  if (!scan.moves && !scan.world.movedNames.has(basename(token))) return
  if (isClaimed(scan, offset, offset + token.length)) return
  const effective = hasSlash ? rules : EXACT_NAME
  const style = styleOf(token, effective)
  const resolved = resolveSpec(scan, token, effective, style)
  if (!resolved || resolved.form !== 'exact') return
  const fromRoot = resolved.via.kind === 'absolute' || (resolved.via.kind === 'base' && resolved.via.base === 'root')
  emitResolved(scan, offset, token, resolved, effective, kind ?? (fromRoot ? 'mention' : 'path'), style)
}

/**
 * Whether `text` shares a word with a moved file's or directory's name, as
 * every spelling of one does. In a file that stays, a specifier sharing none
 * names nothing that moves: most do not, and reading each one's context and
 * resolving it took 2.3 s of a 4.6 s scan of 2,911 files here.
 */
function sharesMovedWord(world: World, text: string): boolean {
  for (const word of text.match(PATH_WORD_RE) ?? []) if (world.nameWords.has(word)) return true
  return false
}

// ---------------------------------------------------------------------------
// String literals
// ---------------------------------------------------------------------------

type Literal = {
  /** Where the literal begins, prefix included: the code before it ends here. */
  open: number
  /** Its content, between the quotes. */
  start: number
  end: number
  quote: string
  /** What precedes the quote: `f`, `rb`, `$`, `@`, `r#`. */
  prefix: string
}

function isSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

/** The unmasked prefix glued to a quote (`f"…"`, `$"…"`), or '' when it ends a longer word. */
function codePrefix(source: string, quote: number): string {
  let k = quote
  while (k > 0 && quote - k < 3 && PREFIX_CHAR_RE.test(source[k - 1]!)) k--
  if (k > 0 && WORD_CHAR_RE.test(source[k - 1]!)) return ''
  return source.slice(k, quote)
}

/**
 * The literal opening at `i` — the first masked character of a span — read to
 * its terminator. Every character on the way must be masked too: where the
 * mask says code, the reading went wrong and the literal is dropped, so a
 * stray quote can never swallow the specifier after it.
 */
function literalAt(source: string, masked: string, i: number): { literal: Literal | null; next: number } | null {
  let quoteAt = i
  let prefix: string
  let terminator: string
  let escapes = true
  let doubled = false
  RAW_PREFIX_RE.lastIndex = i
  const raw = RAW_PREFIX_RE.exec(source)
  if (raw) {
    quoteAt = i + raw[0].length - 1
    prefix = source.slice(i, quoteAt)
    terminator = `"${raw[1] ?? ''}`
    escapes = false
    doubled = prefix.includes('@')
  } else if (QUOTES.includes(source[i]!)) {
    prefix = codePrefix(source, i)
    terminator = source[i]!
  } else {
    return null
  }
  const quote = source[quoteAt]!
  let start = quoteAt + 1
  if (!raw && source.startsWith(quote.repeat(3), quoteAt)) {
    terminator = quote.repeat(3)
    start = quoteAt + 3
  }
  const n = source.length
  for (let k = start; k < n; ) {
    const ch = source[k]!
    if (source.startsWith(terminator, k)) {
      if (doubled && source.startsWith(terminator, k + terminator.length)) {
        k += terminator.length * 2
        continue
      }
      if (masked[k] === ch) return { literal: null, next: k }
      const open = raw ? i : i - prefix.length
      return { literal: { open, start, end: k, quote, prefix }, next: k + terminator.length }
    }
    if (masked[k] === ch && !isSpace(ch)) return { literal: null, next: k }
    k += escapes && ch === '\\' ? 2 : 1
  }
  return { literal: null, next: n }
}

/**
 * Every string literal of a masked language, off its mask. The mask blanks
 * strings and comments alike and leaves whitespace as it was, so a span's
 * start is told apart from its inside by the last non-blank character before
 * it; a span that is not a literal is skipped as a comment.
 */
function stringLiterals(source: string, masked: string): Literal[] {
  const literals: Literal[] = []
  const n = source.length
  let inSpan = false
  let lineSpan = false
  let i = 0
  while (i < n) {
    const ch = source[i]!
    if (ch === '\n') {
      if (lineSpan) inSpan = lineSpan = false
      i++
      continue
    }
    if (isSpace(ch)) {
      i++
      continue
    }
    if (masked[i] === ch) {
      inSpan = lineSpan = false
      i++
      continue
    }
    if (inSpan) {
      i++
      continue
    }
    const read = literalAt(source, masked, i)
    if (read) {
      if (read.literal) literals.push(read.literal)
      i = read.next
      continue
    }
    const block = BLOCK_SPANS.find(([open]) => source.startsWith(open, i))
    if (block) {
      const close = source.indexOf(block[1], i + block[0].length)
      i = close < 0 ? n : close + block[1].length
      continue
    }
    inSpan = lineSpan = true
    i++
  }
  return literals
}

/** Offset in `content` where interpolation starts, or -1 for a static literal. */
function interpolationAt(interpolation: Interpolation, literal: Literal, content: string): number {
  if (interpolation.quotes && !interpolation.quotes.includes(literal.quote)) return -1
  if (interpolation.prefix && !interpolation.prefix.test(literal.prefix)) return -1
  return content.search(interpolation.marker)
}

type Ranges = ReadonlyArray<readonly [number, number]>

function contextFor(
  rule: PathRule,
  masked: string,
  literal: Literal,
  regions: ReadonlyMap<ModuleContext, Ranges>,
): ModuleContext | null {
  let blanks = literal.open
  while (blanks > 0 && literal.open - blanks < LEAD_BLANKS && isSpace(masked[blanks - 1]!)) blanks--
  const lead = masked.slice(Math.max(0, blanks - LEAD_TEXT), literal.open)
  for (const context of rule.contexts) {
    if (context.at === 'literal' && context.lead.test(lead)) return context
    if (context.at === 'region' && regions.get(context)?.some(([a, b]) => literal.open >= a && literal.open < b)) {
      return context
    }
  }
  return null
}

/** Absolute paths a computed literal's static prefix can stand for. */
function prefixTargets(scan: Scan, prefix: string, rules: ModuleRules): string[] {
  if (!prefix) return []
  if (prefix.startsWith('/')) return [prefix, join(scan.world.ctx.root, prefix)]
  const bases = isDotRelative(prefix) ? rules.dotBases : rules.bases
  const targets = bases.flatMap(base => baseDirs(scan, base).map(dir => join(dir, prefix)))
  if (rules.tsconfigAliases && !isDotRelative(prefix)) {
    const config = nearestAliasConfig(dirname(scan.file.absPath), scan.world.ctx, scan.world.aliases)
    if (config) {
      targets.push(...aliasMatches(prefix, config).map(match => match.path))
      if (config.baseUrl) targets.push(join(config.baseUrl, prefix))
    }
  }
  return targets
}

/** Whether a path prefix could complete to a moved file or directory. */
function pointsAtMoved(world: World, prefix: string): boolean {
  if (world.ctx.moves.some(move => move.from.startsWith(prefix))) return true
  return world.dirMoves.some(([from]) => from.startsWith(prefix) || underDir(prefix, from))
}

/** `/`, `./`, `../../`: a prefix that names no segment reaches every path, so it says nothing of a moved one. */
const NAMELESS_PREFIX_RE = /^[./\\]*$/

/**
 * A literal with interpolation is never rewritten — the code computing it
 * would have to be read. It is listed when its static prefix could reach a
 * moved path through a segment it names, or when it is relative and the file
 * holding it moves.
 */
function handleComputed(scan: Scan, literal: Literal, content: string, at: number, context: ModuleContext | null): void {
  let prefix = content.slice(0, at)
  const cut = prefix.search(QUERY_OR_HASH_RE)
  if (cut >= 0) prefix = prefix.slice(0, cut)
  if (!context && !prefix.includes('/')) return
  const ownBaseMoves = scan.moves && isDotRelative(prefix)
  if (!ownBaseMoves && NAMELESS_PREFIX_RE.test(prefix)) return
  const rules = context?.module ?? EXACT_PATH
  // A whole specifier before the computed part (`./x.js?t=${…}`) resolves like
  // any other, `.js`-names-`.ts` included; a partial one can only be compared.
  const whole = prefix ? resolveSpec(scan, prefix, rules, styleOf(prefix, rules)) : null
  const reaches =
    ownBaseMoves ||
    (whole !== null && targetLanding(scan.world, whole) !== null) ||
    prefixTargets(scan, prefix, rules).some(target => pointsAtMoved(scan.world, target))
  if (!reaches) return
  claim(scan, literal.start, literal.end)
  addSkip(scan, literal.start, content, SKIP_REASONS.computed)
}

function scanLiterals(scan: Scan, rule: PathRule | null, masked: string): void {
  const { source } = scan.file
  const regions = new Map<ModuleContext, Ranges>()
  for (const context of rule?.contexts ?? []) {
    if (context.at !== 'region') continue
    regions.set(
      context,
      [...masked.matchAll(context.region)].map(match => [match.index, match.index + match[0].length] as const),
    )
  }
  for (const literal of stringLiterals(source, masked)) {
    if (isClaimed(scan, literal.start, literal.end)) continue
    const content = source.slice(literal.start, literal.end)
    const computed = rule?.interpolation ? interpolationAt(rule.interpolation, literal, content) : -1
    if (computed < 0 && !scan.moves && !sharesMovedWord(scan.world, content)) continue
    const context = rule ? contextFor(rule, masked, literal, regions) : null
    if (computed >= 0) handleComputed(scan, literal, content, computed, context)
    else if (context) handleModuleSpec(scan, literal.start, content, context)
    else handleExact(scan, literal.start, content, EXACT_PATH, 'path')
  }
}

// ---------------------------------------------------------------------------
// Patterns, tokens, mentions, bare names
// ---------------------------------------------------------------------------

function scanPattern(scan: Scan, context: Extract<ModuleContext, { at: 'pattern' }>): void {
  const { source } = scan.file
  const { masked } = scan
  for (const [start, end] of patternSpecs(context, source)) {
    if (masked && context.in !== 'any') {
      const inCode = masked[start] === source[start]
      if (inCode !== (context.in === 'code')) continue
    }
    handleModuleSpec(scan, start, source.slice(start, end), context)
  }
}

/** Path-like tokens of prose and config — or of shell code — outside comments and strings. */
function scanTextTokens(scan: Scan, inCode: boolean): void {
  const { source } = scan.file
  const { masked } = scan
  for (const match of source.matchAll(TEXT_TOKEN_RE)) {
    const at = match.index
    if (masked && masked[at] !== source[at]) continue
    // The rest of a URL (`https://…`, `git@host:org/repo`).
    if (source[at - 1] === ':') continue
    const token = match[0].replace(TRAILING_DOTS_RE, '')
    if (token) handleExact(scan, at, token, inCode ? EXACT_PATH : EXACT_PATH_IN_TEXT, inCode ? 'path' : null)
  }
}

function mentionBoundary(source: string, at: number, end: number, target: MentionTarget): boolean {
  const after = source[end]
  if (after === '/' || after === '\\') {
    if (!target.dir) return false
  } else {
    if (target.prefixOnly) return false
    // `:89`, `#L10`, `)` and a sentence's `.` end a path; `.ts`, `-x` or `/y` continue it.
    if (after !== undefined && PATH_CONTINUE_RE.test(after)) return false
    if (after === '.' && WORD_CHAR_RE.test(source[end + 1] ?? '')) return false
  }
  const before = source[at - 1]
  if (before === undefined || !PATH_CHAR_RE.test(before)) return true
  if (!target.rootRelative || !source.startsWith('./', at - 2)) return false
  const beforeDot = source[at - 3]
  return beforeDot === undefined || !PATH_CHAR_RE.test(beforeDot)
}

/**
 * The full path of a moved file or directory, wherever the earlier passes left
 * it — in code, only inside strings and comments. Each target is searched in
 * turn, longest first; past MAX_SEARCHED_MENTIONS, one walk over the text
 * finds them all instead (where a mention can start — no path character
 * before it, or a `./` — the trie names every target spelled from there), and
 * they are judged in the order the searches would meet them. A search per
 * target costs a pass over the file each: 2,000 moved files took 1.3 s over
 * 200 candidates, 0.19 s in one walk.
 */
function scanMentions(scan: Scan): void {
  const { source } = scan.file
  const { masked } = scan
  const { mentions, mentionTrie } = scan.world
  const found: Array<readonly [target: number, at: number]> = []
  if (mentions.length <= MAX_SEARCHED_MENTIONS) {
    for (const [i, target] of mentions.entries()) {
      for (let at = source.indexOf(target.text); at >= 0; at = source.indexOf(target.text, at + 1)) found.push([i, at])
    }
  } else {
    for (let at = 0; at < source.length; at++) {
      const first = mentionTrie.next.get(source[at]!)
      if (!first) continue
      const free = at === 0 || !PATH_CHAR_RE.test(source[at - 1]!)
      const dotted = !free && source.startsWith('./', at - 2) && (at < 3 || !PATH_CHAR_RE.test(source[at - 3]!))
      if (!free && !dotted) continue
      let node: TrieNode | undefined = first
      for (let k = at + 1; node; k++) {
        for (const i of node.ends) if (free || mentions[i]!.rootRelative) found.push([i, at])
        node = k < source.length ? node.next.get(source[k]!) : undefined
      }
    }
    found.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  }
  for (const [i, at] of found) {
    const target = mentions[i]!
    const end = at + target.text.length
    if (!mentionBoundary(source, at, end, target)) continue
    if (scan.code && masked && masked[at] === source[at]) continue
    if (isClaimed(scan, at, end)) continue
    claim(scan, at, end)
    addEdit(scan, at, target.text, target.to, 'mention')
  }
}

/** A renamed file's bare name: listed, since nothing says which file it meant. */
function scanBareNames(scan: Scan): void {
  const { source } = scan.file
  const { masked } = scan
  for (const name of scan.world.renamedNames) {
    for (let at = source.indexOf(name); at >= 0; at = source.indexOf(name, at + 1)) {
      const end = at + name.length
      const before = source[at - 1]
      const after = source[end]
      if (before !== undefined && PATH_CHAR_RE.test(before)) continue
      if (after !== undefined && PATH_CONTINUE_RE.test(after)) continue
      if (after === '.' && WORD_CHAR_RE.test(source[end + 1] ?? '')) continue
      if (scan.code && masked && masked[at] === source[at]) continue
      if (isClaimed(scan, at, end)) continue
      addSkip(scan, at, name, SKIP_REASONS.bareName)
    }
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * The path references in one file — including a moved file's own relative
 * paths, re-based from where it lands. Edits are against `file.source`,
 * sorted and non-overlapping; skipped references are what was found and
 * deliberately left alone.
 */
export function pathReferences(file: CandidateFile, ctx: MoveContext): FileReferences {
  if (!file.source) return { edits: [], skipped: [] }
  const world = worldOf(ctx)
  const landing = movedTo(world, file.absPath) ?? file.absPath
  const rule = ruleForLang(file.lang)
  const masked =
    file.lang && file.source.length <= SCAN_MAX_BYTES ? maskSourceForLang(file.source, file.lang) : null
  const scan: Scan = {
    world,
    file,
    landing,
    moves: landing !== file.absPath,
    masked,
    code: masked !== null && file.lang !== null && !TEXT_LANGS.has(file.lang),
    edits: [],
    skipped: [],
    claimed: new Uint8Array(file.source.length),
  }
  for (const context of rule?.contexts ?? []) {
    if (context.at === 'pattern') scanPattern(scan, context)
  }
  if (scan.code && masked !== null) scanLiterals(scan, rule, masked)
  if (!scan.code) scanTextTokens(scan, false)
  else if (rule?.barePathsInCode) scanTextTokens(scan, true)
  scanMentions(scan)
  scanBareNames(scan)
  scan.edits.sort((a, b) => a.offset - b.offset)
  scan.skipped.sort((a, b) => a.offset - b.offset)
  return { edits: scan.edits, skipped: scan.skipped }
}
