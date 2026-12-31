// `then` on WaitFor (CLAUDIN_WAITFOR_THEN): what follows a wait — the `tail`
// of the log it was watching, say — runs once it ends, in the same call. The
// commands go through the runner the edit tools use (editThen.ts, its own
// suites); pinned here is the WaitFor half: the read-only verdict, the
// classifier input, the permission fold and drop, and which commands run for
// each way a wait can end.
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { makePermissionContext, resetPermissionState } from 'src/tools/BashTool/__testutils__/permissionContext.js'
import { processToolResultBlock } from 'src/agent/tools/toolResultStorage.js'
import { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js'
import * as editThenModule from 'src/tools/shared/editThen/editThen.js'
import { MAX_THEN_COMMANDS, type ThenRun } from 'src/tools/shared/editThen/editThenShape.js'
import { ONE_CUT_ABOVE_CHARS } from 'src/tools/shared/outputFilter/Bash/floor.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import { WaitForTool } from 'src/tools/WaitForTool/WaitForTool.js'

beforeAll(() => {
  ;(globalThis as unknown as { MACRO: { VERSION: string } }).MACRO = { VERSION: 'test' }
})

let dir = ''
const restores: Array<() => void> = []
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'waitfor-then-'))
})
afterEach(() => {
  while (restores.length > 0) restores.pop()!()
  resetPermissionState()
  rmSync(dir, { recursive: true, force: true })
})

/** A context whose rules allow `tail` and `make`, in default mode. */
function contextFor(abortController = new AbortController()): ToolUseContext {
  const toolPermissionContext = makePermissionContext({ allow: ['Bash(tail:*)', 'Bash(make:*)'], deny: ['Bash(rm:*)'] })
  return {
    abortController,
    readFileState: createFileStateCacheWithSizeLimit(10),
    options: { isNonInteractiveSession: false },
    getAppState: () => ({ toolPermissionContext, sessionHooks: new Map() }),
    setAppState: () => {},
  } as unknown as ToolUseContext
}

/** runThen replaced by a recorder that answers each command green. */
function recordRuns(): string[][] {
  const seen: string[][] = []
  const spy = spyOn(editThenModule, 'runThen').mockImplementation(async commands => {
    seen.push([...commands])
    const runs: ThenRun[] = commands.map(command => ({ command, ran: true, exitCode: 0, output: `ok ${command}` }))
    return { runs, messages: [], stopsTurn: false }
  })
  restores.push(() => spy.mockRestore())
  return seen
}

/** One of each shape a run takes, so a schema that drops a field fails the round trip. */
const EVERY_RUN_FIELD: ThenRun[] = [
  { command: 'bun test', ran: true, exitCode: 0, output: ' 3 pass\n' },
  { command: 'git status', ran: true, exitCode: 0, output: 'clean\n', rewrittenTo: 'rtk git status' },
  { command: 'make deploy', ran: false, exitCode: null, output: '', blocked: true, notRun: 'a PreToolUse hook denied it (no deploys)' },
  { command: 'tsc', ran: false, exitCode: null, output: '' },
  { command: 'lint', ran: false, exitCode: null, output: '', overLimit: true },
]

const LOG_TAIL = 'tail -5 build.log'
const DEPLOY = 'make deploy'

describe('what the gates read', () => {
  test("the field says what it runs after: the wait's end, not an edit", () => {
    const field = (WaitForTool.inputSchema as unknown as { shape: Record<string, { description?: string }> }).shape.then!
    expect(field.description).toStartWith('Up to 3 shell commands to run once the wait ends')
    expect(field.description).not.toContain('edit')
  })

  test('a wait whose `then` only reads stays read-only, and runs beside other calls; one that writes does not', () => {
    const wait = { command: 'cat x.out', description: 'd' }
    expect(WaitForTool.isReadOnly({ ...wait, then: [LOG_TAIL] })).toBe(true)
    expect(WaitForTool.isConcurrencySafe({ ...wait, then: [LOG_TAIL] })).toBe(true)
    expect(WaitForTool.isReadOnly({ ...wait, then: [LOG_TAIL, DEPLOY] })).toBe(false)
    expect(WaitForTool.isConcurrencySafe({ ...wait, then: [DEPLOY] })).toBe(false)
  })

  test('the classifier reads the wait, then each command', () => {
    expect(WaitForTool.toAutoClassifierInput({ command: 'cat x.out', description: 'd', then: [LOG_TAIL] })).toBe(
      'cat x.out\n\nthen, in order:\n$ tail -5 build.log',
    )
    expect(WaitForTool.toAutoClassifierInput({ command: 'cat x.out', description: 'd' })).toBe('cat x.out')
  })

  test('a command no rule allows is dropped in default mode, and the result says why', async () => {
    const context = contextFor()
    const resolved = await WaitForTool.resolveInput!({ command: 'true', description: 'd', then: ['npm publish'] }, context)
    expect(resolved).toEqual({ ok: true, input: { command: 'true', description: 'd' } })
    const { data } = await WaitForTool.call({ command: 'true', description: 'd', settle_s: 0 }, context)
    expect(data.thenNote).toBe('`npm publish` would need a permission prompt')
  })

  test('a command a rule denies denies the wait', async () => {
    const decision = await WaitForTool.checkPermissions({ command: 'cat x', description: 'd', then: ['rm -rf dist'] }, contextFor())
    expect(decision.behavior).toBe('deny')
  })

  test('the tool-use line names them', () => {
    const render = WaitForTool.renderToolUseMessage as (input: Record<string, unknown>) => string
    expect(render({ command: 'cat x.out', description: 'build', until: 'done', then: [LOG_TAIL] })).toBe(
      'build: cat x.out until /done/ · then tail -5 build.log',
    )
  })
})

describe('which commands run, for each way a wait ends', () => {
  test('a match runs them all, after the wait, and the result shows them after its status', async () => {
    const file = join(dir, 'x.out')
    writeFileSync(file, 'build done\n')
    const seen = recordRuns()
    const { data } = await WaitForTool.call(
      { command: `cat ${file}`, until: 'done', description: 'd', then: [LOG_TAIL, DEPLOY] },
      contextFor(),
    )
    expect(data.reason).toBe('match')
    expect(seen).toEqual([[LOG_TAIL, DEPLOY]])
    const text = WaitForTool.mapToolResultToToolResultBlockParam(data, 'tool-1').content as string
    expect(text).toMatch(/^build done\n\[WaitFor: match after [\d.]+s, 1 poll\]\n\n\$ tail -5 build\.log\nok tail/)
    expect(text).toEndWith('$ make deploy\nok make deploy')
  })

  test('a timeout runs only those that read, and lists the others as not run, with the reason', async () => {
    const seen = recordRuns()
    const { data } = await WaitForTool.call(
      { command: 'echo pending', until: 'done', timeout_s: 1, interval_s: 0.2, description: 'd', then: [DEPLOY, LOG_TAIL] },
      contextFor(),
    )
    expect(data.reason).toBe('timeout')
    expect(seen).toEqual([[LOG_TAIL]])
    expect(data.then).toEqual([
      { command: DEPLOY, ran: false, exitCode: null, output: '', notRun: 'the wait ended on timeout, and only commands that read run then' },
      { command: LOG_TAIL, ran: true, exitCode: 0, output: `ok ${LOG_TAIL}` },
    ])
  })

  test('with nothing that reads, nothing runs', async () => {
    const seen = recordRuns()
    const { data } = await WaitForTool.call(
      { command: 'echo pending', until: 'done', timeout_s: 1, interval_s: 0.2, description: 'd', then: [DEPLOY] },
      contextFor(),
    )
    expect(seen).toEqual([])
    expect(data.then?.map(run => run.ran)).toEqual([false])
  })

  test("the commands' hook messages come back as the call's", async () => {
    const stop = { type: 'attachment', attachment: { type: 'hook_stopped_continuation' } }
    const spy = spyOn(editThenModule, 'runThen').mockImplementation(async commands => ({
      runs: commands.map(command => ({ command, ran: true, exitCode: 0, output: '' })),
      messages: [stop as never],
      stopsTurn: true,
    }))
    restores.push(() => spy.mockRestore())
    const { newMessages } = await WaitForTool.call({ command: 'echo done', until: 'done', description: 'd', then: [LOG_TAIL] }, contextFor())
    expect(newMessages).toEqual([stop as never])
  })

  test('an aborted wait runs none', async () => {
    const seen = recordRuns()
    const abort = new AbortController()
    abort.abort()
    const { data } = await WaitForTool.call({ command: 'echo x', until: 'never', description: 'd', then: [LOG_TAIL] }, contextFor(abort))
    expect(data.reason).toBe('aborted')
    expect(seen).toEqual([])
    expect('then' in data).toBe(false)
  })

  test('the output schema keeps then and thenNote with every run field', () => {
    // The TUI renders a result through outputSchema.safeParse (UserToolSuccessMessage.tsx), which drops
    // what the schema does not list.
    const data = {
      output: 'x\n',
      matched: false,
      reason: 'timeout' as const,
      elapsedMs: 1000,
      polls: 3,
      exitCode: 0,
      then: EVERY_RUN_FIELD,
      thenNote: 'why they did not run',
    }
    expect(WaitForTool.outputSchema!.parse(data)).toEqual(data)
  })
})

describe('census 12-31: what the commands print comes back with the wait', () => {
  test('all of them, each as long as the Bash filter leaves whole', async () => {
    const lines = `${'·'.repeat(49)}\n`.repeat(ONE_CUT_ABOVE_CHARS / 50)
    const then: ThenRun[] = Array.from({ length: MAX_THEN_COMMANDS }, (_, i) => ({
      command: `tail run${i}.log`, ran: true, exitCode: 0, output: `${lines}last line of run${i}\n`,
    }))
    const wait = { output: 'done', matched: true, reason: 'match' as const, exitCode: 0, polls: 1, elapsedMs: 10, then }
    const { content } = await processToolResultBlock(WaitForTool, wait, 'toolu_wait_then')
    expect(content).toEndWith(`last line of run${MAX_THEN_COMMANDS - 1}`)
  })
})
