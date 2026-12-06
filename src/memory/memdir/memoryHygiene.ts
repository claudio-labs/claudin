/**
 * The hygiene pass of the memory audit: what lets memory grow without ever
 * being cleaned, judged without a model. The October 2026 census found the
 * team index at its cap for seven weeks while the dir grew from 138 to 257
 * files, one user fact in five places, and memories that disagreed with no
 * record of it. Five findings, all report-only (memoryAudit.ts auditFails is
 * unchanged):
 *
 * - `near-duplicate`: two memories, in any pair of scopes, whose name and
 *   description share most of their words (nearDuplicateScore).
 * - `misplaced`: a memory in the wrong directory while the global dir is
 *   on. `user-type`, a `type: user` memory outside it: the format guard
 *   refuses a new one, and this finds the ones written before the global
 *   dir existed. `cross-project`, a private feedback that cites nothing of
 *   this project (holdsInAnyRepo): the dream reads it and moves it when its
 *   rule holds in any repository.
 * - `open-contradiction`: a memory whose `contradicts:` names others. It
 *   stays reported until someone reconciles them and removes the key.
 * - `index-over-cap`: an index, as it loads — its preface plus a line for
 *   every memory it does not link (derivedIndex.ts) — over its line or byte
 *   cap, what it costs being in fitEntrypointContent, which shortens it to
 *   load it; or, `near`, at INDEX_PRESSURE of a cap, so it is grouped before
 *   anything is cut (the team index sat 23 bytes under its cap on
 *   2026-12-06, where no finding said so).
 * - `oversize`: a memory body over OVERSIZE_BYTES, read whole on each recall.
 * - `code-drift`: a team or private memory citing code — a path under one of
 *   the repository's top-level directories (memoryFacts.ts) — that the
 *   repository no longer has. The dream re-verifies it and fixes or retires
 *   the memory; one that records a removal on purpose stays. The global dir
 *   cites other repositories, so it is never checked. The dream digest adds
 *   the cited code that changed since a team memory was last committed.
 * - `obsolete`: a memory marked `obsolete: <why>` (memoryExpires.ts). The
 *   dream deletes a team or private one; a global one waits for the user.
 * - `fixed-bug`: a team bug memory whose description says it is fixed. Its
 *   lesson is folded into the decision or rule it supports, and the memory
 *   deleted, as a snapshot is; git keeps it.
 *
 * A memory carrying `verified: YYYY-MM-DD` (memoryExpires.ts) was checked and
 * kept: code drift and the cross-project candidate skip it, since both come
 * back every run otherwise. Code that changes after that day is the dream
 * digest's to report (dreamDigest.ts codeChangedSince).
 *
 * The audit runs them in every scope; the dream digest, `/memory tidy` and
 * the write-time notes (memoryFormatGuard.ts) read the same functions.
 *
 * CLAUDIN_MEMORY_HYGIENE=0 turns off every model-facing part of memory
 * hygiene — the write-time notes, the Read note on `contradicts:`, the
 * dream's hygiene digest, deletes and prompt, tidy's cross-scope merges —
 * and leaves this audit, which no model reads, as it is
 * (isMemoryHygieneEnabled). It is also each bench's base arm.
 *
 * Near-duplicate threshold, calibrated 2026-10-31 on this repo's corpus
 * (global + private + team, 291 memories, 54 pairs ≥ 0.3), hand-labelled:
 * at ≥ 0.5 two pairs, both the same fact twice (two days of one census, two
 * no-op dependabot audits); at ≥ 0.4 ten, three of them; below that mostly a
 * decision beside the bench that measured it — related, not one fact. Hence
 * 0.5: precise, and blind to what it cannot see — a fact restated in another
 * language (the five PT-BR copies of the census were in other projects), or
 * a rule kept global with its case notes in a private memory on purpose.
 */
import { basename, join, relative } from 'path'
import { indexedMemoriesOf, renderIndex } from 'src/memory/memdir/derivedIndex.js'
import { fitEntrypointContent, MAX_ENTRYPOINT_BYTES, MAX_ENTRYPOINT_LINES } from 'src/memory/memdir/entrypointFit.js'
import type { AuditedFile } from 'src/memory/memdir/memoryAudit.js'
import type { MemoryDir } from 'src/memory/memdir/memoryDirs.js'
import { codePaths, memoryFacts } from 'src/memory/memdir/memoryFacts.js'
import { obsoleteReason, validExpires } from 'src/memory/memdir/memoryExpires.js'
import { ENTRYPOINT_NAME, type MemoryScope } from 'src/memory/memdir/memoryScopes.js'
import { isInTeamCategory, teamCategoryForPath } from 'src/memory/memdir/memoryTypes.js'
import { isEnvDefinedFalsy } from 'src/shared/envUtils.js'
import { parseFrontmatter } from 'src/shared/frontmatterParser.js'

/** What an index over its caps costs when it is fitted to them (entrypointFit.ts), or null within them. */
export function indexOverCap(content: string): { bytes: number; lines: number; shortened: number } | null {
  const fit = fitEntrypointContent(content)
  if (!fit.overLineCap && !fit.overByteCap) return null
  return { bytes: fit.byteCount, lines: fit.lineCount, shortened: fit.shortenedEntryCount }
}

/** The share of a cap from which an index is reported as near it. */
export const INDEX_PRESSURE = 0.9

/** What an index costs over its caps, or `near` them (INDEX_PRESSURE); null well within them. */
export function indexPressure(content: string): { bytes: number; lines: number; shortened: number; near: boolean } | null {
  const over = indexOverCap(content)
  if (over) return { ...over, near: false }
  const fit = fitEntrypointContent(content)
  const near = fit.lineCount >= MAX_ENTRYPOINT_LINES * INDEX_PRESSURE || fit.byteCount >= MAX_ENTRYPOINT_BYTES * INDEX_PRESSURE
  return near ? { bytes: fit.byteCount, lines: fit.lineCount, shortened: 0, near: true } : null
}

/** Whether the model-facing parts of memory hygiene are on (the header). */
export function isMemoryHygieneEnabled(): boolean {
  return !isEnvDefinedFalsy(process.env.CLAUDIN_MEMORY_HYGIENE)
}

/** A body past this is reported: the two found in October were 12.7 KB, read 45 times. */
export const OVERSIZE_BYTES = 8 * 1024

/** The score from which two memories are reported as one fact twice. */
export const NEAR_DUPLICATE_MIN = 0.5

type Where = { scope: MemoryScope; path: string }

type NearDuplicateFinding = Where & { kind: 'near-duplicate'; other: Where; score: number }
type MisplacedFinding = Where & { kind: 'misplaced'; reason: 'user-type' | 'cross-project' }
type OpenContradictionFinding = Where & { kind: 'open-contradiction'; targets: string[] }
type IndexOverCapFinding = Where & { kind: 'index-over-cap'; bytes: number; lines: number; shortened: number; near?: boolean }
type OversizeFinding = Where & { kind: 'oversize'; bytes: number }
type CodeDriftFinding = Where & { kind: 'code-drift'; missing: string[] }
type ObsoleteFinding = Where & { kind: 'obsolete'; reason: string }
type FixedBugFinding = Where & { kind: 'fixed-bug' }

export type HygieneFinding =
  | NearDuplicateFinding
  | MisplacedFinding
  | OpenContradictionFinding
  | IndexOverCapFinding
  | OversizeFinding
  | CodeDriftFinding
  | ObsoleteFinding
  | FixedBugFinding

const HYGIENE_KINDS: ReadonlySet<string> = new Set<HygieneFinding['kind']>([
  'near-duplicate',
  'misplaced',
  'open-contradiction',
  'index-over-cap',
  'oversize',
  'code-drift',
  'obsolete',
  'fixed-bug',
])

/** Whether an audit finding is one of these: what a model is not handed under CLAUDIN_MEMORY_HYGIENE=0. */
export function isHygieneFinding(finding: { kind: string }): boolean {
  return HYGIENE_KINDS.has(finding.kind)
}

const SPLIT_RE = /[^\p{L}\p{N}]+/u
const MARKS_RE = /\p{M}+/gu
const CAMEL_RE = /([a-z])([A-Z])/g
const DIGITS_RE = /^\d+$/

/** Words that say nothing about which fact a memory holds, in English and Portuguese. */
const STOPWORDS = new Set(
  (
    'the a an and or of to in on for with without from by at as is are was were be been it its this that these those ' +
    'not no never always when what which who how why than then into over under after before about only every any all ' +
    'one two can must should would will use used uses using via per vs' +
    ' o os as um uma uns umas de do da dos das em no na nos nas por para com sem que e ou se nao sim ao aos sempre nunca ' +
    'quando como mais menos ja eu ele ela voce isso esse essa este esta'
  ).split(' '),
)

/** A word's comparable form: lowercase, without accents, a plural off (`-ies` → `-y`, `-s`). */
function stem(word: string): string {
  const plain = word.normalize('NFD').replace(MARKS_RE, '').toLowerCase()
  if (plain.length > 4 && plain.endsWith('ies')) return `${plain.slice(0, -3)}y`
  return plain.length > 4 && plain.endsWith('s') && !plain.endsWith('ss') ? plain.slice(0, -1) : plain
}

/** The words of a memory's file stem, its `name` and its `description` that can tell facts apart. */
export function memoryTokens(path: string, name: string | null, description: string | null): Set<string> {
  const text = [basename(path, '.md'), name ?? '', description ?? ''].join(' ').replace(CAMEL_RE, '$1 $2')
  return new Set(
    text
      .split(SPLIT_RE)
      .map(stem)
      .filter(word => word.length >= 3 && !STOPWORDS.has(word) && !DIGITS_RE.test(word)),
  )
}

/**
 * How much two memories' words overlap, 0 to 1: the larger of the Jaccard
 * index and 0.8 × the share of the smaller set the larger one covers, so a
 * terse memory restated inside a fuller one still scores.
 */
export function nearDuplicateScore(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const word of a) if (b.has(word)) shared++
  const jaccard = shared / (a.size + b.size - shared)
  const containment = shared / Math.min(a.size, b.size)
  return Math.max(jaccard, 0.8 * containment)
}

type Memory = Where & {
  name: string | null
  type: string | null
  description: string | null
  contradicts: string[]
  obsolete: string | null
  /** Its `verified:` day, when it was checked against the code and kept. */
  verified: string | null
  tokens: Set<string>
  bytes: number
}

const isIndex = (path: string): boolean => basename(path) === ENTRYPOINT_NAME

/**
 * The names a `contradicts:` value lists: one name, or a list of them. [] when
 * the key is absent; null when it is there but names nothing a reader could
 * follow (the format guard refuses it).
 */
export function parseContradicts(value: unknown): string[] | null {
  if (value === undefined || value === null) return []
  if (typeof value === 'string') return value.trim() ? [value.trim()] : null
  if (!Array.isArray(value) || value.length === 0) return null
  if (!value.every(v => typeof v === 'string' && v.trim() !== '')) return null
  return value.map(v => (v as string).trim())
}

/** The names a memory file's `contradicts:` lists, [] for none. */
export function contradictsOf(content: string): string[] {
  return parseContradicts(parseFrontmatter(content).frontmatter.contradicts) ?? []
}

/** A memory's frontmatter, as the hygiene checks read it. */
export function readHygieneFacts(path: string, content: string): Omit<Memory, 'scope' | 'path'> {
  const { frontmatter } = parseFrontmatter(content)
  const text = (key: string): string | null =>
    typeof frontmatter[key] === 'string' && (frontmatter[key] as string).trim() !== '' ? (frontmatter[key] as string).trim() : null
  const name = text('name')
  const description = text('description')
  return {
    name,
    type: text('type'),
    description,
    contradicts: parseContradicts(frontmatter.contradicts) ?? [],
    obsolete: obsoleteReason(frontmatter.obsolete),
    verified: validExpires(frontmatter.verified),
    tokens: memoryTokens(path, name, description),
    bytes: Buffer.byteLength(content),
  }
}

/**
 * The memories of `memories` whose words are close enough to `tokens` to be
 * the same fact, best first. Shared by the audit and the write-time note.
 */
export function similarMemories<T extends { tokens: ReadonlySet<string> }>(
  tokens: ReadonlySet<string>,
  memories: readonly T[],
  min: number = NEAR_DUPLICATE_MIN,
): Array<{ memory: T; score: number }> {
  return memories
    .map(memory => ({ memory, score: nearDuplicateScore(tokens, memory.tokens) }))
    .filter(hit => hit.score >= min)
    .sort((x, y) => y.score - x.score)
}

/** Where cited code is looked for: the repository, its top-level directories, and whether a path exists. */
export type CodeContext = { repoRoot: string; topDirs: ReadonlySet<string>; exists: (abs: string) => boolean }

/** The code paths a memory cites that the repository no longer has (memoryFacts.ts). */
export function missingCode(content: string, code: CodeContext): string[] {
  return codePaths(memoryFacts(content).spans, code.topDirs).filter(path => !code.exists(join(code.repoRoot, path)))
}

/** What ties a memory to this project: the `[[links]]` it holds, and whether it cites code or has `paths:`. */
type Ties = { links: string[]; tied: boolean }

function tiesOf(content: string, code: CodeContext): Ties {
  const facts = memoryFacts(content)
  const paths = parseFrontmatter(content).frontmatter.paths
  const hasPaths = Array.isArray(paths) ? paths.length > 0 : typeof paths === 'string' && paths.trim() !== ''
  return { links: facts.links, tied: hasPaths || codePaths(facts.spans, code.topDirs).length > 0 }
}

/** The keys a `[[link]]` reaches a memory by: its file stem, and its `name`. */
function linkKeys(memory: Memory): string[] {
  return [basename(memory.path, '.md'), ...(memory.name ? [memory.name] : [])]
}

/**
 * Whether a private feedback may hold in any repository: it cites no code of
 * this one and has no `paths:`, links only global memories, is not marked
 * obsolete, and no team memory links it — a teammate follows that link, so
 * its fact belongs in team, where the broken-link repair takes it. The name
 * of the repository is no criterion: a rule may name the project it was
 * learned in and still hold everywhere. The dream reads each one and decides.
 */
function holdsInAnyRepo(memory: Memory, ties: Ties, globalKeys: ReadonlySet<string>, teamLinked: ReadonlySet<string>): boolean {
  return (
    memory.scope === 'private' &&
    memory.type === 'feedback' &&
    memory.obsolete === null &&
    memory.verified === null &&
    !ties.tied &&
    ties.links.every(link => globalKeys.has(link)) &&
    !linkKeys(memory).some(key => teamLinked.has(key))
  )
}

/** "fixed", "FIXED 12-05", "fixed in #365" — not "not fixed", "never fixed", "unfixed" or "fixed-width". */
const FIXED_RE = /(?<!\b(?:not|never) )\bfixed\b(?!-)/i
/** What says part of a bug is still open: three memories on this repo said "fixed" and "open" both. */
const STILL_OPEN_RE = /\b(?:open|unfixed|remains?|remaining|still|owed|pending)\b/i

/** Whether a memory is a team bug that says it is fixed, and names nothing still open: its lesson belongs in what it supports. */
function isFixedBug(memory: Memory, teamRoot: string | undefined): boolean {
  if (memory.scope !== 'team' || teamRoot === undefined || memory.description === null) return false
  const category = teamCategoryForPath(memory.path)
  return (
    category?.dir === 'bugs' &&
    isInTeamCategory(teamRoot, memory.path, category) &&
    FIXED_RE.test(memory.description) &&
    !STILL_OPEN_RE.test(memory.description)
  )
}

export function findHygieneFindings(files: readonly AuditedFile[], dirs: readonly MemoryDir[], code?: CodeContext): HygieneFinding[] {
  const globalOn = dirs.some(dir => dir.scope === 'global')
  const teamRoot = dirs.find(dir => dir.scope === 'team')?.root
  const findings: HygieneFinding[] = []
  const memories: Memory[] = []
  const ties = new Map<string, Ties>()
  for (const file of files) {
    if (isIndex(file.path)) continue
    const memory: Memory = { scope: file.scope, path: file.path, ...readHygieneFacts(file.path, file.content) }
    memories.push(memory)
    if (code) ties.set(file.path, tiesOf(file.content, code))
    const missing = code && file.scope !== 'global' && memory.verified === null ? missingCode(file.content, code) : []
    if (missing.length > 0) findings.push({ kind: 'code-drift', scope: file.scope, path: file.path, missing })
  }
  // Each index as it loads, a missing MEMORY.md included: it still lists its memories
  for (const dir of dirs) {
    const own = files.filter(file => file.scope === dir.scope)
    const preface = own.find(file => file.path === dir.index)?.content ?? ''
    const pressure = indexPressure(renderIndex(preface, indexedMemoriesOf(dir.root, dir.scope, preface, own)))
    if (pressure) {
      const { near, ...cost } = pressure
      findings.push({ kind: 'index-over-cap', scope: dir.scope, path: dir.index, ...cost, ...(near ? { near } : {}) })
    }
  }
  // A private feedback is judged only with a repository to look in: without one, any citation could be its code
  const globalKeys = new Set(memories.filter(m => m.scope === 'global').flatMap(linkKeys))
  const teamLinked = new Set(memories.filter(m => m.scope === 'team').flatMap(m => ties.get(m.path)?.links ?? []))
  for (const [i, memory] of memories.entries()) {
    if (globalOn && memory.type === 'user' && memory.scope !== 'global') {
      findings.push({ kind: 'misplaced', scope: memory.scope, path: memory.path, reason: 'user-type' })
    } else if (globalOn && ties.has(memory.path) && holdsInAnyRepo(memory, ties.get(memory.path)!, globalKeys, teamLinked)) {
      findings.push({ kind: 'misplaced', scope: memory.scope, path: memory.path, reason: 'cross-project' })
    }
    if (memory.contradicts.length > 0) {
      findings.push({ kind: 'open-contradiction', scope: memory.scope, path: memory.path, targets: memory.contradicts })
    }
    if (memory.obsolete !== null) {
      findings.push({ kind: 'obsolete', scope: memory.scope, path: memory.path, reason: memory.obsolete })
    }
    if (isFixedBug(memory, teamRoot)) {
      findings.push({ kind: 'fixed-bug', scope: memory.scope, path: memory.path })
    }
    if (memory.bytes > OVERSIZE_BYTES) {
      findings.push({ kind: 'oversize', scope: memory.scope, path: memory.path, bytes: memory.bytes })
    }
    for (const { memory: other, score } of similarMemories(memory.tokens, memories.slice(i + 1))) {
      findings.push({
        kind: 'near-duplicate',
        scope: memory.scope,
        path: memory.path,
        other: { scope: other.scope, path: other.path },
        score: Math.round(score * 100) / 100,
      })
    }
  }
  return findings
}

/** A memory as the write-time near-duplicate note compares it. */
export type VisibleMemory = { scope: MemoryScope; path: string; name: string | null; tokens: Set<string> }

/**
 * The memories of `files` (the audit's readMemoryFiles, or its synchronous
 * twin for a tool's `advise`): what the near-duplicate note compares a new
 * memory against.
 */
export function visibleMemories(files: readonly AuditedFile[]): VisibleMemory[] {
  return files
    .filter(file => !isIndex(file.path))
    .map(file => {
      const { name, tokens } = readHygieneFacts(file.path, file.content)
      return { scope: file.scope, path: file.path, name, tokens }
    })
}

/** Where a memory is, for a note: relative to its directory, prefixed with the scope. */
export function describeMemory(memory: { scope: MemoryScope; path: string }, dirs: readonly MemoryDir[]): string {
  const root = dirs.find(dir => dir.scope === memory.scope)?.root
  return `${memory.scope}:${root ? relative(root, memory.path) : memory.path}`
}
