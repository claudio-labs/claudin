/**
 * The "Did you mean …?" a tool appends when a path it was given does not exist.
 *
 * A missing path was the most common tool error of 2026-10..11 — Grep 37 and
 * Read 7 times, nearly all in sub-agents guessing where a file lives — and the
 * two hints there were fired on none of them: the guesses named an old layout
 * (`src/utils/frontmatterParser.ts`), a sibling directory
 * (`src/platform/shell/Shell.ts`) or a name cut short (`FileReadTool/batch.ts`).
 * The first of these that answers is the hint:
 *
 *  1. the same path under the cwd, when the cwd's own folder was dropped
 *     (`suggestPathUnderCwd`);
 *  1b. the same tail under the sibling config root — `~/.claudin/<tail>` for
 *     `<project root>/.claudin/<tail>` and back (`sameTailUnderSiblingRoot`).
 *     In a worktree the project memory lives under the canonical git root,
 *     so that root's `.claudin` is a sibling too;
 *  2. the same name with another extension in the same directory
 *     (`findSimilarFile`, a bare file name);
 *  2b. the path with one doubled segment collapsed (`.claudin/.claudin/` →
 *     `.claudin/`, `collapsedDoubledSegment`). It comes after 2 because the
 *     collapse also finds directories: `src/cli/cli` is `src/cli/cli.ts`
 *     read without its extension far more often than the directory `src/cli`;
 *  3. the entries of the same directory whose name starts with the missing
 *     stem (`batch.ts` → `batchRead.ts`), tests left out unless a test was
 *     asked for;
 *  3b. for a path under a memory dir, the same name anywhere under the
 *     memory dirs (`sameNameInMemory`): `memory/private/X.md` for a file kept
 *     at `memory/X.md`, `memory/team/X.md` for `memory/team/<subject>/X.md` —
 *     10 misses since 2026-11-01 that 1b, keeping the tail, could not reach
 *     (2026-12-09 census, F1). It comes after every guess that looks where
 *     the path points. `MEMORY.md` is never guessed: every memory dir has its
 *     own index;
 *  4. the files or directories with the same name anywhere under the cwd,
 *     from `rg --files` (gitignore-aware, untracked included).
 *
 * 3, 3b and 4 name at most three paths, and more than three is no guess at all.
 * Only a path under the cwd gets 3 and 4, and a listing that fails or runs past
 * its budget gives no hint: a hint is worth one call, never a stall. 3b
 * answers a memory path wherever it sits, and its walk is bounded by depth
 * and entry count rather than time.
 * 1b, 2b and 3b ask the filesystem directly, because the project's
 * `.gitignore` hides `/.claudin/memory/*` from the listing — the six misses
 * since 2026-11-27 were all memory files (2026-12-01 census, E3).
 *
 * A path the session's Read deny rules hide is never named: the listing
 * comes from the filesystem, not from what the session may read.
 *
 * One guess is not a hint but the answer: a missing JS/TS path with exactly
 * one same-name JS/TS file beside it (`followableSourceSibling`). Read and
 * Grep use that file in its place, from their resolveInput, so validation,
 * the hooks and the permission check all see it, and the result says so
 * (census 12-18 W3: three Reads/Greps of X.tsx, each answered "Did you mean
 * X.ts?" and sent again). Edit never follows — editing a file the model did
 * not name is worse than an error.
 */
import type { Dirent } from 'fs'
import { readdir, realpath } from 'fs/promises'
import { basename, dirname, extname, join, sep } from 'path'
import { matchingRuleForInput } from 'src/permissions/filePermissions.js'
import { getProjectRoot } from 'src/platform/bootstrap/state.js'
import { getClaudinConfigHomeDir } from 'src/shared/envUtils.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { findSimilarFile, pathExists, suggestPathUnderCwd } from 'src/shared/fs/file.js'
import { expandPath } from 'src/shared/fs/path.js'
import { ripGrep } from 'src/shared/fs/ripgrep.js'
import type { ResolvedInput, ToolPermissionContext } from 'src/tools/Tool.js'
import { findCanonicalGitRoot } from 'src/vcs/git/git.js'

const MAX_GUESSES = 3
const LISTING_TIMEOUT_MS = 3_000
const TEST_FILE_RE = /\.(test|spec)\.[^.]+$/
const MEMORY_INDEX_NAME = 'MEMORY.md'
const MEMORY_WALK_MAX_DEPTH = 4
const MEMORY_WALK_MAX_ENTRIES = 5_000
/** The extensions one JS/TS module is written under; a missing one is followed only to another. */
const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])

/** Every file or directory under `root`, absolute; [] when it cannot be listed in time. */
export type ListFiles = (root: string) => Promise<string[]>

async function listProjectFiles(root: string): Promise<string[]> {
  try {
    return await ripGrep(['--files', '--hidden', '--glob', '!.git/'], root, AbortSignal.timeout(LISTING_TIMEOUT_MS))
  } catch {
    return []
  }
}

async function siblingsStartingWith(fullPath: string): Promise<string[]> {
  const name = basename(fullPath)
  const stem = basename(name, extname(name))
  if (!stem) return []
  let entries: string[]
  try {
    entries = await readdir(dirname(fullPath))
  } catch {
    return []
  }
  const keepTests = TEST_FILE_RE.test(name)
  return entries
    .filter(entry => entry !== name && entry.startsWith(stem) && (keepTests || !TEST_FILE_RE.test(entry)))
    .sort()
    .map(entry => join(dirname(fullPath), entry))
}

async function sameNameUnder(cwd: string, fullPath: string, listFiles: ListFiles): Promise<string[]> {
  const name = basename(fullPath)
  const found = new Set<string>()
  for (const file of await listFiles(cwd)) {
    if (basename(file) === name) found.add(file)
    for (let dir = dirname(file); dir.startsWith(cwd + sep); dir = dirname(dir)) {
      if (basename(dir) === name) found.add(dir)
    }
  }
  return [...found].sort((a, b) => a.length - b.length || a.localeCompare(b))
}

function nameGuesses(paths: readonly string[]): string | undefined {
  if (paths.length === 0 || paths.length > MAX_GUESSES) return undefined
  if (paths.length === 1) return paths[0]
  return `${paths.slice(0, -1).join(', ')} or ${paths[paths.length - 1]}`
}

/** ` Did you mean <path>?` for a missing absolute path, or '' when nothing fits. */
export async function missingPathHint(
  fullPath: string,
  permissions: ToolPermissionContext,
  listFiles: ListFiles = listProjectFiles,
): Promise<string> {
  const readable = (path: string) => matchingRuleForInput(path, permissions, 'read', 'deny') === null
  const underCwd = await suggestPathUnderCwd(fullPath)
  const similar = findSimilarFile(fullPath)
  const guess =
    (underCwd && readable(underCwd) ? underCwd : undefined) ??
    (await firstExisting(sameTailUnderSiblingRoot(fullPath), readable)) ??
    (similar && readable(join(dirname(fullPath), similar)) ? similar : undefined) ??
    (await firstExisting(collapsedDoubledSegment(fullPath), readable)) ??
    (await likelyPaths(fullPath, listFiles, readable))
  return guess ? ` Did you mean ${guess}?` : ''
}

/**
 * The one file a missing JS/TS path stands for: its directory holds exactly
 * one other entry of the same name with a JS/TS extension (`x.tsx` → `x.ts`),
 * and no Read deny rule hides it. Two candidates are no answer, and neither is
 * a same-name file in another directory or an extension outside JS/TS —
 * those keep the hint. undefined when the path exists or nothing fits.
 */
export async function followableSourceSibling(
  fullPath: string,
  permissions: ToolPermissionContext,
): Promise<string | undefined> {
  const ext = extname(fullPath)
  // One stat for a path that exists, the common case; the listing only for one that does not.
  if (!SOURCE_EXTENSIONS.has(ext) || (await pathExists(fullPath))) return undefined
  const stem = basename(fullPath, ext)
  let entries: Dirent[]
  try {
    entries = await readdir(dirname(fullPath), { withFileTypes: true })
  } catch {
    return undefined
  }
  const siblings = entries.filter(entry => {
    const siblingExt = extname(entry.name)
    return !entry.isDirectory() && SOURCE_EXTENSIONS.has(siblingExt) && basename(entry.name, siblingExt) === stem
  })
  if (siblings.length !== 1) return undefined
  const sibling = join(dirname(fullPath), siblings[0]!.name)
  return matchingRuleForInput(sibling, permissions, 'read', 'deny') === null ? sibling : undefined
}

/**
 * `input` with the path under `key` swapped for its followable sibling
 * (followableSourceSibling) and a note naming the swap; `input` as it was
 * when there is none. `verb` is what the tool did with the file ("read").
 */
export async function withSourceSibling<T extends object>(
  input: T,
  key: keyof T & string,
  verb: string,
  permissions: ToolPermissionContext,
): Promise<ResolvedInput<T>> {
  const path = input[key]
  if (typeof path !== 'string' || path === '') return { ok: true, input }
  const sibling = await followableSourceSibling(expandPath(path), permissions)
  if (sibling === undefined) return { ok: true, input }
  return {
    ok: true,
    input: { ...input, [key]: sibling },
    note: `(${basename(path)} does not exist — ${verb} ${basename(sibling)}, the only JS/TS file of that name beside it.)`,
  }
}

async function firstExisting(
  candidates: readonly string[],
  readable: (path: string) => boolean,
): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (readable(candidate) && (await pathExists(candidate))) return candidate
  }
  return undefined
}

/**
 * The project's `.claudin/` and the config home hold the same layout
 * (`memory/`, `rules/`, `skills/`), so a path guessed under one is often a
 * file under the other. The project's is the one under the project root, not
 * the cwd: a Bash `cd sub` moves the cwd, and the project's `.claudin` stays.
 */
function sameTailUnderSiblingRoot(fullPath: string): string[] {
  const roots = claudinRoots()
  const candidates: string[] = []
  for (const from of roots) {
    for (const to of roots) {
      if (from !== to && fullPath.startsWith(from + sep)) {
        candidates.push(join(to, fullPath.slice(from.length + 1)))
      }
    }
  }
  return candidates
}

function claudinRoots(): string[] {
  // In a worktree the project memory is the canonical checkout's
  // (getPrivateMemPath), and the worktree's own `.claudin` holds the tracked rest.
  // Outside one, both are the same root, and so is the config home when claudin
  // runs from the home dir: searching a root twice named every file twice.
  const project = getProjectRoot()
  const canonical = findCanonicalGitRoot(project) ?? project
  return [...new Set([join(project, '.claudin'), join(canonical, '.claudin'), getClaudinConfigHomeDir()])]
}

/**
 * The memory dirs under the `.claudin` roots hold the same kinds of file in
 * different subdirectories (`team/<subject>/`, a user's own `private/`), so a
 * name guessed under one subdirectory is often a file under another, or under
 * another root.
 */
async function sameNameInMemory(
  fullPath: string,
  readable: (path: string) => boolean,
): Promise<string | undefined> {
  if (basename(fullPath) === MEMORY_INDEX_NAME) return undefined
  const memoryRoots = claudinRoots().map(root => join(root, 'memory'))
  if (!memoryRoots.some(root => fullPath.startsWith(root + sep))) return undefined
  const found: string[] = []
  for (const root of memoryRoots) {
    found.push(...(await sameNameUnder(root, fullPath, listMemoryFiles)))
  }
  return nameGuesses(found.filter(readable))
}

/**
 * The files and directories under a memory dir, at most
 * MEMORY_WALK_MAX_DEPTH levels down and MEMORY_WALK_MAX_ENTRIES in all, read one
 * level at a time so both caps bound the walk itself, each directory once by
 * its real path.
 * `readdir({ recursive: true })` followed a symlink loop forever and threw
 * ELOOP on a single one (2026-12-09 review). [] when the root cannot be read.
 */
async function listMemoryFiles(root: string): Promise<string[]> {
  const entries: string[] = []
  const seen = new Set<string>()
  let level = [root]
  for (let depth = 0; depth < MEMORY_WALK_MAX_DEPTH && level.length > 0; depth++) {
    const next: string[] = []
    for (const dir of level) {
      let children: Dirent[]
      try {
        const real = await realpath(dir)
        if (seen.has(real)) continue
        seen.add(real)
        children = await readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const child of children) {
        if (entries.length >= MEMORY_WALK_MAX_ENTRIES) return entries
        const path = join(dir, child.name)
        entries.push(path)
        if (child.isDirectory() || child.isSymbolicLink()) next.push(path)
      }
    }
    level = next
  }
  return entries
}

/** A path built by joining a root that already ends in a segment repeats it. */
function collapsedDoubledSegment(fullPath: string): string[] {
  const candidates: string[] = []
  const segments = fullPath.split(sep)
  for (let i = 1; i < segments.length - 1; i++) {
    if (segments[i] !== '' && segments[i] === segments[i + 1]) {
      candidates.push([...segments.slice(0, i), ...segments.slice(i + 1)].join(sep))
    }
  }
  return candidates
}

/** Steps 3, 3b and 4: siblings that start with the name, the memory dirs, the listing. */
async function likelyPaths(
  fullPath: string,
  listFiles: ListFiles,
  readable: (path: string) => boolean,
): Promise<string | undefined> {
  const cwd = getCwd()
  const underCwd = fullPath.startsWith(cwd + sep)
  if (underCwd) {
    const siblings = (await siblingsStartingWith(fullPath)).filter(readable)
    if (siblings.length > 0) return nameGuesses(siblings)
  }
  // A path outside every memory dir comes back undefined at once, so 3 and 4
  // answer the rest exactly as before 3b existed.
  const inMemory = await sameNameInMemory(fullPath, readable)
  if (inMemory !== undefined || !underCwd) return inMemory
  return nameGuesses((await sameNameUnder(cwd, fullPath, listFiles)).filter(readable))
}
