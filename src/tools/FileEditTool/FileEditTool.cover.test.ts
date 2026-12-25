// FileEditTool — the surface the topic suites (call, readGate, elisionGuard,
// memoryGuard, writeFingerprint, diagnostics) leave unpinned: the tool's
// metadata and permission hooks, every validateInput refusal, the
// whitespace-tolerant match through call(), the LSP notifications, and the
// result text. Real temp files and a real cache; the only stand-ins are an
// FsOperations wrapper (a stat the disk cannot produce) and a spy on the LSP
// manager accessor, both put back after each test.
//
// Behavior the opencode-round fixes (2026-12-12) changed (non-UTF-8 decoding,
// mixed line endings, replace_all deletion, the settings `$&` simulation) is
// pinned in FileEditTool.encoding/lineEndings/replaceAll/settingsSimulation,
// not here.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import * as lspManagerModule from 'src/platform/lsp/manager.js'
import * as logModule from 'src/shared/log.js'
import {
  NodeFsOperations,
  setFsImplementation,
  setOriginalFsImplementation,
} from 'src/shared/fs/fsOperations.js'
import { getTeamMemPath } from 'src/memory/memdir/teamMemPaths.js'
import { FileEditTool } from 'src/tools/FileEditTool/FileEditTool.js'
import type { FileEditInput, FileEditOutput } from 'src/tools/FileEditTool/types.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'
import { useFileBytesEnv } from 'src/tools/shared/__testutils__/fileBytesHarness.js'

const env = useFileBytesEnv('edit-cover-')

const restores: Array<() => void> = []
afterEach(() => {
  while (restores.length > 0) restores.pop()!()
  setOriginalFsImplementation()
})

function validate(input: FileEditInput, ctx: ToolUseContext = env.ctx()) {
  return FileEditTool.validateInput(input, ctx)
}

async function refusal(input: FileEditInput, ctx?: ToolUseContext) {
  const r = await validate(input, ctx)
  if (r.result) throw new Error('expected a refusal, got a pass')
  return r
}

/** A context whose permission rules deny Edit on `path`. */
function denyingContext(path: string): ToolUseContext {
  const toolPermissionContext = {
    ...getEmptyToolPermissionContext(),
    alwaysDenyRules: { cliArg: [`Edit(/${path})`] },
  }
  return { ...env.ctx(), getAppState: () => ({ toolPermissionContext }) } as unknown as ToolUseContext
}

function result(data: unknown): string {
  return FileEditTool.mapToolResultToToolResultBlockParam(data as FileEditOutput, 'tid').content as string
}

describe('metadata and hooks', () => {
  test('description, prompt and activity text', async () => {
    expect(await FileEditTool.description()).toBe('A tool for editing files')
    expect((await FileEditTool.prompt()).length).toBeGreaterThan(100)
    const p = join(env.dir(), 'a.ts')
    expect(FileEditTool.getActivityDescription!({ file_path: p } as never)).toBe(
      `Editing ${p}`,
    )
    expect(FileEditTool.getActivityDescription!({} as never)).toBe('Editing file')
  })

  test('the classifier sees the path and the new text; getPath is the path', () => {
    const input = { file_path: '/x/a.ts', old_string: 'a', new_string: 'b' }
    expect(FileEditTool.toAutoClassifierInput(input)).toBe('/x/a.ts: b')
    expect(FileEditTool.getPath!(input)).toBe('/x/a.ts')
  })

  test('backfillObservableInput expands ~ so hook allowlists see the absolute path', () => {
    const input = { file_path: '~/notes.txt', old_string: 'a', new_string: 'b' }
    FileEditTool.backfillObservableInput!(input)
    expect(input.file_path).toBe(join(homedir(), 'notes.txt'))
  })

  test('the permission matcher matches the file path against a rule pattern', async () => {
    const match = await FileEditTool.preparePermissionMatcher!({
      file_path: '/repo/src/a.ts',
      old_string: 'a',
      new_string: 'b',
    })
    expect(match('/repo/src/*')).toBe(true)
    expect(match('/other/*')).toBe(false)
  })

  test('resolveInput passes an input with no `then` through unchanged', async () => {
    const input = { file_path: '/x/a.ts', old_string: 'a', new_string: 'b' }
    expect(await FileEditTool.resolveInput!(input, env.ctx())).toEqual({ ok: true, input })
  })

  test('checkPermissions denies a path a deny rule covers', async () => {
    const p = env.file('denied-perm.txt', 'x\n')
    const decision = await FileEditTool.checkPermissions(
      { file_path: p, old_string: 'x', new_string: 'y' },
      denyingContext(p),
    )
    expect(decision.behavior).toBe('deny')
  })

  test('inputsEquivalent: literal equality, another file, and the same outcome by other strings', () => {
    const p = env.file('equiv.txt', 'alpha beta\n')
    const a = { file_path: p, old_string: 'alpha', new_string: 'gamma' }
    expect(FileEditTool.inputsEquivalent!(a, { ...a })).toBe(true)
    expect(FileEditTool.inputsEquivalent!(a, { ...a, file_path: `${p}.other` })).toBe(false)
    expect(FileEditTool.inputsEquivalent!(a, { file_path: p, old_string: 'alpha ', new_string: 'gamma ' })).toBe(true)
    expect(FileEditTool.inputsEquivalent!(a, { file_path: p, old_string: 'beta', new_string: 'gamma' })).toBe(false)
  })
})

describe('validateInput refusals', () => {
  test('a secret written into team memory is refused before any disk access', async () => {
    const key = ['AKIA', 'Q'.repeat(16)].join('')
    const r = await refusal({ file_path: join(getTeamMemPath(), 'cover-secret.md'), old_string: 'a', new_string: key })
    expect(r.errorCode).toBe(0)
    expect(r.message).toContain('potential secrets')
  })

  test('old_string equal to new_string asks, naming the no-op', async () => {
    const p = env.file('same.txt', 'x\n')
    const r = await refusal({ file_path: p, old_string: 'x', new_string: 'x' })
    expect(r.errorCode).toBe(1)
    expect(r.message).toContain('No changes to make')
  })

  test('a path a deny rule covers is refused', async () => {
    const p = env.file('denied.txt', 'x\n')
    const r = await refusal({ file_path: p, old_string: 'x', new_string: 'y' }, denyingContext(p))
    expect(r.errorCode).toBe(2)
    expect(r.message).toContain('denied by your permission settings')
  })

  test('a file over 1 GiB is refused as too large', async () => {
    const p = env.file('huge.txt', 'x\n')
    setFsImplementation({
      ...NodeFsOperations,
      stat: async () => ({ size: 2 * 1024 * 1024 * 1024 }) as never,
    })
    const r = await refusal({ file_path: p, old_string: 'x', new_string: 'y' })
    expect(r.errorCode).toBe(10)
    expect(r.message).toContain('File is too large to edit')
  })

  test('a stat failure other than ENOENT propagates', async () => {
    const p = env.file('eacces.txt', 'x\n')
    setFsImplementation({
      ...NodeFsOperations,
      stat: async () => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      },
    })
    await expect(validate({ file_path: p, old_string: 'x', new_string: 'y' })).rejects.toThrow('EACCES')
  })

  test('a read failure other than ENOENT propagates', async () => {
    const d = join(env.dir(), 'a-directory')
    mkdirSync(d)
    await expect(validate({ file_path: d, old_string: 'x', new_string: 'y' })).rejects.toThrow()
  })

  test('a missing file: empty old_string creates it, anything else is refused with how to create it', async () => {
    const p = join(env.dir(), 'missing.txt')
    expect(await validate({ file_path: p, old_string: '', new_string: 'hello\n' })).toEqual({ result: true })
    const r = await refusal({ file_path: p, old_string: 'x', new_string: 'y' })
    expect(r.errorCode).toBe(4)
    expect(r.message).toContain('File does not exist.')
    expect(r.message).toContain('To create it, use Write, or Edit with an empty old_string.')
  })

  test('empty old_string on a file with content is refused; on an empty file it passes', async () => {
    const full = env.file('full.txt', 'content\n')
    const r = await refusal({ file_path: full, old_string: '', new_string: 'more' })
    expect(r.errorCode).toBe(3)
    expect(r.message).toBe('Cannot create new file - file already exists.')
    const empty = env.file('empty.txt', '')
    expect(await validate({ file_path: empty, old_string: '', new_string: 'first\n' })).toEqual({ result: true })
  })

  test('a notebook is sent to NotebookEdit', async () => {
    const p = env.file('nb.ipynb', '{"cells": []}\n')
    const r = await refusal({ file_path: p, old_string: 'cells', new_string: 'x' })
    expect(r.errorCode).toBe(5)
    expect(r.message).toContain('Jupyter Notebook')
  })

  test('a never-read file whose old_string is absent is refused with the count', async () => {
    const p = env.unread('unread.txt', 'alpha\n')
    const r = await refusal({ file_path: p, old_string: 'omega', new_string: 'x' })
    expect(r.errorCode).toBe(6)
    expect(r.message).toContain('old_string does not occur in it')
  })

  test('not found: names where old_string stops matching, or that it matches nowhere', async () => {
    const p = env.file('nf.txt', 'line one\nline two\n')
    const r = await refusal({ file_path: p, old_string: 'zzz', new_string: 'y' })
    expect(r.errorCode).toBe(8)
    expect(r.message).toStartWith('String to replace not found in file.')
  })

  test('several exact matches without replace_all list their lines', async () => {
    const p = env.file('multi.txt', 'x = 1\ny\nx = 1\n')
    const r = await refusal({ file_path: p, old_string: 'x = 1', new_string: 'x = 2' })
    expect(r.errorCode).toBe(9)
    expect(r.message).toContain('Found 2 matches of the string to replace, at lines 1, 3')
    expect(r).toMatchObject({ meta: { actualOldString: 'x = 1' } })
  })

  test('several whitespace-tolerant matches are ambiguous', async () => {
    const p = env.file('fuzzy-ambig.txt', 'foo()\nbar\nfoo()\n')
    const r = await refusal({ file_path: p, old_string: 'foo()   ', new_string: 'baz()' })
    expect(r.errorCode).toBe(9)
    expect(r.message).toContain('at lines 1, 3')
  })

  test('a settings file the edit would leave invalid is refused', async () => {
    const d = join(env.dir(), 'proj', '.claudin')
    mkdirSync(d, { recursive: true })
    const p = join(d, 'settings.json')
    writeFileSync(p, '{"model": "abc"}\n')
    env.markRead(p)
    const r = await refusal({ file_path: p, old_string: '"abc"', new_string: '"abc",,' })
    expect(r.errorCode).toBe(10)
    expect(r.message).toContain('settings.json validation failed after edit')
  })
})

describe('call()', () => {
  test('a whitespace-drifted old_string is matched and new_string re-indented to the file', async () => {
    const p = env.file('fuzzy.ts', 'function f() {\n    return 1\n}\n')
    const input = { file_path: p, old_string: 'return 1  ', new_string: 'return 2' }
    expect(await validate(input)).toMatchObject({ result: true })
    await env.edit(input)
    expect(readFileSync(p, 'utf8')).toBe('function f() {\n    return 2\n}\n')
  })

  test('a call on a path that cannot be read as a file rethrows', async () => {
    const d = join(env.dir(), 'dir-call')
    mkdirSync(d)
    await expect(
      FileEditTool.call({ file_path: d, old_string: 'a', new_string: 'b' }, env.ctx(), undefined as never, {
        uuid: 'u',
      } as never),
    ).rejects.toThrow()
  })

  test('a never-read file is edited when old_string occurs once, and the result says so', async () => {
    const p = env.unread('unread-once.txt', 'alpha\nbeta\n')
    const data = await env.edit({ file_path: p, old_string: 'beta', new_string: 'gamma' })
    expect(readFileSync(p, 'utf8')).toBe('alpha\ngamma\n')
    expect((data as FileEditOutput).unread).toBe(true)
    expect(result(data)).toContain('The file')
  })

  test('the LSP server is told of the change and the save; a rejected notice is logged, not thrown', async () => {
    const changed: string[] = []
    const saved: string[] = []
    const manager = {
      changeFile: async (path: string) => {
        changed.push(path)
        throw new Error('change refused')
      },
      saveFile: async (path: string) => {
        saved.push(path)
        throw new Error('save refused')
      },
      getServerForFile: () => undefined,
    }
    const lspSpy = spyOn(lspManagerModule, 'getLspServerManager').mockReturnValue(manager as never)
    const logSpy = spyOn(logModule, 'logError').mockImplementation(() => {})
    restores.push(() => lspSpy.mockRestore(), () => logSpy.mockRestore())

    const p = env.file('lsp.ts', 'const a = 1\n')
    await env.edit({ file_path: p, old_string: 'const a = 1', new_string: 'const a = 2' })
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(changed).toEqual([p])
    expect(saved).toEqual([p])
    const logged = logSpy.mock.calls.map(c => (c[0] as Error).message)
    expect(logged).toContain('change refused')
    expect(logged).toContain('save refused')
  })
})

describe('the result text', () => {
  const base = {
    filePath: '/x/a.ts',
    oldString: 'a',
    newString: 'b',
    originalFile: 'a\n',
    structuredPatch: [],
    userModified: false,
    replaceAll: false,
  }

  test('a plain edit, a user-modified one, and replace_all', () => {
    expect(result(base)).toBe('The file /x/a.ts has been updated successfully.')
    expect(result({ ...base, userModified: true })).toContain('The user modified your proposed changes')
    expect(result({ ...base, replaceAll: true })).toBe(
      'The file /x/a.ts has been updated. All occurrences were successfully replaced.',
    )
  })

  test('an unread edit carries the applied-unread note', () => {
    expect(result({ ...base, unread: true })).toContain('old_string matched it exactly once')
  })
})
