// B2 of the 2026-11-29..12-01 census: a call carrying another tool's parameter
// (Grep `max_depth`, Glob `no_ignore`, Read `path`, Bash `name`) was refused
// with a bare "unexpected parameter" — 9 refusals, each followed by a guess.
// The refusal should name the tool that owns the parameter, derived from the
// schemas of the tools in the session. Driven through the real tool loop, where
// the schema refusal is built.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { runToolUse } from 'src/agent/tools/toolExecution.js'
import { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js'
import { AgentTool } from 'src/tools/AgentTool/AgentTool.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
// GlobTool re-exports GrepTool's renderer; loading it first keeps the import
// cycle in the order the tool registry loads them.
import { GlobTool } from 'src/tools/GlobTool/GlobTool.js'
import { GrepTool } from 'src/tools/GrepTool/GrepTool.js'
import { getEmptyToolPermissionContext, type Tool, type ToolUseContext } from 'src/tools/Tool.js'

// The permission path reaches MACRO.VERSION, which only the build defines.
const globals = globalThis as unknown as { MACRO?: { VERSION: string } }
const priorMacro = globals.MACRO
beforeAll(() => {
  globals.MACRO = { ...priorMacro, VERSION: priorMacro?.VERSION ?? 'test' }
})
afterAll(() => {
  if (priorMacro === undefined) delete globals.MACRO
  else globals.MACRO = priorMacro
})

function contextFor(tools: readonly Tool[]): ToolUseContext {
  const toolPermissionContext = getEmptyToolPermissionContext()
  return {
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(10),
    messages: [],
    options: { tools, mcpClients: [], isNonInteractiveSession: true, mainLoopModel: 'claude-opus-5-5' },
    getAppState: () => ({ toolPermissionContext, sessionHooks: new Map() }),
    setAppState: () => {},
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
  } as unknown as ToolUseContext
}

let calls = 0

/** The model-facing text of the tool_result the loop sends back for this call. */
async function refusalFor(name: string, input: Record<string, unknown>, tools: readonly Tool[]): Promise<string> {
  const toolUse = { type: 'tool_use' as const, id: `toolu_census1201_${++calls}`, name, input }
  const assistant = { type: 'assistant', uuid: `a-census1201-${calls}`, message: { id: `msg_census1201_${calls}`, role: 'assistant', content: [toolUse] } }
  const allow = (async (_tool: unknown, toolInput: unknown) => ({ behavior: 'allow', updatedInput: toolInput })) as never
  const updates: Array<{ message?: { type: string; message: { content: unknown } } }> = []
  for await (const update of runToolUse(toolUse as never, assistant as never, allow, contextFor(tools))) updates.push(update as never)
  const result = updates.map(u => u.message).find(m => m?.type === 'user')
  return JSON.stringify(result?.message.content ?? null)
}

describe("B2 a parameter that belongs to another tool", () => {
  test("census 12-01 B2: Grep's refusal of `max_depth` names Glob as its owner", async () => {
    const text = await refusalFor('Grep', { pattern: 'x', path: '/tmp', max_depth: 1 }, [GrepTool, GlobTool])
    expect(text).toContain('InputValidationError')
    expect(text).toContain('Glob')
  })

  test("census 12-01 B2: Bash's refusal of `name` names Agent as its owner", async () => {
    const text = await refusalFor(
      'Bash',
      { command: 'sleep 1', run_in_background: true, name: 'pinger' },
      [BashTool, AgentTool],
    )
    expect(text).toContain('InputValidationError')
    expect(text).toContain('Agent')
  })

  test('B2 control: the refusal names the unexpected parameter, and Glob does take it', async () => {
    const text = await refusalFor('Grep', { pattern: 'x', path: '/tmp', max_depth: 1 }, [GrepTool, GlobTool])
    expect(text).toContain('An unexpected parameter `max_depth` was provided')
    expect(GlobTool.inputSchema.safeParse({ pattern: '*', max_depth: 1 }).success).toBe(true)
  })

  test('B2 control: a parameter no tool in the session takes gets no owner', async () => {
    const text = await refusalFor('Grep', { pattern: 'x', frobnicate: true }, [GrepTool, GlobTool])
    expect(text).toContain('An unexpected parameter `frobnicate` was provided')
    expect(text).not.toContain('Glob')
  })
})
