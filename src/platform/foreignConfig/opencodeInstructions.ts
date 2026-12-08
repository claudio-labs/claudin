/**
 * opencode's `instructions`: extra instruction files listed in
 * `opencode.json(c)`.
 *
 * opencode searches a relative entry or glob in every directory from the
 * working directory up to the project root, and also takes `~/` paths,
 * absolute paths and URLs. Only what resolves inside the project is read here.
 * The rest is reported rather than read, so a repository can neither point
 * Claudin at a file outside it nor make it fetch a URL at startup.
 */
import { existsSync, realpathSync, statSync } from 'fs'
import { dirname, isAbsolute, join, relative, sep } from 'path'

import { readJsoncFile } from 'src/platform/import/translate/readConfig.js'
import { isProjectDir } from 'src/platform/foreignConfig/inPlace.js'
import { logForDebugging } from 'src/shared/debug.js'
import { ripGrepWithStatus } from 'src/shared/fs/ripgrep.js'

const CONFIG_NAMES = ['opencode.jsonc', 'opencode.json'] as const

/** A glob may name a whole tree; past this many files an entry is cut short. */
export const MAX_FILES_PER_ENTRY = 50

type SkippedInstruction = {
  entry: string
  /** The config file that listed it. */
  config: string
  reason: 'a URL' | 'outside the project'
}

export type OpencodeInstructions = {
  files: string[]
  skipped: SkippedInstruction[]
}

const GLOB_CHARS_RE = /[*?[{]/
const URL_RE = /^https?:\/\//i

/** The directories opencode searches: `cwd` up to `projectRoot`, nearest first. */
function searchDirs(cwd: string, projectRoot: string): string[] {
  const dirs = [cwd]
  if (!isInside(cwd, projectRoot)) return dirs
  let current = cwd
  while (current !== projectRoot) {
    const parent = dirname(current)
    if (parent === current) break
    dirs.push(parent)
    current = parent
  }
  return dirs
}

function isInside(path: string, root: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function realpathInside(path: string, root: string): boolean {
  try {
    return isInside(realpathSync(path), realpathSync(root))
  } catch {
    return false
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function readEntries(dir: string): { config: string; entries: string[] } | null {
  for (const name of CONFIG_NAMES) {
    const config = join(dir, name)
    if (!existsSync(config)) continue
    const read = readJsoncFile(config)
    if (!read.ok) return null
    const list = read.value.instructions
    const entries = Array.isArray(list)
      ? list.filter((e): e is string => typeof e === 'string' && e.length > 0)
      : []
    return { config, entries }
  }
  return null
}

/**
 * ripgrep matches a glob against the path it prints, so it runs from `dir`
 * over `.` for a relative pattern to match `dir`-relative paths. A pattern
 * without a slash matches at any depth in ripgrep's gitignore syntax, while
 * opencode means it relative to `dir`, so it is anchored there; `**` keeps
 * its own meaning.
 */
async function expandGlob(pattern: string, dir: string): Promise<string[]> {
  const anchored =
    pattern.startsWith('/') || pattern.startsWith('**') ? pattern : `/${pattern}`
  try {
    const { lines } = await ripGrepWithStatus(
      ['--files', '--hidden', '--glob', anchored],
      '.',
      AbortSignal.timeout(3000),
      { cwd: dir },
    )
    return lines
      .map(file => join(dir, file))
      .sort()
      .slice(0, MAX_FILES_PER_ENTRY)
  } catch (e: unknown) {
    logForDebugging(`[foreign-config] opencode instructions glob ${pattern}: ${e}`)
    return []
  }
}

export async function collectOpencodeInstructions(
  cwd: string,
  projectRoot: string,
): Promise<OpencodeInstructions> {
  if (!isProjectDir(cwd)) return { files: [], skipped: [] }
  const dirs = searchDirs(cwd, projectRoot)
  const listed: { entry: string; config: string }[] = []
  for (const dir of dirs) {
    const read = readEntries(dir)
    if (!read) continue
    for (const entry of read.entries) {
      if (!listed.some(l => l.entry === entry)) {
        listed.push({ entry, config: read.config })
      }
    }
  }

  const files: string[] = []
  const skipped: SkippedInstruction[] = []
  const add = (path: string): void => {
    if (isFile(path) && realpathInside(path, projectRoot) && !files.includes(path)) {
      files.push(path)
    }
  }

  for (const { entry, config } of listed) {
    if (URL_RE.test(entry)) {
      skipped.push({ entry, config, reason: 'a URL' })
      continue
    }
    if (entry.startsWith('~')) {
      skipped.push({ entry, config, reason: 'outside the project' })
      continue
    }
    if (isAbsolute(entry)) {
      if (!isInside(entry, projectRoot)) {
        skipped.push({ entry, config, reason: 'outside the project' })
        continue
      }
      if (GLOB_CHARS_RE.test(entry)) {
        const rel = relative(projectRoot, entry).split(sep).join('/')
        for (const file of await expandGlob(rel, projectRoot)) add(file)
      } else {
        add(entry)
      }
      continue
    }
    const isGlob = GLOB_CHARS_RE.test(entry)
    if (!isGlob && dirs.every(dir => !isInside(join(dir, entry), projectRoot))) {
      skipped.push({ entry, config, reason: 'outside the project' })
      continue
    }
    for (const dir of dirs) {
      if (isGlob) {
        for (const file of await expandGlob(entry, dir)) add(file)
      } else {
        add(join(dir, entry))
      }
    }
  }

  return { files, skipped }
}
