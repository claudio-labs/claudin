import { existsSync } from 'fs'
import { join } from 'path'
import { contentHash } from 'src/platform/foreignConfig/dedupe.js'
import { logForDebugging } from 'src/shared/debug.js'
import { getErrnoCode } from 'src/shared/errors.js'
import { normalizePathForComparison } from 'src/shared/fs/file.js'
import { getFsImplementation, safeResolvePath } from 'src/shared/fs/fsOperations.js'
import type { MemoryType } from 'src/memory/memdir/types.js'
import { MAX_INCLUDE_DEPTH } from 'src/memory/instructions/claudemd/includes.js'
import { isClaudeMdExcluded } from 'src/memory/instructions/claudemd/exclusions.js'
import {
  pathInProject,
  safelyReadMemoryFileAsync,
} from 'src/memory/instructions/claudemd/parsing.js'
import type { MemoryFileInfo } from 'src/memory/instructions/claudemd/types.js'

/**
 * Recursively processes a memory file and all its @include references
 * Returns an array of MemoryFileInfo objects with includes first, then main file
 */
export async function processMemoryFile(
  filePath: string,
  type: MemoryType,
  processedPaths: Set<string>,
  includeExternal: boolean,
  depth: number = 0,
  parent?: string,
): Promise<MemoryFileInfo[]> {
  // Skip if already processed or max depth exceeded.
  // Normalize paths for comparison to handle Windows drive letter casing
  // differences (e.g., C:\Users vs c:\Users).
  const normalizedPath = normalizePathForComparison(filePath)
  if (processedPaths.has(normalizedPath) || depth >= MAX_INCLUDE_DEPTH) {
    return []
  }

  // Skip if path is excluded by claudeMdExcludes setting
  if (isClaudeMdExcluded(filePath, type)) {
    return []
  }

  // A symlink loads its original's content once: a link whose original was
  // already processed adds nothing, and a link processed first marks the
  // original as processed too, so the original found later is skipped. The
  // entry keeps the path it was found by — /memory edits the link it knows.
  const { resolvedPath, isSymlink } = safeResolvePath(
    getFsImplementation(),
    filePath,
  )
  const normalizedResolvedPath = normalizePathForComparison(resolvedPath)
  if (isSymlink && processedPaths.has(normalizedResolvedPath)) {
    return []
  }

  processedPaths.add(normalizedPath)
  if (isSymlink) {
    processedPaths.add(normalizedResolvedPath)
  }

  const { info: memoryFile, includePaths: resolvedIncludePaths } =
    await safelyReadMemoryFileAsync(filePath, type, resolvedPath)
  if (!memoryFile || !memoryFile.content.trim()) {
    return []
  }

  // Add parent information
  if (parent) {
    memoryFile.parent = parent
  }

  const result: MemoryFileInfo[] = []

  // Add the main file first (parent before children)
  result.push(memoryFile)

  for (const resolvedIncludePath of resolvedIncludePaths) {
    const isExternal = !pathInProject(resolvedIncludePath, filePath)
    if (isExternal && !includeExternal) {
      continue
    }

    // Recursively process included files with this file as parent
    const includedFiles = await processMemoryFile(
      resolvedIncludePath,
      type,
      processedPaths,
      includeExternal,
      depth + 1,
      filePath, // Pass current file as parent
    )
    result.push(...includedFiles)
  }

  return result
}

/**
 * Set when a rules directory belongs to another agent (`.claude/rules`) or to
 * the main checkout (worktreeConfig.ts). A rule whose path, relative to the
 * rules directory, also exists in a directory that comes before it at the same
 * level is shadowed by it, and a rule with the bytes of one already loaded is
 * a copy; neither loads.
 */
export type ForeignRulesFilter = {
  /** Claudin's own rules directories at the same level. */
  shadowedBy: readonly string[]
  /** The path of the directory being read, relative to the rules directory. */
  prefix: string
  /** Digests of the rules loaded so far; extended as rules load. */
  seenHashes: Set<string>
}

/** The digest a memory file is compared by: its bytes on disk. */
export function memoryFileHash(file: MemoryFileInfo): string {
  return contentHash(file.rawContent ?? file.content)
}

/**
 * Processes all .md files in the .claudin/rules/ directory and its subdirectories
 * @param rulesDir The path to the rules directory
 * @param type Type of memory file (User, Project, Local)
 * @param processedPaths Set of already processed file paths
 * @param includeExternal Whether to include external files
 * @param conditionalRule If true, only include files with frontmatter paths; if false, only include files without frontmatter paths
 * @param visitedDirs Set of already visited directory real paths (for cycle detection)
 * @returns Array of MemoryFileInfo objects
 */
export async function processMdRules({
  rulesDir,
  type,
  processedPaths,
  includeExternal,
  conditionalRule,
  visitedDirs = new Set(),
  foreign,
}: {
  rulesDir: string
  type: MemoryType
  processedPaths: Set<string>
  includeExternal: boolean
  conditionalRule: boolean
  visitedDirs?: Set<string>
  foreign?: ForeignRulesFilter
}): Promise<MemoryFileInfo[]> {
  if (visitedDirs.has(rulesDir)) {
    return []
  }

  try {
    const fs = getFsImplementation()

    const { resolvedPath: resolvedRulesDir, isSymlink } = safeResolvePath(
      fs,
      rulesDir,
    )

    visitedDirs.add(rulesDir)
    if (isSymlink) {
      visitedDirs.add(resolvedRulesDir)
    }

    const result: MemoryFileInfo[] = []
    let entries: import('fs').Dirent[]
    try {
      entries = await fs.readdir(resolvedRulesDir)
    } catch (e: unknown) {
      const code = getErrnoCode(e)
      if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR') {
        return []
      }
      throw e
    }

    for (const entry of entries) {
      const entryPath = join(rulesDir, entry.name)
      const { resolvedPath: resolvedEntryPath, isSymlink } = safeResolvePath(
        fs,
        entryPath,
      )

      // Use Dirent methods for non-symlinks to avoid extra stat calls.
      // For symlinks, we need stat to determine what the target is.
      const stats = isSymlink ? await fs.stat(resolvedEntryPath) : null
      const isDirectory = stats ? stats.isDirectory() : entry.isDirectory()
      const isFile = stats ? stats.isFile() : entry.isFile()

      if (isDirectory) {
        result.push(
          ...(await processMdRules({
            rulesDir: resolvedEntryPath,
            type,
            processedPaths,
            includeExternal,
            conditionalRule,
            visitedDirs,
            ...(foreign
              ? { foreign: { ...foreign, prefix: join(foreign.prefix, entry.name) } }
              : {}),
          })),
        )
      } else if (isFile && entry.name.endsWith('.md')) {
        const shadow = foreign?.shadowedBy
          .map(dir => join(dir, foreign.prefix, entry.name))
          .find(path => existsSync(path))
        if (shadow) {
          logForDebugging(`[foreign-config] shadow: ${entryPath} (kept ${shadow})`)
          continue
        }
        const files = await processMemoryFile(
          resolvedEntryPath,
          type,
          processedPaths,
          includeExternal,
        )
        result.push(
          ...files.filter(f => {
            if (conditionalRule ? !f.globs : f.globs) return false
            if (!foreign) return true
            const hash = memoryFileHash(f)
            if (foreign.seenHashes.has(hash)) {
              logForDebugging(`[foreign-config] copy: ${f.path}`)
              return false
            }
            foreign.seenHashes.add(hash)
            return true
          }),
        )
      }
    }

    return result
  } catch (error) {
    return []
  }
}
