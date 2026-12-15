// agentInputSchema.ts loaded first, in a process of its own. The schemas moved
// out of AgentTool.tsx (dfa8dc56) and kept a value import of agentToolUtils.ts,
// whose imports reach back into AgentTool.tsx; buildTool there reads the
// schemas while this module is still initialising, so importing it before
// AgentTool.tsx threw "Cannot access 'inputSchema' before initialization".
// Production enters through AgentTool.tsx, so only a fresh process shows it:
// inside the runner another suite has usually loaded the tool already.
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { expect, test } from 'bun:test'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')

test('agentInputSchema loads on its own, ahead of AgentTool.tsx', () => {
  const r = spawnSync(
    'bun',
    [
      '--preload',
      './src/stubs/test-preload.ts',
      '-e',
      "const m = await import('src/tools/AgentTool/agentInputSchema.js'); console.log(typeof m.inputSchema)",
    ],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000 },
  )
  expect(r.stderr).not.toContain('before initialization')
  expect({ status: r.status, stdout: r.stdout.trim() }).toEqual({ status: 0, stdout: 'function' })
})
