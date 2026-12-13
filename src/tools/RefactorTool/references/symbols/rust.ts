// Rust imports for a declaration move. An item is named by the module it sits
// in, and a module by the `mod` tree (names/rust.ts reads both), so items that
// leave `crate::a` for `crate::b` change what four places must say:
//
//   - the destination: the `use` items the moved code relied on, spelled from
//     the crate root (a `super::` means something else there), and the
//     source's own items it calls, imported by path; a new destination file
//     is declared (`mod b;`) in its parent module;
//   - the source: the `use` items only the moved code needed go, and the moved
//     names it still uses are imported back — or re-exported with `reexport`;
//   - every other file: `use crate::a::X`, `super::X`, `a::X::new()` naming a
//     moved item point at `crate::b` (a group with names that stay is split);
//   - visibility: a private item one side now reaches across modules becomes
//     `pub(crate)`, and the result says so.
//
// Paths are read off the string/comment mask, so a doc link or a string is
// never touched. What it cannot see: private fields and methods (an `impl`
// method or a field the other side used), and `macro_rules!` scoping, which
// follows text order rather than paths — the result warns about the macros.

import { statSync } from 'fs'
import { join, relative } from 'path'

import { maskSourceForLang, scanSymbols } from 'src/tools/shared/codeOutline/scanSymbols.js'
import type { SymbolEntry } from 'src/tools/shared/codeOutline/types.js'
import { applyEdits } from 'src/tools/RefactorTool/plan.js'
import { cutEdits, type DeclarationBlock, joinBlocks } from 'src/tools/RefactorTool/declarations/blocks.js'
import type {
  DeclarationAdapter,
  DeclarationPlan,
  DeclarationPlanParams,
} from 'src/tools/RefactorTool/declarations/types.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import {
  attributesStart,
  CODE_PATH_RE,
  inlinePathAt,
  insertionEdit,
  leadingRegion,
  lineEndOf,
  lineStartOf,
  type Loc,
  locOf,
  type Model,
  moduleFileBefore,
  moveModel,
  type Parsed,
  parentFileBefore,
  parseSource,
  parseUseTree,
  rawIdent,
  type Seg,
  SEG_RE,
  segOf,
  type Unit,
  USE_RE,
  type UseNode,
} from 'src/tools/RefactorTool/references/names/rust.js'
import type { MoveContext, ReferenceEdit, SkippedReference } from 'src/tools/RefactorTool/references/types.js'

/** An identifier that is not a field or method (`.x`), a path tail (`a::x`) or a lifetime. */
const IDENT_RE = /(?<![\w$.'])(?<!::)(?:r#)?[A-Za-z_][A-Za-z0-9_]*/g
/** A method call, `x.read(` or `T::from_str(`: what a trait imported for its methods is for. */
const METHOD_CALL_RE = /(?:\.|::)\s*(?:r#)?[a-z_][A-Za-z0-9_]*\s*(?:::\s*<[^>]*>\s*)?\(/
const VIS_RE = /^pub(?:\s*\([^)]*\))?(?![\w])/
const ALIAS_RE = /\bas\s+((?:r#)?[A-Za-z_][A-Za-z0-9_]*)\s*$/
const PUB_CRATE_RE = /^pub\s*\(\s*crate\s*\)$/
const WHITESPACE_RE = /\s/
const PUB_SUPER_RE = /^pub\s*\(\s*super\s*\)$/
const PUB_IN_CRATE_RE = /^pub\s*\(\s*in\s+crate((?:\s*::\s*(?:r#)?[A-Za-z_][A-Za-z0-9_]*)*)\s*\)$/
const PATH_SEP_RE = /\s*::\s*/
const MACRO_RULES_RE = /^macro_rules!/
const BLANK_RE = /^[ \t]*$/
const INDENT_RE = /^[ \t]*/
const TRAILING_NEWLINES_RE = /\n*$/
const EXT_TRAIT_RE = /Ext$/

/**
 * Traits imported for their methods, which the code calls without naming
 * the trait: such an import is copied whenever the moved code calls a method,
 * and never removed from the source, which may call one too. The prelude's
 * (Iterator, ToString, TryFrom …) are never imported for that.
 */
const METHOD_TRAITS = new Set([
  'Read', 'Write', 'BufRead', 'Seek', 'FromStr', 'Hash', 'Hasher', 'Borrow', 'BorrowMut', 'Itertools', 'Context',
  'Rng', 'SliceRandom', 'Digest', 'Buf', 'BufMut', 'Error',
])

type Edit = { offset: number; before: string; after: string }

type Leaf = {
  node: UseNode
  /** The path from the statement's root, a trailing `self` dropped. */
  segs: Seg[]
  /** The name it binds: its alias or last segment; null for a glob. */
  binding: string | null
  alias: string | null
}

type UseStmt = {
  /** Where `pub` or `use` starts. */
  start: number
  vis: string
  root: UseNode
  semi: number
  /** Brace depth on the mask: 0 at the file's top level. */
  depth: number
  inline: string[]
  leaves: Leaf[]
}

/** How a path's first segments were read. */
type Head = 'crate' | 'self' | 'super' | 'child' | 'binding' | 'extern' | 'root'

type Resolved = {
  head: Head
  /** The module the head names, in the source's crate. */
  base: string[]
  /** How many segments the head took. */
  consumed: number
  target: string[]
  dollar: boolean
}

/** One file read for its paths. */
type Scope = {
  file: string
  source: string
  parsed: Parsed
  loc: Loc
  /** The modules declared at the file's own level: `mod x;` and `mod x { … }`. */
  children: ReadonlySet<string>
  /** Top-level items a path may start from (the source's own declarations). */
  items: ReadonlySet<string>
  uses: UseStmt[]
  /** Names its `use` items bind to a path in the source's crate, keyed by inline module. */
  bindings: Map<string, string[]>
}

/** The move: the source's crate, both module paths, the names that move. */
type World = {
  root: string
  model: Model
  unit: Unit
  srcPath: readonly string[]
  destPath: readonly string[]
  moved: ReadonlySet<string>
}

function fail(message: string): { error: string } {
  return { error: `${REFACTOR_TOOL_NAME}: ${message}` }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function stripRaw(ident: string): string {
  return ident.startsWith('r#') ? ident.slice(2) : ident
}

function startsWith(path: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= path.length && prefix.every((seg, i) => path[i] === seg)
}

function samePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && startsWith(a, b)
}

function modName(path: readonly string[]): string {
  return path.length === 0 ? 'crate' : `crate::${path.join('::')}`
}

/** Identifiers used as names in `masked` between `from` and `to`, outside the `skip` ranges. */
function identifiersIn(
  masked: string,
  from = 0,
  to = masked.length,
  skip: ReadonlyArray<readonly [number, number]> = [],
): Set<string> {
  const out = new Set<string>()
  const region = masked.slice(from, to)
  for (const match of region.matchAll(IDENT_RE)) {
    const at = from + match.index
    if (skip.some(([start, end]) => at >= start && at < end)) continue
    out.add(stripRaw(match[0]))
  }
  return out
}

// ---------------------------------------------------------------------------
// `use` statements as leaves
// ---------------------------------------------------------------------------

function leavesOf(source: string, root: UseNode): Leaf[] {
  const out: Leaf[] = []
  const walk = (node: UseNode, prefix: readonly Seg[]): void => {
    const segs = [...prefix, ...node.segs]
    if (node.children) {
      for (const child of node.children) walk(child, segs)
      return
    }
    const selfItem = node.segs.length === 1 && node.segs[0]?.name === 'self'
    const path = selfItem ? segs.slice(0, -1) : segs
    const aliasText = node.alias ? (ALIAS_RE.exec(source.slice(node.start, node.end))?.[1] ?? null) : null
    const alias = aliasText === null ? null : stripRaw(aliasText)
    out.push({
      node,
      segs: path,
      binding: node.glob ? null : (alias ?? path[path.length - 1]?.name ?? null),
      alias: aliasText,
    })
  }
  walk(root, [])
  return out
}

function useStatements(parsed: Parsed): UseStmt[] {
  const { source, masked } = parsed
  const out: UseStmt[] = []
  let depth = 0
  let cursor = 0
  let coveredTo = -1
  for (const match of masked.matchAll(USE_RE)) {
    const start = match.index
    if (start < coveredTo) continue
    for (; cursor < start; cursor++) {
      if (masked[cursor] === '{') depth++
      else if (masked[cursor] === '}') depth--
    }
    const tree = parseUseTree(masked, start + match[0].length)
    if (!tree) continue
    coveredTo = tree.semi + 1
    out.push({
      start,
      vis: (match[1] ?? '').trim(),
      root: tree.node,
      semi: tree.semi,
      depth,
      inline: inlinePathAt(parsed.inline, start),
      leaves: leavesOf(source, tree.node),
    })
  }
  return out
}

function bindingKey(inline: readonly string[], name: string): string {
  return `${inline.join('::')}\u0000${name}`
}

function useRanges(uses: readonly UseStmt[]): Array<[number, number]> {
  return uses.map(stmt => [stmt.start, stmt.semi + 1])
}

// ---------------------------------------------------------------------------
// Resolving a path to the source's crate
// ---------------------------------------------------------------------------

/** The path `segs` names in the source's crate, or null when it names something else (std, another crate). */
function resolve(
  world: World,
  scope: Scope,
  segs: readonly Seg[],
  leadingColons: boolean,
  offset: number,
  inUse: boolean,
): Resolved | null {
  const first = segs[0]
  if (!first) return null
  const inline = inlinePathAt(scope.parsed.inline, offset)
  const module = [...scope.loc.path, ...inline]
  const same = scope.loc.unit.key === world.unit.key
  const names = segs.map(seg => seg.name)
  const done = (head: Head, base: readonly string[], consumed: number, dollar = false): Resolved => ({
    head,
    base: [...base],
    consumed,
    target: [...base, ...names.slice(consumed)],
    dollar,
  })
  const crateName = world.unit.crateName
  if (leadingColons) {
    if (same && scope.loc.unit.edition2015) return done('root', [], 0)
    return !same && crateName !== null && first.name === crateName ? done('extern', [], 1) : null
  }
  if (first.name === 'crate') return same ? done('crate', [], 1, first.text === '$crate') : null
  if (first.name === 'self' || first.name === 'super') {
    if (!same) return null
    let up = first.name === 'super' ? 1 : 0
    let consumed = 1
    while (segs[consumed]?.name === 'super') {
      up++
      consumed++
    }
    if (up > module.length) return null
    return done(first.name, module.slice(0, module.length - up), consumed)
  }
  // A 2015 `use` path starts at the crate root.
  if (same && inUse && scope.loc.unit.edition2015) return done('root', [], 0)
  if (same && inline.length === 0 && (scope.children.has(first.name) || scope.items.has(first.name))) {
    return done('child', module, 0)
  }
  const bound = scope.bindings.get(bindingKey(inline, first.name))
  if (bound) return done('binding', bound, 1)
  if (!same && crateName !== null && first.name === crateName) return done('extern', [], 1)
  return null
}

/** The moved name a path passes through: `crate::a::M::new` → M. */
function movedAt(world: World, target: readonly string[]): string | null {
  if (target.length <= world.srcPath.length || !startsWith(target, world.srcPath)) return null
  const name = target[world.srcPath.length]!
  return world.moved.has(name) ? name : null
}

/** A path into the source, after the move: a moved item's path goes through the destination. */
function mapMoved(world: World, target: readonly string[]): string[] {
  return movedAt(world, target) === null ? [...target] : [...world.destPath, ...target.slice(world.srcPath.length)]
}

/** How `scope` names the destination module, in the style of the head it used for the source. */
function renderDest(world: World, scope: Scope, segs: readonly Seg[], r: Resolved): string | null {
  const dest = world.destPath
  if (r.head !== 'binding' && startsWith(dest, r.base)) {
    const parts = [...segs.slice(0, r.consumed).map(seg => seg.text), ...dest.slice(r.base.length).map(rawIdent)]
    if (parts.length > 0) return parts.join('::')
  }
  return renderAbsolute(world, scope, dest, r.dollar)
}

/** `crate::a::b` from inside the crate, `name::a::b` from another one; null when it cannot be named. */
function renderAbsolute(world: World, scope: Scope, path: readonly string[], dollar = false): string | null {
  const head = scope.loc.unit.key === world.unit.key ? (dollar ? '$crate' : 'crate') : world.unit.crateName
  return head === null ? null : [head, ...path.map(rawIdent)].join('::')
}

function scopeOf(world: World, file: string, source: string, items: ReadonlySet<string> = new Set()): Scope | null {
  const loc = locOf(world.model, file)
  const parsed = parseSource(source)
  if (!loc || !parsed) return null
  const topInline = parsed.inline.filter(mod => !parsed.inline.some(outer => outer.open < mod.open && mod.close < outer.close))
  const scope: Scope = {
    file,
    source,
    parsed,
    loc,
    children: new Set([...parsed.decls.map(decl => decl.name), ...topInline.map(mod => mod.name)]),
    items,
    uses: useStatements(parsed),
    bindings: new Map(),
  }
  for (const stmt of scope.uses) {
    for (const leaf of stmt.leaves) {
      if (leaf.binding === null) continue
      const r = resolve(world, scope, leaf.segs, stmt.root.leadingColons, stmt.start, true)
      if (r) scope.bindings.set(bindingKey(stmt.inline, leaf.binding), r.target)
    }
  }
  return scope
}

// ---------------------------------------------------------------------------
// Editing `use` statements
// ---------------------------------------------------------------------------

function isSelfLeaf(node: UseNode): boolean {
  return node.children === null && node.segs.length === 1 && node.segs[0]?.name === 'self'
}

/** Edits dropping the `drop` leaves under `node`; true when nothing of it would be left. */
function dropFromGroup(source: string, node: UseNode, drop: ReadonlySet<UseNode>, out: Edit[]): boolean {
  if (!node.children) return drop.has(node)
  const children = node.children
  const local: Edit[] = []
  const removed = children.map(child => {
    const inner: Edit[] = []
    const emptied = dropFromGroup(source, child, drop, inner)
    if (!emptied) local.push(...inner)
    return emptied
  })
  if (children.length > 0 && removed.every(Boolean)) return true
  const lastKept = removed.lastIndexOf(false)
  const keptOnly = children[lastKept]!
  if (removed.some(Boolean) && removed.filter(r => !r).length === 1 && local.length === 0 && !isSelfLeaf(keptOnly)) {
    // One item left: `a::{x}` reads `a::x`.
    const open = source.lastIndexOf('{', children[0]!.start)
    if (open >= node.start) {
      out.push({ offset: open, before: source.slice(open, node.end), after: source.slice(keptOnly.start, keptOnly.end) })
      return false
    }
  }
  for (let i = 0; i < children.length; i++) {
    if (!removed[i]) continue
    const kept = children[lastKept]!
    if (i > lastKept) {
      // The tail: from the last kept item's end, so its separator goes too.
      const lastChild = children[children.length - 1]!
      local.push({ offset: kept.end, before: source.slice(kept.end, lastChild.end), after: '' })
      break
    }
    const next = children[i + 1]!
    local.push({ offset: children[i]!.start, before: source.slice(children[i]!.start, next.start), after: '' })
  }
  out.push(...local)
  return false
}

/** The statement's span with its attributes: its whole lines when nothing else shares them. */
function statementSpan(parsed: Parsed, stmt: UseStmt): { start: number; end: number; ownsLines: boolean } {
  const { source, masked } = parsed
  const attrStart = attributesStart(masked, stmt.start)
  const lineStart = lineStartOf(source, attrStart)
  const lineEnd = lineEndOf(source, stmt.semi + 1)
  const ownsLines = BLANK_RE.test(source.slice(lineStart, attrStart)) && BLANK_RE.test(masked.slice(stmt.semi + 1, lineEnd))
  return ownsLines
    ? { start: lineStart, end: Math.min(lineEnd + 1, source.length), ownsLines }
    : { start: attrStart, end: stmt.semi + 1, ownsLines }
}

function removeStatement(parsed: Parsed, stmt: UseStmt): Edit {
  const span = statementSpan(parsed, stmt)
  return { offset: span.start, before: parsed.source.slice(span.start, span.end), after: '' }
}

/** `text` as a statement of its own beside `stmt`: same indent, attributes and visibility. */
function siblingStatements(parsed: Parsed, stmt: UseStmt, texts: readonly string[], vis = stmt.vis): string[] {
  const { source, masked } = parsed
  const attrStart = attributesStart(masked, stmt.start)
  const lineStart = lineStartOf(source, attrStart)
  const indent = BLANK_RE.test(source.slice(lineStart, attrStart)) ? source.slice(lineStart, attrStart) : ''
  const attrs = source.slice(attrStart, stmt.start)
  return texts.map(text => `${indent}${attrs}${vis ? `${vis} ` : ''}use ${text};`)
}

/**
 * Whole-line removals that leave two blank lines together, or one at the top
 * of the file, take the blank line after them too.
 */
function tidyRemovals(source: string, edits: readonly Edit[]): Edit[] {
  const out: Edit[] = []
  const sorted = [...edits].sort((a, b) => a.offset - b.offset)
  for (const edit of sorted) {
    const prev = out[out.length - 1]
    const wholeLines = edit.after === '' && (edit.offset === 0 || source[edit.offset - 1] === '\n') && edit.before.endsWith('\n')
    if (prev && wholeLines && prev.after === '' && prev.offset + prev.before.length === edit.offset && prev.before.endsWith('\n')) {
      prev.before += edit.before
      continue
    }
    out.push({ ...edit })
  }
  for (const edit of out) {
    if (edit.after !== '' || !edit.before.endsWith('\n')) continue
    const end = edit.offset + edit.before.length
    const blankBefore = edit.offset === 0 || source.slice(0, edit.offset).endsWith('\n\n')
    if (blankBefore && source[end] === '\n') edit.before += '\n'
  }
  return out
}

// ---------------------------------------------------------------------------
// Rewriting the paths of one file
// ---------------------------------------------------------------------------

type Rewrite = {
  edits: Edit[]
  /** The moved names this file reaches, with the module each use sits in. */
  users: Map<string, string[][]>
  skipped: SkippedReference[]
}

function addUser(users: Map<string, string[][]>, name: string, module: string[]): void {
  const list = users.get(name) ?? []
  list.push(module)
  users.set(name, list)
}

/**
 * Points the paths of `scope` that name a moved item at the destination.
 * `local` is for the destination itself: an import of a moved name goes,
 * since the name is declared there now.
 */
function rewritePaths(world: World, scope: Scope, mode: 'repoint' | 'local', withUses = true): Rewrite {
  const { parsed, source } = scope
  const edits: Edit[] = []
  const users = new Map<string, string[][]>()
  const skipped: SkippedReference[] = []
  const moduleAt = (offset: number): string[] => [...scope.loc.path, ...inlinePathAt(parsed.inline, offset)]
  const explicitlyBound = (inline: readonly string[], name: string): boolean =>
    scope.uses.some(stmt => samePath(stmt.inline, inline) && stmt.leaves.some(leaf => leaf.binding === name && !leaf.node.glob))
  const ranges = useRanges(scope.uses)
  const usedNames = identifiersIn(parsed.masked, 0, parsed.masked.length, ranges)

  /** The prefix of `segs` before the moved item, re-pointed; null when the head already passed it. */
  const prefixEdit = (segs: readonly Seg[], r: Resolved, spanStart: number): Edit | null => {
    const at = r.consumed + (world.srcPath.length - r.base.length)
    if (at < r.consumed || at < 1) return null
    const lastSeg = segs[at - 1]
    const text = renderDest(world, scope, segs, r)
    if (!lastSeg || text === null) return null
    return { offset: spanStart, before: source.slice(spanStart, lastSeg.end), after: text }
  }

  if (withUses) {
    for (const stmt of scope.uses) {
      const module = moduleAt(stmt.start)
      const movedLeaves: Array<{ leaf: Leaf; name: string; target: string[] }> = []
      const globsOfSource: Leaf[] = []
      for (const leaf of stmt.leaves) {
        const r = resolve(world, scope, leaf.segs, stmt.root.leadingColons, stmt.start, true)
        if (!r) continue
        const name = movedAt(world, r.target)
        if (name !== null) movedLeaves.push({ leaf, name, target: r.target })
        else if (leaf.node.glob && samePath(r.target, world.srcPath)) globsOfSource.push(leaf)
      }
      for (const { name } of movedLeaves) addUser(users, name, module)

      if (movedLeaves.length > 0) {
        const root = stmt.root
        const allMoved = movedLeaves.length === stmt.leaves.length
        const rootResolved = root.segs.length > 0 ? resolve(world, scope, root.segs, root.leadingColons, stmt.start, true) : null
        if (mode === 'local' && allMoved) {
          edits.push(removeStatement(parsed, stmt))
        } else if (mode === 'repoint' && allMoved && rootResolved && (root.children === null || samePath(rootResolved.target, world.srcPath))) {
          // Everything it names moved: re-point its prefix in place.
          // A leading `::` goes with the prefix: `::app::a::X` and `app::b::X` name the same crate.
          const edit = prefixEdit(root.segs, rootResolved, root.start)
          if (edit) edits.push(edit)
          else skipped.push({ file: scope.file, offset: stmt.start, text: source.slice(stmt.start, stmt.semi + 1), reason: 'could not re-point this import' })
        } else {
          const drop = new Set(movedLeaves.map(({ leaf }) => leaf.node))
          const local: Edit[] = []
          const emptied = dropFromGroup(source, root, drop, local)
          const splits: string[] = []
          if (mode === 'repoint') {
            for (const { leaf, target } of movedLeaves) {
              const head = renderAbsolute(world, scope, mapMoved(world, target))
              if (head === null) {
                skipped.push({ file: scope.file, offset: leaf.node.start, text: source.slice(leaf.node.start, leaf.node.end), reason: 'the destination cannot be named from this crate' })
                continue
              }
              splits.push(`${head}${leaf.node.glob ? '::*' : ''}${leaf.alias ? ` as ${leaf.alias}` : ''}`)
            }
          }
          if (emptied) {
            if (splits.length === 0) edits.push(removeStatement(parsed, stmt))
            else {
              // Every item left: the statement becomes the split-out ones.
              const lines = siblingStatements(parsed, stmt, splits)
              const attrStart = attributesStart(parsed.masked, stmt.start)
              edits.push({
                offset: attrStart,
                before: source.slice(attrStart, stmt.semi + 1),
                after: [lines[0]!.trimStart(), ...lines.slice(1)].join('\n'),
              })
            }
          } else {
            edits.push(...local)
            if (splits.length > 0) {
              edits.push({ offset: stmt.semi + 1, before: '', after: siblingStatements(parsed, stmt, splits).map(line => `\n${line}`).join('') })
            }
          }
        }
      }

      // A glob of the source no longer brings the moved names: import the ones this file uses.
      if (mode === 'repoint' && globsOfSource.length > 0) {
        const names = [...world.moved].filter(name => usedNames.has(name) && !explicitlyBound(stmt.inline, name))
        const head = renderAbsolute(world, scope, world.destPath)
        if (names.length > 0 && head !== null) {
          for (const name of names) addUser(users, name, module)
          const list = names.map(rawIdent)
          const text = list.length === 1 ? `${head}::${list[0]}` : `${head}::{${list.join(', ')}}`
          edits.push({ offset: stmt.semi + 1, before: '', after: siblingStatements(parsed, stmt, [text], '').map(line => `\n${line}`).join('') })
        }
      }
    }
  }

  for (const match of parsed.masked.matchAll(CODE_PATH_RE)) {
    const start = match.index
    if (ranges.some(([from, to]) => start >= from && start < to)) continue
    const segs = [...match[0].matchAll(SEG_RE)].map(seg => segOf(seg[0], start + seg.index))
    const r = resolve(world, scope, segs, false, start, false)
    if (!r) continue
    const name = movedAt(world, r.target)
    if (name === null) continue
    const edit = prefixEdit(segs, r, start)
    if (!edit) continue
    addUser(users, name, moduleAt(start))
    edits.push(edit)
  }
  return { edits, users, skipped }
}

// ---------------------------------------------------------------------------
// Visibility
// ---------------------------------------------------------------------------

function visOf(entry: SymbolEntry): string {
  return VIS_RE.exec(entry.signature)?.[0] ?? ''
}

/** Whether an item of module `owner` declared with `vis` can be named from module `user`. */
function visibleFrom(vis: string, owner: readonly string[], user: readonly string[]): boolean {
  if (vis === 'pub' || PUB_CRATE_RE.test(vis)) return true
  if (PUB_SUPER_RE.test(vis)) return startsWith(user, owner.slice(0, -1))
  const inCrate = PUB_IN_CRATE_RE.exec(vis)
  if (inCrate) {
    const path = (inCrate[1] ?? '').split(PATH_SEP_RE).filter(Boolean).map(stripRaw)
    return startsWith(user, path)
  }
  // Private, `pub(self)`, or a `pub(in …)` relative path: the module and what is below it.
  return startsWith(user, owner)
}

/** The edit making `entry` `pub(crate)`, as an offset into `text`; null when its line is not where the outline says. */
function raiseEdit(text: string, lineStarts: readonly number[], entry: SymbolEntry): Edit | null {
  const lineStart = lineStarts[entry.startLine - 1]
  if (lineStart === undefined) return null
  const at = lineStart + (INDENT_RE.exec(text.slice(lineStart, lineEndOf(text, lineStart)))?.[0].length ?? 0)
  const vis = visOf(entry)
  const firstWord = entry.signature.split(WHITESPACE_RE, 1)[0] ?? ''
  if (!text.startsWith(vis || firstWord, at)) return null
  return vis ? { offset: at, before: vis, after: 'pub(crate)' } : { offset: at, before: '', after: 'pub(crate) ' }
}

function lineStartsOf(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1)
  return starts
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

/** A `use` line's two halves, for grouping: `a::b` and `{X, Y as Z}`. */
type Import = { parent: string; last: string; binding: string | null }

function importText(imports: readonly Import[]): string[] {
  const byParent = new Map<string, string[]>()
  for (const imp of imports) {
    const list = byParent.get(imp.parent) ?? []
    if (!list.includes(imp.last)) list.push(imp.last)
    byParent.set(imp.parent, list)
  }
  const lines: string[] = []
  for (const [parent, lasts] of byParent) {
    if (parent === '') lines.push(...lasts.map(last => `use ${last};`))
    else lines.push(lasts.length === 1 ? `use ${parent}::${lasts[0]};` : `use ${parent}::{${lasts.join(', ')}};`)
  }
  return lines
}

function splitPath(parts: readonly string[], alias: string | null, glob: boolean, binding: string | null): Import {
  if (glob) return { parent: parts.join('::'), last: '*', binding }
  return { parent: parts.slice(0, -1).join('::'), last: `${parts[parts.length - 1] ?? ''}${alias ? ` as ${alias}` : ''}`, binding }
}

/** How a source `use` leaf reads from the destination: from the crate root, or as written when it is not this crate's. */
function copiedImport(world: World, scope: Scope, stmt: UseStmt, leaf: Leaf): Import | null {
  const r = resolve(world, scope, leaf.segs, stmt.root.leadingColons, stmt.start, true)
  if (!r) {
    const parts = leaf.segs.map(seg => seg.text)
    if (stmt.root.leadingColons && parts.length > 0) parts[0] = `::${parts[0]}`
    return parts.length === 0 ? null : splitPath(parts, leaf.alias, leaf.node.glob, leaf.binding)
  }
  const name = movedAt(world, r.target)
  // A moved item itself is declared in the destination now.
  if (name !== null && !leaf.node.glob && r.target.length === world.srcPath.length + 1) return null
  const target = mapMoved(world, r.target)
  if (target.length === 0 || (leaf.node.glob && samePath(target, world.destPath))) return null
  return splitPath(['crate', ...target.map(rawIdent)], leaf.alias, leaf.node.glob, leaf.binding)
}

/** Where new `use` lines go: after the last top-level one, else before the first item. */
function useInsertion(parsed: Parsed, lines: readonly string[]): Edit | null {
  if (lines.length === 0) return null
  const { source } = parsed
  const top = useStatements(parsed).filter(stmt => stmt.depth === 0)
  const lastUse = top[top.length - 1]
  if (lastUse) {
    return { offset: lineEndOf(source, lastUse.semi + 1), before: '', after: lines.map(line => `\n${line}`).join('') }
  }
  const lead = leadingRegion(parsed.masked)
  if (lead.firstItem >= source.length) {
    const sep = source === '' ? '' : source.endsWith('\n\n') ? '' : source.endsWith('\n') ? '\n' : '\n\n'
    return { offset: source.length, before: '', after: `${sep}${lines.join('\n')}\n` }
  }
  return { offset: lineStartOf(source, lead.firstItem), before: '', after: `${lines.join('\n')}\n\n` }
}

function isTraitish(world: World, leaf: Leaf, target: readonly string[] | null): boolean {
  if (leaf.binding === '_') return true
  const name = leaf.binding ?? ''
  if (METHOD_TRAITS.has(name) || EXT_TRAIT_RE.test(name)) return true
  if (target === null || target.length === 0) return false
  // An item of this crate: ask the outline of the module that declares it.
  const file = moduleFileBefore(world.model, { unit: world.unit, path: target.slice(0, -1) })
  const text = file === null ? null : world.model.ctx.readConfig(file)
  if (text === null) return false
  const last = target[target.length - 1]
  return scanSymbols(text, 'rust').some(entry => entry.depth === 0 && entry.kind === 'trait' && entry.name === last)
}

function planRust(params: DeclarationPlanParams): DeclarationPlan | { error: string } {
  const { root } = params
  const show = (path: string): string => relative(root, path) || path
  const sourcePath = params.source.absPath
  const destPath = params.dest.absPath
  const ctx: MoveContext = {
    root,
    moves: [],
    destinationOf: new Map(),
    movedDirs: new Map(),
    fileExists: params.fileExists,
    dirExists: isDirectory,
    readConfig: params.readConfig,
  }
  const model = moveModel(ctx)
  const srcLoc = locOf(model, sourcePath)
  const destLoc = locOf(model, destPath)
  if (!srcLoc || !destLoc) {
    return fail(`${show(srcLoc ? destPath : sourcePath)} is in no Cargo package (no Cargo.toml with a [package] above it), so its module path is unknown.`)
  }
  if (!srcLoc.unit.inTree || !destLoc.unit.inTree) {
    const odd = srcLoc.unit.inTree ? destPath : sourcePath
    return fail(`${show(odd)} is a crate root of its own (tests/, examples/, build.rs): nothing imports its items by path. Move the code with Patch.`)
  }
  if (srcLoc.unit.key !== destLoc.unit.key) {
    return fail(`${show(sourcePath)} and ${show(destPath)} belong to different crates or targets; a declaration moves within one crate's module tree.`)
  }
  const world: World = {
    root,
    model,
    unit: srcLoc.unit,
    srcPath: srcLoc.path,
    destPath: destLoc.path,
    moved: new Set(params.moved),
  }
  if (samePath(world.srcPath, world.destPath)) return fail(`${show(sourcePath)} and ${show(destPath)} are the same module.`)

  const sourceText = params.source.text
  const topNames = new Set(params.topLevel.map(entry => entry.name))
  const srcScope = scopeOf(world, sourcePath, sourceText, topNames)
  if (!srcScope) return fail(`could not tell code from strings and comments in ${show(sourcePath)}.`)
  const masked = srcScope.parsed.masked
  const warnings: string[] = []
  const skipped: SkippedReference[] = []
  const blocks = params.blocks
  const inBlock = (offset: number): boolean => blocks.some(block => offset >= block.start && offset < block.end)
  const declOf = (name: string): SymbolEntry | undefined =>
    params.topLevel.find(entry => entry.name === name && entry.kind !== 'impl')
  const isMacro = (entry: SymbolEntry | undefined): boolean => entry !== undefined && MACRO_RULES_RE.test(entry.signature)

  // --- What the moved code uses -------------------------------------------
  const blockRanges = blocks.map(block => [block.start, block.end] as const)
  const usedByMoved = new Set<string>()
  for (const block of blocks) for (const name of identifiersIn(masked, block.start, block.end)) usedByMoved.add(name)
  const movedCallsMethods = blocks.some(block => METHOD_CALL_RE.test(masked.slice(block.start, block.end)))
  const topUses = srcScope.uses.filter(stmt => stmt.depth === 0 && !inBlock(stmt.start))
  const remainingSkip = [...blockRanges, ...useRanges(topUses)]
  const usedByRemaining = identifiersIn(masked, 0, masked.length, remainingSkip)

  // --- Paths inside the moved blocks --------------------------------------
  const blockEdits = new Map<DeclarationBlock, Edit[]>(blocks.map(block => [block, []]))
  const stayingReached = new Set<string>()
  const editInBlock = (offset: number, edit: Edit): void => {
    const block = blocks.find(b => offset >= b.start && offset < b.end)
    if (block) blockEdits.get(block)!.push({ ...edit, offset: edit.offset - block.start })
  }
  const rebase = (segs: readonly Seg[], leadingColons: boolean, offset: number, inUse: boolean): void => {
    const r = resolve(world, srcScope, segs, leadingColons, offset, inUse)
    if (!r) return
    const moved = movedAt(world, r.target)
    const stayingName = moved === null && r.target.length > world.srcPath.length && startsWith(r.target, world.srcPath)
      ? r.target[world.srcPath.length]!
      : null
    if (stayingName !== null && r.head !== 'child') stayingReached.add(stayingName)
    const first = segs[0]
    const lastHead = segs[r.consumed - 1]
    if (!first || !lastHead) return
    if (r.head === 'crate' && moved !== null) {
      // `crate::a::M` inside the moved code: M lives in the destination now.
      const at = r.consumed + world.srcPath.length - 1
      const end = segs[at]?.end
      if (end === undefined) return
      editInBlock(first.start, { offset: first.start, before: sourceText.slice(first.start, end), after: [r.dollar ? '$crate' : 'crate', ...world.destPath.map(rawIdent)].join('::') })
      return
    }
    if (r.head !== 'self' && r.head !== 'super') return
    // Relative paths to what moves along (or to the module itself) still read right.
    if (moved !== null || samePath(r.target, world.srcPath)) return
    const inline = inlinePathAt(srcScope.parsed.inline, offset)
    const newModule = [...world.destPath, ...inline]
    const oldModule = [...world.srcPath, ...inline]
    const up = r.head === 'self' ? 0 : oldModule.length - r.base.length
    if (up <= newModule.length && samePath(newModule.slice(0, newModule.length - up), r.base)) return
    editInBlock(first.start, {
      offset: first.start,
      before: sourceText.slice(first.start, lastHead.end),
      after: ['crate', ...r.base.map(rawIdent)].join('::'),
    })
  }
  for (const stmt of srcScope.uses) {
    if (!inBlock(stmt.start) || stmt.root.segs.length === 0) continue
    rebase(stmt.root.segs, stmt.root.leadingColons, stmt.start, true)
  }
  const allUseRanges = useRanges(srcScope.uses)
  for (const match of masked.matchAll(CODE_PATH_RE)) {
    const start = match.index
    if (!inBlock(start) || allUseRanges.some(([from, to]) => start >= from && start < to)) continue
    rebase([...match[0].matchAll(SEG_RE)].map(seg => segOf(seg[0], start + seg.index)), false, start, false)
  }

  // --- Imports for the destination, and what leaves the source -----------
  const destImports: Import[] = []
  const sourceEdits: Edit[] = []
  const usedAnywhere = identifiersIn(masked, 0, masked.length, useRanges(topUses))
  for (const stmt of topUses) {
    const drop = new Set<UseNode>()
    for (const leaf of stmt.leaves) {
      const r = resolve(world, srcScope, leaf.segs, stmt.root.leadingColons, stmt.start, true)
      const traitish = !leaf.node.glob && isTraitish(world, leaf, r?.target ?? null)
      const used = leaf.binding !== null && usedByMoved.has(leaf.binding)
      const copy =
        leaf.node.glob || used || ((traitish || (leaf.binding !== null && !usedAnywhere.has(leaf.binding))) && movedCallsMethods)
      if (copy) {
        const imp = copiedImport(world, srcScope, stmt, leaf)
        if (imp) destImports.push(imp)
      }
      if (used && !traitish && stmt.vis === '' && leaf.binding !== null && !usedByRemaining.has(leaf.binding)) drop.add(leaf.node)
    }
    if (drop.size === 0) continue
    const local: Edit[] = []
    if (dropFromGroup(sourceText, stmt.root, drop, local)) sourceEdits.push(removeStatement(srcScope.parsed, stmt))
    else sourceEdits.push(...local)
  }

  // The source's own items the moved code names: imported by path, raised when private.
  const stayingNames = [...new Set(params.topLevel.map(entry => entry.name))].filter(
    name => !world.moved.has(name) && declOf(name) !== undefined,
  )
  const sourceLines = lineStartsOf(sourceText)
  const raised = new Set<string>()
  for (const name of stayingNames) {
    const entry = declOf(name)!
    const named = usedByMoved.has(name)
    if (!named && !stayingReached.has(name)) continue
    if (isMacro(entry)) {
      warnings.push(`the moved code uses macro ${name}!, which stays in ${show(sourcePath)}: macro_rules! is in scope by text order, not by path — check it still reaches the moved code.`)
      continue
    }
    if (named) destImports.push({ parent: modName(world.srcPath), last: rawIdent(name), binding: name })
    if (!visibleFrom(visOf(entry), world.srcPath, world.destPath)) {
      const edit = raiseEdit(sourceText, sourceLines, entry)
      if (edit) {
        sourceEdits.push(edit)
        raised.add(name)
        warnings.push(`made ${name} pub(crate) in ${show(sourcePath)}: the moved code uses it from ${modName(world.destPath)}.`)
      } else {
        warnings.push(`${name} in ${show(sourcePath)} is private and the moved code uses it from ${modName(world.destPath)}: make it pub(crate).`)
      }
    }
  }

  // --- The source's paths to moved items, and the names it still uses ----
  if (!params.reexport) {
    const own = rewritePaths(world, srcScope, 'repoint', false)
    for (const edit of own.edits) if (!inBlock(edit.offset)) sourceEdits.push(edit)
  }
  const stillUsed = params.moved.filter(name => usedByRemaining.has(name))

  // --- Every other file ----------------------------------------------------
  const importerEdits: ReferenceEdit[] = []
  const users = new Map<string, string[][]>()
  if (!params.reexport) {
    for (const candidate of params.candidates) {
      if (candidate.lang !== 'rust' && !candidate.absPath.endsWith('.rs')) continue
      const scope = scopeOf(world, candidate.absPath, candidate.source)
      if (!scope) {
        if (locOf(model, candidate.absPath) !== null) {
          skipped.push({ file: candidate.absPath, offset: 0, text: '', reason: 'code could not be told apart from strings and comments' })
        }
        continue
      }
      const rewrite = rewritePaths(world, scope, 'repoint')
      skipped.push(...rewrite.skipped)
      for (const [name, modules] of rewrite.users) for (const module of modules) addUser(users, name, module)
      for (const edit of rewrite.edits) importerEdits.push({ file: candidate.absPath, ...edit, kind: 'import' })
    }
  }

  // --- Moved items reached from outside the destination -------------------
  const reach = (name: string): string[][] => [
    ...(stillUsed.includes(name) || params.reexport ? [[...world.srcPath]] : []),
    ...(users.get(name) ?? []),
  ]
  for (const name of params.moved) {
    const entry = declOf(name)
    if (!entry) continue
    if (isMacro(entry)) {
      warnings.push(`moved macro ${name}!: macro_rules! is in scope by text order, not by path — check its users still see it.`)
      continue
    }
    const vis = visOf(entry)
    if (reach(name).every(module => visibleFrom(vis, world.destPath, module))) continue
    const block = blocks.find(b => b.entries.includes(entry))
    const edit = raiseEdit(sourceText, sourceLines, entry)
    if (block && edit && edit.offset >= block.start && edit.offset < block.end) {
      blockEdits.get(block)!.push({ ...edit, offset: edit.offset - block.start })
      raised.add(name)
      warnings.push(`made ${name} pub(crate): it is used outside ${modName(world.destPath)}.`)
    } else {
      warnings.push(`${name} is private and used outside ${modName(world.destPath)}: make it pub(crate).`)
    }
  }

  // --- The destination's `mod` line ----------------------------------------
  let parentDecl: { file: string; line: string } | null = null
  if (world.destPath.length > 0) {
    const name = world.destPath[world.destPath.length - 1]!
    const parentFile = parentFileBefore(model, destLoc)
    const parentText = parentFile === null ? null : parentFile === sourcePath ? sourceText : params.readConfig(parentFile)
    const parentParsed = parentText === null ? null : parseSource(parentText.replaceAll('\r\n', '\n'))
    if (parentFile === null || parentParsed === null) {
      const parentMod = modName(world.destPath.slice(0, -1))
      const where = join(world.unit.srcDir, ...world.destPath.slice(0, -1))
      return fail(
        `${show(destPath)} would be module ${modName(world.destPath)}, but its parent ${parentMod} has no file (${show(`${where}.rs`)} or ${show(join(where, 'mod.rs'))}). Create the parent module first, or move into an existing module.`,
      )
    }
    const declared =
      parentParsed.decls.some(decl => decl.name === name) ||
      parentParsed.inline.some(mod => mod.name === name && inlinePathAt(parentParsed.inline, mod.open).length === 0)
    if (!declared) {
      let vis = ''
      if (world.srcPath.length > 0) {
        const srcParentFile = parentFileBefore(model, srcLoc)
        const srcParentText = srcParentFile === null ? null : params.readConfig(srcParentFile)
        const srcParsed = srcParentText === null ? null : parseSource(srcParentText)
        const own = srcParsed?.decls.find(decl => decl.name === world.srcPath[world.srcPath.length - 1])
        vis = own?.vis ?? ''
      } else {
        vis = parentParsed.decls[parentParsed.decls.length - 1]?.vis ?? ''
      }
      if (vis !== '' && vis !== 'pub') vis = 'pub(crate)'
      // A private module is seen only below its parent: the source must be there too.
      const parentPath = world.destPath.slice(0, -1)
      if (vis === '' && !startsWith(world.srcPath, parentPath)) vis = 'pub(crate)'
      const line = `${vis ? `${vis} ` : ''}mod ${rawIdent(name)};`
      if (parentFile === sourcePath) {
        parentDecl = { file: parentFile, line }
      } else {
        const candidate = params.candidates.find(c => c.absPath === parentFile)
        if (!candidate) {
          return fail(
            `${show(destPath)} is a new module, and ${show(parentFile)} must declare it (\`${line}\`), but that file does not mention ${params.moved.join(', ')}, so this move cannot edit it. Add \`${line}\` to ${show(parentFile)} and create ${show(destPath)} first, then move again — or move into an existing module.`,
          )
        }
        const parsedCandidate = parseSource(candidate.source)
        if (!parsedCandidate) return fail(`could not tell code from strings and comments in ${show(parentFile)}.`)
        const insert = insertionEdit(parsedCandidate, new Set(), [[line]])
        importerEdits.push({ file: parentFile, offset: insert.offset, before: '', after: insert.after, kind: 'declaration' })
      }
    }
  }

  // --- The source's final text ---------------------------------------------
  let sourceFinal: string
  try {
    const removals = tidyRemovals(sourceText, sourceEdits.filter(edit => edit.after === ''))
    const text1 = applyEdits(sourceText, [...cutEdits(sourceText, blocks), ...removals, ...sourceEdits.filter(edit => edit.after !== '')])
    const parsed1 = parseSource(text1)
    if (!parsed1) return fail(`could not tell code from strings and comments in ${show(sourcePath)} after the cut.`)
    const destModule = modName(world.destPath)
    const lines: string[] = []
    if (params.reexport) {
      const byVis = new Map<string, string[]>()
      for (const name of params.moved) {
        const entry = declOf(name)
        if (entry && isMacro(entry)) continue
        const vis = entry === undefined ? 'pub' : raised.has(name) || (visOf(entry) !== '' && visOf(entry) !== 'pub') ? 'pub(crate)' : visOf(entry)
        const list = byVis.get(vis) ?? []
        if (!list.includes(name)) list.push(name)
        byVis.set(vis, list)
      }
      for (const [vis, names] of byVis) {
        const list = names.map(rawIdent)
        lines.push(`${vis ? `${vis} ` : ''}use ${destModule}::${list.length === 1 ? list[0] : `{${list.join(', ')}}`};`)
      }
    } else if (stillUsed.length > 0) {
      lines.push(...importText(stillUsed.filter(name => !isMacro(declOf(name))).map(name => ({ parent: destModule, last: rawIdent(name), binding: name }))))
    }
    const inserts: Edit[] = []
    const useInsert = useInsertion(parsed1, lines)
    if (useInsert) inserts.push(useInsert)
    if (parentDecl) {
      const insert = insertionEdit(parsed1, new Set(), [[parentDecl.line]])
      inserts.push({ offset: insert.offset, before: '', after: insert.after })
    }
    sourceFinal = applyEdits(text1, inserts)
  } catch (e) {
    return fail(`could not rewrite ${show(sourcePath)}: ${(e as Error).message}`)
  }

  // --- The destination's final text ----------------------------------------
  const movedText = joinBlocks(blocks.map(block => ({ ...block, text: applyEdits(block.text, blockEdits.get(block) ?? []) })))
  const destText = params.dest.text
  const destTop = destText === null ? [] : scanSymbols(destText, 'rust').filter(entry => entry.depth === 0)
  let destFinal: string
  try {
    let base = ''
    const bound = new Set<string>(destTop.map(entry => entry.name))
    const globs = new Set<string>()
    if (destText !== null) {
      const destScope = scopeOf(world, destPath, destText)
      if (!destScope) return fail(`could not tell code from strings and comments in ${show(destPath)}.`)
      const own = rewritePaths(world, destScope, 'local')
      base = applyEdits(destText, [...tidyRemovals(destText, own.edits.filter(edit => edit.after === '')), ...own.edits.filter(edit => edit.after !== '')])
      const kept = scopeOf(world, destPath, base)
      for (const stmt of kept?.uses ?? []) {
        if (stmt.depth !== 0) continue
        for (const leaf of stmt.leaves) {
          if (leaf.binding !== null) bound.add(leaf.binding)
          const imp = kept ? copiedImport(world, kept, stmt, leaf) : null
          if (imp && leaf.node.glob) globs.add(imp.parent)
        }
      }
    }
    const fresh: Import[] = []
    const seen = new Set<string>()
    for (const imp of destImports) {
      const key = `${imp.parent}::${imp.last}`
      if (seen.has(key)) continue
      seen.add(key)
      if (imp.last === '*' ? globs.has(imp.parent) : imp.binding !== null && imp.binding !== '_' && bound.has(imp.binding)) {
        if (imp.last !== '*' && imp.binding !== null && destTop.some(entry => entry.name === imp.binding)) {
          warnings.push(`${show(destPath)} already declares ${imp.binding}, which the moved code imported as ${imp.parent}::${imp.last}: check which one it means.`)
        }
        continue
      }
      fresh.push(imp)
    }
    const lines = importText(fresh)
    if (destText === null || base.trim() === '') {
      destFinal = lines.length > 0 ? `${lines.join('\n')}\n\n${movedText}` : movedText
    } else {
      const parsedBase = parseSource(base)
      const insert = parsedBase ? useInsertion(parsedBase, lines) : null
      const withUses = insert ? applyEdits(base, [insert]) : base
      destFinal = `${withUses.replace(TRAILING_NEWLINES_RE, '\n')}\n${movedText}`
    }
  } catch (e) {
    return fail(`could not rewrite ${show(destPath)}: ${(e as Error).message}`)
  }

  return { source: sourceFinal, destination: destFinal, importerEdits, skipped, warnings }
}

export const rustDeclarationAdapter: DeclarationAdapter = {
  id: 'rust',
  appliesTo: lang => lang === 'rust',
  plan: planRust,
}
