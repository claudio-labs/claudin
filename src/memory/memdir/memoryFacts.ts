/**
 * The checkable facts a memory body names, read without a model: the code
 * it cites (a span starting with a top-level directory of the repository),
 * the PR or issue numbers, the dates, the measurements, the memories it
 * links. Two readers share it: the drift check (a cited path the repository
 * no longer has — memoryHygiene.ts `code-drift`) and the merge check (a fact
 * a deleted memory held that its survivor lacks — applyPatch.ts).
 */
import { existsSync, readdirSync } from 'fs'
import { join } from 'path'
import { FRONTMATTER_REGEX } from 'src/shared/frontmatterParser.js'

export type MemoryFacts = {
  /** Every code span, as written. */
  spans: string[]
  /** `#123`: a PR or an issue. */
  refs: string[]
  /** `2026-12-06`. */
  dates: string[]
  /** `-33%`, `$0.49`. */
  measures: string[]
  /** `[[name]]`. */
  links: string[]
}

const CODE_SPAN_RE = /`([^`\n]+)`/g
const REF_RE = /(?<![\w&/])#\d{2,6}\b/g
const DATE_RE = /\b20\d{2}-\d{2}-\d{2}\b/g
const MEASURE_RE = /(?:[-+−]?\d+(?:[.,]\d+)?%|\$\d+(?:[.,]\d+)?)/g
const WIKI_LINK_RE = /\[\[([^\]\n]+)\]\]/g
const PATH_SPAN_RE = /^[\w.@-]+(?:\/[\w.@-]+)+\/?$/
const LINE_SUFFIX_RE = /:\d+(?:-\d+)?$/

const unique = (values: Iterable<string>): string[] => [...new Set(values)]

export function memoryFacts(body: string): MemoryFacts {
  return {
    spans: unique([...body.matchAll(CODE_SPAN_RE)].map(m => m[1]!.trim())),
    refs: unique(body.match(REF_RE) ?? []),
    dates: unique(body.match(DATE_RE) ?? []),
    measures: unique(body.match(MEASURE_RE) ?? []),
    links: unique([...body.matchAll(WIKI_LINK_RE)].map(m => m[1]!.trim())),
  }
}

/**
 * The code paths among `spans`: a relative path whose first segment is one
 * of the repository's top-level directories (`topDirs`), its `:line` suffix
 * dropped. A MIME type or an `owner/repo` never starts with one.
 */
export function codePaths(spans: readonly string[], topDirs: ReadonlySet<string>): string[] {
  return unique(
    spans
      .map(span => span.replace(LINE_SUFFIX_RE, ''))
      .filter(span => PATH_SPAN_RE.test(span) && topDirs.has(span.split('/')[0]!)),
  )
}

/** The repository's top-level directories, the dot ones included (`.claudin`); none when it cannot be read. */
export function topLevelDirs(repoRoot: string): Set<string> {
  try {
    return new Set(readdirSync(repoRoot, { withFileTypes: true }).filter(e => e.isDirectory() && e.name !== '.git').map(e => e.name))
  } catch {
    return new Set()
  }
}

/** The code paths `body` cites that `repoRoot` no longer has. */
export function missingCodePaths(body: string, repoRoot: string, topDirs: ReadonlySet<string> = topLevelDirs(repoRoot)): string[] {
  return codePaths(memoryFacts(body).spans, topDirs).filter(path => !existsSync(join(repoRoot, path)))
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * What the memory `gone` states that `kept` does not: the PR numbers, dates,
 * measurements, code spans and links of its body (its frontmatter aside), as
 * written, each looked for in `kept` — `#42` is not kept by `#4242`. A merge
 * may drop one on purpose; the note that names them only asks.
 */
export function droppedFacts(gone: string, kept: string): string[] {
  const facts = memoryFacts(gone.replace(FRONTMATTER_REGEX, ''))
  return [
    ...facts.refs.filter(ref => !new RegExp(`${escape(ref)}(?!\\d)`).test(kept)),
    ...facts.dates.filter(date => !kept.includes(date)),
    ...facts.measures.filter(measure => !kept.includes(measure)),
    ...facts.spans.filter(span => !kept.includes(span)).map(span => `\`${span}\``),
    ...facts.links.filter(link => !kept.includes(`[[${link}]]`)).map(link => `[[${link}]]`),
  ]
}
