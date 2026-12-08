/**
 * Other agents' rules, read in place right after `.claudin/rules` at the same
 * directory.
 *
 * Two lanes (`src/platform/foreignConfig/inPlace.ts`): a rules directory
 * already in our format (`.claude/rules`) goes through `processMdRules` like
 * ours does, so nesting, symlinks and `paths:` behave the same; a rule in
 * another format (Cursor's `.mdc`) arrives translated and is parsed from the
 * translation. Either way a rule our own directory already has at the same
 * relative path is shadowed, and one with the bytes of a rule already loaded
 * is a copy, so a project that carries one rule for several agents loads it
 * once.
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
 * The rules other agents keep at `dir`. `conditionalRule` picks the same half
 * `processMdRules` does: rules without `paths` at load time, rules with
 * `paths` when a file they may match is read.
 */
export async function processForeignRules({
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
  const result: MemoryFileInfo[] = []

  for (const { path } of verbatimDirsAt(dir, 'rules')) {
    result.push(
      ...(await processMdRules({
        rulesDir: path,
        type,
        processedPaths,
        includeExternal,
        conditionalRule,
        foreign: { shadowedBy: ownRulesDir, prefix: '', seenHashes },
      })),
    )
  }

  for (const item of translatedAt(dir).items) {
    if (item.kind !== 'rule') continue
    const normalized = normalizePathForComparison(item.source)
    if (processedPaths.has(normalized) || isClaudeMdExcluded(item.source, type)) {
      continue
    }
    const own = join(ownRulesDir, `${item.name}.md`)
    if (existsSync(own)) {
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
