/**
 * Runs the selected adapters and merges what they find into one plan.
 *
 * The only thing this adds on top of the adapters is collision handling. Two
 * agents can both define an MCP server called `github`, or both want to write
 * `commands/review.md`. The first agent in the caller's order wins — that is
 * the order the user checked them in — and every later claim becomes a
 * `conflict` row naming the winner, so nothing is silently dropped.
 */
import { existsSync } from 'fs'
import { dirname } from 'path'

import { getProjectInstructionFilePath } from 'src/memory/instructions/projectInstructions.js'
import { foreignInstructionFiles } from 'src/platform/foreignConfig/inPlace.js'
import { getAdapter } from 'src/platform/import/registry.js'
import {
  emptyPlan,
  type CollectContext,
  type ForeignAgentId,
  type ImportArtifact,
  type ImportArtifactKind,
  type ImportPlan,
} from 'src/platform/import/types.js'
import { logError } from 'src/shared/log.js'
import { plural } from 'src/shared/text/stringUtils.js'

/**
 * What makes two artifacts the same thing. Files collide on their destination
 * path; an MCP server collides on its name within a scope, because the name is
 * the key it is stored under rather than a path.
 */
export function artifactKey(artifact: ImportArtifact): string {
  switch (artifact.kind) {
    case 'mcpServer':
      return `mcpServer:${artifact.scope}:${artifact.name}`
    case 'settingsKey':
      return `settingsKey:${artifact.scope}:${artifact.key}`
    case 'providerHint':
      return `providerHint:${artifact.provider}:${artifact.baseUrl}:${artifact.model}`
    default:
      return `${artifact.kind}:${artifact.destination}`
  }
}

function dedupe(
  artifacts: ImportArtifact[],
  labelFor: (id: ForeignAgentId) => string,
): ImportArtifact[] {
  const winners = new Map<string, ImportArtifact>()
  return artifacts.map(artifact => {
    const key = artifactKey(artifact)
    const winner = winners.get(key)
    if (!winner) {
      winners.set(key, artifact)
      return artifact
    }
    return {
      ...artifact,
      status: 'conflict' as const,
      statusReason: `also provided by ${labelFor(winner.agent)}, which was selected first`,
    }
  })
}

/**
 * What an enabled agent's project already contributes in place
 * (`src/platform/foreignConfig/`), by the word the note counts it with.
 * Copying it as well would load it twice and leave two copies to keep in step.
 */
const READ_IN_PLACE: Partial<Record<ImportArtifactKind, string>> = {
  rule: 'rule',
  command: 'command',
  agent: 'agent',
  skillDir: 'skill',
  skill: 'skill',
  instructions: 'instruction file',
}

function readInPlaceNote(id: ForeignAgentId, skipped: ImportArtifact[]): string {
  const counts = new Map<string, number>()
  for (const artifact of skipped) {
    const word = READ_IN_PLACE[artifact.kind]!
    counts.set(word, (counts.get(word) ?? 0) + 1)
  }
  const what = [...counts]
    .map(([word, count]) => `${count} ${plural(count, word)}`)
    .join(', ')
  return `${what} read in place from this project, not copied — leave "${id}" out of foreignAgents to import them`
}

/**
 * Whether an artifact is already read in place. An instruction file only is
 * when the root chain picks it: the chain loads one file per directory, so a
 * GEMINI.md beside a CLAUDE.md is not loaded and stays importable.
 */
function isReadInPlace(
  artifact: ImportArtifact,
  readInPlace: readonly ForeignAgentId[],
): boolean {
  if (artifact.scope !== 'project' || !(artifact.kind in READ_IN_PLACE)) {
    return false
  }
  if (artifact.kind !== 'instructions') return true
  return (
    getProjectInstructionFilePath(dirname(artifact.source), existsSync, dir =>
      foreignInstructionFiles(dir, readInPlace),
    ) === artifact.source
  )
}

export async function collectImportPlan(
  ctx: CollectContext,
  agentIds: readonly ForeignAgentId[],
  /** The agents whose project config is read in place, so not offered. */
  readInPlace: readonly ForeignAgentId[] = [],
): Promise<ImportPlan> {
  const merged = emptyPlan()
  const labels = new Map<ForeignAgentId, string>()

  for (const id of agentIds) {
    const adapter = getAdapter(id)
    if (!adapter) continue
    labels.set(id, adapter.label)
    try {
      const plan = await adapter.collect(ctx)
      const skipped = readInPlace.includes(id)
        ? plan.artifacts.filter(artifact => isReadInPlace(artifact, readInPlace))
        : []
      merged.artifacts.push(
        ...plan.artifacts.filter(artifact => !skipped.includes(artifact)),
      )
      if (skipped.length > 0) {
        merged.notImportable.push({
          agent: id,
          label: 'project config',
          detail: readInPlaceNote(id, skipped),
        })
      }
      merged.notImportable.push(...plan.notImportable)
      merged.warnings.push(...plan.warnings)
    } catch (e: unknown) {
      // One unreadable agent must not take the whole import down with it.
      logError(e)
      merged.warnings.push(
        `${adapter.label}: could not be read (${e instanceof Error ? e.message : String(e)})`,
      )
    }
  }

  merged.artifacts = dedupe(merged.artifacts, id => labels.get(id) ?? id)
  return merged
}
