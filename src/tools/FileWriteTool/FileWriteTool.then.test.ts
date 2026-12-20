// `then` on Write (CLAUDIN_WRITE_THEN): the check that follows a Write rides
// it, as on Edit and Patch. The commands are judged, folded and run by the
// shared runner (editThen.ts, its own suites); what is pinned here is the
// Write's half — the schema field and its switches, the classifier input, the
// permission fold, the drop a PostToolUse hook on Write causes, and call()
// running the commands after the write with their output in the result.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'fs'
import { getSessionId } from 'src/platform/bootstrap/state.js'
import { useIsolatedHooksConfig } from 'src/platform/lifecycleHooks/__testutils__/isolatedHooksConfig.js'
import { addSessionHook, type SessionHooksState } from 'src/platform/lifecycleHooks/sessionHooks.js'
import type { AppState } from 'src/terminal/state/AppState.js'
import { makePermissionContext, resetPermissionState } from 'src/tools/BashTool/__testutils__/permissionContext.js'
import { FileWriteTool, WRITE_THEN_ENV } from 'src/tools/FileWriteTool/FileWriteTool.js'
import { useFileBytesEnv } from 'src/tools/shared/__testutils__/fileBytesHarness.js'
import * as editThenModule from 'src/tools/shared/editThen/editThen.js'
import { EDIT_THEN_ENV, type ThenRun } from 'src/tools/shared/editThen/editThenShape.js'
import type { ToolUseContext } from 'src/tools/Tool.js'

useIsolatedHooksConfig()
const env = useFileBytesEnv('write-then-')

type MacroGlobal = { MACRO?: { VERSION: string } }
const macroHolder = globalThis as unknown as MacroGlobal
const priorMacro = macroHolder.MACRO
beforeAll(() => {
  // bashToolHasPermission reads MACRO.VERSION, absent under `bun test`.
  macroHolder.MACRO = { ...macroHolder.MACRO, VERSION: macroHolder.MACRO?.VERSION ?? 'test' }
})
afterAll(() => {
  if (priorMacro === undefined) delete macroHolder.MACRO
  else macroHolder.MACRO = priorMacro
})

/** One of each shape a check takes, so a schema that drops a field fails the round trip. */
const EVERY_RUN_FIELD: ThenRun[] = [
  { command: 'bun test', ran: true, exitCode: 0, output: ' 3 pass\n' },
  { command: 'git status', ran: true, exitCode: 0, output: 'clean\n', rewrittenTo: 'rtk git status' },
  { command: 'make deploy', ran: false, exitCode: null, output: '', blocked: true, notRun: 'a PreToolUse hook denied it (no deploys)' },
  { command: 'tsc', ran: false, exitCode: null, output: '' },
  { command: 'lint', ran: false, exitCode: null, output: '', overLimit: true },
]

const restores: Array<() => void> = []
afterEach(() => {
  while (restores.length > 0) restores.pop()!()
  resetPermissionState()
})

/** The harness context, with rules that allow `bun test` and `tsc`, and the session hooks given. */
function contextWith(hooks: Array<['PostToolUse' | 'PreToolUse', string]> = [], deny: string[] = []): ToolUseContext {
  let state = {
    toolPermissionContext: makePermissionContext({ allow: ['Bash(bun test:*)', 'Bash(tsc:*)'], deny }),
    sessionHooks: new Map() as SessionHooksState,
  } as unknown as AppState
  const setAppState = (update: (prev: AppState) => AppState): void => {
    state = update(state)
  }
  for (const [event, matcher] of hooks) {
    addSessionHook(setAppState, getSessionId(), event, matcher, { type: 'command', command: 'true' })
  }
  return { ...env.ctx(), getAppState: () => state, setAppState } as unknown as ToolUseContext
}

/** runThen replaced by a recorder that also notes what the file held when it ran. */
function recordRuns(path: string): { commands: string[][]; onDisk: string[] } {
  const seen = { commands: [] as string[][], onDisk: [] as string[] }
  const spy = spyOn(editThenModule, 'runThen').mockImplementation(async commands => {
    seen.commands.push([...commands])
    seen.onDisk.push(readFileSync(path, 'utf8'))
    const runs: ThenRun[] = commands.map(command => ({ command, ran: true, exitCode: 0, output: `ok ${command}` }))
    return { runs, messages: [], stopsTurn: false }
  })
  restores.push(() => spy.mockRestore())
  return seen
}

async function write(input: Record<string, unknown>, context: ToolUseContext) {
  const resolved = await FileWriteTool.resolveInput!(input as never, context)
  if (!resolved.ok) throw new Error('resolveInput refused the Write')
  const { data } = await FileWriteTool.call(resolved.input, context, undefined as never, { uuid: 'u' } as never)
  return { data, text: FileWriteTool.mapToolResultToToolResultBlockParam(data, 'tool-1').content as string }
}

type Schema = { safeParse(input: unknown): { success: boolean } }
let loadSeq = 0
/** The Write's input schema as a fresh module builds it with `vars` set. */
async function schemaWith(vars: Record<string, string>): Promise<Schema> {
  const saved = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]))
  Object.assign(process.env, vars)
  try {
    const module = (await import(`src/tools/FileWriteTool/FileWriteTool.js?write-then=${++loadSeq}`)) as {
      FileWriteTool: { inputSchema: Schema }
    }
    return module.FileWriteTool.inputSchema
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe('the schema field', () => {
  const input = { file_path: '/tmp/a.ts', content: 'x', then: ['bun test'] }

  test('on by default', async () => {
    expect((await schemaWith({})).safeParse(input).success).toBe(true)
  })

  test(`${WRITE_THEN_ENV}=0, or ${EDIT_THEN_ENV}=0: no field, so the strict schema refuses it`, async () => {
    const offs: Array<Record<string, string>> = [{ [WRITE_THEN_ENV]: '0' }, { [EDIT_THEN_ENV]: '0' }]
    for (const vars of offs) {
      const schema = await schemaWith(vars)
      expect(schema.safeParse(input).success).toBe(false)
      expect(schema.safeParse({ file_path: '/tmp/a.ts', content: 'x' }).success).toBe(true)
    }
  })
})

test('the classifier sees the commands after the path and the content', () => {
  expect(FileWriteTool.toAutoClassifierInput({ file_path: '/x/a.ts', content: 'hello', then: ['bun test'] })).toBe(
    '/x/a.ts: hello\n\nthen, in order:\n$ bun test',
  )
})

test("a command a rule denies denies the Write; otherwise the Write's own input is what is echoed", async () => {
  const path = env.file('denied.ts', 'old\n')
  const input = { file_path: path, content: 'new\n', then: ['rm -rf build'] }
  const denied = await FileWriteTool.checkPermissions(input, contextWith([], ['Bash(rm:*)']))
  expect(denied.behavior).toBe('deny')
  // A temp dir is outside the project, so the Write itself asks; the fold keeps that ask.
  const checked = await FileWriteTool.checkPermissions({ ...input, then: ['bun test'] }, contextWith())
  expect(checked.behavior).not.toBe('deny')
  expect(checked.behavior !== 'deny' && checked.updatedInput).toEqual({ ...input, then: ['bun test'] })
})

describe('call', () => {
  test('creates the file, then runs the commands, and the result carries what they printed', async () => {
    const path = `${env.dir()}/created.ts`
    const seen = recordRuns(path)
    const { data, text } = await write({ file_path: path, content: 'export const a = 1\n', then: ['bun test', 'tsc'] }, contextWith())
    expect(seen.commands).toEqual([['bun test', 'tsc']])
    expect(seen.onDisk).toEqual(['export const a = 1\n'])
    expect(data.then?.map(run => run.command)).toEqual(['bun test', 'tsc'])
    expect(text).toBe(`File created successfully at: ${path}\n\n$ bun test\nok bun test\n\n$ tsc\nok tsc`)
  })

  test('an update runs them the same way', async () => {
    const path = env.file('updated.ts', 'old\n')
    const seen = recordRuns(path)
    const { text } = await write({ file_path: path, content: 'new\n', then: ['bun test'] }, contextWith())
    expect(seen.onDisk).toEqual(['new\n'])
    expect(text).toBe(`The file ${path} has been updated successfully.\n\n$ bun test\nok bun test`)
  })

  test('with no commands the result is what it always was', async () => {
    const path = env.file('plain.ts', 'old\n')
    const seen = recordRuns(path)
    const { data, text } = await write({ file_path: path, content: 'new\n' }, contextWith())
    expect(seen.commands).toEqual([])
    expect('then' in data).toBe(false)
    expect(text).toBe(`The file ${path} has been updated successfully.`)
  })

  test('a PostToolUse hook on Write drops the commands: it runs after the call, so after them', async () => {
    const path = env.file('formatted.ts', 'old\n')
    const seen = recordRuns(path)
    const { data, text } = await write(
      { file_path: path, content: 'new\n', then: ['bun test'] },
      contextWith([['PostToolUse', 'Write']]),
    )
    expect(seen.commands).toEqual([])
    expect(readFileSync(path, 'utf8')).toBe('new\n')
    expect(data.thenNote).toBe('a PostToolUse hook runs after this Write call, and the commands would run before it')
    expect(text).toContain('`then` did not run: a PostToolUse hook runs after this Write call')
  })

  test('a hook on another tool does not', async () => {
    const path = env.file('unhooked.ts', 'old\n')
    const seen = recordRuns(path)
    await write({ file_path: path, content: 'new\n', then: ['bun test'] }, contextWith([['PostToolUse', 'Edit']]))
    expect(seen.commands).toEqual([['bun test']])
  })

  test('the output schema keeps then and thenNote with every run field', () => {
    // The TUI renders a result through outputSchema.safeParse (UserToolSuccessMessage.tsx), which drops
    // what the schema does not list.
    const result = {
      type: 'update' as const,
      filePath: '/r/a.ts',
      content: 'new\n',
      structuredPatch: [],
      originalFile: 'old\n',
      then: EVERY_RUN_FIELD,
      thenNote: 'why they did not run',
    }
    expect(FileWriteTool.outputSchema!.parse(result)).toEqual(result)
  })
})
