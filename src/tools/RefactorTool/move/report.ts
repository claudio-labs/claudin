// What a move tells the model: the preview with a site id per rewrite, and the
// summary of an apply. Plain text — the transcript shows the files through the
// shared batch-write renderer; this is the tool_result the model reads.

import { relative } from 'path'

import type { ReferenceEdit, ReferenceKind, SkippedReference } from 'src/tools/RefactorTool/references/types.js'

export type MoveSite = { id: string; edit: ReferenceEdit; line: number; lineText: string }

export type NotRewritten = { at: string; reason: string; text: string }

const MAX_TEXT = 100
const WHITESPACE_RE = /\s+/g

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

export function renderMovePreview(params: {
  move: MoveHeadline
  root: string
  sites: readonly MoveSite[]
  created: readonly string[]
  units: readonly string[]
  notRewritten: readonly NotRewritten[]
  warnings: readonly string[]
  sitesToken: string
}): string {
  const { move, root, sites } = params
  const files = new Set(sites.map(site => site.edit.file))
  const lines = [
    `Refactor move preview: ${headline(move, root)}. ${sites.length} reference(s) to rewrite in ${files.size} file(s). sitesToken: ${params.sitesToken}`,
  ]
  let current = ''
  for (const site of sites) {
    if (site.edit.file !== current) {
      current = site.edit.file
      lines.push(relative(root, current) || current)
    }
    lines.push(`  ${site.id}  L${site.line}  ${site.edit.kind.padEnd(11)} ${rewriteText(site.edit)}`)
  }
  if (params.created.length > 0) {
    lines.push('Creates:', ...params.created.map(path => `  ${relative(root, path) || path}`))
  }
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

const MAX_LISTED_UNITS = 5

/** The line naming what moved unread (ResolvedMove.units), or null when nothing did. */
function unitsLine(units: readonly string[], root: string, verb: string): string | null {
  if (units.length === 0) return null
  const listed = units.slice(0, MAX_LISTED_UNITS).map(path => relative(root, path) || path)
  const more = units.length > MAX_LISTED_UNITS ? `, and ${units.length - MAX_LISTED_UNITS} more` : ''
  return `${verb} as they are, unread (a .git, a symlink, an empty or gitignored path; references to them are not rewritten): ${listed.join(', ')}${more}.`
}

export function summarizeMoveApply(params: {
  move: MoveHeadline
  root: string
  edits: readonly ReferenceEdit[]
  excluded: number
  created: readonly string[]
  units: readonly string[]
  notRewritten: readonly NotRewritten[]
  warnings: readonly string[]
  unreadable: readonly string[]
  nonUtf8: readonly string[]
}): string {
  const { move, root, edits } = params
  const lines = [move.repair ? `Repaired the move ${headline({ ...move, repair: false }, root)}.` : `Moved ${headline(move, root)}.`]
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
    for (const [file, fileEdits] of byFile) {
      lines.push(`  ${relative(root, file) || file}  ${kindCounts(fileEdits)}`)
    }
  }
  if (params.created.length > 0) lines.push(`Created ${params.created.map(path => relative(root, path) || path).join(', ')}.`)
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
