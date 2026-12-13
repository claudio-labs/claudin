// What a move tells the model: the preview with a site id per rewrite, and the
// summary of an apply. Plain text — the transcript shows the files through the
// shared batch-write renderer; this is the tool_result the model reads.

import { basename, dirname, relative } from 'path'

import type { CreatedFile, ReferenceEdit, ReferenceKind, SkippedReference } from 'src/tools/RefactorTool/references/types.js'

export type MoveSite = { id: string; edit: ReferenceEdit; line: number; lineText: string }

export type NotRewritten = { at: string; reason: string; text: string }

const MAX_TEXT = 100
const WHITESPACE_RE = /\s+/g
const TRAILING_NEWLINE_RE = /\n$/

function truncate(text: string): string {
  const flat = text.replace(WHITESPACE_RE, ' ').trim()
  return flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT - 1)}…` : flat
}

/** 1-indexed line of `offset`, and that line trimmed. */
export function locate(source: string, offset: number): { line: number; lineText: string } {
  let line = 1
  let start = 0
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source[i] === '\n') {
      line++
      start = i + 1
    }
  }
  const end = source.indexOf('\n', offset)
  return { line, lineText: source.slice(start, end === -1 ? source.length : end).trim() }
}

export function siteIds(count: number): (index: number) => string {
  const width = Math.max(2, String(count).length)
  return index => `s${String(index + 1).padStart(width, '0')}`
}

export function notRewrittenOf(
  skipped: readonly SkippedReference[],
  sources: ReadonlyMap<string, string>,
  root: string,
): NotRewritten[] {
  return skipped.map(s => {
    const source = sources.get(s.file)
    const at = source === undefined ? relative(root, s.file) : `${relative(root, s.file)}:${locate(source, s.offset).line}`
    return { at, reason: s.reason, text: truncate(s.text) }
  })
}

/** One site's rewrite on a line: `old → new`, `+ added`, `− removed`. */
export function rewriteText(edit: ReferenceEdit): string {
  if (edit.before === '') return `+ ${truncate(edit.after)}`
  if (edit.after === '') return `− ${truncate(edit.before)}`
  return `${truncate(edit.before)} → ${truncate(edit.after)}`
}

export type MoveHeadline = {
  from: string
  to: string
  fileCount: number
  repair: boolean
}

function headline(move: MoveHeadline, root: string): string {
  const what = move.fileCount === 1 ? '' : ` (${move.fileCount} files)`
  const arrow = `${relative(root, move.from) || move.from} → ${relative(root, move.to) || move.to}${what}`
  return move.repair ? `${arrow} — already moved; only the references change` : arrow
}

/** Entries named one per line before the rest are counted. */
const MAX_LISTED_MOVES = 30
/** Single files moved between the same two directories under their own names, from this many on, read as one line. */
const MIN_GROUPED_MOVES = 3
/** Names on a grouped line before the rest are elided. */
const MAX_GROUP_NAMES = 8

/**
 * A batch's entries, one per line under its headline. Files a glob moved
 * between two directories read as one line: a glob of 80 migrations listed
 * 30 lines of them and "…and 50 more" (#425 on the batch build, 2026-12-13).
 */
function entryLines(moves: readonly MoveHeadline[], root: string): string[] {
  const show = (path: string): string => relative(root, path) || path
  const groups = new Map<string, MoveHeadline[]>()
  for (const move of moves) {
    const plain = move.fileCount === 1 && basename(move.from) === basename(move.to)
    const key = plain ? `${dirname(move.from)}\0${dirname(move.to)}` : move.from
    groups.set(key, [...(groups.get(key) ?? []), move])
  }
  const lines: string[] = []
  for (const group of groups.values()) {
    if (group.length < MIN_GROUPED_MOVES) {
      lines.push(...group.map(move => `  ${headline({ ...move, repair: false }, root)}`))
      continue
    }
    const names = group.map(move => basename(move.from))
    const listed = names.length > MAX_GROUP_NAMES ? [...names.slice(0, MAX_GROUP_NAMES), '…'] : names
    lines.push(`  ${group.length} files from ${show(dirname(group[0]!.from))}/ → ${show(dirname(group[0]!.to))}/: ${listed.join(', ')}`)
  }
  if (lines.length <= MAX_LISTED_MOVES) return lines
  return [...lines.slice(0, MAX_LISTED_MOVES), `  …and ${lines.length - MAX_LISTED_MOVES} more`]
}

/** A created file shown whole up to this many lines; a longer one is named only. */
const MAX_SHOWN_CREATED_LINES = 12
/** Lines of created files one result shows, all files together. */
const MAX_CREATED_LINES = 40

/**
 * The files a move creates (a Rust `mod.rs`, a Python `__init__.py`): a short
 * one whole, under its path, so the model need not read it back — it did,
 * with `cat`, after every Rust move in the cross-CLI A/B (2026-12-13).
 */
function createdLines(created: readonly CreatedFile[], root: string, verb: string): string[] {
  const lines: string[] = []
  const named: string[] = []
  let budget = MAX_CREATED_LINES
  for (const file of created) {
    const path = relative(root, file.absPath) || file.absPath
    const body = file.content.replace(TRAILING_NEWLINE_RE, '').split('\n')
    if (file.content.trim() === '' || body.length > MAX_SHOWN_CREATED_LINES || body.length > budget) {
      named.push(path)
      continue
    }
    budget -= body.length
    lines.push(`${verb} ${path}:`, ...body.map(line => `  ${line}`))
  }
  if (named.length > 0) lines.push(`${verb} ${named.join(', ')}.`)
  return lines
}

function totalFiles(moves: readonly MoveHeadline[]): number {
  return moves.reduce((n, move) => n + move.fileCount, 0)
}

export function renderMovePreview(params: {
  moves: readonly MoveHeadline[]
  root: string
  sites: readonly MoveSite[]
  created: readonly CreatedFile[]
  units: readonly string[]
  notRewritten: readonly NotRewritten[]
  warnings: readonly string[]
  sitesToken: string
  /** With `reexport`: what keeps each old path importable (move/shims/). */
  kept?: readonly string[]
}): string {
  const { moves, root, sites } = params
  const files = new Set(sites.map(site => site.edit.file))
  const what =
    moves.length === 1
      ? headline(moves[0]!, root)
      : `${moves.length} ${moves.every(move => move.repair) ? 'moves already made' : 'paths'} (${totalFiles(moves)} files)`
  const lines = [
    `Refactor move preview: ${what}. ${sites.length} reference(s) to rewrite in ${files.size} file(s). sitesToken: ${params.sitesToken}`,
  ]
  if (moves.length > 1) lines.push(...entryLines(moves, root))
  let current = ''
  for (const site of sites) {
    if (site.edit.file !== current) {
      current = site.edit.file
      lines.push(relative(root, current) || current)
    }
    lines.push(`  ${site.id}  L${site.line}  ${site.edit.kind.padEnd(11)} ${rewriteText(site.edit)}`)
  }
  lines.push(...createdLines(params.created, root, 'Creates'))
  lines.push(...(params.kept ?? []))
  const units = unitsLine(params.units, root, 'Moves')
  if (units) lines.push(units)
  if (params.notRewritten.length > 0) {
    lines.push('Not rewritten:', ...params.notRewritten.map(n => `  ${n.at}  ${n.reason}: ${n.text}`))
  }
  if (params.warnings.length > 0) lines.push('Warnings:', ...params.warnings.map(w => `  ${w}`))
  lines.push(
    sites.length > 0
      ? `Apply with mode:"apply"; to leave sites untouched, add exclude:["${sites[0]!.id}", …] and sitesToken:"${params.sitesToken}".`
      : 'Apply with mode:"apply".',
  )
  return lines.join('\n')
}

function kindCounts(edits: readonly ReferenceEdit[]): string {
  const counts = new Map<ReferenceKind, number>()
  for (const edit of edits) counts.set(edit.kind, (counts.get(edit.kind) ?? 0) + 1)
  return [...counts].map(([kind, n]) => `${n} ${kind}`).join(', ')
}

/** Past this many rewritten files, the list names directories. */
const MAX_LISTED_FILES = 20
/** Declaration and path rewrites shown one per line, all files together; past it, counted. */
const MAX_SHOWN_REWRITES = 12

/**
 * One line per rewritten file — or, past MAX_LISTED_FILES, per directory
 * holding several — with its declaration and path rewrites under it (`mod x;`,
 * a path string), the lines a model diffed by hand after a Rust move.
 */
function rewrittenLines(byFile: ReadonlyMap<string, readonly ReferenceEdit[]>, root: string): string[] {
  const show = (path: string): string => relative(root, path) || path
  let budget = MAX_SHOWN_REWRITES
  const fileLines = (file: string, fileEdits: readonly ReferenceEdit[]): string[] => {
    const structural = fileEdits.filter(edit => edit.kind === 'declaration' || edit.kind === 'path')
    const shown = structural.slice(0, Math.max(0, budget)).map(edit => `    ${rewriteText(edit)}`)
    budget -= structural.length
    if (structural.length > shown.length) shown.push(`    …and ${structural.length - shown.length} more`)
    return [`  ${show(file)}  ${kindCounts(fileEdits)}`, ...shown]
  }
  if (byFile.size <= MAX_LISTED_FILES) {
    return [...byFile].flatMap(([file, fileEdits]) => fileLines(file, fileEdits))
  }
  const byDir = new Map<string, Array<[string, readonly ReferenceEdit[]]>>()
  for (const entry of byFile) {
    const dir = dirname(entry[0])
    byDir.set(dir, [...(byDir.get(dir) ?? []), entry])
  }
  const lines: string[] = []
  for (const [dir, entries] of byDir) {
    if (entries.length === 1) {
      const [file, fileEdits] = entries[0]!
      lines.push(...fileLines(file, fileEdits))
    } else {
      lines.push(`  ${show(dir)}/  ${entries.length} files: ${kindCounts(entries.flatMap(([, fileEdits]) => fileEdits))}`)
    }
  }
  return lines
}

const MAX_LISTED_UNITS = 5

/** The line naming what moved unread (ResolvedMove.units), or null when nothing did. */
function unitsLine(units: readonly string[], root: string, verb: string): string | null {
  if (units.length === 0) return null
  const listed = units.slice(0, MAX_LISTED_UNITS).map(path => relative(root, path) || path)
  const more = units.length > MAX_LISTED_UNITS ? `, and ${units.length - MAX_LISTED_UNITS} more` : ''
  return `${verb} as they are, unread (a .git, a symlink, an empty or gitignored path; references to them are not rewritten, and a rewind does not move them back): ${listed.join(', ')}${more}.`
}

export function summarizeMoveApply(params: {
  moves: readonly MoveHeadline[]
  root: string
  edits: readonly ReferenceEdit[]
  excluded: number
  created: readonly CreatedFile[]
  units: readonly string[]
  notRewritten: readonly NotRewritten[]
  warnings: readonly string[]
  unreadable: readonly string[]
  nonUtf8: readonly string[]
  kept?: readonly string[]
}): string {
  const { moves, root, edits } = params
  const repair = moves.every(move => move.repair)
  const lines =
    moves.length === 1
      ? [repair ? `Repaired the move ${headline({ ...moves[0]!, repair: false }, root)}.` : `Moved ${headline(moves[0]!, root)}.`]
      : [
          `${repair ? `Repaired ${moves.length} moves` : `Moved ${moves.length} paths`} (${totalFiles(moves)} files):`,
          ...entryLines(moves, root),
        ]
  const byFile = new Map<string, ReferenceEdit[]>()
  for (const edit of edits) {
    const list = byFile.get(edit.file) ?? []
    list.push(edit)
    byFile.set(edit.file, list)
  }
  if (edits.length === 0) {
    lines.push('No reference to rewrite.')
  } else {
    lines.push(`Rewrote ${edits.length} reference(s) in ${byFile.size} file(s):`)
    lines.push(...rewrittenLines(byFile, root))
  }
  lines.push(...createdLines(params.created, root, 'Created'))
  lines.push(...(params.kept ?? []))
  const units = unitsLine(params.units, root, 'Moved')
  if (units) lines.push(units)
  if (params.excluded > 0) lines.push(`Excluded ${params.excluded} site(s).`)
  if (params.notRewritten.length > 0) {
    lines.push('Not rewritten — review these:', ...params.notRewritten.map(n => `  ${n.at}  ${n.reason}: ${n.text}`))
  }
  if (params.unreadable.length > 0) {
    lines.push(`Could not read ${params.unreadable.length} matching file(s), not checked: ${params.unreadable.join(', ')}.`)
  }
  if (params.nonUtf8.length > 0) {
    lines.push(
      `Skipped ${params.nonUtf8.length} matching file(s) that are not UTF-8: ${params.nonUtf8.join(', ')}. Read each with \`encoding\` to include it.`,
    )
  }
  if (params.warnings.length > 0) lines.push('Warnings:', ...params.warnings.map(w => `  ${w}`))
  return lines.join('\n')
}
