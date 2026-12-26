// `until` on Edit: which lines it covers, what refuses it, and that the rest
// of the tool sees the plain Edit it stands for.
import { randomUUID } from 'crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { createFileStateCacheWithSizeLimit, READ_FILE_STATE_CACHE_SIZE } from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import { FileEditTool } from 'src/tools/FileEditTool/FileEditTool.js'
import type { FileEditInput } from 'src/tools/FileEditTool/types.js'
import { loadRejectionDiff } from 'src/tools/FileEditTool/UI.js'
import { expandUntil, untilSchemaFields } from 'src/tools/FileEditTool/until.js'
import { FILE_NOT_READ_ERROR } from 'src/tools/shared/readBeforeEditMessages.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'

const FILE = [
  "import { x } from './x'", //  1
  '', //                         2
  '/** Pads the end. */', //     3
  'function padEnd(s) {', //     4
  '  while (s.length < 9) {', // 5
  "    s += ' '", //             6
  '  }', //                      7
  '  return s', //               8
  '}', //                        9
  '', //                         10
  '', //                         11
  'function padStart(s) {', //   12
  "  return ' ' + s", //         13
  '}', //                        14
  '',
].join('\n')

/** The file after the edit, and the note. */
function apply(oldString: string, newString: string, until: string, file = FILE): { file: string; note: string } {
  const edit = expandUntil(file, oldString, newString, until)
  if ('error' in edit) throw new Error(edit.error)
  expect(file.split(edit.old_string)).toHaveLength(2)
  return { file: file.replace(edit.old_string, () => edit.new_string), note: edit.note }
}

const without = (first: number, last: number, ...instead: string[]): string => {
  const lines = FILE.split('\n')
  lines.splice(first - 1, last - first + 1, ...instead)
  return lines.join('\n')
}

describe('expandUntil', () => {
  test('a deletion takes the block and the blank lines under it', () => {
    const { file, note } = apply('/** Pads the end. */', '', 'function padStart(')
    expect(file).toBe(without(3, 11))
    expect(note).toBe('until: the edit covers lines 3-9 of the file as it was (7 lines). Line 12, where until starts, stays.')
  })

  test('a rewrite keeps the blank lines, whatever new_string ends with', () => {
    for (const end of ['', '\n', '\n\n\n']) {
      expect(apply('function padEnd(', `const padEnd = s => s.padEnd(9)${end}`, 'function padStart(').file).toBe(without(4, 9, 'const padEnd = s => s.padEnd(9)'))
    }
  })

  test('an anchor without its indentation, or with the newline before it, means the same line', () => {
    const expected = without(5, 7)
    for (const [from, to] of [['  while (', '  return s\n'], ['while (', 'return s\n'], ['\n  while (', '\n  return s\n']] as const) {
      expect(apply(from, '', to).file).toBe(expected)
    }
  })

  test('two anchors that quote the same newline are still two lines', () => {
    expect(apply("  return ' ' + s\n", '', '\n}').file).toBe(without(13, 13))
  })

  test('an anchor from the middle of a line covers the whole line', () => {
    expect(apply('padEnd(s) {', 'function padEnd(s) { return s }', 'padStart(').file).toBe(without(4, 9, 'function padEnd(s) { return s }'))
  })

  test('the next occurrence of until counts, not an earlier one or one old_string quotes', () => {
    expect(apply('function padEnd(s) {\n  while', '', '}\n').file).toBe(without(4, 6))
    expect(apply('function padStart(', 'const padStart = 1', '}').file).toBe(without(12, 13, 'const padStart = 1'))
  })

  test('refuses an until that is not below, saying where it is', () => {
    expect(expandUntil(FILE, 'function padStart(', '', 'function trim(')).toEqual({ error: 'until does not occur after old_string (line 12). Nothing was changed.' })
    expect(expandUntil(FILE, 'function padStart(', '', 'function padEnd(')).toEqual({
      error: 'until does not occur after old_string (line 12); it is on line 4, before it. Nothing was changed.',
    })
  })

  test('refuses an until on a line old_string covers', () => {
    expect(expandUntil(FILE, 'function padEnd(', '', 's) {')).toEqual({ error: 'until starts on line 4, which old_string covers; it must start on a later line. Nothing was changed.' })
  })
})

describe('Edit with until', () => {
  let dir: string
  let path: string
  let ctx: ToolUseContext
  const savedCheckpointing = process.env.CLAUDIN_DISABLE_FILE_CHECKPOINTING

  beforeAll(() => {
    setOriginalFsImplementation()
    process.env.CLAUDIN_DISABLE_FILE_CHECKPOINTING = '1'
    dir = mkdtempSync(join(tmpdir(), 'edit-until-'))
  })
  afterAll(() => {
    if (savedCheckpointing === undefined) delete process.env.CLAUDIN_DISABLE_FILE_CHECKPOINTING
    else process.env.CLAUDIN_DISABLE_FILE_CHECKPOINTING = savedCheckpointing
    rmSync(dir, { recursive: true, force: true })
  })
  beforeEach(() => {
    path = join(dir, `${randomUUID()}.ts`)
    writeFileSync(path, FILE)
    const toolPermissionContext = getEmptyToolPermissionContext()
    ctx = {
      abortController: new AbortController(),
      readFileState: createFileStateCacheWithSizeLimit(READ_FILE_STATE_CACHE_SIZE),
      updateFileHistoryState: () => {},
      agentId: undefined,
      getAppState: () => ({ toolPermissionContext, sessionHooks: new Map() }),
      setAppState: () => {},
      options: {},
    } as unknown as ToolUseContext
  })

  const markRead = () => ctx.readFileState.set(path, { content: '…', timestamp: 0, offset: 1, limit: 1 })
  const resolve = (edit: Partial<FileEditInput>) =>
    FileEditTool.resolveInput!({ file_path: path, old_string: 'function padEnd(', new_string: '', until: 'function padStart(', ...edit } as FileEditInput, ctx)

  test('everything after resolveInput gets the plain Edit, and the result says which lines', async () => {
    markRead()
    const resolved = await resolve({})
    if (!resolved.ok) throw new Error(resolved.message)
    expect(resolved.input).toEqual({ file_path: path, old_string: FILE.split('\n').slice(3, 11).join('\n') + '\n', new_string: '' } as FileEditInput)
    expect(resolved.note).toContain('lines 4-9 of the file as it was (6 lines)')

    expect(await FileEditTool.validateInput!(resolved.input, ctx)).toMatchObject({ result: true })
    await FileEditTool.call(resolved.input, ctx, async () => ({ behavior: 'allow', updatedInput: resolved.input }) as never, { uuid: randomUUID() } as never)
    expect(readFileSync(path, 'utf8')).toBe(without(4, 11))
  })

  test('`then` rides along', async () => {
    markRead()
    const resolved = await resolve({ then: [' git status '] })
    expect(resolved).toMatchObject({ ok: true, input: { then: ['git status'] } })
    expect(Object.keys((resolved as { input: FileEditInput }).input).sort()).toEqual(['file_path', 'new_string', 'old_string', 'then'])
  })

  test('an Edit without until is passed on as it was', async () => {
    const plain = { file_path: path, old_string: 'a', new_string: 'b', replace_all: true }
    for (const until of [undefined, null, '']) {
      expect(await FileEditTool.resolveInput!({ ...plain, until } as FileEditInput, ctx)).toEqual({ ok: true, input: plain as FileEditInput })
    }
  })

  // Any of these run as a plain Edit would replace old_string alone.
  test.each<[string, Partial<FileEditInput>, string]>([
    ['replace_all', { replace_all: true }, 'without replace_all'],
    ['an empty old_string', { old_string: '' }, 'needs an old_string'],
    ['a blank until', { until: '\n' }, 'text that comes after it'],
    ['an old_string that occurs twice', { old_string: 'return' }, 'old_string occurs at lines 8, 13; with until it has to occur once'],
    ['an old_string that is not there', { old_string: 'function trim(' }, 'String to replace not found in file'],
    ['an until that is not there', { until: 'function trim(' }, 'until does not occur after old_string (line 4)'],
  ])('refuses %s, and leaves the file alone', async (_name, edit, message) => {
    markRead()
    const resolved = await resolve(edit)
    expect(resolved).toMatchObject({ ok: false })
    expect((resolved as { message: string }).message).toContain(message)
    expect(readFileSync(path, 'utf8')).toBe(FILE)
  })

  // The transcript keeps the short form, and the rejected row is drawn from it.
  test('a rejected edit shows the lines it would have taken, not the anchor alone', async () => {
    const shown = async (until?: string) => {
      const { patch } = await loadRejectionDiff(path, 'function padEnd(', 'const padEnd = 1\n', false, until)
      return patch.flatMap(hunk => hunk.lines).filter(line => /^[-+]/.test(line))
    }
    expect(await shown('function padStart(')).toEqual([...FILE.split('\n').slice(3, 9).map(line => `-${line}`), '+const padEnd = 1'])
    // One that was refused, or no longer fits the file, is drawn as it was sent.
    expect(await shown('function trim(')).toEqual(await shown())
  })

  test('a file never read is refused even when old_string occurs once: the block was not quoted', async () => {
    expect(await resolve({})).toEqual({ ok: false, message: `${FILE_NOT_READ_ERROR} until covers lines the call does not quote, so it was not edited unread.` })
  })
})

describe('the flag', () => {
  const saved = process.env.CLAUDIN_EDIT_UNTIL
  afterAll(() => {
    if (saved === undefined) delete process.env.CLAUDIN_EDIT_UNTIL
    else process.env.CLAUDIN_EDIT_UNTIL = saved
  })

  test('on by default; `=0` takes the field out of the schema', () => {
    delete process.env.CLAUDIN_EDIT_UNTIL
    expect(Object.keys(untilSchemaFields())).toEqual(['until'])
    process.env.CLAUDIN_EDIT_UNTIL = '0'
    expect(untilSchemaFields()).toEqual({} as never)
  })

  // The schema is built once per process, so the flag is set on a fresh one.
  test('the parse takes it, and message normalization hands it on', () => {
    const script = `
      const { FileEditTool } = await import('src/tools/FileEditTool/FileEditTool.js')
      const { normalizeToolInput } = await import('src/agent/messages/normalizeToolInput.js')
      const input = { file_path: '/nowhere/a.ts', old_string: 'a', new_string: 'b', until: 'c' }
      console.log(JSON.stringify([FileEditTool.inputSchema.safeParse(input).success, normalizeToolInput(FileEditTool, input).until ?? null]))`
    const run = (flag: string) => {
      const child = Bun.spawnSync([process.execPath, '--preload', './src/stubs/test-preload.ts', '-e', script], {
        cwd: join(import.meta.dir, '../../..'),
        env: { ...process.env, CLAUDIN_EDIT_UNTIL: flag },
      })
      return child.exitCode === 0 ? JSON.parse(child.stdout.toString().trim().split('\n').at(-1)!) : child.stderr.toString().slice(-300)
    }
    expect(run('')).toEqual([true, 'c'])
    // Refused rather than dropped: old_string alone would be replaced.
    expect(run('0')).toContain('unrecognized_keys')
  }, 30_000)
})
