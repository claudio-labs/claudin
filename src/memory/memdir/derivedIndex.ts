/**
 * Every memory index lists its memories from their `description:` — the
 * frontmatter is the one place a memory says what it is, so nobody writes an
 * index line. `MEMORY.md` on disk is an optional, curated preface: a memory
 * it links keeps that curated line, and every other memory gets a derived
 * one, `- <path> — <description>`, cut at the clip. A memory with no index
 * line is therefore still listed, and an index cannot drift from its files.
 *
 * Which memories an index lists: its directory's own files, and in the team
 * dir also those of the category subdirectories (decisions/, bugs/, docs/)
 * and one line per subject (`<subject>/MEMORY.md`), a subdirectory that
 * holds everything about itself. A subject's own index is never on disk: a
 * Read of `<team>/<subject>/MEMORY.md` gets it derived (subjectIndexFor),
 * with each memory's state — expired, contradicted — shown before it is
 * opened, since that index is read on demand rather than cached every turn.
 *
 * CLAUDIN_MEMORY_INDEX_CLIP is a bench seam (plan humming-inventing-dolphin):
 * the cut, in characters, 100 by default — the shorter of the two cuts the
 * 2026-12-06 recall eval ran, which passed every gate at +2% session cost
 * where 150 cost +10% (scripts/bench/results/memory-self-correction-2026-12-06.md).
 */
import { existsSync, readdirSync, readFileSync } from 'fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { getMemoryDir } from 'src/memory/memdir/memoryDirs.js'
import { isExpired, localDay, obsoleteReason, validExpires } from 'src/memory/memdir/memoryExpires.js'
import { ENTRYPOINT_NAME, INDEX_LINK_TARGET_RE, MEMORY_SCOPE_SPECS, type MemoryScope } from 'src/memory/memdir/memoryScopes.js'
import { TEAM_CATEGORIES, teamSubjectOf } from 'src/memory/memdir/memoryTypes.js'
import { logError } from 'src/shared/log.js'
import { parseFrontmatter } from 'src/shared/frontmatterParser.js'

/** The description cut every prompt asks of an index line (INDEX_LINE_RULE in memoryTypes.ts says the same number). */
export const INDEX_DESCRIPTION_CHARS = 100

/** A memory an index lists: its path relative to the index, what it says of itself, and its state. */
export type IndexedMemory = {
  rel: string
  description: string | null
  /** `obsolete: …`, `expired 2026-12-29`, `contradicts x` — shown after the description. */
  marks?: readonly string[]
}

const WHITESPACE_RE = /\s+/g
const LEADING_DOT_SLASH_RE = /^\.\//
// The heading derived lines go under when they are not the whole index
const OTHER_HEADING = 'Memories'
// The heading a team index lists its subjects under, when its preface does not
const SUBJECTS_HEADING = 'Subjects'

/** What a subject's index says of itself, so nobody edits it. */
export const SUBJECT_INDEX_NOTE =
  "Derived from the `description:` of each memory under this directory, whenever it is read — there is no file to edit; change a memory's description instead."

export function indexClip(): number {
  const raw = Number(process.env.CLAUDIN_MEMORY_INDEX_CLIP)
  return Number.isInteger(raw) && raw > 0 ? raw : INDEX_DESCRIPTION_CHARS
}

/** `text` on one line, cut at a word boundary to at most `max` characters, `…` marking a cut. */
export function clipDescription(text: string, max: number): string {
  const flat = text.replace(WHITESPACE_RE, ' ').trim()
  if (flat.length <= max) return flat
  const cut = flat.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`
}

/** The subjects a team index's preface links (`<subject>/MEMORY.md`), whether or not they hold a memory yet. */
export function declaredSubjects(preface: string): string[] {
  return [...prefaceLinks(preface)].flatMap(target => {
    const parts = target.split('/')
    return parts.length === 2 && parts[1] === ENTRYPOINT_NAME && !TEAM_CATEGORIES.some(c => c.dir === parts[0]) ? [parts[0]!] : []
  })
}

/** The link targets of an index's text, as paths relative to it. */
export function prefaceLinks(preface: string): Set<string> {
  const links = new Set<string>()
  for (const match of preface.matchAll(INDEX_LINK_TARGET_RE)) {
    const target = match[1]!.split('#')[0]!.replace(LEADING_DOT_SLASH_RE, '')
    if (target) links.add(target)
  }
  return links
}

function groupOf(rel: string): string {
  if (basename(rel) === ENTRYPOINT_NAME) return SUBJECTS_HEADING
  const category = TEAM_CATEGORIES.find(c => rel.startsWith(`${c.dir}/`))
  return category ? category.section : OTHER_HEADING
}

const GROUP_ORDER = [SUBJECTS_HEADING, ...TEAM_CATEGORIES.map(c => c.section), OTHER_HEADING]

/**
 * The index text: the preface, then a line for every memory it does not
 * link, grouped by category in a stable order. A group gets a heading when
 * there is a preface or more than one group; an index of one flat directory
 * with no preface is just its lines. A curated line carries the marks of the
 * memory it links, as a derived one does (markPreface).
 */
export function renderIndex(preface: string, memories: readonly IndexedMemory[], clip: number = indexClip()): string {
  const linked = prefaceLinks(preface)
  const marked = new Map<string, readonly string[]>()
  const groups = new Map<string, string[]>()
  for (const memory of [...memories].sort((a, b) => a.rel.localeCompare(b.rel))) {
    if (linked.has(memory.rel)) {
      if (memory.marks && memory.marks.length > 0) marked.set(memory.rel, memory.marks)
      continue
    }
    const description = memory.description ? ` — ${clipDescription(memory.description, clip)}` : ''
    const marks = memory.marks && memory.marks.length > 0 ? ` [${memory.marks.join('; ')}]` : ''
    const group = groupOf(memory.rel)
    groups.set(group, [...(groups.get(group) ?? []), `- ${memory.rel}${description}${marks}`])
  }
  const head = markPreface(preface.trim(), marked)
  const titled = head !== '' || groups.size > 1
  const blocks = GROUP_ORDER.filter(group => groups.has(group)).map(group =>
    [...(titled ? [`## ${group}`] : []), ...groups.get(group)!].join('\n'),
  )
  return [head, ...blocks].filter(Boolean).join('\n\n')
}

/**
 * The preface with each line that links a marked memory carrying its marks —
 * prefixed by the memory's path when the line links more than one — so an
 * obsolete or contradicted memory is never followed unwarned.
 */
function markPreface(preface: string, marked: ReadonlyMap<string, readonly string[]>): string {
  if (marked.size === 0) return preface
  return preface
    .split('\n')
    .map(line => {
      const links = prefaceLinks(line)
      const notes = [...links].filter(rel => marked.has(rel)).map(rel => `${links.size > 1 ? `${rel}: ` : ''}${marked.get(rel)!.join('; ')}`)
      return notes.length > 0 ? `${line} [${notes.join('; ')}]` : line
    })
    .join('\n')
}

/** The `.md` files directly in `dir`, without the index. */
function memoryFilesIn(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.md') && entry.name !== ENTRYPOINT_NAME)
      .map(entry => entry.name)
  } catch {
    return []
  }
}

type Header = { description: string | null; marks: string[] }

/** `contradicts:` as the names it lists. */
function namesOf(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
  return list.filter((name): name is string => typeof name === 'string').map(name => name.trim()).filter(Boolean)
}

/**
 * A memory file's `description:` and the state an index shows: a
 * contradiction always, a passed `expires:` only `onDemand` — an index read
 * on demand may change by the day, one cached every turn may not.
 */
function headerFrom(content: string, path: string, onDemand: boolean): Header {
  const { frontmatter } = parseFrontmatter(content, path)
  const description = typeof frontmatter.description === 'string' && frontmatter.description.trim() !== '' ? frontmatter.description : null
  const marks: string[] = []
  const expires = validExpires(frontmatter.expires)
  if (onDemand && expires !== null && isExpired(expires, localDay())) marks.push(`expired ${expires}`)
  const contradicts = namesOf(frontmatter.contradicts)
  if (contradicts.length > 0) marks.push(`contradicts ${contradicts.join(', ')}`)
  const obsolete = obsoleteReason(frontmatter.obsolete)
  if (obsolete !== null) marks.unshift(`obsolete: ${obsolete}`)
  return { description, marks }
}

function headerOf(path: string, onDemand: boolean): Header {
  try {
    return headerFrom(readFileSync(path, 'utf8'), path, onDemand)
  } catch (error) {
    logError(error)
    return { description: null, marks: [] }
  }
}

function withMarks(rel: string, { description, marks }: Header): IndexedMemory {
  return marks.length > 0 ? { rel, description, marks } : { rel, description }
}

function subjectLine(name: string, count: number): IndexedMemory {
  return { rel: `${name}/${ENTRYPOINT_NAME}`, description: `${count} ${count === 1 ? 'memory' : 'memories'}` }
}

function categoryFiles(dir: string): string[] {
  return TEAM_CATEGORIES.flatMap(c => memoryFilesIn(join(dir, c.dir)).map(name => `${c.dir}/${name}`))
}

/** The team dir's subjects that hold a memory, with how many each holds. */
export function teamSubjects(teamRoot: string): Array<{ name: string; count: number }> {
  let entries: string[]
  try {
    entries = readdirSync(teamRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && teamSubjectOf(teamRoot, join(teamRoot, entry.name, ENTRYPOINT_NAME)) !== null)
      .map(entry => entry.name)
  } catch {
    return []
  }
  return entries
    .map(name => ({ name, count: memoryFilesIn(join(teamRoot, name)).length + categoryFiles(join(teamRoot, name)).length }))
    .filter(subject => subject.count > 0)
}

/**
 * The memories the index of `root` lists, read from disk. Only a memory the
 * preface does not link is listed with its description: the preface already
 * says what the others are, and only their marks are added. `onDemand` marks
 * the index as one read when asked for, never cached every turn (headerOf).
 */
export function indexedMemoriesOnDisk(root: string, scope: MemoryScope, preface: string, onDemand = false): IndexedMemory[] {
  const linked = prefaceLinks(preface)
  const team = MEMORY_SCOPE_SPECS[scope].hasSubdirectories
  const rels = [...memoryFilesIn(root), ...(team ? categoryFiles(root) : [])]
  const memories = rels.map((rel): IndexedMemory => {
    const header = headerOf(join(root, rel), onDemand)
    return withMarks(rel, linked.has(rel) ? { ...header, description: null } : header)
  })
  // A subject is listed in the team's own index, never in another subject's
  const subjects = team && !onDemand ? teamSubjects(root) : []
  return [...memories, ...subjects.map(({ name, count }) => subjectLine(name, count))]
}

/**
 * What the index of `root` lists, from files already read (the audit's): the
 * same answer as indexedMemoriesOnDisk for the index as it loads every turn.
 */
export function indexedMemoriesOf(
  root: string,
  scope: MemoryScope,
  preface: string,
  files: ReadonlyArray<{ path: string; content: string }>,
): IndexedMemory[] {
  const linked = prefaceLinks(preface)
  const team = MEMORY_SCOPE_SPECS[scope].hasSubdirectories
  const memories: IndexedMemory[] = []
  const subjects = new Map<string, number>()
  for (const file of files) {
    const rel = relative(root, file.path)
    if (rel.startsWith('..') || isAbsolute(rel) || basename(rel) === ENTRYPOINT_NAME || !rel.endsWith('.md')) continue
    const parts = rel.split(sep)
    const own = parts.length === 1 || (team && parts.length === 2 && TEAM_CATEGORIES.some(c => c.dir === parts[0]))
    if (own) {
      const key = parts.join('/')
      const header = headerFrom(file.content, file.path, false)
      memories.push(withMarks(key, linked.has(key) ? { ...header, description: null } : header))
    } else if (team && teamSubjectOf(root, file.path) !== null) {
      subjects.set(parts[0]!, (subjects.get(parts[0]!) ?? 0) + 1)
    }
  }
  return [...memories, ...[...subjects].sort(([a], [b]) => a.localeCompare(b)).map(([name, count]) => subjectLine(name, count))]
}

/**
 * The derived index of a team subject when `path` is its `MEMORY.md` — the
 * file is never on disk — or null for any other path, which the caller
 * reads as usual. A subject that holds no memory has no index.
 */
export function subjectIndexFor(path: string): string | null {
  const abs = resolve(path)
  const team = getMemoryDir('team')
  if (team === null || basename(abs) !== ENTRYPOINT_NAME || existsSync(abs)) return null
  const subject = teamSubjectOf(team.root, abs)
  if (subject === null || dirname(abs) !== join(team.root, subject)) return null
  const memories = indexedMemoriesOnDisk(dirname(abs), 'team', '', true)
  if (memories.length === 0) return null
  return renderIndex(`# ${subject}\n\n${SUBJECT_INDEX_NOTE}`, memories)
}
