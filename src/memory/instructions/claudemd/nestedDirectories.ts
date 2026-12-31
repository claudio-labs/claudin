import ignore from 'ignore'
import { dirname, isAbsolute, join } from 'path'
import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import {
  getManagedClaudeRulesDir,
  getUserClaudeRulesDir,
} from 'src/platform/config/config.js'
import { getFsImplementation } from 'src/shared/fs/fsOperations.js'
import type { MemoryType } from 'src/memory/memdir/types.js'
import { getProjectInstructionFilePath } from 'src/memory/instructions/projectInstructions.js'
import { foreignInstructionFiles } from 'src/platform/foreignConfig/inPlace.js'
import { isSettingSourceEnabled } from 'src/platform/settings/constants.js'
import {
  hashesOf,
  processRulesBesideOwn,
} from 'src/memory/instructions/claudemd/foreignRules.js'
import {
  type ForeignRulesFilter,
  processMdRules,
  processMemoryFile,
} from 'src/memory/instructions/claudemd/processing.js'
import type { MemoryFileInfo } from 'src/memory/instructions/claudemd/types.js'
import { relativeAcrossCheckouts } from 'src/vcs/git/checkouts.js'

/**
 * Gets managed and user conditional rules that match the target path.
 * This is the first phase of nested memory loading.
 *
 * @param targetPath The target file path to match against glob patterns
 * @param processedPaths Set of already processed file paths (will be mutated)
 * @returns Array of MemoryFileInfo objects for matching conditional rules
 */
export async function getManagedAndUserConditionalRules(
  targetPath: string,
  processedPaths: Set<string>,
): Promise<MemoryFileInfo[]> {
  const result: MemoryFileInfo[] = []

  // Process Managed conditional .claudin/rules/*.md files
  const managedClaudeRulesDir = getManagedClaudeRulesDir()
  result.push(
    ...(await processConditionedMdRules(
      targetPath,
      managedClaudeRulesDir,
      'Managed',
      processedPaths,
      false,
    )),
  )

  if (isSettingSourceEnabled('userSettings')) {
    // Process User conditional .claudin/rules/*.md files
    const userClaudeRulesDir = getUserClaudeRulesDir()
    result.push(
      ...(await processConditionedMdRules(
        targetPath,
        userClaudeRulesDir,
        'User',
        processedPaths,
        true,
      )),
    )
  }

  return result
}

/**
 * Gets memory files for a single nested directory (between CWD and target).
 * Loads the root project instruction file, unconditional rules, and conditional rules for that directory.
 *
 * @param dir The directory to process
 * @param targetPath The target file path (for conditional rule matching)
 * @param processedPaths Set of already processed file paths (will be mutated)
 * @returns Array of MemoryFileInfo objects
 */
export async function getMemoryFilesForNestedDirectory(
  dir: string,
  targetPath: string,
  processedPaths: Set<string>,
): Promise<MemoryFileInfo[]> {
  const result: MemoryFileInfo[] = []

  // Process project memory files (AGENTS.md first, otherwise CLAUDE.md, plus .claudin/CLAUDE.md)
  if (isSettingSourceEnabled('projectSettings')) {
    const projectPath = getProjectInstructionFilePath(
      dir,
      getFsImplementation().existsSync,
      dir => foreignInstructionFiles(dir),
    )
    result.push(
      ...(await processMemoryFile(
        projectPath,
        'Project',
        processedPaths,
        false,
      )),
    )
    const dotClaudePath = join(dir, '.claudin', 'CLAUDE.md')
    result.push(
      ...(await processMemoryFile(
        dotClaudePath,
        'Project',
        processedPaths,
        false,
      )),
    )
  }

  // Process local memory file (CLAUDE.local.md)
  if (isSettingSourceEnabled('localSettings')) {
    const localPath = join(dir, 'CLAUDE.local.md')
    result.push(
      ...(await processMemoryFile(localPath, 'Local', processedPaths, false)),
    )
  }

  const rulesDir = join(dir, '.claudin', 'rules')

  // Process project unconditional .claudin/rules/*.md files, which were not eagerly loaded
  // Use a separate processedPaths set to avoid marking conditional rule files as processed
  const unconditionalProcessedPaths = new Set(processedPaths)
  result.push(
    ...(await processMdRules({
      rulesDir,
      type: 'Project',
      processedPaths: unconditionalProcessedPaths,
      includeExternal: false,
      conditionalRule: false,
    })),
  )

  // Process project conditional .claudin/rules/*.md files
  result.push(
    ...(await processConditionedMdRules(
      targetPath,
      rulesDir,
      'Project',
      processedPaths,
      false,
    )),
  )

  // Then other agents' rules at this directory, after ours
  const seenHashes = hashesOf(result)
  result.push(
    ...(await processRulesBesideOwn({
      dir,
      type: 'Project',
      processedPaths: unconditionalProcessedPaths,
      includeExternal: false,
      conditionalRule: false,
      seenHashes,
    })),
  )
  result.push(
    ...(await processConditionedForeignRules(
      targetPath,
      dir,
      processedPaths,
      seenHashes,
    )),
  )

  // processedPaths must be seeded with unconditional paths for subsequent directories
  for (const path of unconditionalProcessedPaths) {
    processedPaths.add(path)
  }

  return result
}

/**
 * Gets conditional rules for a CWD-level directory (from root up to CWD).
 * Only processes conditional rules since unconditional rules are already loaded eagerly.
 *
 * @param dir The directory to process
 * @param targetPath The target file path (for conditional rule matching)
 * @param processedPaths Set of already processed file paths (will be mutated)
 * @returns Array of MemoryFileInfo objects
 */
export async function getConditionalRulesForCwdLevelDirectory(
  dir: string,
  targetPath: string,
  processedPaths: Set<string>,
): Promise<MemoryFileInfo[]> {
  const rulesDir = join(dir, '.claudin', 'rules')
  const own = await processConditionedMdRules(
    targetPath,
    rulesDir,
    'Project',
    processedPaths,
    false,
  )
  return [
    ...own,
    ...(await processConditionedForeignRules(
      targetPath,
      dir,
      processedPaths,
      hashesOf(own),
    )),
  ]
}

/**
 * Other agents' conditional rules at `dir` that match `targetPath`. Their
 * `paths` globs are relative to `dir`, the directory that holds `.claude/`
 * or `.cursor/`, the way ours are relative to the one that holds `.claudin/`.
 */
async function processConditionedForeignRules(
  targetPath: string,
  dir: string,
  processedPaths: Set<string>,
  seenHashes: Set<string>,
): Promise<MemoryFileInfo[]> {
  const rules = await processRulesBesideOwn({
    dir,
    type: 'Project',
    processedPaths,
    includeExternal: false,
    conditionalRule: true,
    seenHashes,
  })
  return rules.filter(file => ruleGlobsMatch(file, dir, targetPath))
}

/**
 * Processes all .md files in the .claudin/rules/ directory and its subdirectories,
 * filtering to only include files with frontmatter paths that match the target path
 * @param targetPath The file path to match against frontmatter glob patterns
 * @param rulesDir The path to the rules directory
 * @param type Type of memory file (User, Project, Local)
 * @param processedPaths Set of already processed file paths
 * @param includeExternal Whether to include external files
 * @returns Array of MemoryFileInfo objects that match the target path
 */
export async function processConditionedMdRules(
  targetPath: string,
  rulesDir: string,
  type: MemoryType,
  processedPaths: Set<string>,
  includeExternal: boolean,
  foreign?: ForeignRulesFilter,
): Promise<MemoryFileInfo[]> {
  const conditionedRuleMdFiles = await processMdRules({
    rulesDir,
    type,
    processedPaths,
    includeExternal,
    conditionalRule: true,
    ...(foreign ? { foreign } : {}),
  })

  // For Project rules: glob patterns are relative to the directory containing .claudin
  // For Managed/User rules: glob patterns are relative to the original CWD
  const baseDir =
    type === 'Project'
      ? dirname(dirname(rulesDir)) // Parent of .claudin
      : getOriginalCwd() // Project root for managed/user rules

  // Filter to only include files whose globs patterns match the targetPath
  return conditionedRuleMdFiles.filter(file =>
    ruleGlobsMatch(file, baseDir, targetPath),
  )
}

/**
 * Whether a conditional rule's `paths` globs, relative to `baseDir`, match
 * `targetPath`. The user's own rules are relative to the session's checkout,
 * and hold for a file in another one, a sub-agent's worktree say.
 */
function ruleGlobsMatch(
  file: MemoryFileInfo,
  baseDir: string,
  targetPath: string,
): boolean {
  if (!file.globs || file.globs.length === 0) {
    return false
  }

  const relativePath = isAbsolute(targetPath)
    ? relativeAcrossCheckouts(baseDir, targetPath)
    : targetPath
  // ignore() throws on empty strings, paths escaping the base (../),
  // and absolute paths (Windows cross-drive relative() returns absolute).
  // Files outside baseDir can't match baseDir-relative globs anyway.
  if (
    !relativePath ||
    relativePath.startsWith('..') ||
    isAbsolute(relativePath)
  ) {
    return false
  }
  return ignore().add(file.globs).ignores(relativePath)
}
