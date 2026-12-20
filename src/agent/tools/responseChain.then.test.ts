// A `then` check that failed stops the calls behind it in the same response,
// whichever tool carried it. Refactor took `then` in #404 with the shape Patch
// and Edit return (`{ ...output, then }`), but the chain read `thenFailed`
// only under the names of the two tools that had it first, so a commit sent
// behind a Refactor whose check came back red still ran.
import { describe, expect, test } from 'bun:test'
import type { Message } from 'src/shared/types/message.js'
import {
  type ChainCall,
  createResponseChain,
  isFailedResult,
  skippedCallText,
} from 'src/agent/tools/responseChain.js'
import { APPLY_PATCH_TOOL_NAME } from 'src/tools/ApplyPatchTool/prompt.js'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import { RefactorTool } from 'src/tools/RefactorTool/RefactorTool.js'
import { FILE_WRITE_TOOL_NAME } from 'src/tools/FileWriteTool/prompt.js'
import { FileWriteTool } from 'src/tools/FileWriteTool/FileWriteTool.js'
import { type ThenRun, thenFailed } from 'src/tools/shared/editThen/editThenShape.js'

function call(name: string, readOnly = false, id = `toolu_${name}`): ChainCall {
  return { id, name, readOnly, description: `${name}(x)` }
}

function result(id: string, opts: { isError?: boolean; data?: unknown } = {}): Message {
  return {
    type: 'user',
    uuid: `u-${id}`,
    timestamp: '2026-12-20T00:00:00.000Z',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: id,
          content: 'out',
          ...(opts.isError ? { is_error: true } : {}),
        },
      ],
    },
    toolUseResult: opts.data,
  } as Message
}

const RED_RUN: ThenRun = { command: 'bun test', ran: true, exitCode: 1, output: ' 1 fail\n' }
const GREEN_RUN: ThenRun = { command: 'bun test', ran: true, exitCode: 0, output: ' 3 pass\n' }

/** What RefactorTool.call returns for an applied rename: the engine's output plus the `then` runs. */
function refactorResult(then: ThenRun[] | undefined) {
  return {
    type: 'apply' as const,
    symbol: 'oldName',
    replacement: 'newName',
    files: [],
    siteCount: 0,
    excluded: 0,
    ...(then && { then }),
  }
}

describe('a Refactor whose `then` check failed', () => {
  test('is a failure', () => {
    const c = call(REFACTOR_TOOL_NAME)
    expect(isFailedResult(c, result(c.id, { data: refactorResult([RED_RUN]) }))).toBe(true)
  })

  test('skips the commit and the test run sent after it, naming the Refactor', () => {
    const chain = createResponseChain()
    const refactor = { ...call(REFACTOR_TOOL_NAME), description: 'Refactor' }
    chain.observe(refactor, result(refactor.id, { data: refactorResult([RED_RUN]) }))
    expect(chain.failure).toBe('Refactor')
    expect(chain.skipText(call('Git'))).toBe(skippedCallText(call('Git'), 'Refactor'))
    expect(chain.skipText(call('Bash'))).toBe(skippedCallText(call('Bash'), 'Refactor'))
    // What the guard never stops, whatever failed.
    expect(chain.skipText(call('Git', true))).toBeNull()
    expect(chain.skipText(call('Read', true))).toBeNull()
  })

  test('is read the same way the Patch and Edit results are', () => {
    for (const name of [APPLY_PATCH_TOOL_NAME, FILE_EDIT_TOOL_NAME]) {
      const c = call(name)
      const message = result(c.id, { data: refactorResult([RED_RUN]) })
      expect(isFailedResult(c, message)).toBe(true)
      const chain = createResponseChain()
      chain.observe(c, message)
      expect(chain.failure).toBe(`${name}(x)`)
      expect(chain.skipText(call('Bash'))).toBe(skippedCallText(call('Bash'), `${name}(x)`))
      expect(chain.skipText(call('Git'))).not.toBeNull()
    }
  })

  test('breaks nothing when its check passed, or when it carries none', () => {
    const c = call(REFACTOR_TOOL_NAME)
    expect(isFailedResult(c, result(c.id, { data: refactorResult([GREEN_RUN]) }))).toBe(false)
    expect(isFailedResult(c, result(c.id, { data: refactorResult(undefined) }))).toBe(false)
  })

  // The real tool is never read-only, so the chain looks at its result at all;
  // the result carries the runs in the shape thenFailed reads; and a red check
  // is not an `is_error` result, so `then` is the only way the chain can learn
  // of it.
  test('comes from the real tool in the shape the chain reads', () => {
    const data = refactorResult([RED_RUN])
    expect(RefactorTool.name).toBe(REFACTOR_TOOL_NAME)
    expect(RefactorTool.isReadOnly()).toBe(false)
    expect(thenFailed(data)).toBe(true)
    const block = RefactorTool.mapToolResultToToolResultBlockParam(data as never, 'toolu_refactor')
    expect(String(block.content)).toContain('$ bun test\n1 fail\nExit code 1')
    expect('is_error' in block).toBe(false)
  })
})

// Write took `then` after the chain stopped reading a list of names, so it
// needed no entry anywhere for its red check, or for a command a hook
// blocked, to stop the commit behind it.
describe('a Write whose `then` check did not pass', () => {
  const writeResult = (then: ThenRun[]) => ({
    type: 'create' as const,
    filePath: '/repo/a.ts',
    content: 'x',
    structuredPatch: [],
    originalFile: null,
    then,
  })
  const BLOCKED_RUN: ThenRun = { command: 'bun test', ran: false, exitCode: null, output: '', blocked: true, notRun: 'a PreToolUse hook denied it (no)' }

  test('stops the commit after it, failed or blocked', () => {
    for (const run of [RED_RUN, BLOCKED_RUN]) {
      const write = call(FILE_WRITE_TOOL_NAME)
      const chain = createResponseChain()
      chain.observe(write, result(write.id, { data: writeResult([run]) }))
      expect(chain.skipText(call('Git'))).toBe(skippedCallText(call('Git'), `${FILE_WRITE_TOOL_NAME}(x)`))
    }
    const green = call(FILE_WRITE_TOOL_NAME)
    expect(isFailedResult(green, result(green.id, { data: writeResult([GREEN_RUN]) }))).toBe(false)
  })

  test('comes from the real tool in that shape, and is no `is_error` result', () => {
    expect(FileWriteTool.isReadOnly({ file_path: '/repo/a.ts', content: 'x' })).toBe(false)
    const block = FileWriteTool.mapToolResultToToolResultBlockParam(writeResult([RED_RUN]), 'toolu_write')
    expect(String(block.content)).toContain('$ bun test\n1 fail\nExit code 1')
    expect('is_error' in block).toBe(false)
  })
})
