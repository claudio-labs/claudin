// Found by the 12-20 review round, red before its fix: the note that says why
// a `then` was dropped was kept per agent context (editThen.ts skipNotes, keyed
// on readFileState) on the premise that "Patch and Edit are not
// concurrency-safe, so between one's resolveInput and its call no other edit
// resolves". A WaitFor whose `then` only reads IS concurrency-safe, so two of
// them in one response run side by side (toolOrchestration.ts,
// runToolsConcurrently) on the same readFileState. Driven in an order that
// interleaving allows: A resolves (its `then` dropped), B resolves, B's wait
// ends first — B reported A's reason, and A nothing about its dropped
// commands. Each call's context carries its tool_use id, as the harness gives
// it to both resolveInput and call().
import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js'
import { makePermissionContext, resetPermissionState } from 'src/tools/BashTool/__testutils__/permissionContext.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import { WaitForTool } from 'src/tools/WaitForTool/WaitForTool.js'

beforeAll(() => {
  ;(globalThis as unknown as { MACRO: { VERSION: string } }).MACRO = { VERSION: 'test' }
})
afterEach(() => resetPermissionState())

function context(): ToolUseContext {
  // `cat` is denied by a rule, so A's read-only `then` is dropped with a note.
  const toolPermissionContext = makePermissionContext({ deny: ['Bash(cat:*)'] })
  return {
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(10),
    options: { isNonInteractiveSession: false },
    getAppState: () => ({ toolPermissionContext, sessionHooks: new Map() }),
    setAppState: () => {},
  } as unknown as ToolUseContext
}

describe('two concurrent waits, one agent context', () => {
  test("each result carries its own call's note: A says why its `then` was dropped, B nothing", async () => {
    const ctx = context()
    const ctxA = { ...ctx, toolUseId: 'toolu_a' }
    const ctxB = { ...ctx, toolUseId: 'toolu_b' }
    const a = { command: 'echo a', until: 'a', description: 'a', then: ['cat a.log'] }
    const b = { command: 'echo b', until: 'b', description: 'b' }
    // Both read-only: the orchestrator puts them in one concurrent batch.
    expect(WaitForTool.isConcurrencySafe(a)).toBe(true)
    expect(WaitForTool.isConcurrencySafe(b)).toBe(true)

    const pendingA = WaitForTool.resolveInput!(a, ctxA)
    const resolvedB = await WaitForTool.resolveInput!(b, ctxB)
    const resolvedA = await pendingA
    if (!resolvedA.ok || !resolvedB.ok) throw new Error('resolve failed')
    expect('then' in resolvedA.input).toBe(false) // A's `then` was dropped

    const resultB = await WaitForTool.call(resolvedB.input, ctxB)
    const resultA = await WaitForTool.call(resolvedA.input, ctxA)
    // Expected: A says why its `then` did not run; B says nothing about `then`.
    expect(resultB.data.thenNote).toBeUndefined()
    expect(resultA.data.thenNote).toContain('denied by a permission rule')
  })
})
