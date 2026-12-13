// Go imports for a declaration move. Go imports are per file and a package
// is a directory, so what a move needs depends on where the code lands:
//
//   - the same directory (same package): no other file changes. The
//     destination gets the imports the moved code uses, and a new file starts
//     with the source's `package` clause (and its build constraint); the
//     source loses the imports only the moved code used, since the compiler
//     refuses an unused import. A blank (`_`) import never goes.
//   - another directory (another package): the source package's files that
//     use a moved name call it `newpkg.X` and import the new package, files
//     elsewhere change `oldpkg.X` to `newpkg.X` (an import nothing uses any
//     more is removed), and files of the new package drop the qualifier.
//     Refused, with the call that works: an unexported name something left
//     behind still uses, a type whose methods stay (Go keeps methods with
//     their type's package), moved code using what stays in the old package
//     (the new one would import the old: a cycle once the old imports it
//     back), a new package that already imports the old one, `package main`.
//
// Go has no re-export, so `reexport` is refused. Identifiers are read off the
// string/comment mask; a struct field, an interface method, a method name and
// a composite-literal key that happen to share a moved name are left alone.

import { readdirSync } from 'fs'
import { basename, dirname, join, relative } from 'path'

import { maskSourceForLang } from 'src/tools/shared/codeOutline/scanSymbols.js'
import { applyEdits } from 'src/tools/RefactorTool/plan.js'
import { joinBlocks } from 'src/tools/RefactorTool/declarations/blocks.js'
import type {
  DeclarationAdapter,
  DeclarationPlan,
  DeclarationPlanParams,
} from 'src/tools/RefactorTool/declarations/types.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import type { CandidateFile, ReferenceEdit, SkippedReference } from 'src/tools/RefactorTool/references/types.js'

const PACKAGE_RE = /^package[ \t]+([A-Za-z_]\w*)/m
const IMPORT_RE = /^import\b/gm
const SPACES_RE = /[ \t]*/y
const SPEC_RE = /^[ \t]*(?:([A-Za-z_]\w*|\.)[ \t]+)?(?:"([^"\n]*)"|`([^`\n]*)`)/
const GO_MODULE_RE = /^\s*module\s+"?([^\s"]+)"?/m
const BUILD_LINE_RE = /^\/\/(?:go:build |\s*\+build )/
/** A qualifier: `fmt` in `fmt.Println`, not the `b` of `a.b.c`. */
const QUALIFIER_RE = /(?<![\w.])([A-Za-z_]\w*)[ \t]*\./g
/** `pkg.Name`: the qualifier and the name it qualifies. */
const QUALIFIED_USE_RE = /(?<![\w.])([A-Za-z_]\w*)[ \t]*\.[ \t]*([A-Za-z_]\w*)/g
const IDENT_RE = /(?<![\w.])[A-Za-z_]\w*/g
const METHOD_PREFIX_RE = /^func[ \t]*\([^)]*\)[ \t]*$/
const RECEIVER_RE = /^func\s*\(\s*(?:[A-Za-z_]\w*\s+)?\*?\s*([A-Za-z_]\w*)/
const BODY_OPENER_RE = /(?:struct|interface)\s*$/
const KEY_AFTER_RE = /^[ \t]*:(?!=)/
const CASE_RE = /\bcase\b/
const METHOD_DECL_RE = /^func\s*\([^)]*\)/gm
const TOP_DECL_RE = /^(func|type|var|const)\b[ \t]*(\()?/gm
const FUNC_NAME_RE = /^func[ \t]+([A-Za-z_]\w*)/
const GROUP_LINE_NAMES_RE = /^[ \t]*([A-Za-z_]\w*(?:[ \t]*,[ \t]*[A-Za-z_]\w*)*)/
const SINGLE_DECL_NAMES_RE = /^(?:type|var|const)[ \t]+([A-Za-z_]\w*(?:[ \t]*,[ \t]*[A-Za-z_]\w*)*)/
const LIST_SEP_RE = /[ \t]*,[ \t]*/
const VERSION_SEG_RE = /^v\d+$/
const DOT_VERSION_RE = /\.v\d+$/
const GO_PREFIX_RE = /^go-/
const NOT_IDENT_CHAR_RE = /[^A-Za-z0-9_]/g
const LEADING_DIGITS_RE = /^\d+/
const UPPER_START_RE = /^[A-Z]/
const TRAILING_NEWLINES_RE = /\n*$/

type Edit = { offset: number; before: string; after: string }

type Spec = {
  alias: string | null
  path: string
  /** The spec's line, newline included. */
  start: number
  end: number
}

type ImportDecl = { start: number; end: number; group: boolean; close: number; specs: Spec[] }

type GoFile = {
  text: string
  masked: string
  pkg: string | null
  /** Just past the package clause's line. */
  pkgLineEnd: number
  imports: ImportDecl[]
  importRanges: Array<[number, number]>
}

type GoModule = { dir: string; path: string }

function fail(message: string): { error: string } {
  return { error: `${REFACTOR_TOOL_NAME}: ${message}` }
}

function lineStartOf(text: string, offset: number): number {
  return text.lastIndexOf('\n', offset - 1) + 1
}

function lineEndOf(text: string, offset: number): number {
  const end = text.indexOf('\n', offset)
  return end < 0 ? text.length : end
}

function parseGo(text: string): GoFile | null {
  const masked = maskSourceForLang(text, 'go')
  if (masked === null || masked.length !== text.length) return null
  const pkgMatch = PACKAGE_RE.exec(masked)
  const imports: ImportDecl[] = []
  for (const match of masked.matchAll(IMPORT_RE)) {
    // Spaces are read off the text: on the mask a single import's path is spaces too.
    SPACES_RE.lastIndex = match.index + match[0].length
    const after = match.index + match[0].length + (SPACES_RE.exec(text)?.[0].length ?? 0)
    const start = lineStartOf(text, match.index)
    if (masked[after] === '(') {
      const close = masked.indexOf(')', after)
      if (close < 0) continue
      const specs: Spec[] = []
      let line = lineEndOf(text, after) + 1
      while (line < close) {
        const end = lineEndOf(text, line)
        const spec = SPEC_RE.exec(text.slice(line, Math.min(end, close)))
        if (spec) specs.push({ alias: spec[1] ?? null, path: spec[2] ?? spec[3] ?? '', start: line, end: end + 1 })
        line = end + 1
      }
      imports.push({ start, end: Math.min(lineEndOf(text, close) + 1, text.length), group: true, close, specs })
    } else {
      const end = Math.min(lineEndOf(text, after) + 1, text.length)
      const spec = SPEC_RE.exec(text.slice(after, end))
      if (!spec) continue
      imports.push({ start, end, group: false, close: -1, specs: [{ alias: spec[1] ?? null, path: spec[2] ?? spec[3] ?? '', start, end }] })
    }
  }
  return {
    text,
    masked,
    pkg: pkgMatch?.[1] ?? null,
    pkgLineEnd: pkgMatch ? lineEndOf(text, pkgMatch.index) : 0,
    imports,
    importRanges: imports.map(decl => [decl.start, decl.end]),
  }
}

/** Whether code in `go` (not its imports) still uses `qualifier.X` for an X that is not moving. */
function usesBesides(go: GoFile, qualifier: string, moved: ReadonlySet<string>): boolean {
  for (const match of go.masked.matchAll(QUALIFIED_USE_RE)) {
    if (match[1] === qualifier && !inRanges(go.importRanges, match.index) && !moved.has(match[2]!)) return true
  }
  return false
}

function inRanges(ranges: ReadonlyArray<readonly [number, number]>, offset: number): boolean {
  return ranges.some(([start, end]) => offset >= start && offset < end)
}

/** Qualifiers used in `masked` between `from` and `to`, outside the import declarations. */
function qualifiersIn(file: GoFile, from = 0, to = file.masked.length, skip: ReadonlyArray<readonly [number, number]> = []): Set<string> {
  const out = new Set<string>()
  const region = file.masked.slice(from, to)
  for (const match of region.matchAll(QUALIFIER_RE)) {
    const at = from + match.index
    if (inRanges(file.importRanges, at) || inRanges(skip, at)) continue
    out.add(match[1]!)
  }
  return out
}

/** The innermost `{` around `offset` on the mask, or -1. */
function enclosingBrace(masked: string, offset: number): number {
  let depth = 0
  for (let i = offset - 1; i >= 0; i--) {
    if (masked[i] === '}') depth++
    else if (masked[i] === '{') {
      if (depth === 0) return i
      depth--
    }
  }
  return -1
}

/**
 * Where `name` is used as a value or type in `file` (not after a `.`): a
 * method name, a struct field or interface method, and a key (`X: v`) are not.
 */
function usesOf(file: GoFile, names: ReadonlySet<string>, from = 0, to = file.masked.length, skip: ReadonlyArray<readonly [number, number]> = []): Array<{ name: string; at: number }> {
  const out: Array<{ name: string; at: number }> = []
  const { masked } = file
  for (const match of masked.slice(from, to).matchAll(IDENT_RE)) {
    const name = match[0]
    if (!names.has(name)) continue
    const at = from + match.index
    if (inRanges(file.importRanges, at) || inRanges(skip, at)) continue
    const lineStart = lineStartOf(masked, at)
    const before = masked.slice(lineStart, at)
    if (METHOD_PREFIX_RE.test(before)) continue
    if (KEY_AFTER_RE.test(masked.slice(at + name.length, at + name.length + 3)) && !CASE_RE.test(before)) continue
    if (before.trim() === '') {
      const brace = enclosingBrace(masked, at)
      if (brace >= 0 && BODY_OPENER_RE.test(masked.slice(Math.max(0, brace - 20), brace))) continue
    }
    out.push({ name, at })
  }
  return out
}

/** Every package-level name `file` declares (functions, types, vars, consts; not methods). */
function packageNames(file: GoFile): Set<string> {
  const out = new Set<string>()
  const { masked, text } = file
  for (const match of masked.matchAll(TOP_DECL_RE)) {
    const kind = match[1]
    if (match[2] === '(' && kind !== 'func') {
      const open = match.index + match[0].length - 1
      const close = closingParen(masked, open)
      if (close < 0) continue
      let line = lineEndOf(text, open) + 1
      let depth = 0
      while (line < close) {
        const end = lineEndOf(text, line)
        const lineText = masked.slice(line, Math.min(end, close))
        if (depth === 0) {
          const names = GROUP_LINE_NAMES_RE.exec(lineText)?.[1]
          if (names) for (const name of names.split(LIST_SEP_RE)) out.add(name)
        }
        for (const ch of lineText) {
          if (ch === '{' || ch === '(') depth++
          else if (ch === '}' || ch === ')') depth--
        }
        line = end + 1
      }
      continue
    }
    const lineText = masked.slice(match.index, lineEndOf(masked, match.index))
    if (kind === 'func') {
      const name = FUNC_NAME_RE.exec(lineText)?.[1]
      if (name) out.add(name)
      continue
    }
    const names = SINGLE_DECL_NAMES_RE.exec(lineText)?.[1]
    if (names) for (const name of names.split(LIST_SEP_RE)) out.add(name)
  }
  return out
}

function closingParen(masked: string, open: number): number {
  let depth = 0
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === '(') depth++
    else if (masked[i] === ')' && --depth === 0) return i
  }
  return -1
}

// ---------------------------------------------------------------------------
// Packages, modules, import names
// ---------------------------------------------------------------------------

function goModuleOf(dir: string, readConfig: DeclarationPlanParams['readConfig']): GoModule | null {
  for (let at = dir; ; at = dirname(at)) {
    const text = readConfig(join(at, 'go.mod'))
    if (text !== null) {
      const path = GO_MODULE_RE.exec(text)?.[1]
      return path ? { dir: at, path } : null
    }
    if (dirname(at) === at) return null
  }
}

function importPathOf(mod: GoModule, dir: string): string | null {
  const rel = relative(mod.dir, dir)
  if (rel.startsWith('..')) return null
  return rel ? `${mod.path}/${rel.split('\\').join('/')}` : mod.path
}

function goFilesIn(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter(name => name.endsWith('.go'))
      .sort((a, b) => Number(a.endsWith('_test.go')) - Number(b.endsWith('_test.go')) || a.localeCompare(b))
      .map(name => join(dir, name))
  } catch {
    return []
  }
}

/** The package clause of the first .go file in `dir` (tests last), skipping `except`. */
function packageOfDir(dir: string, readConfig: DeclarationPlanParams['readConfig'], except: string): string | null {
  for (const file of goFilesIn(dir)) {
    if (file === except || file.endsWith('_test.go')) continue
    const pkg = PACKAGE_RE.exec(maskSourceForLang(readConfig(file) ?? '', 'go') ?? '')?.[1]
    if (pkg) return pkg
  }
  return null
}

/** The name an import binds without an alias: its package clause when it is this module's, else read off the path. */
function importName(spec: Spec, mod: GoModule | null, readConfig: DeclarationPlanParams['readConfig']): string {
  if (spec.alias !== null) return spec.alias
  if (mod && (spec.path === mod.path || spec.path.startsWith(`${mod.path}/`))) {
    const dir = join(mod.dir, spec.path.slice(mod.path.length))
    const pkg = packageOfDir(dir, readConfig, '')
    if (pkg) return pkg
  }
  const parts = spec.path.split('/')
  let last = parts[parts.length - 1] ?? spec.path
  if (VERSION_SEG_RE.test(last) && parts.length > 1) last = parts[parts.length - 2]!
  return last.replace(DOT_VERSION_RE, '').replace(GO_PREFIX_RE, '').replace(NOT_IDENT_CHAR_RE, '_')
}

function specText(alias: string | null, path: string): string {
  return `${alias ? `${alias} ` : ''}"${path}"`
}

function importBlock(specs: ReadonlyArray<{ alias: string | null; path: string }>): string {
  if (specs.length === 1) return `import ${specText(specs[0]!.alias, specs[0]!.path)}`
  return `import (\n${specs.map(spec => `\t${specText(spec.alias, spec.path)}\n`).join('')})`
}

// ---------------------------------------------------------------------------
// Editing import declarations
// ---------------------------------------------------------------------------

function removeSpecs(file: GoFile, drop: ReadonlySet<Spec>): Edit[] {
  const edits: Edit[] = []
  for (const decl of file.imports) {
    const dropped = decl.specs.filter(spec => drop.has(spec))
    if (dropped.length === 0) continue
    if (dropped.length === decl.specs.length) {
      edits.push({ offset: decl.start, before: file.text.slice(decl.start, decl.end), after: '' })
      continue
    }
    for (const spec of dropped) edits.push({ offset: spec.start, before: file.text.slice(spec.start, spec.end), after: '' })
  }
  return tidyRemovals(file.text, edits)
}

/** A removed declaration between two blank lines, or at the top, takes one of them along. */
function tidyRemovals(text: string, edits: readonly Edit[]): Edit[] {
  const out = [...edits].sort((a, b) => a.offset - b.offset).map(edit => ({ ...edit }))
  for (const edit of out) {
    if (edit.after !== '' || !edit.before.endsWith('\n')) continue
    const end = edit.offset + edit.before.length
    const blankBefore = edit.offset === 0 || text.slice(0, edit.offset).endsWith('\n\n')
    if (blankBefore && (text[end] === '\n' || end >= text.length)) {
      if (text[end] === '\n') edit.before += '\n'
      else if (edit.offset > 0) {
        edit.offset -= 1
        edit.before = `\n${edit.before}`
      }
    }
  }
  return out
}

/** The edit adding `specs` (skipping paths already imported): into a group, after the last import, or after `package`. */
function addSpecs(file: GoFile, specs: ReadonlyArray<{ alias: string | null; path: string }>): Edit | null {
  const present = new Set(file.imports.flatMap(decl => decl.specs.map(spec => spec.path)))
  const fresh = specs.filter((spec, i) => !present.has(spec.path) && specs.findIndex(other => other.path === spec.path) === i)
  if (fresh.length === 0) return null
  const group = file.imports.find(decl => decl.group)
  if (group) {
    const at = lineStartOf(file.text, group.close)
    return { offset: at, before: '', after: fresh.map(spec => `\t${specText(spec.alias, spec.path)}\n`).join('') }
  }
  const last = file.imports[file.imports.length - 1]
  if (last) return { offset: last.end, before: '', after: fresh.map(spec => `import ${specText(spec.alias, spec.path)}\n`).join('') }
  return { offset: file.pkgLineEnd, before: '', after: `\n\n${importBlock(fresh)}` }
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

type Context = {
  params: DeclarationPlanParams
  show(path: string): string
  source: GoFile
  /** The moved blocks, as ranges of the source. */
  blockRanges: Array<readonly [number, number]>
  sourceMod: GoModule | null
}

/** The source's imports the moved code qualifies with, and those the rest of the source no longer does. */
function importsForMove(cx: Context): { copy: Spec[]; drop: Set<Spec>; warnings: string[] } {
  const { source, blockRanges, params } = cx
  const usedByMoved = new Set<string>()
  for (const [start, end] of blockRanges) for (const name of qualifiersIn(source, start, end)) usedByMoved.add(name)
  const usedByRest = qualifiersIn(source, 0, source.masked.length, blockRanges)
  const copy: Spec[] = []
  const drop = new Set<Spec>()
  const warnings: string[] = []
  // A blank (`_`) import is never a qualifier, so it is neither copied nor dropped.
  for (const decl of source.imports) {
    for (const spec of decl.specs) {
      if (spec.alias === '.') {
        warnings.push(`kept the dot import of "${spec.path}" in ${cx.show(params.source.absPath)}; if the moved code uses it, add it to ${cx.show(params.dest.absPath)}.`)
        continue
      }
      const name = importName(spec, cx.sourceMod, params.readConfig)
      if (!usedByMoved.has(name)) continue
      if (spec.path === 'C') {
        warnings.push(`the moved code uses cgo (C.…); copy the cgo preamble above import "C" into ${cx.show(params.dest.absPath)}.`)
      }
      copy.push(spec)
      if (!usedByRest.has(name)) drop.add(spec)
    }
  }
  return { copy, drop, warnings }
}

/** `specs` (read from another text of the same file) as they sit in `file`. */
function sameSpecs(file: GoFile, specs: ReadonlySet<Spec>): Set<Spec> {
  return new Set(file.imports.flatMap(decl => decl.specs).filter(spec => [...specs].some(d => d.path === spec.path && d.alias === spec.alias)))
}

function buildLines(text: string): string {
  const lines: string[] = []
  for (const line of text.split('\n')) {
    if (line.startsWith('package')) break
    if (BUILD_LINE_RE.test(line)) lines.push(line)
  }
  return lines.length > 0 ? `${lines.join('\n')}\n\n` : ''
}

/** The destination's text: the moved blocks, with the imports they need. */
function destinationText(
  cx: Context,
  pkg: string,
  specs: ReadonlyArray<{ alias: string | null; path: string }>,
  blockText: string,
  destFile: GoFile | null,
  destEdits: readonly Edit[],
): string {
  const { params } = cx
  if (destFile === null || params.dest.text === null || params.dest.text.trim() === '') {
    const header = `${buildLines(params.source.text)}package ${pkg}\n\n`
    return specs.length > 0 ? `${header}${importBlock(specs)}\n\n${blockText}` : `${header}${blockText}`
  }
  // Its own edits first: a removed import declaration must not take the added specs along.
  const text1 = applyEdits(params.dest.text, destEdits)
  const file1 = parseGo(text1)
  const added = file1 ? addSpecs(file1, specs) : null
  const text = added ? applyEdits(text1, [added]) : text1
  return `${text.replace(TRAILING_NEWLINES_RE, '\n')}\n${blockText}`
}

function planGo(params: DeclarationPlanParams): DeclarationPlan | { error: string } {
  const show = (path: string): string => relative(params.root, path) || path
  if (params.reexport) {
    return fail('Go has no re-export: a name belongs to the package that declares it. Move without `reexport`, and the importers are rewritten.')
  }
  const source = parseGo(params.source.text)
  if (!source || source.pkg === null) return fail(`could not read the package clause of ${show(params.source.absPath)}.`)
  const destFile = params.dest.text === null ? null : parseGo(params.dest.text)
  if (params.dest.text !== null && !destFile) return fail(`could not tell code from strings and comments in ${show(params.dest.absPath)}.`)
  const sourceDir = dirname(params.source.absPath)
  const destDir = dirname(params.dest.absPath)
  const cx: Context = {
    params,
    show,
    source,
    blockRanges: params.blocks.map(block => [block.start, block.end] as const),
    sourceMod: goModuleOf(sourceDir, params.readConfig),
  }
  return sourceDir === destDir ? samePackage(cx, destFile) : otherPackage(cx, destFile)
}

function samePackage(cx: Context, destFile: GoFile | null): DeclarationPlan | { error: string } {
  const { params, source, show } = cx
  const pkg = source.pkg!
  if (destFile?.pkg && destFile.pkg !== pkg) {
    return fail(
      `${show(params.dest.absPath)} is package ${destFile.pkg} and ${show(params.source.absPath)} is package ${pkg}: an external test package cannot take the code. Move it into a file of package ${pkg}.`,
    )
  }
  const { copy, drop, warnings } = importsForMove(cx)
  const afterCut = parseGo(params.source.afterCut)
  if (!afterCut) return fail(`could not tell code from strings and comments in ${show(params.source.absPath)}.`)
  return {
    source: applyEdits(params.source.afterCut, removeSpecs(afterCut, sameSpecs(afterCut, drop))),
    destination: destinationText(cx, pkg, copy.map(spec => ({ alias: spec.alias, path: spec.path })), params.blockText, destFile, []),
    importerEdits: [],
    skipped: [],
    warnings,
  }
}

function otherPackage(cx: Context, destFile: GoFile | null): DeclarationPlan | { error: string } {
  const { params, source, show } = cx
  const sourceDir = dirname(params.source.absPath)
  const destDir = dirname(params.dest.absPath)
  const oldPkg = source.pkg!
  const moved = new Set(params.moved)
  const mod = cx.sourceMod
  const destMod = goModuleOf(destDir, params.readConfig)
  if (!mod || !destMod || mod.dir !== destMod.dir) {
    return fail(`${show(params.source.absPath)} and ${show(params.dest.absPath)} are not in one Go module (go.mod), so the new package's import path is unknown.`)
  }
  const oldPath = importPathOf(mod, sourceDir)
  const newPath = importPathOf(mod, destDir)
  if (oldPath === null || newPath === null) return fail(`${show(destDir)} is outside the module at ${show(mod.dir)}.`)
  if (params.source.absPath.endsWith('_test.go') || params.dest.absPath.endsWith('_test.go')) {
    return fail('a test file is compiled only with its own package; move test code within its directory.')
  }

  const warnings: string[] = []
  let newPkg = destFile?.pkg ?? packageOfDir(destDir, params.readConfig, params.dest.absPath)
  if (newPkg === null) {
    newPkg = basename(destDir).toLowerCase().replace(NOT_IDENT_CHAR_RE, '').replace(LEADING_DIGITS_RE, '') || 'pkg'
    warnings.push(`named the new package ${newPkg} after its directory.`)
  }
  if (newPkg === 'main') return fail(`${show(destDir)} is package main, which nothing can import. Move the code into a library package.`)

  const afterCut = parseGo(params.source.afterCut)
  if (!afterCut) return fail(`could not tell code from strings and comments in ${show(params.source.absPath)}.`)

  // Files of the old package other than the source: candidates in its directory.
  const isGo = (file: CandidateFile): boolean => file.lang === 'go' || file.absPath.endsWith('.go')
  // Files of the old package: candidates in its directory with its package clause (an external
  // `_test` package there imports it by path, like any other package).
  const siblingFiles = params.candidates
    .filter(file => isGo(file) && dirname(file.absPath) === sourceDir)
    .map(file => ({ file, go: parseGo(file.source) }))
    .filter(({ go }) => go?.pkg === oldPkg)
  const siblings = siblingFiles.map(({ file }) => file)

  // A method stays with its type's package.
  const receiverOf = (signature: string): string | null => RECEIVER_RE.exec(signature)?.[1] ?? null
  for (const entry of params.topLevel) {
    const receiver = receiverOf(entry.signature)
    if (receiver === null) continue
    const movesHere = params.blocks.some(block => block.entries.includes(entry))
    if (movesHere && !moved.has(receiver)) {
      return fail(`${entry.name} is a method of ${receiver}, which stays in package ${oldPkg}; Go declares methods in their type's package. Move ${receiver} too.`)
    }
    if (!movesHere && moved.has(receiver)) {
      return fail(`${receiver} has methods that stay (${entry.name}, line ${entry.startLine}); Go declares methods in their type's package. Move them too: symbol: "${[...moved, entry.name].join(', ')}".`)
    }
  }
  for (const { file, go } of siblingFiles) {
    for (const match of (go?.masked ?? '').matchAll(METHOD_DECL_RE)) {
      const receiver = receiverOf(match[0])
      if (receiver !== null && moved.has(receiver)) {
        return fail(`${receiver} has methods in ${show(file.absPath)}; Go declares methods in their type's package. Move those too, or move ${receiver} within package ${oldPkg}.`)
      }
    }
  }

  // An unexported name something left behind still uses.
  const leftUses = new Map<string, string>()
  for (const use of usesOf(afterCut, moved)) leftUses.set(use.name, show(params.source.absPath))
  for (const { file, go } of siblingFiles) {
    if (go) for (const use of usesOf(go, moved)) if (!leftUses.has(use.name)) leftUses.set(use.name, show(file.absPath))
  }
  for (const name of params.moved) {
    if (UPPER_START_RE.test(name) || !leftUses.has(name)) continue
    return fail(
      `${name} is unexported, and ${leftUses.get(name)} (package ${oldPkg}) still uses it: from package ${newPkg} only capitalized names are visible. Rename it first ({"operation": "rename", "symbol": "${name}", "to": "${name[0]!.toUpperCase()}${name.slice(1)}"}), or move it within package ${oldPkg}.`,
    )
  }

  // What stays in the old package and the moved code uses would make the new package import the old.
  const staying = new Set<string>(packageNames(afterCut))
  for (const { file, go } of siblingFiles) if (go && !file.absPath.endsWith('_test.go')) for (const name of packageNames(go)) staying.add(name)
  for (const file of goFilesIn(sourceDir)) {
    if (file === params.source.absPath || file.endsWith('_test.go') || siblings.some(sibling => sibling.absPath === file)) continue
    const go = parseGo(params.readConfig(file) ?? '')
    if (go) for (const name of packageNames(go)) staying.add(name)
  }
  for (const name of moved) staying.delete(name)
  const reached = new Set<string>()
  for (const [start, end] of cx.blockRanges) for (const use of usesOf(source, staying, start, end)) reached.add(use.name)
  if (reached.size > 0) {
    const names = [...reached].sort()
    return fail(
      `the moved code uses ${names.join(', ')}, which stay in package ${oldPkg}: package ${newPkg} would have to import ${oldPkg}, and ${oldPkg} imports ${newPkg} back for the moved names — an import cycle. Move them too, or move the code within package ${oldPkg}.`,
    )
  }

  // The new package must not import the old one already.
  const oldUsers = usesOf(afterCut, moved).length > 0 || siblingFiles.some(({ go }) => go !== null && usesOf(go, moved).length > 0)
  if (oldUsers) {
    for (const file of goFilesIn(destDir)) {
      const go = file === params.dest.absPath ? destFile : parseGo(params.readConfig(file) ?? '')
      if (go && keepsImport(go, oldPath, moved, mod, params.readConfig)) {
        return fail(`${show(file)} (package ${newPkg}) imports ${oldPath}, and ${oldPkg} would import ${newPkg} for the moved names: an import cycle. Move the code somewhere ${oldPkg} can import.`)
      }
    }
  }

  // --- The moved code: its imports, and a qualifier for the new package dropped.
  const { copy, drop, warnings: importWarnings } = importsForMove(cx)
  warnings.push(...importWarnings)
  const selfSpec = copy.find(spec => spec.path === newPath)
  const destSpecs = copy.filter(spec => spec.path !== newPath).map(spec => ({ alias: spec.alias, path: spec.path }))
  let blockText = params.blockText
  if (selfSpec) {
    const qualifier = importName(selfSpec, mod, params.readConfig)
    blockText = joinBlocks(params.blocks.map(block => ({ ...block, text: dropQualifier(block.text, qualifier) })))
  }

  // --- The source and its package: `X` → `newpkg.X`, importing the new package.
  const newSpec = { alias: null, path: newPath }
  const specOfNew = (go: GoFile): Spec | undefined =>
    go.imports.flatMap(decl => decl.specs).find(spec => spec.path === newPath && spec.alias !== '_' && spec.alias !== '.')
  const qualify = (go: GoFile): Edit[] => {
    const existing = specOfNew(go)
    const name = existing ? importName(existing, mod, params.readConfig) : newPkg
    return usesOf(go, moved).map(use => ({ offset: use.at, before: use.name, after: `${name}.${use.name}` }))
  }
  const sourceUses = qualify(afterCut)
  const dropAfter = sameSpecs(afterCut, drop)
  if (sourceUses.length > 0) for (const spec of dropAfter) if (spec.path === newPath) dropAfter.delete(spec)
  let sourceFinal = applyEdits(params.source.afterCut, [...sourceUses, ...removeSpecs(afterCut, dropAfter)])
  if (sourceUses.length > 0) {
    const reparsed = parseGo(sourceFinal)
    const added = reparsed ? addSpecs(reparsed, [newSpec]) : null
    if (added) sourceFinal = applyEdits(sourceFinal, [added])
  }

  const importerEdits: ReferenceEdit[] = []
  const skipped: SkippedReference[] = []
  const push = (file: string, edits: readonly Edit[]): void => {
    for (const edit of edits) importerEdits.push({ file, ...edit, kind: 'import' })
  }
  for (const { file, go } of siblingFiles) {
    if (!go) continue
    const edits = qualify(go)
    if (edits.length === 0) continue
    const added = addSpecs(go, [newSpec])
    push(file.absPath, added ? [...edits, added] : edits)
  }

  // --- Files of other packages: `oldpkg.X` → `newpkg.X`, or `X` inside the new package.
  const repoint = (file: string, go: GoFile, inNewPackage: boolean): Edit[] => {
    const out: Edit[] = []
    const specs = go.imports.flatMap(decl => decl.specs)
    for (const spec of specs.filter(each => each.path === oldPath)) {
      if (spec.alias === '.') {
        skipped.push({ file, offset: spec.start, text: go.text.slice(spec.start, spec.end).trim(), reason: `a dot import of ${oldPath}: its unqualified uses of the moved names are not rewritten` })
        continue
      }
      if (spec.alias === '_') continue
      const qualifier = importName(spec, mod, params.readConfig)
      const existing = specOfNew(go)
      const stillUsed = usesBesides(go, qualifier, moved)
      // The old import only served the moved names: it becomes the new one in place.
      const inPlace = !inNewPackage && !existing && spec.alias === null && !stillUsed
      const target = inNewPackage ? '' : existing ? importName(existing, mod, params.readConfig) : newPkg
      const re = new RegExp(String.raw`(?<![\w.])${qualifier}[ \t]*\.[ \t]*(${[...moved].join('|')})(?!\w)`, 'g')
      const uses: Edit[] = []
      for (const match of go.masked.matchAll(re)) {
        if (inRanges(go.importRanges, match.index)) continue
        const nameAt = match.index + match[0].length - match[1]!.length
        uses.push({ offset: match.index, before: go.text.slice(match.index, nameAt), after: target ? `${target}.` : '' })
      }
      if (uses.length === 0) continue
      out.push(...uses)
      if (inPlace) {
        const quoted = go.text.indexOf(oldPath, spec.start)
        if (quoted >= 0 && quoted < spec.end) out.push({ offset: quoted, before: oldPath, after: newPath })
        continue
      }
      if (!stillUsed) out.push(...removeSpecs(go, new Set([spec])))
      if (!inNewPackage && !existing) {
        const left = go.imports.filter(decl => stillUsed || decl.specs.some(each => each !== spec))
        const added = addSpecs({ ...go, imports: left }, [newSpec])
        if (added) out.push(added)
      }
    }
    return out
  }
  for (const candidate of params.candidates) {
    if (!isGo(candidate) || siblings.includes(candidate)) continue
    const go = parseGo(candidate.source)
    if (!go) {
      skipped.push({ file: candidate.absPath, offset: 0, text: '', reason: 'code could not be told apart from strings and comments' })
      continue
    }
    push(candidate.absPath, repoint(candidate.absPath, go, dirname(candidate.absPath) === destDir && go.pkg === newPkg))
  }
  const destEdits = destFile ? repoint(params.dest.absPath, destFile, true) : []

  return {
    source: sourceFinal,
    destination: destinationText(cx, newPkg, destSpecs, blockText, destFile, destEdits),
    importerEdits,
    skipped,
    warnings,
  }
}

/**
 * Whether `go` still imports `path` once its uses of the moved names are
 * rewritten: a blank or dot import, or a qualifier used for anything else.
 */
function keepsImport(
  go: GoFile,
  path: string,
  moved: ReadonlySet<string>,
  mod: GoModule | null,
  readConfig: DeclarationPlanParams['readConfig'],
): boolean {
  return go.imports.some(decl =>
    decl.specs.some(spec => {
      if (spec.path !== path) return false
      if (spec.alias === '_' || spec.alias === '.') return true
      return usesBesides(go, importName(spec, mod, readConfig), moved)
    }),
  )
}

/** `pkg.X` → `X` in `text`, read off the mask: the moved code now lives in `pkg`. */
function dropQualifier(text: string, qualifier: string): string {
  const masked = maskSourceForLang(text, 'go') ?? text
  const re = new RegExp(String.raw`(?<![\w.])${qualifier}[ \t]*\.(?=[ \t]*[A-Za-z_])`, 'g')
  const edits = [...masked.matchAll(re)].map(match => ({ offset: match.index, before: text.slice(match.index, match.index + match[0].length), after: '' }))
  return applyEdits(text, edits)
}

export const goDeclarationAdapter: DeclarationAdapter = {
  id: 'go',
  appliesTo: lang => lang === 'go',
  plan: planGo,
}
