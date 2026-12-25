// Census 12-18 W2: a numeric input above its schema maximum failed the zod
// parse in prepareToolCall (toolCallPrep.ts) with "InputValidationError: Too
// big" — WaitFor `timeout_s: 2700` (max 1800) and TaskOutput
// `timeout: 900000` (max 600000), the only `too_big` errors in 21k calls.
// When every issue is a number above an inclusive maximum on a top-level key,
// the call runs at the maximum and the result says so; the schema the model
// sees keeps its `maximum`, and what the model sent stays in the transcript.
//
// Driven through the real tool loop (runToolUse → prepareToolCall) with probe
// tools that carry the REAL input schemas of WaitFor, TaskOutput and Git, so
// call() shows what the tool would have received without running anything.
//
// The last describe is the guard the clamp leans on: every numeric maximum in
// the tool pool is a timeout today. A new maximum on anything else fails it,
// and whoever adds one decides whether running at the cap is right for it.
import { describe, expect, test } from 'bun:test'
import { z, type ZodType } from 'zod/v4'

import { clampToMaximum } from 'src/agent/tools/toolCallPrep.js'
import { runToolUse } from 'src/agent/tools/toolExecution.js'
import { zodToJsonSchema } from 'src/shared/data/zodToJsonSchema.js'
import { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js'
import { BuildTool } from 'src/tools/BuildTool/BuildTool.js'
import { ContainerTool } from 'src/tools/ContainerTool/ContainerTool.js'
import { GitTool } from 'src/tools/GitTool/GitTool.js'
import { RunTestsTool } from 'src/tools/RunTestsTool/RunTestsTool.js'
import { TaskOutputTool } from 'src/tools/TaskOutputTool/TaskOutputTool.js'
import { buildTool, getEmptyToolPermissionContext, type Tool, type ToolUseContext } from 'src/tools/Tool.js'
import { getAllBaseTools } from 'src/tools/tools.js'
import { TypecheckTool } from 'src/tools/TypecheckTool/TypecheckTool.js'
import { WaitForTool } from 'src/tools/WaitForTool/WaitForTool.js'

/** `throws`: call() records its input, then fails with this message. */
type Seen = { call?: Record<string, unknown>; throws?: string }

function probe(name: string, schema: ZodType, seen: Seen) {
  return buildTool({
    name,
    maxResultSizeChars: 10_000,
    async description() {
      return 'probe'
    },
    async prompt() {
      return 'probe'
    },
    get inputSchema() {
      return schema as never
    },
    isEnabled: () => true,
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    async checkPermissions(input: unknown) {
      return { behavior: 'allow' as const, updatedInput: input }
    },
    async call(input: Record<string, unknown>) {
      seen.call = input
      if (seen.throws !== undefined) throw new Error(seen.throws)
      return { data: 'probe ran' }
    },
    mapToolResultToToolResultBlockParam(data: string, toolUseID: string) {
      return { type: 'tool_result' as const, tool_use_id: toolUseID, content: data }
    },
    renderToolUseMessage: () => null,
  } as never)
}

type Run = {
  seen: Seen
  /** Every text of the user message that carries the tool_result. */
  text: string
  isError: boolean
  sent: Record<string, unknown>
}

function blockText(block: Record<string, unknown>): string {
  const c = block.type === 'text' ? block.text : block.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return (c as { text?: string }[]).map(x => x.text ?? '').join('\n')
  return ''
}

async function run(
  name: string,
  schema: ZodType,
  input: Record<string, unknown>,
  throws?: string,
): Promise<Run> {
  const seen: Seen = { throws }
  const tool = probe(name, schema, seen)
  const toolUse = { type: 'tool_use' as const, id: `toolu_clamp_${name}`, name, input }
  const assistant = {
    type: 'assistant',
    uuid: 'a-clamp',
    message: { id: 'msg_clamp', role: 'assistant', content: [toolUse] },
  }
  const toolPermissionContext = getEmptyToolPermissionContext()
  const ctx = {
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(10),
    messages: [],
    options: { tools: [tool], mcpClients: [], isNonInteractiveSession: true, mainLoopModel: 'claude-opus-5-5' },
    getAppState: () => ({ toolPermissionContext, sessionHooks: new Map() }),
    setAppState: () => {},
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
  } as unknown as ToolUseContext
  const allow = (async (_t: unknown, i: unknown) => ({ behavior: 'allow', updatedInput: i })) as never
  for await (const update of runToolUse(toolUse as never, assistant as never, allow, ctx)) {
    const m = (update as { message?: { type?: string; message?: { content?: unknown } } }).message
    if (m?.type !== 'user' || !Array.isArray(m.message?.content)) continue
    const blocks = m.message.content as Record<string, unknown>[]
    const result = blocks.find(b => b.type === 'tool_result')
    if (!result) continue
    return { seen, text: blocks.map(blockText).join('\n'), isError: result.is_error === true, sent: toolUse.input }
  }
  throw new Error(`${name}: the tool loop produced no tool_result`)
}

const WAIT = {
  command: 'tail -2 /tmp/refactor-adoption/ab/driver.log',
  until: 'start real ts-split|stop before',
  description: 'd',
}

describe('a number above its maximum runs at the maximum, and the result says so', () => {
  test('census 12-18: linux WaitFor timeout_s 2700 (max 1800) runs with 1800', async () => {
    const r = await run('WaitFor', WaitForTool.inputSchema, { ...WAIT, timeout_s: 2700 })
    expect(r.text).not.toContain('InputValidationError')
    expect(r.isError).toBe(false)
    expect(r.seen.call?.timeout_s).toBe(1800)
    // The note names the field, what was sent and what ran.
    expect(r.text).toMatch(/timeout_s[^\n]*2700[^\n]*1800/)
    // The transcript keeps what the model sent: the cached prefix is untouched.
    expect(r.sent.timeout_s).toBe(2700)
  })

  test('census 12-18: linux TaskOutput timeout 900000 (max 600000) runs with 600000', async () => {
    const r = await run('TaskOutput', TaskOutputTool.inputSchema, { task_id: 'b60b4k5ld', block: true, timeout: 900000 })
    expect(r.text).not.toContain('InputValidationError')
    expect(r.isError).toBe(false)
    expect(r.seen.call?.timeout).toBe(600000)
    expect(r.text).toMatch(/timeout[^\n]*900000[^\n]*600000/)
    expect(r.sent.timeout).toBe(900000)
  })

  test('census 12-18 sibling: Git timeout 2_000_000 (max 1_800_000) runs with 1_800_000', async () => {
    const r = await run('Git', GitTool.inputSchema, { commands: ['git status'], timeout: 2_000_000 })
    expect(r.text).not.toContain('InputValidationError')
    expect(r.seen.call?.timeout).toBe(1_800_000)
    expect(r.text).toMatch(/timeout[^\n]*2000000[^\n]*1800000/)
  })

  test('a call that throws after the clamp still says so: the note rides the error result', async () => {
    const r = await run('WaitFor', WaitForTool.inputSchema, { ...WAIT, timeout_s: 2700 }, 'probe call failed')
    expect(r.seen.call?.timeout_s).toBe(1800)
    expect(r.isError).toBe(true)
    expect(r.text).toContain('probe call failed')
    expect(r.text).not.toContain('InputValidationError')
    expect(r.text).toMatch(/timeout_s[^\n]*2700[^\n]*1800/)
  })
})

describe('controls', () => {
  test('a value at the maximum runs unchanged, with no note', async () => {
    const r = await run('WaitFor', WaitForTool.inputSchema, { ...WAIT, timeout_s: 1800 })
    expect(r.isError).toBe(false)
    expect(r.seen.call?.timeout_s).toBe(1800)
    expect(r.text).toBe('probe ran')
  })

  test('WaitFor timeout_s 0 and -5 stay InputValidationError (too_small is not clamped)', async () => {
    for (const timeout_s of [0, -5]) {
      const r = await run('WaitFor', WaitForTool.inputSchema, { ...WAIT, timeout_s })
      expect(r.text).toContain('InputValidationError')
      expect(r.seen.call).toBeUndefined()
    }
  })

  test("TaskOutput timeout -1 and 'soon' stay InputValidationError", async () => {
    for (const timeout of [-1, 'soon']) {
      const r = await run('TaskOutput', TaskOutputTool.inputSchema, { task_id: 'x', timeout })
      expect(r.text).toContain('InputValidationError')
      expect(r.seen.call).toBeUndefined()
    }
  })

  test('a too-big value next to another invalid field is not half-fixed: still an error', async () => {
    const r = await run('WaitFor', WaitForTool.inputSchema, { ...WAIT, timeout_s: 2700, interval_s: 'x' })
    expect(r.text).toContain('InputValidationError')
    expect(r.seen.call).toBeUndefined()
  })

  test(".int()'s safe-integer bound is zod's, not the tool's: 2**60 stays InputValidationError, with no note", async () => {
    const r = await run('IntProbe', z.strictObject({ n: z.number().int() }), { n: 2 ** 60 })
    expect(r.text).toContain('InputValidationError')
    expect(r.text).not.toContain('is above its maximum')
    expect(r.seen.call).toBeUndefined()
  })

  test('the schemas the model sees keep their maximum, byte for byte', () => {
    const w = zodToJsonSchema(WaitForTool.inputSchema) as { properties: Record<string, Record<string, unknown>> }
    const t = zodToJsonSchema(TaskOutputTool.inputSchema) as { properties: Record<string, Record<string, unknown>> }
    expect(w.properties.timeout_s!.maximum).toBe(1800)
    expect(t.properties.timeout!.maximum).toBe(600000)
    // Measured on main e3e9a451; a clamp in the harness leaves both untouched.
    // WaitFor's `then` (CLAUDIN_WAITFOR_THEN) came later, and is left out; its
    // `description` text grew by 40 when the TUI began to show it (2026-12-25).
    const { then: _then, ...waitProperties } = w.properties
    expect(JSON.stringify({ ...w, properties: waitProperties }).length).toBe(1160)
    expect(JSON.stringify(t).length).toBe(414)
  })

  test('the schema itself still rejects 1801 (WaitForTool.test.ts keeps its case)', () => {
    expect(WaitForTool.inputSchema.safeParse({ ...WAIT, timeout_s: 1801 }).success).toBe(false)
  })
})

// clampToMaximum on the issues zod itself reports. These two refusals cannot be
// seen through the loop: the re-parse of a wrongly clamped input fails anyway
// (10 is not < 10; `a: 10` is no object), so the call stays an error either way.
describe('clampToMaximum', () => {
  function issuesOf(schema: ZodType, input: Record<string, unknown>) {
    const parsed = schema.safeParse(input)
    if (parsed.success) throw new Error('expected a failed parse')
    return parsed.error.issues
  }

  test('an inclusive maximum on a top-level number: the input at the maximum, and the note', () => {
    const input = { n: 20 }
    const clamp = clampToMaximum(input, issuesOf(z.object({ n: z.number().max(10) }), input))
    expect(clamp?.input).toEqual({ n: 10 })
    // The note names the field, what was sent and what ran; its wording is free.
    expect(clamp?.note).toMatch(/\bn\b[^\n]*20[^\n]*10/)
  })

  test('an exclusive maximum (.lt) is no value to run at: null', () => {
    const input = { n: 20 }
    const issues = issuesOf(z.object({ n: z.number().lt(10) }), input)
    expect(issues).toMatchObject([{ code: 'too_big', origin: 'number', inclusive: false }])
    expect(clampToMaximum(input, issues)).toBeNull()
  })

  test('a nested key (a.b) is not clamped: null', () => {
    const input = { a: { b: 20 } }
    const issues = issuesOf(z.object({ a: z.object({ b: z.number().max(10) }) }), input)
    expect(issues).toMatchObject([{ code: 'too_big', origin: 'number', inclusive: true, path: ['a', 'b'] }])
    expect(clampToMaximum(input, issues)).toBeNull()
  })
})

type Maximum = { at: string; field: string }

/**
 * Every number/integer node with a declared maximum, under the property key
 * that holds it. `.int()` alone renders `maximum: MAX_SAFE_INTEGER` (Read's
 * offset/limit, LSP's line); that bound is zod's, not a declared `.max`, and
 * its issue has origin "int", so it is left out.
 */
function numericMaxima(node: unknown, at: string, field: string, out: Maximum[]): Maximum[] {
  if (Array.isArray(node)) {
    for (const item of node) numericMaxima(item, at, field, out)
    return out
  }
  if (node === null || typeof node !== 'object') return out
  const n = node as Record<string, unknown>
  const types = Array.isArray(n.type) ? n.type : [n.type]
  const max = n.maximum ?? n.exclusiveMaximum
  if (types.some(t => t === 'number' || t === 'integer') && typeof max === 'number' && max !== Number.MAX_SAFE_INTEGER) {
    out.push({ at, field })
  }
  for (const [key, value] of Object.entries(n)) {
    if (key === 'properties' && value !== null && typeof value === 'object') {
      for (const [prop, sub] of Object.entries(value as Record<string, unknown>)) {
        numericMaxima(sub, `${at}.${prop}`, prop, out)
      }
    } else {
      numericMaxima(value, at, field, out)
    }
  }
  return out
}

describe('invariant: every numeric maximum in the tool pool is a timeout', () => {
  // The registry can leave these out by env; the clamp would still reach them
  // whenever they are on, so they are walked either way.
  const envGated: Tool[] = [RunTestsTool, TypecheckTool, BuildTool, ContainerTool] as never
  const pool = new Map<string, Tool>()
  for (const tool of [...getAllBaseTools(), ...envGated]) pool.set(tool.name, tool)
  const maxima = [...pool.values()].flatMap(tool =>
    numericMaxima(tool.inputJSONSchema ?? zodToJsonSchema(tool.inputSchema), tool.name, '', []),
  )

  test('the walk finds the known timeouts (it is not vacuous)', () => {
    const at = maxima.map(m => m.at)
    expect(at).toContain('WaitFor.timeout_s')
    expect(at).toContain('TaskOutput.timeout')
    expect(at).toContain('Git.timeout')
    expect(at).toContain('Build.idleTimeout')
  })

  test('no numeric maximum outside a timeout field — a new one must decide whether running at the cap is right', () => {
    expect(maxima.filter(m => !/timeout/i.test(m.field)).map(m => m.at)).toEqual([])
  })
})
