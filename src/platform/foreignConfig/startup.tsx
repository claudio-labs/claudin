/**
 * The startup question in a project set up for several other agents: which
 * one's config to read (`harness`), asked once per person and project.
 *
 * It runs after the trust dialog, so nothing is written into a folder before
 * it is trusted, and after the commands and agents have loaded, which is why
 * a choice hands back both read again.
 */
import * as React from 'react'

import type { Command } from 'src/commands/commands.js'
import {
  estimateAllTokens,
  harnessesToOffer,
  saveHarness,
} from 'src/platform/foreignConfig/harnesses.js'
import { reloadStartupSurfaces } from 'src/platform/foreignConfig/refresh.js'
import { HarnessPicker } from 'src/platform/foreignConfig/ui/HarnessPicker.js'
import type { Harness } from 'src/platform/import/types.js'
import { logError } from 'src/shared/log.js'
import type {
  AgentDefinition,
  AgentDefinitionsResult,
} from 'src/tools/AgentTool/loadAgentsDir.js'

/** Shows one setup dialog and resolves with what it reports (`showSetupDialog`). */
export type ShowDialog = <T>(
  render: (done: (result: T) => void) => React.ReactNode,
) => Promise<T>

export type StartupSurfaces = {
  commands: Command[]
  agentDefinitions: AgentDefinitionsResult
}

/**
 * Asks when the project needs it, and on a choice saves it and returns the
 * commands and agents read again. Null when nothing changed: no question, Esc
 * (decided later, so this session reads every agent and the next one asks
 * again), a project that could not be read, or a save that failed.
 */
export async function askHarnessAtStartup(
  showDialog: ShowDialog,
  cwd: string,
  projectRoot: string,
  cliAgents: readonly AgentDefinition[],
): Promise<StartupSurfaces | null> {
  let harnesses: Awaited<ReturnType<typeof harnessesToOffer>>
  try {
    harnesses = await harnessesToOffer(cwd, projectRoot)
  } catch (error) {
    // The question is optional; a project it cannot read starts without it.
    logError(error)
    return null
  }
  if (!harnesses) return null
  const allTokens = estimateAllTokens(cwd, harnesses)
  const choice = await showDialog<Harness | null>(done => (
    <HarnessPicker
      cwd={cwd}
      harnesses={harnesses}
      allTokens={allTokens}
      cancelLabel="decide later"
      onChoose={done}
      onCancel={() => done(null)}
    />
  ))
  if (choice === null) return null
  const error = saveHarness(choice)
  if (error) {
    // Unsaved, the choice cannot hold: the readers take it from the settings.
    logError(error)
    return null
  }
  return reloadStartupSurfaces(cwd, cliAgents)
}
