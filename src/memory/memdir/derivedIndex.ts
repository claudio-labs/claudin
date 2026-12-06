/**
 * Every memory index lists its memories from their `description:` — the
 * frontmatter is the one place a memory says what it is, so nobody writes an
 * index line. `MEMORY.md` on disk is an optional, curated preface: a memory
 * it links keeps that curated line, and every other memory gets a derived
 * one, `- <path> — <description>`, cut at the clip. A memory with no index
 * line is therefore still listed, and an index cannot drift from its files.
 *
 * Which memories an index lists: its directory's own files, and in the team
 * dir also those of the category subdirectories (decisions/, bugs/, docs/).
 *
 * CLAUDIN_MEMORY_INDEX_CLIP is a bench seam (plan humming-inventing-dolphin):
 * the cut, in characters, 150 by default.
 */
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { ENTRYPOINT_NAME, INDEX_LINK_TARGET_RE, MEMORY_SCOPE_SPECS, type MemoryScope } from 'src/memory/memdir/memoryScopes.js'
import { TEAM_CATEGORIES } from 'src/memory/memdir/memoryTypes.js'
import { logError } from 'src/shared/log.js'
import { parseFrontmatter } from 'src/shared/frontmatterParser.js'

/** The description cut every prompt asks of an index line. */
export const INDEX_DESCRIPTION_CHARS = 150

/** A memory an index lists: its path relative to the index, and what it says of itself. */
export type IndexedMemory = {
  rel: string
  description: string | null
}

const WHITESPACE_RE = /\s+/g
const LEADING_DOT_SLASH_RE = /^\.\//
// The heading derived lines go under when they are not the whole index
const OTHER_HEADING = 'Memories'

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
  const category = TEAM_CATEGORIES.find(c => rel.startsWith(`${c.dir}/`))
  return category ? category.section : OTHER_HEADING
}

const GROUP_ORDER = [...TEAM_CATEGORIES.map(c => c.section), OTHER_HEADING]

/**
 * The index text: the preface, then a line for every memory it does not
 * link, grouped by category in a stable order. A group gets a heading when
 * there is a preface or more than one group; an index of one flat directory
 * with no preface is just its lines.
 */
export function renderIndex(preface: string, memories: readonly IndexedMemory[], clip: number = indexClip()): string {
  const linked = prefaceLinks(preface)
  const groups = new Map<string, string[]>()
  for (const memory of [...memories].sort((a, b) => a.rel.localeCompare(b.rel))) {
    if (linked.has(memory.rel)) continue
    const description = memory.description ? ` — ${clipDescription(memory.description, clip)}` : ''
    const group = groupOf(memory.rel)
    groups.set(group, [...(groups.get(group) ?? []), `- ${memory.rel}${description}`])
  }
  const head = preface.trim()
  const titled = head !== '' || groups.size > 1
  const blocks = GROUP_ORDER.filter(group => groups.has(group)).map(group =>
    [...(titled ? [`## ${group}`] : []), ...groups.get(group)!].join('\n'),
  )
  return [head, ...blocks].filter(Boolean).join('\n\n')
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

/** A memory file's `description:`, or null when it has none or cannot be read. */
function descriptionOf(path: string): string | null {
  try {
    const { frontmatter } = parseFrontmatter(readFileSync(path, 'utf8'), path)
    return typeof frontmatter.description === 'string' && frontmatter.description.trim() !== '' ? frontmatter.description : null
  } catch (error) {
    logError(error)
    return null
  }
}

/**
 * The memories the index of `root` lists, read from disk. Only a memory the
 * preface does not link is read for its description: the preface already
 * says what the others are.
 */
export function indexedMemoriesOnDisk(root: string, scope: MemoryScope, preface: string): IndexedMemory[] {
  const linked = prefaceLinks(preface)
  const rels = [
    ...memoryFilesIn(root),
    ...(MEMORY_SCOPE_SPECS[scope].hasSubdirectories
      ? TEAM_CATEGORIES.flatMap(c => memoryFilesIn(join(root, c.dir)).map(name => `${c.dir}/${name}`))
      : []),
  ]
  return rels.map(rel => ({ rel, description: linked.has(rel) ? null : descriptionOf(join(root, rel)) }))
}
