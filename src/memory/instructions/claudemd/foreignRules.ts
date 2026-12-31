/**
 * The rules a directory has besides its own `.claudin/rules`, read right after
 * them: the main checkout's, when git keeps those out of a worktree
 * (worktreeConfig.ts), then other agents', read in place.
 *
 * Other agents' come in two lanes (`src/platform/foreignConfig/inPlace.ts`): a
 * rules directory already in our format (`.claude/rules`) goes through
 * `processMdRules` like ours does, so nesting, symlinks and `paths:` behave
 * the same; a rule in another format (Cursor's `.mdc`) arrives translated and
 * is parsed from the translation. Whatever its source, a rule our own
 * directory already has at the same relative path is shadowed, and one with
 * the bytes of a rule already loaded is a copy, so a project that carries one
 * rule for several agents loads it once.
 */
import { existsSync } from 'fs'
import { join } from 'path'

import type { MemoryType } from 'src/memory/memdir/types.js'
import { isClaudeMdExcluded } from 'src/memory/instructions/claudemd/exclusions.js'
import { parseMemoryFileContent } from 'src/memory/instructions/claudemd/parsing.js'
import {
  memoryFileHash,
  processMdRules,
} from 'src/memory/instructions/claudemd/processing.js'
import type { MemoryFileInfo } from 'src/memory/instructions/claudemd/types.js'
import { sharedConfigDir } from 'src/memory/instructions/worktreeConfig.js'
import { contentHash } from 'src/platform/foreignConfig/dedupe.js'
import {
  translatedAt,
  verbatimDirsAt,
} from 'src/platform/foreignConfig/inPlace.js'
import { logForDebugging } from 'src/shared/debug.js'
import { normalizePathForComparison } from 'src/shared/fs/file.js'

/** The digests of files already loaded, for the copy check. */
export function hashesOf(files: readonly MemoryFileInfo[]): Set<string> {
  return new Set(files.map(memoryFileHash))
}

/**
 * The rules at `dir` that are not in its own `.claudin/rules`.
 * `conditionalRule` picks the same half `processMdRules` does: rules without
 * `paths` at load time, rules with `paths` when a file they may match is read.
 */
export async function processRulesBesideOwn({
  dir,
  type,
  processedPaths,
  includeExternal,
  conditionalRule,
  seenHashes,
}: {
  dir: string
  type: MemoryType
  processedPaths: Set<string>
  includeExternal: boolean
  conditionalRule: boolean
  seenHashes: Set<string>
}): Promise<MemoryFileInfo[]> {
  const ownRulesDir = join(dir, '.claudin', 'rules')
  const sharedRulesDir = sharedConfigDir(dir, 'rules')
  const ours = sharedRulesDir === null ? [ownRulesDir] : [ownRulesDir, sharedRulesDir]
  const result: MemoryFileInfo[] = []

  for (const [path, shadowedBy] of [
    ...(sharedRulesDir === null ? [] : [[sharedRulesDir, [ownRulesDir]] as const]),
    ...verbatimDirsAt(dir, 'rules').map(foreign => [foreign.path, ours] as const),
  ]) {
    result.push(
      ...(await processMdRules({
        rulesDir: path,
        type,
        processedPaths,
        includeExternal,
        conditionalRule,
        foreign: { shadowedBy, prefix: '', seenHashes },
      })),
    )
  }

  for (const item of translatedAt(dir).items) {
    if (item.kind !== 'rule') continue
    const normalized = normalizePathForComparison(item.source)
    if (processedPaths.has(normalized) || isClaudeMdExcluded(item.source, type)) {
      continue
    }
    const own = ours.map(rulesDir => join(rulesDir, `${item.name}.md`)).find(path => existsSync(path))
    if (own) {
      logForDebugging(`[foreign-config] shadow: ${item.source} (kept ${own})`)
      continue
    }
    const { info } = parseMemoryFileContent(item.markdown, item.source, type)
    if (!info || !info.content.trim()) continue
    if (conditionalRule ? !info.globs : info.globs) continue
    processedPaths.add(normalized)
    const hash = contentHash(item.markdown)
    if (seenHashes.has(hash)) {
      logForDebugging(`[foreign-config] copy: ${item.source}`)
      continue
    }
    seenHashes.add(hash)
    result.push(info)
  }

  return result
}
