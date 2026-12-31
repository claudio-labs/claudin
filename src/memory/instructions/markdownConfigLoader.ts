import { statSync } from 'fs'
import { lstat, readdir, readFile, realpath, stat } from 'fs/promises'
import memoize from 'lodash-es/memoize.js'
import { homedir } from 'os'
import { dirname, join, resolve, sep } from 'path'
import { getProjectRoot } from 'src/platform/bootstrap/state.js'
import { logForDebugging } from 'src/shared/debug.js'
import { getClaudinConfigHomeDir, isEnvTruthy } from 'src/shared/envUtils.js'
import { isFsInaccessible } from 'src/shared/errors.js'
import { normalizePathForComparison } from 'src/shared/fs/file.js'
import type { FrontmatterData } from 'src/shared/frontmatterParser.js'
import { parseFrontmatter } from 'src/shared/frontmatterParser.js'
import { findCanonicalGitRoot, findGitRoot } from 'src/vcs/git/git.js'
import { parseToolListFromCLI } from 'src/permissions/permissionSetup.js'
import { ripGrep, RipgrepUnavailableError } from 'src/shared/fs/ripgrep.js'
import {
  isShadowed,
  sharedConfigDir,
} from 'src/memory/instructions/worktreeConfig.js'
import {
  isSettingSourceEnabled,
  type SettingSource,
} from 'src/platform/settings/constants.js'
import { getManagedFilePath } from 'src/platform/settings/managedPath.js'
import { isRestrictedToPluginOnly } from 'src/platform/settings/pluginOnlyPolicy.js'
import {
  contentHash,
  dedupeForeign,
  dropShadowed,
} from 'src/platform/foreignConfig/dedupe.js'
import {
  verbatimDirsAt,
  type Origin,
} from 'src/platform/foreignConfig/inPlace.js'
import type { ForeignSurface } from 'src/platform/import/types.js'

// Claude configuration directory names
export const CLAUDE_CONFIG_DIRECTORIES = [
  'commands',
  'agents',
  'output-styles',
  'skills',
  'workflows',
] as const

export type ClaudeConfigDirectory = (typeof CLAUDE_CONFIG_DIRECTORIES)[number]

/** The subdirectories other agents keep too, read in place beside ours. */
const FOREIGN_SURFACES: Partial<Record<ClaudeConfigDirectory, ForeignSurface>> = {
  commands: 'commands',
  agents: 'agents',
  skills: 'skills',
}

export type MarkdownFile = {
  filePath: string
  baseDir: string
  frontmatter: FrontmatterData
  content: string
  source: SettingSource
  /** The agent whose directory it was read from in place; absent for ours. */
  origin?: Origin
}

/**
 * Extracts a description from markdown content
 * Uses the first non-empty line as the description, or falls back to a default
 */
export function extractDescriptionFromMarkdown(
  content: string,
  defaultDescription: string = 'Custom item',
): string {
  const lines = content.split('\n')
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed) {
      // If it's a header, strip the header prefix
      const headerMatch = trimmed.match(/^#+\s+(.+)$/)
      const text = headerMatch?.[1] ?? trimmed

      // Return the text, limited to reasonable length
      return text.length > 100 ? text.substring(0, 97) + '...' : text
    }
  }
  return defaultDescription
}

/**
 * Parses tools from frontmatter, supporting both string and array formats
 * Always returns a string array for consistency
 * @param toolsValue The value from frontmatter
 * @returns Parsed tool list as string[]
 */
function parseToolListString(toolsValue: unknown): string[] | null {
  // Return null for missing/null - let caller decide the default
  if (toolsValue === undefined || toolsValue === null) {
    return null
  }

  // Empty string or other falsy values mean no tools
  if (!toolsValue) {
    return []
  }

  let toolsArray: string[] = []
  if (typeof toolsValue === 'string') {
    toolsArray = [toolsValue]
  } else if (Array.isArray(toolsValue)) {
    toolsArray = toolsValue.filter(
      (item): item is string => typeof item === 'string',
    )
  }

  if (toolsArray.length === 0) {
    return []
  }

  const parsedTools = parseToolListFromCLI(toolsArray)
  if (parsedTools.includes('*')) {
    return ['*']
  }
  return parsedTools
}

/**
 * Parse tools from agent frontmatter
 * Missing field = undefined (all tools)
 * Empty field = [] (no tools)
 */
export function parseAgentToolsFromFrontmatter(
  toolsValue: unknown,
): string[] | undefined {
  const parsed = parseToolListString(toolsValue)
  if (parsed === null) {
    // For agents: undefined = all tools (undefined), null = no tools ([])
    return toolsValue === undefined ? undefined : []
  }
  // If parsed contains '*', return undefined (all tools)
  if (parsed.includes('*')) {
    return undefined
  }
  return parsed
}

/**
 * Parse allowed-tools from slash command frontmatter
 * Missing or empty field = no tools ([])
 */
export function parseSlashCommandToolsFromFrontmatter(
  toolsValue: unknown,
): string[] {
  const parsed = parseToolListString(toolsValue)
  if (parsed === null) {
    return []
  }
  return parsed
}

/**
 * Gets a unique identifier for a file based on its device ID and inode.
 * This allows detection of duplicate files accessed through different paths
 * (e.g., via symlinks). Returns null if the file doesn't exist or can't be stat'd.
 *
 * Note: On Windows, dev and ino may not be reliable for all file systems.
 * The code handles this gracefully by returning null on error (fail open),
 * meaning deduplication may not work on some Windows configurations.
 *
 * Uses bigint: true to handle filesystems with large inodes (e.g., ExFAT)
 * that exceed JavaScript's Number precision (53 bits). Without bigint, different
 * large inodes can round to the same Number, causing false duplicate detection.
 * See: https://github.com/anthropics/claude-code/issues/13893
 *
 * @param filePath - Path to the file
 * @returns A string identifier "device:inode" or null if file can't be identified
 */
async function getFileIdentity(filePath: string): Promise<string | null> {
  try {
    const stats = await lstat(filePath, { bigint: true })
    // Some filesystems (NFS, FUSE, network mounts) report dev=0 and ino=0
    // for all files, which would cause every file to look like a duplicate.
    // Return null to skip deduplication for these unreliable identities.
    if (stats.dev === 0n && stats.ino === 0n) {
      return null
    }
    return `${stats.dev}:${stats.ino}`
  } catch {
    return null
  }
}

/**
 * Compute the stop boundary for getProjectDirsUpToHome's upward walk.
 *
 * Normally the walk stops at the nearest `.git` above `cwd`. But if the Bash
 * tool has cd'd into a nested git repo inside the session's project (submodule,
 * vendored dep with its own `.git`), that nested root isn't the right boundary —
 * stopping there makes the parent project's `.claudin/` unreachable (#31905).
 *
 * The boundary is widened to the session's git root only when BOTH:
 *   - the nearest `.git` from cwd belongs to a *different* canonical repo
 *     (submodule/vendored clone — not a worktree, which resolves back to main)
 *   - that nearest `.git` sits *inside* the session's project tree
 *
 * Worktrees (under `.claudin/worktrees/`) stay on the old behavior: their `.git`
 * file is the stop, and loadMarkdownFilesForSubdir's fallback adds the main-repo
 * copy only when the worktree lacks one.
 */
function resolveStopBoundary(cwd: string): string | null {
  const cwdGitRoot = findGitRoot(cwd)
  const sessionGitRoot = findGitRoot(getProjectRoot())
  if (!cwdGitRoot || !sessionGitRoot) {
    return cwdGitRoot
  }
  // findCanonicalGitRoot resolves worktree `.git` files to the main repo.
  // Submodules (no commondir) and standalone clones fall through unchanged.
  const cwdCanonical = findCanonicalGitRoot(cwd)
  if (
    cwdCanonical &&
    normalizePathForComparison(cwdCanonical) ===
      normalizePathForComparison(sessionGitRoot)
  ) {
    // Same canonical repo (main, or a worktree of main). Stop at nearest .git.
    return cwdGitRoot
  }
  // Different canonical repo. Is it nested *inside* the session's project?
  const nCwdGitRoot = normalizePathForComparison(cwdGitRoot)
  const nSessionRoot = normalizePathForComparison(sessionGitRoot)
  if (
    nCwdGitRoot !== nSessionRoot &&
    nCwdGitRoot.startsWith(nSessionRoot + sep)
  ) {
    // Nested repo inside the project — skip past it, stop at the project's root.
    return sessionGitRoot
  }
  // Sibling repo or elsewhere. Stop at nearest .git (old behavior).
  return cwdGitRoot
}

/**
 * The directories the project walk visits, from the current directory up to
 * the git root (or home directory if not in a git repo), most specific first.
 *
 * Stopping at git root prevents commands/skills from parent directories outside the repository
 * from leaking into projects. For example, if ~/projects/.claudin/commands/ exists, it won't
 * appear in ~/projects/my-repo/ if my-repo is a git repository.
 */
export function getProjectLevelsUpToHome(cwd: string): string[] {
  const home = resolve(homedir()).normalize('NFC')
  const gitRoot = resolveStopBoundary(cwd)
  let current = resolve(cwd)
  const levels: string[] = []

  // Traverse from current directory up to git root (or home if not in a git repo)
  while (true) {
    // Stop if we've reached the home directory (don't check it, as it's loaded separately as userDir)
    // Use normalized comparison to handle Windows drive letter casing (C:\ vs c:\)
    if (
      normalizePathForComparison(current) === normalizePathForComparison(home)
    ) {
      break
    }

    levels.push(current)

    // Stop after processing the git root directory - this prevents commands from parent
    // directories outside the repository from appearing in the project
    if (
      gitRoot &&
      normalizePathForComparison(current) ===
        normalizePathForComparison(gitRoot)
    ) {
      break
    }

    // Move to parent directory
    const parent = dirname(current)

    // Safety check: if parent is the same as current, we've reached the root
    if (parent === current) {
      break
    }

    current = parent
  }

  return levels
}

export type ProjectDirEntry = {
  path: string
  /** The agent whose directory this is; absent for `.claudin/<subdir>`. */
  origin: Origin
  /** The project directory that holds it. */
  level: string
  /** Set on the main checkout's copy: the worktree's own, whose files win over the same ones in it. */
  shadowedBy?: string
}

/**
 * The existing `<subdir>` directories of the project walk, most specific
 * level first, and at each level ours (`.claudin/<subdir>`) before the ones
 * other agents keep there (`.claude/skills`, `.opencode/skills`…), in
 * registry order. In a linked worktree, what git ignores or a sparse checkout
 * left out comes from the main checkout (worktreeConfig.ts).
 */
export function getProjectDirEntriesUpToHome(
  subdir: ClaudeConfigDirectory,
  cwd: string,
): ProjectDirEntry[] {
  const surface = FOREIGN_SURFACES[subdir]
  const entries: ProjectDirEntry[] = []
  for (const level of getProjectLevelsUpToHome(cwd)) {
    const claudeSubdir = join(level, '.claudin', subdir)
    const shared = sharedConfigDir(level, subdir)
    const sharedEntry = shared === null ? [] : [{ path: shared, origin: undefined, level, shadowedBy: claudeSubdir }]
    // The worktree's own wins a name both have: of two agents or output styles
    // the last does, of two skills or commands the first.
    const lastWins = subdir === 'agents' || subdir === 'output-styles'
    if (lastWins) entries.push(...sharedEntry)
    // Filter to existing dirs. This is a perf filter (avoids spawning
    // ripgrep on non-existent dirs downstream) and the worktree fallback
    // in loadMarkdownFilesForSubdir relies on it. statSync + explicit error
    // handling instead of existsSync — re-throws unexpected errors rather
    // than silently swallowing them. Downstream loadMarkdownFiles handles
    // the TOCTOU window (dir disappearing before read) gracefully.
    try {
      statSync(claudeSubdir)
      entries.push({ path: claudeSubdir, origin: undefined, level })
    } catch (e: unknown) {
      if (!isFsInaccessible(e)) throw e
    }
    if (!lastWins) entries.push(...sharedEntry)
    if (surface) {
      for (const dir of verbatimDirsAt(level, surface)) {
        entries.push({ path: dir.path, origin: dir.origin, level })
      }
    }
  }
  return entries
}

/** Leaves out of the main checkout's files the ones the worktree has its own copy of. */
export function withoutShadowed<T extends { filePath: string }>(
  { path, shadowedBy }: ProjectDirEntry,
  files: T[],
): T[] {
  return shadowedBy === undefined
    ? files
    : files.filter(file => !isShadowed(file.filePath, path, shadowedBy))
}

/**
 * Traverses from the current directory up to the git root (or home directory if not in a git repo),
 * collecting all .claudin directories along the way, and the directories other
 * agents keep beside them.
 *
 * @param subdir Subdirectory (eg. "commands", "agents")
 * @param cwd Current working directory to start from
 * @returns Array of directory paths containing .claudin/subdir, from most specific (cwd) to least specific
 */
export function getProjectDirsUpToHome(
  subdir: ClaudeConfigDirectory,
  cwd: string,
): string[] {
  return getProjectDirEntriesUpToHome(subdir, cwd).map(entry => entry.path)
}

/**
 * Loads markdown files from managed, user, and project directories
 * @param subdir Subdirectory (eg. "agents" or "commands")
 * @param cwd Current working directory for project directory traversal
 * @returns Array of parsed markdown files with metadata
 */
export const loadMarkdownFilesForSubdir = memoize(
  async function (
    subdir: ClaudeConfigDirectory,
    cwd: string,
  ): Promise<MarkdownFile[]> {
    const searchStartTime = Date.now()
    const userDir = join(getClaudinConfigHomeDir(), subdir)
    const managedDir = join(getManagedFilePath(), '.claudin', subdir)
    const projectEntries = getProjectDirEntriesUpToHome(subdir, cwd)
    const projectDirs = projectEntries.map(entry => entry.path)

    // For git worktrees where the worktree does NOT have .claudin/<subdir> checked
    // out (e.g. sparse-checkout), fall back to the main repository's copy.
    // getProjectDirsUpToHome stops at the worktree root (where the .git file is),
    // so it never sees the main repo on its own.
    //
    // Only add the main repo's copy when the worktree root's .claudin/<subdir>
    // is absent. A standard `git worktree add` checks out the full tree, so the
    // worktree already has identical .claudin/<subdir> content — loading the main
    // repo's copy too would duplicate every command/agent/skill
    // (anthropics/claude-code#29599, #28182, #26992).
    //
    // projectDirs already reflects existence (getProjectDirsUpToHome checked
    // each dir), so we compare against that instead of stat'ing again.
    const gitRoot = findGitRoot(cwd)
    const canonicalRoot = findCanonicalGitRoot(cwd)
    if (gitRoot && canonicalRoot && canonicalRoot !== gitRoot) {
      const worktreeSubdir = normalizePathForComparison(
        join(gitRoot, '.claudin', subdir),
      )
      const worktreeHasSubdir = projectDirs.some(
        dir => normalizePathForComparison(dir) === worktreeSubdir,
      )
      if (!worktreeHasSubdir) {
        const mainClaudeSubdir = join(canonicalRoot, '.claudin', subdir)
        if (!projectDirs.includes(mainClaudeSubdir)) {
          projectDirs.push(mainClaudeSubdir)
          projectEntries.push({
            path: mainClaudeSubdir,
            origin: undefined,
            level: canonicalRoot,
          })
        }
      }
    }

    const [managedFiles, userFiles, projectFilesNested] = await Promise.all([
      // Always load managed (policy settings)
      loadMarkdownFiles(managedDir).then(_ =>
        _.map(file => ({
          ...file,
          baseDir: managedDir,
          source: 'policySettings' as const,
        })),
      ),
      // Conditionally load user files
      isSettingSourceEnabled('userSettings') &&
      !(subdir === 'agents' && isRestrictedToPluginOnly('agents'))
        ? loadMarkdownFiles(userDir).then(_ =>
            _.map(file => ({
              ...file,
              baseDir: userDir,
              source: 'userSettings' as const,
            })),
          )
        : Promise.resolve([]),
      // Conditionally load project files from all directories up to home
      isSettingSourceEnabled('projectSettings') &&
      !(subdir === 'agents' && isRestrictedToPluginOnly('agents'))
        ? Promise.all(
            projectEntries.map(entry =>
              loadMarkdownFiles(entry.path).then(_ =>
                withoutShadowed(entry, _).map(file => ({
                  ...file,
                  baseDir: entry.path,
                  source: 'projectSettings' as const,
                  ...(entry.origin ? { origin: entry.origin } : {}),
                })),
              ),
            ),
          )
        : Promise.resolve([]),
    ])

    // Flatten nested project files array
    const projectFiles = projectFilesNested.flat()

    // Combine all files with priority: managed > user > project
    const allFiles = [...managedFiles, ...userFiles, ...projectFiles]

    // Deduplicate files that resolve to the same physical file (same inode).
    // This prevents the same file from appearing multiple times when ~/.claudin is
    // symlinked to a directory within the project hierarchy, causing the same
    // physical file to be discovered through different paths.
    const fileIdentities = await Promise.all(
      allFiles.map(file => getFileIdentity(file.filePath)),
    )

    const seenFileIds = new Map<string, SettingSource>()
    const deduplicatedFiles: MarkdownFile[] = []

    for (const [i, file] of allFiles.entries()) {
      const fileId = fileIdentities[i] ?? null
      if (fileId === null) {
        // If we can't identify the file, include it (fail open)
        deduplicatedFiles.push(file)
        continue
      }
      const existingSource = seenFileIds.get(fileId)
      if (existingSource !== undefined) {
        logForDebugging(
          `Skipping duplicate file '${file.filePath}' from ${file.source} (same inode already loaded from ${existingSource})`,
        )
        continue
      }
      seenFileIds.set(fileId, file.source)
      deduplicatedFiles.push(file)
    }

    const duplicatesRemoved = allFiles.length - deduplicatedFiles.length
    if (duplicatesRemoved > 0) {
      logForDebugging(
        `Deduplicated ${duplicatesRemoved} files in ${subdir} (same inode via symlinks or hard links)`,
      )
    }

    return dropForeignDuplicates(subdir, deduplicatedFiles, projectEntries)
  },
  // Custom resolver creates cache key from both subdir and cwd parameters
  (subdir: ClaudeConfigDirectory, cwd: string) => `${subdir}:${cwd}`,
)

/**
 * What a markdown file is compared by for the copy check. The frontmatter is
 * part of it: two agents can share a prompt and still be two agents.
 */
export function markdownHash(frontmatter: FrontmatterData, content: string): string {
  return contentHash(`${JSON.stringify(frontmatter)}\0${content}`)
}

/**
 * One copy of what a project keeps for several agents: a link to the same file
 * loads its original once, a foreign file with the bytes of one already loaded
 * is a copy, and ours shadows a foreign file of the same name at the same level
 * (`dedupe.ts`). Nothing changes when no file came from a foreign directory.
 */
async function dropForeignDuplicates(
  subdir: ClaudeConfigDirectory,
  files: MarkdownFile[],
  projectEntries: readonly ProjectDirEntry[],
): Promise<MarkdownFile[]> {
  if (!files.some(file => file.origin)) return files

  const levelOf = new Map(projectEntries.map(entry => [entry.path, entry.level]))
  const identities = await Promise.all(
    files.map(file => realpath(file.filePath).catch(() => null)),
  )
  const { kept } = dedupeForeign(
    files.map((file, i) => ({
      item: file,
      origin: file.origin,
      path: file.filePath,
      identity: identities[i] ?? null,
      hash: markdownHash(file.frontmatter, file.content),
    })),
  )
  const { kept: unshadowed } = dropShadowed(
    kept.map(({ item: file }) => ({
      item: file,
      origin: file.origin,
      path: file.filePath,
      level: file.source === 'projectSettings' ? (levelOf.get(file.baseDir) ?? '') : '',
      key:
        subdir === 'agents'
          ? String(file.frontmatter['name'] ?? file.filePath)
          : file.filePath.slice(file.baseDir.length),
    })),
  )
  return unshadowed.map(entry => entry.item)
}

/**
 * Native implementation to find markdown files using Node.js fs APIs
 *
 * This implementation exists alongside ripgrep for the following reasons:
 * 1. Ripgrep has poor startup performance in native builds (noticeable on app startup)
 * 2. Provides a fallback when ripgrep is unavailable
 * 3. Can be explicitly enabled via CLAUDIN_USE_NATIVE_FILE_SEARCH env var
 *
 * Symlink handling:
 * - Follows symlinks (equivalent to ripgrep's --follow flag)
 * - Uses device+inode tracking to detect cycles (same as ripgrep's same_file library)
 * - Falls back to realpath on systems without inode support
 *
 * Does not respect .gitignore (matches ripgrep with --no-ignore flag)
 *
 * @param dir Directory to search
 * @param signal AbortSignal for timeout
 * @returns Array of file paths
 */
async function findMarkdownFilesNative(
  dir: string,
  signal: AbortSignal,
): Promise<string[]> {
  const files: string[] = []
  const visitedDirs = new Set<string>()

  async function walk(currentDir: string): Promise<void> {
    if (signal.aborted) {
      return
    }

    // Cycle detection: track visited directories by device+inode
    // Uses bigint: true to handle filesystems with large inodes (e.g., ExFAT)
    // that exceed JavaScript's Number precision (53 bits).
    // See: https://github.com/anthropics/claude-code/issues/13893
    try {
      const stats = await stat(currentDir, { bigint: true })
      if (stats.isDirectory()) {
        const dirKey =
          stats.dev !== undefined && stats.ino !== undefined
            ? `${stats.dev}:${stats.ino}` // Unix/Linux: device + inode
            : await realpath(currentDir) // Windows: canonical path

        if (visitedDirs.has(dirKey)) {
          logForDebugging(
            `Skipping already visited directory (circular symlink): ${currentDir}`,
          )
          return
        }
        visitedDirs.add(dirKey)
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error)
      logForDebugging(`Failed to stat directory ${currentDir}: ${errorMessage}`)
      return
    }

    try {
      const entries = await readdir(currentDir, { withFileTypes: true })

      for (const entry of entries) {
        if (signal.aborted) {
          break
        }

        const fullPath = join(currentDir, entry.name)

        try {
          // Handle symlinks: isFile() and isDirectory() return false for symlinks
          if (entry.isSymbolicLink()) {
            try {
              const stats = await stat(fullPath) // stat() follows symlinks
              if (stats.isDirectory()) {
                await walk(fullPath)
              } else if (stats.isFile() && entry.name.endsWith('.md')) {
                files.push(fullPath)
              }
            } catch (error) {
              const errorMessage =
                error instanceof Error ? error.message : String(error)
              logForDebugging(
                `Failed to follow symlink ${fullPath}: ${errorMessage}`,
              )
            }
          } else if (entry.isDirectory()) {
            await walk(fullPath)
          } else if (entry.isFile() && entry.name.endsWith('.md')) {
            files.push(fullPath)
          }
        } catch (error) {
          // Skip files/directories we can't access
          const errorMessage =
            error instanceof Error ? error.message : String(error)
          logForDebugging(`Failed to access ${fullPath}: ${errorMessage}`)
        }
      }
    } catch (error) {
      // If readdir fails (e.g., permission denied), log and continue
      const errorMessage =
        error instanceof Error ? error.message : String(error)
      logForDebugging(`Failed to read directory ${currentDir}: ${errorMessage}`)
    }
  }

  await walk(dir)
  return files
}

/**
 * Generic function to load markdown files from specified directories
 * @param dir Directory (eg. "~/.claudin/commands")
 * @returns Array of parsed markdown files with metadata
 */
// Once ripgrep is found to be missing (e.g. Windows without `rg` on PATH), skip
// trying it for the rest of the process and go straight to the native walk. This
// avoids one failed spawn per config dir and, more importantly, prevents config
// discovery (agents/commands/skills/output-styles/workflows) from silently
// finding nothing when no ripgrep binary is available.
let ripgrepUnavailableForMarkdown = false

async function loadMarkdownFiles(dir: string): Promise<
  {
    filePath: string
    frontmatter: FrontmatterData
    content: string
  }[]
> {
  // File search strategy:
  // - Default: ripgrep (faster, battle-tested)
  // - Fallback: native Node.js (when CLAUDIN_USE_NATIVE_FILE_SEARCH is set,
  //   or automatically when the ripgrep binary is unavailable)
  //
  // Why both? Ripgrep has poor startup performance in native builds.
  const useNative =
    ripgrepUnavailableForMarkdown ||
    isEnvTruthy(process.env.CLAUDIN_USE_NATIVE_FILE_SEARCH)
  const signal = AbortSignal.timeout(3000)
  let files: string[]
  try {
    files = useNative
      ? await findMarkdownFilesNative(dir, signal)
      : await ripGrep(
          ['--files', '--hidden', '--follow', '--no-ignore', '--glob', '*.md'],
          dir,
          signal,
        )
  } catch (e: unknown) {
    // ripgrep binary missing/unstartable (distinct from an inaccessible target
    // dir — see wrapRipgrepUnavailableError). Fall back to the native Node walk
    // instead of returning [], so custom agents/commands/skills still load on
    // machines without `rg` on PATH. Remember it to skip ripgrep on later dirs.
    if (e instanceof RipgrepUnavailableError) {
      if (!ripgrepUnavailableForMarkdown) {
        ripgrepUnavailableForMarkdown = true
        logForDebugging(
          `ripgrep unavailable for markdown config search; falling back to native file search (${e.message})`,
        )
      }
      try {
        files = await findMarkdownFilesNative(dir, AbortSignal.timeout(3000))
      } catch (nativeErr: unknown) {
        if (isFsInaccessible(nativeErr)) return []
        throw nativeErr
      }
    } else if (isFsInaccessible(e)) {
      // Handle missing/inaccessible dir directly instead of pre-checking
      // existence (TOCTOU). findMarkdownFilesNative already catches internally;
      // ripGrep rejects on inaccessible target paths.
      return []
    } else {
      throw e
    }
  }

  const results = await Promise.all(
    files.map(async filePath => {
      try {
        const rawContent = await readFile(filePath, { encoding: 'utf-8' })
        const { frontmatter, content } = parseFrontmatter(rawContent, filePath)

        return {
          filePath,
          frontmatter,
          content,
        }
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error)
        logForDebugging(
          `Failed to read/parse markdown file:  ${filePath}: ${errorMessage}`,
        )
        return null
      }
    }),
  )

  return results.filter(_ => _ !== null)
}
