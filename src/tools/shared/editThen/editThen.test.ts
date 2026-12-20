import { afterEach, describe, expect, test } from 'bun:test'
import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'
import { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js'
import type { PermissionDecision, PermissionResult } from 'src/shared/types/permissions.js'
import {
  type EditThenDeps,
  foldThenPermission,
  formatThen,
  resolveThen,
  runThen,
  takeThenSkipNote,
  THEN_HOOKS_ENV,
  thenClassifierInput,
  thenSkipReason,
} from 'src/tools/shared/editThen/editThen.js'
import {
  EDIT_THEN_ENV,
  MAX_THEN_COMMANDS,
  THEN_COMMIT_ENV,
  thenCommands,
  thenFailed,
  thenLabel,
  thenSchemaFields,
} from 'src/tools/shared/editThen/editThenShape.js'

const priorFlag = process.env[EDIT_THEN_ENV]
afterEach(() => {
  if (priorFlag === undefined) delete process.env[EDIT_THEN_ENV]
  else process.env[EDIT_THEN_ENV] = priorFlag
})

type Mode = 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'dontAsk' | 'plan'

function contextIn(mode: Mode, extra: { isBypassPermissionsModeAvailable?: boolean } = {}): ToolUseContext {
  const toolPermissionContext = { ...getEmptyToolPermissionContext(), mode, ...extra }
  return {
    readFileState: createFileStateCacheWithSizeLimit(10),
    getAppState: () => ({ toolPermissionContext, sessionHooks: new Map() }),
  } as unknown as ToolUseContext
}

const allow = (command: string): PermissionResult => ({
  behavior: 'allow',
  // What a delegated verdict carries: an input shaped for Bash, not for the edit.
  updatedInput: { command },
})
const ask: PermissionResult = { behavior: 'ask', message: 'Bash needs approval' }
const ruleAsk: PermissionResult = {
  behavior: 'ask',
  message: 'an ask rule matched',
  decisionReason: {
    type: 'rule',
    rule: { source: 'userSettings', ruleBehavior: 'ask', ruleValue: { toolName: 'Bash', ruleContent: 'npm publish:*' } },
  },
}
const safetyAsk: PermissionResult = {
  behavior: 'ask',
  message: 'touches .git/',
  decisionReason: { type: 'safetyCheck', reason: '.git', classifierApprovable: true },
}
const deny: PermissionResult = {
  behavior: 'deny',
  message: 'denied by rule',
  decisionReason: { type: 'other', reason: 'rule' },
}

/** Deps whose verdict per command comes from `verdicts`; everything else allows. */
function deps(
  verdicts: Record<string, PermissionResult> = {},
  opts: { hooks?: boolean; exits?: Record<string, number | null> } = {},
): EditThenDeps & { ran: string[] } {
  const ran: string[] = []
  return {
    ran,
    permissionFor: async command => verdicts[command] ?? allow(command),
    hookFor: () => opts.hooks === true,
    runCommand: async command => {
      ran.push(command)
      const exitCode = opts.exits && command in opts.exits ? opts.exits[command]! : 0
      return { exitCode, output: `out of ${command}` }
    },
    judgeRewrite: async () => ({ behavior: 'allow', updatedInput: {} }),
    // The engine on a command judged as a Bash call of its own (unjudgedReason).
    judgeCommand: async command => (verdicts[command] ?? allow(command)) as PermissionDecision,
  }
}

describe('thenCommands', () => {
  test('trims, and reads null, [] and blank entries as none', () => {
    expect(thenCommands(['  bun test ', '', '   ', 'tsc'])).toEqual(['bun test', 'tsc'])
    expect(thenCommands(null)).toEqual([])
    expect(thenCommands([])).toEqual([])
    expect(thenCommands(undefined)).toEqual([])
  })
})

describe('thenSchemaFields', () => {
  test('off (=0): no field, so the schema is what it was', () => {
    process.env[EDIT_THEN_ENV] = '0'
    expect(Object.keys(thenSchemaFields())).toEqual([])
  })

  test("a tool's own switch, off: no field either", () => {
    delete process.env[EDIT_THEN_ENV]
    expect(Object.keys(thenSchemaFields(false))).toEqual([])
    expect(Object.keys(thenSchemaFields(true))).toEqual(['then'])
  })

  test('the field names the commit the user asked for, behind the check; =0 says what it said before', () => {
    delete process.env[EDIT_THEN_ENV]
    const describe = () => (thenSchemaFields().then as unknown as { description: string }).description
    expect(describe()).toContain('then the commit when the user asked for one')
    expect(describe()).toContain('so the commit only follows a passing check')
    process.env[THEN_COMMIT_ENV] = '0'
    try {
      expect(describe()).toBe(
        'Up to 3 shell commands to run once the edit has applied — the test, typecheck or build that checks it. They run in order and stop at the first that fails, and their output comes back in this result, so the check needs no call of its own. Nothing runs if the edit fails.',
      )
    } finally {
      delete process.env[THEN_COMMIT_ENV]
    }
  })

  test('unset, the default: a nullable list of any length', () => {
    // A list past MAX_THEN_COMMANDS used to fail the parse, and with it the
    // whole edit: the first ones run, the rest are listed as not run.
    delete process.env[EDIT_THEN_ENV]
    const { then } = thenSchemaFields()
    expect(then.safeParse(['bun test']).success).toBe(true)
    expect(then.safeParse(null).success).toBe(true)
    expect(then.safeParse(undefined).success).toBe(true)
    expect(then.safeParse(['a', 'b', 'c', 'd', 'e']).success).toBe(true)
  })
})

describe('thenFailed', () => {
  test('a command that ran and did not exit 0, or that a hook blocked, is a failed check', () => {
    expect(thenFailed({ then: [{ command: 'x', ran: true, exitCode: 2, output: '' }] })).toBe(true)
    expect(thenFailed({ then: [{ command: 'x', ran: true, exitCode: null, output: '' }] })).toBe(true)
    expect(thenFailed({ then: [{ command: 'x', ran: true, exitCode: 0, output: '' }] })).toBe(false)
    expect(thenFailed({ then: [{ command: 'x', ran: false, exitCode: null, output: '' }] })).toBe(false)
    expect(thenFailed({ then: [{ command: 'x', ran: false, exitCode: null, output: '', blocked: true }] })).toBe(true)
    expect(thenFailed({ files: [] })).toBe(false)
    expect(thenFailed(null)).toBe(false)
  })
})

describe('thenLabel', () => {
  test('names the commands in order, or nothing', () => {
    expect(thenLabel(['bun test', 'tsc'])).toBe(' · then bun test → tsc')
    expect(thenLabel([])).toBe('')
    expect(thenLabel(null)).toBe('')
    expect(thenLabel(undefined)).toBe('')
  })

  // Each tool-use line is React-Compiler output or JSX the suites do not
  // render; the label is computed here, and each line is pinned to it.
  test('is what every tool-use line that names `then` uses', async () => {
    const { readFileSync } = await import('fs')
    const sites: Record<string, string> = {
      'src/tools/FileEditTool/UI.tsx': '{thenLabel(then)}',
      'src/tools/FileWriteTool/UI.tsx': '{thenLabel(input.then)}',
      'src/tools/ApplyPatchTool/UI.tsx': 'const then = thenLabel(input.then)',
      'src/tools/RefactorTool/RefactorTool.ts': 'const then = thenLabel(input.then)',
    }
    for (const [path, line] of Object.entries(sites)) {
      const src = readFileSync(path, 'utf8')
      expect(src).toContain(line)
      expect(src).not.toContain("` · then ${")
    }
  })
})

describe('thenSkipReason — where the commands may run', () => {
  test('a PostToolUse hook on the call they ride drops them, in every mode: it would run after them', async () => {
    for (const mode of ['bypassPermissions', 'auto', 'default'] as const) {
      expect(await thenSkipReason(['bun test'], contextIn(mode), deps({}, { hooks: true }), 'Edit')).toBe(
        'a PostToolUse hook runs after this Edit call, and the commands would run before it',
      )
    }
  })

  test('a hook does not drop them when no call of theirs runs after the commands', async () => {
    expect(await thenSkipReason(['bun test'], contextIn('default'), deps({}, { hooks: true }))).toBeNull()
  })

  test(`${THEN_HOOKS_ENV}=0: any hook drops them, as before`, async () => {
    process.env[THEN_HOOKS_ENV] = '0'
    try {
      expect(await thenSkipReason(['bun test'], contextIn('auto'), deps({}, { hooks: true }))).toBe(
        'a PreToolUse or PostToolUse hook is configured, and it would not see them',
      )
    } finally {
      delete process.env[THEN_HOOKS_ENV]
    }
  })

  test('allowed commands run in every mode', async () => {
    for (const mode of ['default', 'acceptEdits', 'dontAsk', 'auto', 'bypassPermissions'] as const) {
      expect(await thenSkipReason(['bun test'], contextIn(mode), deps())).toBeNull()
    }
  })

  test('a plain ask runs where no dialog opens — bypass and auto', async () => {
    const d = deps({ 'bun test': ask })
    expect(await thenSkipReason(['bun test'], contextIn('bypassPermissions'), d)).toBeNull()
    expect(await thenSkipReason(['bun test'], contextIn('auto'), d)).toBeNull()
    expect(
      await thenSkipReason(['bun test'], contextIn('plan', { isBypassPermissionsModeAvailable: true }), d),
    ).toBeNull()
  })

  test('a plain ask is dropped wherever it would open a dialog', async () => {
    const d = deps({ 'bun test': ask })
    for (const mode of ['default', 'acceptEdits', 'dontAsk', 'plan'] as const) {
      expect(await thenSkipReason(['bun test'], contextIn(mode), d)).toContain('permission prompt')
    }
  })

  test('an ask that prompts in any mode is dropped in bypass and auto too', async () => {
    for (const verdict of [ruleAsk, safetyAsk]) {
      const d = deps({ 'npm publish': verdict })
      for (const mode of ['bypassPermissions', 'auto'] as const) {
        expect(await thenSkipReason(['bun test', 'npm publish'], contextIn(mode), d)).toContain(
          '`npm publish`',
        )
      }
    }
  })

  test('a denied command is dropped and named', async () => {
    const reason = await thenSkipReason(['bun test', 'rm -rf x'], contextIn('bypassPermissions'), deps({ 'rm -rf x': deny }))
    expect(reason).toBe('`rm -rf x` is denied by a permission rule')
  })
})

describe('resolveThen', () => {
  test('an input without then passes through untouched', async () => {
    const input = { patchText: 'p' }
    expect(await resolveThen(input, contextIn('default'), 'Patch', deps())).toBe(input)
  })

  test('placeholders are dropped, not refused', async () => {
    for (const then of [null, [], ['']]) {
      const out = await resolveThen({ patchText: 'p', then }, contextIn('default'), 'Patch', deps())
      expect<object>(out).toEqual({ patchText: 'p' })
    }
  })

  test('commands that may run come back trimmed, with no note', async () => {
    const context = contextIn('bypassPermissions')
    const out = await resolveThen({ patchText: 'p', then: [' bun test '] }, context, 'Patch', deps({ 'bun test': ask }))
    expect(out).toEqual({ patchText: 'p', then: ['bun test'] })
    expect(takeThenSkipNote(context)).toBeUndefined()
  })

  test('commands that may not run are dropped, and call() gets the reason once', async () => {
    const context = contextIn('default')
    const out = await resolveThen({ patchText: 'p', then: ['bun test'] }, context, 'Patch', deps({ 'bun test': ask }))
    expect<object>(out).toEqual({ patchText: 'p' })
    expect(takeThenSkipNote(context)).toBe('`bun test` would need a permission prompt')
    expect(takeThenSkipNote(context)).toBeUndefined()
  })

  test("the tool's own name is what a PostToolUse hook is matched against", async () => {
    const context = contextIn('default')
    const seen: Array<string | undefined> = []
    const d = { ...deps(), hookFor: (_event: string, tool: string | undefined) => (seen.push(tool), tool === 'Patch') }
    expect<object>(await resolveThen({ patchText: 'p', then: ['bun test'] }, context, 'Patch', d)).toEqual({ patchText: 'p' })
    expect(seen).toEqual(['Patch'])
    expect(takeThenSkipNote(context)).toContain('this Patch call')
  })

  test('the next resolve clears a note a refused call left behind', async () => {
    const context = contextIn('default')
    await resolveThen({ patchText: 'p', then: ['bun test'] }, context, 'Patch', deps({ 'bun test': ask }))
    await resolveThen({ patchText: 'q' }, context, 'Patch', deps())
    expect(takeThenSkipNote(context)).toBeUndefined()
  })
})

describe('foldThenPermission', () => {
  const input = { patchText: 'p', then: ['bun test', 'tsc'] }
  const commands = input.then
  const editAllow: PermissionDecision = { behavior: 'allow', updatedInput: { files: 'placeholder' } }
  const editAsk: PermissionDecision = { behavior: 'ask', message: 'edit outside the project' }
  const editDeny: PermissionDecision = {
    behavior: 'deny',
    message: 'edit denied',
    decisionReason: { type: 'other', reason: 'x' },
  }
  const context = contextIn('auto')

  test('without commands, the edit decides alone', async () => {
    expect(await foldThenPermission({ patchText: 'p' }, [], editAsk, context, deps())).toBe(editAsk)
  })

  test('the edit denied stays denied', async () => {
    expect(await foldThenPermission(input, commands, editDeny, context, deps())).toBe(editDeny)
  })

  test('a denied command denies the call', async () => {
    const out = await foldThenPermission(input, commands, editAllow, context, deps({ tsc: deny }))
    expect(out.behavior).toBe('deny')
    expect(out.behavior === 'deny' ? out.message : undefined).toBe('denied by rule')
  })

  test("the edit's own ask keeps its message and carries the edit's input", async () => {
    const out = await foldThenPermission(input, commands, editAsk, context, deps())
    expect(out).toEqual({ ...editAsk, updatedInput: input })
  })

  test("a command that asks makes the call ask — with the edit's input, never Bash's", async () => {
    const out = await foldThenPermission(input, commands, editAllow, context, deps({ tsc: ask }))
    expect(out.behavior).toBe('ask')
    expect(out.behavior === 'ask' ? out.message : undefined).toBe('Bash needs approval')
    expect(out.behavior !== 'deny' && out.updatedInput).toBe(input)
  })

  test("all allowed: allow, echoing the edit's input over Bash's { command }", async () => {
    const out = await foldThenPermission(input, commands, editAllow, context, deps())
    expect(out.behavior).toBe('allow')
    expect(out.behavior === 'allow' && out.updatedInput).toBe(input)
  })
})

describe('thenClassifierInput', () => {
  test('the classifier judges the edit and every command', () => {
    expect(thenClassifierInput('a.ts: x', ['bun test', 'tsc'])).toBe(
      'a.ts: x\n\nthen, in order:\n$ bun test\n$ tsc',
    )
    expect(thenClassifierInput('a.ts: x', [])).toBe('a.ts: x')
  })
})

describe('runThen', () => {
  test('runs in order', async () => {
    const d = deps()
    const { runs, messages } = await runThen(['a', 'b'], contextIn('auto'), d)
    expect(d.ran).toEqual(['a', 'b'])
    expect(runs.map(r => [r.command, r.ran, r.exitCode])).toEqual([
      ['a', true, 0],
      ['b', true, 0],
    ])
    expect(messages).toEqual([])
  })

  test('stops at the first that fails, or that has no exit status', async () => {
    for (const exit of [1, null]) {
      const d = deps({}, { exits: { a: exit } })
      const { runs } = await runThen(['a', 'b', 'c'], contextIn('auto'), d)
      expect(d.ran).toEqual(['a'])
      expect(runs.map(r => r.ran)).toEqual([true, false, false])
    }
  })
})

// Until 2026-09-29 the schema capped `then` at MAX_THEN_COMMANDS, so a longer
// list made zod refuse the whole edit before the tool ever saw it: 3 of 5
// build-bench sessions re-sent a whole Patch over it (build-project-ab round 4).
// Every command now parses; the first MAX_THEN_COMMANDS are judged and run, and
// the rest are listed in the result as not run.
describe(`past ${MAX_THEN_COMMANDS} commands`, () => {
  const five = ['a', 'b', 'c', 'd', 'e']
  const editAllow: PermissionDecision = { behavior: 'allow', updatedInput: { files: 'placeholder' } }

  test('the first ones run, and the rest come back not run, over the limit', async () => {
    const d = deps()
    const { runs } = await runThen(five, contextIn('auto'), d)
    expect(d.ran).toEqual(['a', 'b', 'c'])
    expect(runs.map(r => [r.command, r.ran, r.overLimit === true])).toEqual([
      ['a', true, false],
      ['b', true, false],
      ['c', true, false],
      ['d', false, true],
      ['e', false, true],
    ])
  })

  test('after a failure the ones within the limit are skipped, and the rest are still over it', async () => {
    const d = deps({}, { exits: { a: 1 } })
    const { runs } = await runThen(['a', 'b', 'c', 'd'], contextIn('auto'), d)
    expect(d.ran).toEqual(['a'])
    expect(runs.map(r => [r.ran, r.overLimit === true])).toEqual([
      [true, false],
      [false, false],
      [false, false],
      [false, true],
    ])
  })

  test('a command past the limit is never judged: its denial does not drop the others', async () => {
    const context = contextIn('auto')
    expect(await resolveThen({ patchText: 'p', then: five }, context, 'Patch', deps({ e: deny }))).toEqual({
      patchText: 'p',
      then: five,
    })
    expect(takeThenSkipNote(context)).toBeUndefined()
  })

  test('nor folded into the permission', async () => {
    const out = await foldThenPermission({ patchText: 'p', then: five }, five, editAllow, contextIn('auto'), deps({ d: ask, e: deny }))
    expect(out.behavior).toBe('allow')
  })

  test('nor shown to the classifier', () => {
    expect(thenClassifierInput('a.ts: x', five)).toBe('a.ts: x\n\nthen, in order:\n$ a\n$ b\n$ c')
  })

  test('the result names each one and why it did not run', () => {
    expect(formatThen([{ command: 'make build', ran: false, exitCode: null, output: '', overLimit: true }], undefined)).toBe(
      `\n\nNot run, \`then\` runs only its first ${MAX_THEN_COMMANDS} commands: $ make build`,
    )
  })
})

describe('formatThen', () => {
  test('nothing to say, nothing added', () => {
    expect(formatThen(undefined, undefined)).toBe('')
    expect(formatThen([], undefined)).toBe('')
  })

  test('each command with its output, the exit code when it failed, and what did not run', () => {
    const text = formatThen(
      [
        { command: 'bun test', ran: true, exitCode: 1, output: ' 1 fail\n' },
        { command: 'tsc', ran: false, exitCode: null, output: '' },
      ],
      undefined,
    )
    expect(text).toBe('\n\n$ bun test\n1 fail\nExit code 1\n\nNot run, an earlier command failed: $ tsc')
  })

  test('a green run with no output says so', () => {
    expect(formatThen([{ command: 'tsc', ran: true, exitCode: 0, output: '' }], undefined)).toBe(
      '\n\n$ tsc\n(no output)',
    )
  })

  test('a command a hook rewrote shows what ran, and one it blocked says why', () => {
    const text = formatThen(
      [
        { command: 'git status', ran: true, exitCode: 0, output: 'clean', rewrittenTo: 'rtk git status' },
        { command: 'bun test', ran: false, exitCode: null, output: '', blocked: true, notRun: 'a PreToolUse hook denied it (no)' },
      ],
      undefined,
    )
    expect(text).toBe(
      '\n\n$ rtk git status  (a PreToolUse hook rewrote `git status`)\nclean\n\nNot run, a PreToolUse hook denied it (no): $ bun test',
    )
  })

  test('the reason the commands were dropped', () => {
    expect(formatThen(undefined, '`bun test` would need a permission prompt')).toBe(
      '\n\n`then` did not run: `bun test` would need a permission prompt. Run the commands as their own Bash call.',
    )
  })
})

// The schemas and the prompts read the flag once, when they are built (at
// module load, or on the lazy schema's first use), so each arm loads its own
// instance of the module and builds what it reads with the variable set its way.
// On is the default, so the on arm leaves the variable unset and the off arm sets `0`.
let loadSeq = 0
async function withThen<T, R>(specifier: string, on: boolean, build: (module: T) => R): Promise<R> {
  if (on) delete process.env[EDIT_THEN_ENV]
  else process.env[EDIT_THEN_ENV] = '0'
  try {
    return build((await import(`${specifier}?edit-then=${on}-${++loadSeq}`)) as T)
  } finally {
    if (priorFlag === undefined) delete process.env[EDIT_THEN_ENV]
    else process.env[EDIT_THEN_ENV] = priorFlag
  }
}

type Schema = { safeParse(input: unknown): { success: boolean } }
type SchemaModule = { inputSchema: () => Schema }
type PatchModule = { ApplyPatchTool: { inputSchema: Schema } }

describe('the edit tools carry `then` only with the flag', () => {
  const patch = { patchText: '*** Begin Patch\n*** Add File: a.txt\n+a\n*** End Patch' }
  const edit = { file_path: '/tmp/a.ts', old_string: 'a', new_string: 'b' }

  test('Patch: the strict schema refuses `then` off and takes it on', async () => {
    const spec = 'src/tools/ApplyPatchTool/ApplyPatchTool.js'
    const off = await withThen<PatchModule, Schema>(spec, false, m => m.ApplyPatchTool.inputSchema)
    const on = await withThen<PatchModule, Schema>(spec, true, m => m.ApplyPatchTool.inputSchema)
    expect(off.safeParse({ ...patch, then: ['bun test'] }).success).toBe(false)
    expect(on.safeParse({ ...patch, then: ['bun test'] }).success).toBe(true)
    expect(on.safeParse(patch).success).toBe(true)
    expect(on.safeParse({ ...patch, then: ['gofmt -l .', 'go vet ./...', 'go test ./...', 'make build'] }).success).toBe(true)
  })

  test('Edit: the strict schema refuses `then` off and takes it on', async () => {
    const spec = 'src/tools/FileEditTool/types.js'
    const off = await withThen<SchemaModule, Schema>(spec, false, m => m.inputSchema())
    const on = await withThen<SchemaModule, Schema>(spec, true, m => m.inputSchema())
    expect(off.safeParse({ ...edit, then: ['bun test'] }).success).toBe(false)
    expect(on.safeParse({ ...edit, then: ['bun test'] }).success).toBe(true)
    expect(on.safeParse({ ...edit, then: ['a', 'b', 'c', 'd'] }).success).toBe(true)
  })

  // The field describes itself (THEN_DESCRIPTION), so no description repeats
  // it (2026-09-29): with the flag off there is no field and nothing to name.
  test('the prompts never name `then`: the schema field is the one place', async () => {
    type PatchPrompt = { DESCRIPTION: string }
    const patchSpec = 'src/tools/ApplyPatchTool/prompt.js'
    const patchOff = await withThen<PatchPrompt, string>(patchSpec, false, m => m.DESCRIPTION)
    const patchOn = await withThen<PatchPrompt, string>(patchSpec, true, m => m.DESCRIPTION)
    expect(patchOff).not.toContain('`then`')
    expect(patchOn).toBe(patchOff)

    type EditPrompt = { buildEditToolDescription(lean: boolean): string }
    const editSpec = 'src/tools/FileEditTool/prompt.js'
    const editOff = await withThen<EditPrompt, string>(editSpec, false, m => m.buildEditToolDescription(false))
    const editOn = await withThen<EditPrompt, string>(editSpec, true, m => m.buildEditToolDescription(false))
    expect(editOff).not.toContain('`then`')
    expect(editOn).toBe(editOff)
  })
})
