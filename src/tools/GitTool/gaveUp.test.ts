import { expect, test } from 'bun:test'
import { gitGaveUp } from 'src/tools/GitTool/gaveUp.js'
import { GitTool } from 'src/tools/GitTool/GitTool.js'
import type { GitStall } from 'src/tools/GitTool/types.js'

const ended = (stall?: Pick<GitStall, 'reason'>) => ({
  outcomes: [
    { command: 'git status', effectiveCommand: 'git status', exitCode: 0, output: 'clean', interrupted: false },
    { command: 'gh run watch 1', effectiveCommand: 'gh run watch 1', exitCode: 143, output: 'in progress', interrupted: false, ...(stall && { stall: { ranMs: 605_000, silentMs: 300_000, ...stall } }) },
  ],
  notRun: [],
})
/** What the model reads of it, which is all a sub-agent's messages keep. */
const textOf = (result: unknown) => String(GitTool.mapToolResultToToolResultBlockParam(result as never, 'g1').content)

test('a watch that stopped at its timeout or for want of output gave up, from its result and from its text', () => {
  for (const [stall, gaveUp] of [
    [{ reason: 'ceiling' }, true],
    [{ reason: 'idle' }, true],
    [{ reason: 'pending' }, false],
    [undefined, false],
  ] as const) {
    const result = ended(stall)
    expect({ stall, from: 'result', gaveUp: gitGaveUp(result, '') }).toEqual({ stall, from: 'result', gaveUp })
    expect({ stall, from: 'text', gaveUp: gitGaveUp(undefined, textOf(result)) }).toEqual({ stall, from: 'text', gaveUp })
  }
})
