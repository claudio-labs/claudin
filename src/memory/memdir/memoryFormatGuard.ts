import { readFileSync } from 'fs'
import { basename, dirname, extname, relative, resolve, sep } from 'path'
import {
  MEMORY_TYPES,
  type MemoryType,
  isListedPlace,
  parseMemoryType,
  INDEX_DESCRIPTION_CHARS,
  TEAM_CATEGORIES,
  type TeamCategory,
  teamCategoryForPath,
  teamSubjectOf,
  TYPE_SCOPES,
} from 'src/memory/memdir/memoryTypes.js'
import {
  findMemoryDir,
  getMemoryDirs,
  type MemoryDir,
} from 'src/memory/memdir/memoryDirs.js'
import {
  ENTRYPOINT_NAME,
  MEMORY_SCOPE_SPECS,
  type MemoryScope,
} from 'src/memory/memdir/memoryScopes.js'
import { isENOENT } from 'src/shared/errors.js'
import { isTeamMemLikelyGitIgnored } from 'src/memory/memdir/teamMemPaths.js'
import { COMMIT_WITH_BRANCH_NOTE } from 'src/shared/constants/worktreeSafety.js'
import { getSessionRootCwd } from 'src/shared/fs/cwd.js'
import { inAnotherCheckout } from 'src/vcs/git/checkouts.js'
import { findCanonicalGitRoot } from 'src/vcs/git/git.js'
import { FRONTMATTER_REGEX, parseFrontmatter } from 'src/shared/frontmatterParser.js'
import { MAX_ENTRYPOINT_BYTES, MAX_ENTRYPOINT_LINES } from 'src/memory/memdir/entrypointFit.js'
import { declaredSubjects, teamSubjects } from 'src/memory/memdir/derivedIndex.js'
import { readMemoryFilesSync } from 'src/memory/memdir/memoryAudit.js'
import { obsoleteOf, obsoleteReason, parseExpires } from 'src/memory/memdir/memoryExpires.js'
import { droppedFacts } from 'src/memory/memdir/memoryFacts.js'
import {
  describeMemory,
  indexOverCap,
  isMemoryHygieneEnabled,
  parseContradicts,
  readHygieneFacts,
  visibleMemories,
  similarMemories,
  type VisibleMemory,
} from 'src/memory/memdir/memoryHygiene.js'
import type { ToolAdvice } from 'src/tools/Tool.js'

/*
 * Since 2026-09-29 (team memory `claude-code-2.1.284-wire-diff`) the v2
 * memory section keeps what every request needs and the frontmatter template;
 * the rules only a write needs — links, what each team subdirectory requires
 * — (teamMemPrompts.ts `buildMemoryWriteRules`) come back from here:
 *
 *  - checkMemoryFileFormat refuses a memory file whose frontmatter misses what
 *    its place requires, and the refusal carries those rules. It sits beside
 *    checkTeamMemSecrets on the four write paths (FileWriteTool, FileEditTool,
 *    applyPatch, stagedWrite), and every one of them hands it the whole file
 *    as it will be — so one file gets one verdict, whichever tool writes it.
 *    Where a type may live is judged only for a file that is new or changes
 *    its type: a memory saved before a rule existed is updated in place.
 *  - memoryWriteNotes, the write tools' `advise` (through notesToAdvice),
 *    notes a new memory whose `description:` — its index line since
 *    2026-12-06 (derivedIndex.ts) — runs past the cut. And since 2026-10-31
 *    (memoryHygiene.ts) three hygiene notes on what makes memory grow
 *    uncleaned: a new memory that reads like one already saved, a
 *    measurement or a PR's state saved without `expires:`, and an index the
 *    write leaves over its cap. CLAUDIN_MEMORY_HYGIENE=0 leaves only the
 *    description note. No note asks for an index line: none is written. A
 *    team memory written from a worktree gets one on where it is.
 *
 * All of it applies to every family: another family's prompt states the same
 * rules in full, and the guard asks for nothing it does not.
 *
 * The pure halves (`…In`) take the directories as arguments, so they are
 * tested without the path modules; the wrappers resolve them.
 */

/** The memory directories the guard judges by (memoryDirs.ts getMemoryDirs). */
export type MemoryDirs = readonly MemoryDir[]

function rootOf(dirs: MemoryDirs, scope: MemoryScope): string | null {
  return dirs.find(dir => dir.scope === scope)?.root ?? null
}

/** Extra frontmatter a category requires beyond its `type`, as its TEAM_CATEGORIES text states it. */
type CategoryField = { key: string; what: string; values?: readonly string[] }

/**
 * TEAM_CATEGORIES says these in prose (`lean`, `bodyStructure`);
 * memoryFormatGuard.test.ts holds this table to that text, so the two cannot
 * drift apart silently.
 */
export const CATEGORY_FIELDS: Readonly<Record<TeamCategory['dir'], readonly CategoryField[]>> = {
  decisions: [
    { key: 'scope', what: 'the feature or slice it changes' },
    { key: 'impact', what: 'the kind of decision', values: ['structural', 'functional', 'rejected'] },
  ],
  bugs: [],
  docs: [],
}

/** A file the guard applies to: which memory directory it belongs to, and its category when it is a team one. */
type MemoryFile = {
  abs: string
  scope: MemoryScope
  /** The directory whose `MEMORY.md` indexes it. */
  root: string
  category: TeamCategory | undefined
}

/**
 * The memory file at `filePath`, or null for anything else: a non-`.md`
 * file, an index, a path outside the directories. Its directory is the one
 * findMemoryDir picks. Its category is its parent directory's: a write
 * reaches only a place an index lists (unlistedPlaceRefusal comes first), so
 * a category directory there is one of the team dir or of a subject.
 */
function memoryFileOf(filePath: string, dirs: MemoryDirs): MemoryFile | null {
  const abs = resolve(filePath)
  if (extname(abs) !== '.md' || basename(abs) === ENTRYPOINT_NAME) return null
  const dir = findMemoryDir(dirs, abs)
  if (dir === null) return null
  return {
    abs,
    scope: dir.scope,
    root: dir.root,
    category: dir.scope === 'team' ? teamCategoryForPath(abs) : undefined,
  }
}

function isFilled(value: unknown): boolean {
  return value !== undefined && value !== null && String(value).trim() !== ''
}

const TYPE_CHOICES = MEMORY_TYPES.join(' | ')

/** What a memory file already on disk says of itself; null for a file the write creates. */
type Before = { type: MemoryType | undefined; hasPaths: boolean } | null

function beforeOf(abs: string, text: string | null): Before {
  if (text === null) return null
  const { frontmatter } = parseFrontmatter(text, abs)
  return { type: parseMemoryType(frontmatter.type), hasPaths: isFilled(frontmatter.paths) }
}

/**
 * Why `type` may not live where `file` is, or null. Where a type may live is
 * TYPE_SCOPES, quoted in the refusal; a team category takes its own type.
 */
function placementProblem(file: MemoryFile, type: MemoryType, dirs: MemoryDirs): string | null {
  const globalDir = rootOf(dirs, 'global')
  const privateDir = rootOf(dirs, 'private')
  if (TYPE_SCOPES[type].global === 'only' && file.scope !== 'global' && globalDir) {
    return `\`type: ${type}\` is ${TYPE_SCOPES[type].withGlobal} — write it under \`${globalDir}\` instead; if this file was saved here before the global dir existed, move it there with \`mv\` and move its index line (\`/memory sort\` moves them all, if the user runs it)`
  }
  if (TYPE_SCOPES[type].global === 'only' && file.scope === 'team') {
    return `\`type: ${type}\` is ${TYPE_SCOPES[type].withoutGlobal} — write it under \`${privateDir}\` instead`
  }
  if (file.scope === 'global' && TYPE_SCOPES[type].global === 'never') {
    return `\`type: ${type}\` is ${TYPE_SCOPES[type].withGlobal} — write it under \`${privateDir}\` or \`${rootOf(dirs, 'team')}\` instead`
  }
  if (file.category && type !== file.category.type) {
    return `a team ${file.category.noun} memory is \`type: ${file.category.type}\`, not \`${type}\``
  }
  return null
}

/**
 * What the frontmatter of `file` misses, one phrase each; empty when it is
 * complete. Completeness is asked of every write. Placement — the type's
 * directory, and `paths:` where the directory takes none — only of a file
 * that is new or changes its type (`before`), and `paths:` also when the
 * write adds it: a memory saved before a rule existed stays updatable in
 * place, by every tool alike.
 */
function formatProblems(file: MemoryFile, content: string, dirs: MemoryDirs, before: Before): string[] {
  const { frontmatter } = parseFrontmatter(content, file.abs)
  if (Object.keys(frontmatter).length === 0) {
    return [
      FRONTMATTER_REGEX.exec(content)?.[1]?.trim()
        ? 'its frontmatter does not parse — quote a value that holds `: ` or starts with a special character'
        : 'it has no frontmatter — open the file with `---`, `name:`, `description:`, `type:`, `---`',
    ]
  }
  const problems: string[] = []
  for (const key of ['name', 'description']) {
    if (!isFilled(frontmatter[key])) problems.push(`it lacks \`${key}:\``)
  }
  const type = parseMemoryType(frontmatter.type)
  // New, or retyped: where it lives is decided now
  const placed = before === null || before.type !== type
  if (!type) {
    problems.push(
      isFilled(frontmatter.type)
        ? `\`type: ${String(frontmatter.type)}\` is not one of ${TYPE_CHOICES}`
        : `it lacks \`type:\` (${TYPE_CHOICES})`,
    )
  } else if (placed) {
    const misplaced = placementProblem(file, type, dirs)
    if (misplaced) problems.push(misplaced)
  }
  if (
    !MEMORY_SCOPE_SPECS[file.scope].takesPaths &&
    isFilled(frontmatter.paths) &&
    (placed || !before?.hasPaths)
  ) {
    problems.push(`a ${file.scope} memory takes no \`paths:\` — it is not tied to the files of one project`)
  }
  const expires = parseExpires(frontmatter.expires)
  if (expires.kind === 'invalid') {
    problems.push(`\`expires: ${expires.raw}\` is not a date — write the last day it holds as YYYY-MM-DD, or leave the key out`)
  }
  if (parseContradicts(frontmatter.contradicts) === null) {
    problems.push('`contradicts:` names no memory — list the `name` of each memory this one disagrees with, or leave the key out')
  }
  if (frontmatter.obsolete !== undefined && frontmatter.obsolete !== null && obsoleteReason(frontmatter.obsolete) === null) {
    problems.push('`obsolete:` gives no reason — say why the memory no longer holds (`obsolete: the flag was removed in #300`), or leave the key out')
  }
  const verified = parseExpires(frontmatter.verified)
  if (verified.kind === 'invalid') {
    problems.push(`\`verified: ${verified.raw}\` is not a date — write the day the memory was checked as YYYY-MM-DD, or leave the key out`)
  }
  for (const field of file.category ? CATEGORY_FIELDS[file.category.dir] : []) {
    const value = frontmatter[field.key]
    if (!isFilled(value)) {
      problems.push(`it lacks \`${field.key}:\` (${field.values ? field.values.join(' | ') : field.what})`)
    } else if (field.values && !field.values.includes(String(value).trim())) {
      problems.push(`\`${field.key}: ${String(value)}\` is not one of ${field.values.join(' | ')}`)
    }
  }
  return problems
}

/**
 * The write-time rules, as teamMemPrompts.ts renders them. Required on the
 * refusal path only: teamMemPrompts.ts pulls in memdir.ts (and memdir.ts
 * imports it back), and the write tools import this module — the lazy
 * require keeps that graph out of theirs.
 */
function memoryWriteRules(dirs: MemoryDirs): string {
  // Typed via annotation rather than `as`, so knip sees the named require
  // (teamMemSecretGuard.ts has the same shape).
  /* eslint-disable @typescript-eslint/no-require-imports */
  const {
    buildMemoryWriteRules,
  }: typeof import('src/memory/memdir/teamMemPrompts.js') = require('src/memory/memdir/teamMemPrompts.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  return buildMemoryWriteRules(rootOf(dirs, 'team') ?? '', rootOf(dirs, 'global'))
}

/**
 * The refusal for writing `content` to `filePath`, or null when the file is
 * not a memory file or its frontmatter is complete. The refusal names what is
 * missing and hands back the write-time rules the system prompt leaves out.
 * `existing` returns what the file holds now, or null when the write creates
 * it — asked only of a memory file; the default judges every write as new.
 */
export function checkMemoryFileFormatIn(
  dirs: MemoryDirs,
  filePath: string,
  content: string,
  existing: (abs: string) => string | null = () => null,
): string | null {
  const subjectIndex = derivedSubjectIndexRefusal(dirs, filePath)
  if (subjectIndex) return subjectIndex
  const unlisted = unlistedPlaceRefusal(dirs, filePath)
  if (unlisted) return unlisted
  const file = memoryFileOf(filePath, dirs)
  if (!file) return null
  const problems = formatProblems(file, content, dirs, beforeOf(file.abs, existing(file.abs)))
  if (problems.length === 0) return null
  const what = file.category ? `a team ${file.category.noun} memory` : `a ${file.scope} memory`
  const refusal = `Memory file not written: ${file.abs} is ${what}, and ${problems.join('; ')}. Fix the frontmatter and write it again.`
  return `${refusal}\n\nThe rules for memory files:\n\n${memoryWriteRules(dirs)}`
}

/** The refusal of a `MEMORY.md` written into a team subject, whose index is derived; null for any other file. */
function derivedSubjectIndexRefusal(dirs: MemoryDirs, filePath: string): string | null {
  const abs = resolve(filePath)
  if (basename(abs) !== ENTRYPOINT_NAME) return null
  const team = dirs.find(dir => dir.scope === 'team')
  if (!team || teamSubjectOf(team.root, abs) === null) return null
  return `${ENTRYPOINT_NAME} not written: ${abs} is the index of a team subject, which is derived from the \`description:\` of each memory under ${dirname(abs)} whenever it is read. Edit those descriptions instead; the team's own ${ENTRYPOINT_NAME} is the one index with a curated part.`
}

/** The refusal of a memory written where no index lists it (isListedPlace); null anywhere else. */
function unlistedPlaceRefusal(dirs: MemoryDirs, filePath: string): string | null {
  const abs = resolve(filePath)
  if (extname(abs) !== '.md' || basename(abs) === ENTRYPOINT_NAME) return null
  const dir = findMemoryDir(dirs, abs)
  if (dir === null) return null
  const team = MEMORY_SCOPE_SPECS[dir.scope].hasSubdirectories
  if (isListedPlace(team, relative(dir.root, abs).split(sep))) return null
  const where = team
    ? `directly in ${dir.root}, in one of its categories (${TEAM_CATEGORIES.map(c => `\`${c.dir}/\``).join(', ')}), in a subject (\`<subject>/\`) or in a subject's category`
    : `directly in ${dir.root}`
  return `Memory file not written: ${abs} sits where no index lists it, so no session would ever see it. A ${dir.scope} memory goes ${where}.`
}

/**
 * Checks a write of `content` — the whole file as it will be — to a memory
 * file. Returns the refusal, or null when the write may go ahead; null for
 * any other file, so callers can call it unconditionally. Call it before the
 * write lands: the file on disk is what says whether it is new or retyped.
 */
export function checkMemoryFileFormat(filePath: string, content: string): string | null {
  return checkMemoryFileFormatIn(getMemoryDirs(), filePath, content, readIfExists)
}

/** A file's text, or null when it does not exist. */
function readIfExists(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch (e) {
    if (isENOENT(e)) return null
    throw e
  }
}

/** What a write is about to leave, for its notes. */
export type MemoryWrite = {
  /** The whole file as the write leaves it, when the call says it; null otherwise. */
  content: string | null
  /** The file does not exist yet. */
  isNew: boolean
}

/**
 * A measurement or a PR's state: what is true for a while, not for good. A
 * date alone is not one — 59 of this repo's 62 team decisions open their
 * description with the day they were taken — and neither is a bare "status"
 * ("the PR status pill"). Measured on the repo's 276 memories (2026-10-31):
 * 46 of the 162 team-root files match, the censuses and benches.
 */
const SNAPSHOT_RE = /\bcensus\b|\bcenso\b|\bbench(?:mark)?s?\b|\bsnapshot\b|\b(?:pr|mr|issue)[- ]?#?\d+\b/i

const MAX_SIMILAR = 3

const MAX_DROPPED = 8

/**
 * A merge that drops a fact: for each memory a Patch deletes, with what it
 * holds, the facts (memoryFacts.ts) that the text of every memory the Patch
 * writes does not keep. Only for a merge — a Patch that writes a memory beside
 * the delete — and never for a memory marked `obsolete:`, deleted for no
 * longer holding. Off under CLAUDIN_MEMORY_HYGIENE=0, with the other
 * write-time hygiene notes. Pure: the Patch tool reads the files.
 */
export function droppedFactNotes(deleted: ReadonlyArray<{ path: string; content: string }>, survivors: readonly string[]): string[] {
  if (survivors.length === 0 || !isMemoryHygieneEnabled()) return []
  const kept = survivors.join('\n')
  return deleted.flatMap(({ path, content }) => {
    if (obsoleteOf(content) !== null) return []
    const dropped = droppedFacts(content, kept)
    if (dropped.length === 0) return []
    const more = dropped.length > MAX_DROPPED ? ` and ${dropped.length - MAX_DROPPED} more` : ''
    return [
      `\`${basename(path)}\` is deleted, and no memory this Patch writes keeps ${dropped.slice(0, MAX_DROPPED).join(', ')}${more}, which it held. If any still holds, add it to the survivor.`,
    ]
  })
}

/**
 * The hygiene notes for a write of `write.content` to `filePath`
 * (memoryHygiene.ts): pure over its inputs. `memories` lists what the
 * directories hold now, asked only for a new memory file.
 */
export function memoryHygieneNotesIn(
  dirs: MemoryDirs,
  filePath: string,
  write: MemoryWrite,
  memories: () => readonly VisibleMemory[],
): string[] {
  if (write.content === null) return []
  const abs = resolve(filePath)
  const index = dirs.find(dir => dir.index === abs)
  if (index) {
    const over = indexOverCap(write.content)
    if (!over) return []
    const lost = over.shortened > 0 ? `${over.shortened} entries would load without their hook, the last ones first` : 'its tail would not load'
    return [
      `\`${abs}\` will be ${over.lines} lines and ${over.bytes} bytes, over its cap (${MAX_ENTRYPOINT_LINES} lines, ${MAX_ENTRYPOINT_BYTES.toLocaleString('en-US')} bytes): ${lost}. Drop the lines that only restate a memory's description — the index lists every memory from it — and move detail into the topic files; a memory is never deleted to make room.`,
    ]
  }
  const file = memoryFileOf(filePath, dirs)
  if (!file || !write.isNew) return []
  const notes: string[] = []
  const facts = readHygieneFacts(abs, write.content)
  const others = memories().filter(m => resolve(m.path) !== abs)
  const similar = similarMemories(facts.tokens, others).slice(0, MAX_SIMILAR)
  if (similar.length > 0) {
    const list = similar.map(({ memory }) => `\`${describeMemory(memory, dirs)}\``).join(', ')
    notes.push(
      `\`${relative(file.root, abs)}\` reads like ${similar.length === 1 ? 'a memory already saved' : 'memories already saved'}: ${list}. If it is the same fact, update that one and delete this one, so the fact lives in one file; if it is another fact, link the two with \`[[name]]\`.`,
    )
  }
  const { frontmatter } = parseFrontmatter(write.content, abs)
  const said = [basename(abs, '.md'), frontmatter.name, frontmatter.description].filter(v => typeof v === 'string').join(' ')
  // A decision, a bug or a doc is filed to last: a bench it cites is its evidence, not its end
  if (!file.category && !isFilled(frontmatter.expires) && SNAPSHOT_RE.test(said)) {
    notes.push(
      `\`${relative(file.root, abs)}\` reads like a dated measurement or status. Give it \`expires: YYYY-MM-DD\`, the last day it holds (about 60 days out when it says nothing else), so it is re-verified and folded into what it supports instead of staying in the index for good.`,
    )
  }
  return notes
}

/**
 * The note for a new memory whose `description:` runs past the cut the
 * indexes list it at (derivedIndex.ts), or null. Pure over its inputs.
 */
export function descriptionNoteIn(dirs: MemoryDirs, filePath: string, write: MemoryWrite): string | null {
  if (write.content === null || !write.isNew) return null
  const file = memoryFileOf(filePath, dirs)
  if (!file) return null
  const { description } = parseFrontmatter(write.content, file.abs).frontmatter
  if (typeof description !== 'string' || description.length <= INDEX_DESCRIPTION_CHARS) return null
  return `\`${relative(file.root, file.abs)}\`'s \`description:\` is its line in the memory index, cut at ${INDEX_DESCRIPTION_CHARS} characters — this one is ${description.length}. Put the gist first, under ~${INDEX_DESCRIPTION_CHARS}; the detail belongs in the body.`
}

/**
 * The note for a new team memory filed at the team root, or in a root
 * category, while the team files its knowledge by subject, or null. Pure
 * over its inputs; `subjects` are the team's subjects (derivedIndex.ts).
 */
export function subjectNoteIn(dirs: MemoryDirs, filePath: string, write: MemoryWrite, subjects: readonly string[]): string | null {
  if (!write.isNew || subjects.length === 0) return null
  const file = memoryFileOf(filePath, dirs)
  if (!file || file.scope !== 'team' || teamSubjectOf(file.root, file.abs) !== null) return null
  const list = subjects.map(subject => `\`${subject}/\``).join(', ')
  return `\`${relative(file.root, file.abs)}\` is filed at the team root, and the team files its knowledge by subject: ${list}. A memory about one of them goes under it — a decision in \`<subject>/decisions/\`, a bug in \`<subject>/bugs/\` — and only a convention, or what spans subjects, stays at the root.`
}

/** The team's subjects: the dirs that hold a memory, and those its index declares. */
function subjectsOf(dirs: MemoryDirs): string[] {
  const team = dirs.find(dir => dir.scope === 'team')
  if (!team) return []
  const declared = declaredSubjects(readIfExists(team.index) ?? '')
  return [...new Set([...declared, ...teamSubjects(team.root).map(subject => subject.name)])].sort()
}

/**
 * Where a team memory written from a worktree is, or null. It is in the main
 * checkout, and the worktree's `git status` does not list it. The system
 * prompt says so only when it was rendered in the worktree (teamMemPrompts.ts):
 * one from before the session went there says `git status` does.
 */
function worktreeNote(dirs: MemoryDirs, filePath: string): string | null {
  const abs = resolve(filePath)
  const team = findMemoryDir(dirs, abs)
  const main = findCanonicalGitRoot(abs)
  if (team?.scope !== 'team' || main === null || !inAnotherCheckout(abs, getSessionRootCwd())) return null
  // Then no `git status` lists it, and no branch takes it.
  if (isTeamMemLikelyGitIgnored(main)) return null
  return `\`${relative(team.root, abs)}\` is in the main checkout, \`${main}\`: its \`git status\` lists the change, this worktree's does not. ${COMMIT_WITH_BRANCH_NOTE}`
}

/** Every note for a write to `filePath`: the description and subject notes, the hygiene notes, then where it is. */
export function memoryWriteNotes(filePath: string, write: MemoryWrite): string[] {
  const dirs = getMemoryDirs()
  const description = descriptionNoteIn(dirs, filePath, write)
  const subject = write.isNew ? subjectNoteIn(dirs, filePath, write, subjectsOf(dirs)) : null
  const hygiene = isMemoryHygieneEnabled()
    ? memoryHygieneNotesIn(dirs, filePath, write, () => visibleMemories(readMemoryFilesSync(dirs)))
    : []
  const place = worktreeNote(dirs, filePath)
  return [...(description ? [description] : []), ...(subject ? [subject] : []), ...hygiene, ...(place ? [place] : [])]
}

/** The notes as a tool's `advise`, or null when there is none. */
export function notesToAdvice(notes: readonly string[]): ToolAdvice | null {
  return notes.length > 0 ? { message: notes.join('\n\n') } : null
}

/** Whether `filePath` is a file the write notes speak of — a memory file or an index. Cheap. */
export function isMemoryWriteTarget(filePath: string): boolean {
  const dirs = getMemoryDirs()
  const abs = resolve(filePath)
  return dirs.some(dir => dir.index === abs) || memoryFileOf(abs, dirs) !== null
}
