// Which memory directory a search, read or write lands in (the per-scope badge counts); moved from collapseReadSearch.ts.
import { resolve } from 'path'
import {
  isAutoManagedMemoryFile,
  isAutoManagedMemoryPattern,
  isMemoryDirectory,
  isShellCommandTargetingMemory,
} from 'src/memory/memdir/memoryFileDetection.js'
import { getMemoryDirs, memoryScopeOf } from 'src/memory/memdir/memoryDirs.js'
import {
  MEMORY_SCOPES,
  type MemoryScope,
  withoutTrailingSep,
} from 'src/memory/memdir/memoryScopes.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { writtenPaths } from 'src/tools/shared/writtenPaths.js'

/** The fields of a search that say where it looks. The input is the model's, so one can be of the wrong type. */
type SearchInput = { path?: string; glob?: string; command?: string }

function searchInput(toolInput: unknown): SearchInput {
  const { path, glob, command } = (toolInput ?? {}) as Record<string, unknown>
  const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
  return { path: text(path), glob: text(glob), command: text(command) }
}

/**
 * Check if a search targets memory files by examining its path, glob and command.
 */
function isMemorySearch(input: SearchInput): boolean {
  // Check if the search path targets a memory file or directory (Grep/Glob tools)
  if (input.path) {
    if (isAutoManagedMemoryFile(input.path) || isMemoryDirectory(input.path)) {
      return true
    }
  }
  // Check glob patterns that indicate memory file access
  if (input.glob && isAutoManagedMemoryPattern(input.glob)) {
    return true
  }
  // For shell commands (bash grep/rg, PowerShell Select-String, etc.),
  // check if the command targets memory paths
  if (input.command && isShellCommandTargetingMemory(input.command)) {
    return true
  }
  return false
}

/**
 * The memory files a tool use writes, or null when it is no memory write:
 * every path it writes (writtenPaths.ts, by input shape — a Write, an Edit,
 * a Patch with each path its headers name) is a memory file. A Patch that
 * also touches another file stays a file write, so that file keeps its row.
 */
export function memoryWritePaths(toolInput: unknown): string[] | null {
  if (typeof toolInput !== 'object' || toolInput === null) return null
  // Keyed on the input object like APPLY_PATCH_TARGETS: a patch's headers
  // are not re-scanned on every render. Nothing found is not cached — the
  // input may still be streaming in
  let paths = WRITTEN_PATHS.get(toolInput)
  if (paths === undefined) {
    paths = writtenPaths(toolInput, getCwd())
    if (paths.length > 0) WRITTEN_PATHS.set(toolInput, paths)
  }
  return paths.length > 0 && paths.every(isAutoManagedMemoryFile) ? paths : null
}

const WRITTEN_PATHS = new WeakMap<object, string[]>()

/**
 * The memory directory a memory file belongs to. A memory file in none of
 * them (agent memory, session files) is counted with the private ones, as it
 * always was.
 */
export function memoryFileScope(filePath: string): MemoryScope {
  return memoryScopeOf(filePath) ?? 'private'
}

/**
 * The memory directory a Grep/Glob searches, or null for a search that is not
 * about memory. Its `path` can be inside a directory or the directory itself,
 * named without its trailing separator; the exact match goes first, because
 * the bare team directory (`…/memory/team`) is inside the private one.
 */
export function memorySearchScope(toolInput: unknown): MemoryScope | null {
  const input = searchInput(toolInput)
  if (input.path) {
    const abs = resolve(input.path)
    const exact = getMemoryDirs().find(dir => withoutTrailingSep(dir.root) === abs)
    const scope = exact?.scope ?? memoryScopeOf(abs)
    if (scope) return scope
  }
  return isMemorySearch(input) ? 'private' : null
}

/** What a group accumulates for one memory directory. */
export type MemoryScopeOps = { search: number; readFilePaths: Set<string>; write: number }

export function emptyMemoryOps(): Record<MemoryScope, MemoryScopeOps> {
  return Object.fromEntries(
    MEMORY_SCOPES.map(scope => [scope, { search: 0, readFilePaths: new Set(), write: 0 }]),
  ) as Record<MemoryScope, MemoryScopeOps>
}
