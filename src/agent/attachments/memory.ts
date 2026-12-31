// biome-ignore-all assist/source/organizeImports: keep grouped by domain
import { basename, dirname, parse, relative, resolve, sep } from 'path'
import { getCwd } from 'src/shared/fs/cwd.js'
import { cacheKeys } from 'src/shared/fs/fileStateCache.js'
import { getFsImplementation } from 'src/shared/fs/fsOperations.js'
import { isENOENT } from 'src/shared/errors.js'
import {
  type ToolUseContext,
  type ToolPermissionContext,
} from 'src/tools/Tool.js'
import type { Attachment } from 'src/agent/attachments/types.js'
import {
  type MemoryFileInfo,
  getManagedAndUserConditionalRules,
  getMemoryFiles,
  getMemoryFilesForNestedDirectory,
  getConditionalRulesForCwdLevelDirectory,
} from 'src/memory/instructions/claudemd.js'
import {
  hasInstructionsLoadedHook,
  executeInstructionsLoadedHooks,
  type InstructionsMemoryType,
} from 'src/platform/lifecycleHooks/hooks.js'
import { pathInAllowedWorkingPath } from 'src/permissions/filePermissions.js'
import { logError } from 'src/shared/log.js'
import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import { getPathScopedMemoryFiles } from 'src/memory/memdir/pathScopedMemories.js'
import {
  inAnotherCheckout,
  inMainCheckout,
  worktreeAround,
} from 'src/vcs/git/checkouts.js'

/** `dir` and the directories above it, outermost first, the filesystem root left out. */
function directoriesDownTo(dir: string): string[] {
  const dirs: string[] = []
  for (let current = dir; current !== parse(current).root; current = dirname(current)) {
    dirs.push(current)
  }
  return dirs.reverse()
}

function isWithin(dir: string, parent: string): boolean {
  // A path prefix, not a string prefix: /work/app must not claim /work/app-backend.
  return dir === parent || dir.startsWith(parent.endsWith(sep) ? parent : parent + sep)
}

/**
 * The directories whose instructions apply to `targetPath`. `nestedDirs` are
 * below the session's and not loaded yet; `cwdLevelDirs`, from the session's
 * up, loaded all but their conditional rules at startup.
 *
 * A file follows the checkout it is in. One in a worktree the session does not
 * work in, a sub-agent's say, brings that worktree's from its root down, and
 * another checkout's never apply: a nested worktree has the main one above it.
 */
export function getDirectoriesToProcess(
  targetPath: string,
  originalCwd: string,
): { nestedDirs: string[]; cwdLevelDirs: string[] } {
  const targetDir = dirname(resolve(targetPath))
  const worktree = worktreeAround(targetDir)
  const otherWorktree = worktree !== null && !isWithin(originalCwd, worktree) ? worktree : null
  const isNested = (dir: string) =>
    (dir !== originalCwd && isWithin(dir, originalCwd)) ||
    (otherWorktree !== null && isWithin(dir, otherWorktree))
  const applies = (dir: string) => !inAnotherCheckout(dir, targetDir)

  return {
    nestedDirs: directoriesDownTo(targetDir).filter(dir => isNested(dir) && applies(dir)),
    cwdLevelDirs: directoriesDownTo(originalCwd).filter(applies),
  }
}

function isInstructionsMemoryType(
  type: MemoryFileInfo['type'],
): type is InstructionsMemoryType {
  return (
    type === 'User' ||
    type === 'Project' ||
    type === 'Local' ||
    type === 'Managed'
  )
}

export function memoryFilesToAttachments(
  memoryFiles: MemoryFileInfo[],
  toolUseContext: ToolUseContext,
  triggerFilePath?: string,
): Attachment[] {
  const attachments: Attachment[] = []
  const shouldFireHook = hasInstructionsLoadedHook()

  for (const memoryFile of memoryFiles) {
    if (toolUseContext.loadedNestedMemoryPaths?.has(memoryFile.path)) {
      continue
    }
    if (!toolUseContext.readFileState.has(memoryFile.path)) {
      attachments.push({
        type: 'nested_memory',
        path: memoryFile.path,
        content: memoryFile,
        displayPath: relative(getCwd(), memoryFile.path),
      })
      toolUseContext.loadedNestedMemoryPaths?.add(memoryFile.path)

      toolUseContext.readFileState.set(memoryFile.path, {
        content: memoryFile.contentDiffersFromDisk
          ? (memoryFile.rawContent ?? memoryFile.content)
          : memoryFile.content,
        timestamp: Date.now(),
        offset: undefined,
        limit: undefined,
        isPartialView: memoryFile.contentDiffersFromDisk,
      })

      if (shouldFireHook && isInstructionsMemoryType(memoryFile.type)) {
        const loadReason = memoryFile.globs
          ? 'path_glob_match'
          : memoryFile.parent
            ? 'include'
            : 'nested_traversal'
        void executeInstructionsLoadedHooks(
          memoryFile.path,
          memoryFile.type,
          loadReason,
          {
            globs: memoryFile.globs,
            triggerFilePath,
            parentFilePath: memoryFile.parent,
          },
        )
      }
    }
  }

  return attachments
}

/** A read error means "not the same bytes": the copy is then attached. */
async function hasSameBytesOnDisk(
  file: MemoryFileInfo,
  copy: string,
): Promise<boolean> {
  const onDisk = file.contentDiffersFromDisk
    ? (file.rawContent ?? file.content)
    : file.content
  try {
    const copyBytes = await getFsImplementation().readFile(copy, {
      encoding: 'utf-8',
    })
    return copyBytes === onDisk
  } catch (error) {
    if (!isENOENT(error)) logError(error)
    return false
  }
}

/** Whether one of `paths` is `file`, in its checkout or another, with the same bytes. */
async function hasCopyAmong(paths: readonly string[], file: MemoryFileInfo): Promise<boolean> {
  const place = inMainCheckout(file.path)
  for (const path of paths) {
    // By name first: nearly every path is some other file's.
    if (basename(path) !== basename(file.path) || inMainCheckout(path) !== place) continue
    if (await hasSameBytesOnDisk(file, path)) return true
  }
  return false
}

/**
 * Leaves out what the model already has from another checkout. Each has its own
 * copy of AGENTS.md and the rules, and the dedupe in memoryFilesToAttachments
 * is by path: the same text was attached again under another name (8
 * attachments, ~14K chars, in the 2026-11-16 census).
 *
 * Conservative on purpose: a branch can carry a rule the others lack or have
 * changed, so a file is left out only when its copy in context — loaded
 * eagerly, attached, or read — has the same bytes.
 */
async function dropCopiesInContext(
  memoryFiles: MemoryFileInfo[],
  toolUseContext: ToolUseContext,
): Promise<MemoryFileInfo[]> {
  const isNew = (file: MemoryFileInfo) =>
    !toolUseContext.loadedNestedMemoryPaths?.has(file.path) &&
    !toolUseContext.readFileState.has(file.path)
  // Nearly every trigger: what it matches came with an earlier one.
  if (!memoryFiles.some(isNew)) return memoryFiles

  try {
    const inContext = [
      ...(await getMemoryFiles()).map(file => file.path),
      ...(toolUseContext.loadedNestedMemoryPaths ?? []),
      ...cacheKeys(toolUseContext.readFileState),
    ]
    const kept: MemoryFileInfo[] = []
    for (const file of memoryFiles) {
      if (isNew(file) && (await hasCopyAmong(inContext, file))) continue
      kept.push(file)
    }
    return kept
  } catch (error) {
    // A copy attached twice costs tokens; a rule lost costs behaviour.
    logError(error)
    return memoryFiles
  }
}

export async function getNestedMemoryAttachmentsForFile(
  filePath: string,
  toolUseContext: ToolUseContext,
  appState: { toolPermissionContext: ToolPermissionContext },
): Promise<Attachment[]> {
  const attachments: Attachment[] = []

  try {
    if (!pathInAllowedWorkingPath(filePath, appState.toolPermissionContext)) {
      return attachments
    }

    const processedPaths = new Set<string>()
    const originalCwd = getOriginalCwd()
    const memoryFiles: MemoryFileInfo[] = []

    memoryFiles.push(
      ...(await getManagedAndUserConditionalRules(filePath, processedPaths)),
    )

    const { nestedDirs, cwdLevelDirs } = getDirectoriesToProcess(
      filePath,
      originalCwd,
    )

    for (const dir of nestedDirs) {
      memoryFiles.push(
        ...(await getMemoryFilesForNestedDirectory(
          dir,
          filePath,
          processedPaths,
        )),
      )
    }

    for (const dir of cwdLevelDirs) {
      memoryFiles.push(
        ...(await getConditionalRulesForCwdLevelDirectory(
          dir,
          filePath,
          processedPaths,
        )),
      )
    }

    // Memories carrying `paths:` ride the same lane as a path-scoped rule —
    // same trigger, same once-per-session dedupe, same reset on compaction.
    // The rule loaders above share `processedPaths` with this call, so a file
    // reached twice in one trigger is still attached once.
    memoryFiles.push(
      ...(await getPathScopedMemoryFiles(filePath, processedPaths)),
    )

    attachments.push(
      ...memoryFilesToAttachments(
        await dropCopiesInContext(memoryFiles, toolUseContext),
        toolUseContext,
        filePath,
      ),
    )
  } catch (error) {
    logError(error)
  }

  return attachments
}

export async function getNestedMemoryAttachments(
  toolUseContext: ToolUseContext,
): Promise<Attachment[]> {
  if (
    !toolUseContext.nestedMemoryAttachmentTriggers ||
    toolUseContext.nestedMemoryAttachmentTriggers.size === 0
  ) {
    return []
  }

  const appState = toolUseContext.getAppState()
  const attachments: Attachment[] = []

  for (const filePath of toolUseContext.nestedMemoryAttachmentTriggers) {
    const nestedAttachments = await getNestedMemoryAttachmentsForFile(
      filePath,
      toolUseContext,
      appState,
    )
    attachments.push(...nestedAttachments)
  }

  toolUseContext.nestedMemoryAttachmentTriggers.clear()

  return attachments
}
