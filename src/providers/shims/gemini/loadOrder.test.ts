// A suite that is the first to load the provider graph must load it whole.
// models.ts importing backend.ts closed a cycle (effort → reasoningCatalog →
// ollamaModelInfo → providerDiscovery → gemini/models → gemini/backend → … →
// tools.ts → AgentTool) in which AgentTool read EFFORT_LEVELS before effort.ts
// had defined it; in a full run another file had loaded the graph first, so
// only a suite run on its own showed it. Each suite runs in its own process.

import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')

const SUITES = [
  'src/providers/shims/gemini/providerNeutrality.invariant.test.ts',
  'src/providers/model/opus55.test.ts',
]

describe('suites that load the provider graph first', () => {
  for (const suite of SUITES) {
    test(`${suite} loads on its own`, () => {
      const run = spawnSync(process.execPath, ['test', suite], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 120_000 })
      const output = `${run.stdout}\n${run.stderr}`
      expect(output).not.toContain('before initialization')
      expect(run.status).toBe(0)
    }, 130_000)
  }
})
