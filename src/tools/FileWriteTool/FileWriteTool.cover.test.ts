// FileWriteTool — the surface the topic suites (readGate, elisionGuard,
// diagnostics, prompt) leave unpinned: the tool's metadata and permission
// hooks, the refusals before the read gate, call()'s create/update results,
// its rethrow of an unreadable target, and the LSP notifications. Real temp
// files and a real cache; the only stand-ins are an FsOperations wrapper (a
// stat failure the disk cannot produce on demand) and a spy on the LSP
// manager accessor, both put back after each test.
//
// What a Write does to an existing file's encoding and BOM changes with the
// opencode-round fixes and is pinned in FileWriteTool.bytes.test.ts, not here.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, readFileSync } from 'fs'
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
import { FileWriteTool, type Output } from 'src/tools/FileWriteTool/FileWriteTool.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'
import { useFileBytesEnv } from 'src/tools/shared/__testutils__/fileBytesHarness.js'

const env = useFileBytesEnv('write-cover-')

const restores: Array<() => void> = []
afterEach(() => {
  while (restores.length > 0) restores.pop()!()
  setOriginalFsImplementation()
})

function denyingContext(path: string): ToolUseContext {
  const toolPermissionContext = {
    ...getEmptyToolPermissionContext(),
    alwaysDenyRules: { cliArg: [`Edit(/${path})`] },
  }
  return { ...env.ctx(), getAppState: () => ({ toolPermissionContext }) } as unknown as ToolUseContext
}

function call(file_path: string, content: string) {
  return FileWriteTool.call({ file_path, content }, env.ctx(), undefined as never, { uuid: 'u' } as never)
}

describe('metadata and hooks', () => {
  test('description, prompt and activity text', async () => {
    expect(await FileWriteTool.description()).toBe('Write a file to the local filesystem.')
    expect((await FileWriteTool.prompt()).length).toBeGreaterThan(50)
    const p = join(env.dir(), 'a.ts')
    expect(FileWriteTool.getActivityDescription!({ file_path: p } as never)).toBe(`Writing ${p}`)
    expect(FileWriteTool.getActivityDescription!({} as never)).toBe('Writing file')
  })

  test('the classifier sees path and content; getPath is the path; nothing is indexed for search', () => {
    const input = { file_path: '/x/a.ts', content: 'hello' }
    expect(FileWriteTool.toAutoClassifierInput(input)).toBe('/x/a.ts: hello')
    expect(FileWriteTool.getPath!(input)).toBe('/x/a.ts')
    expect(FileWriteTool.extractSearchText!()).toBe('')
  })

  test('backfillObservableInput expands ~', () => {
    const input = { file_path: '~/w.txt', content: '' }
    FileWriteTool.backfillObservableInput!(input)
    expect(input.file_path).toBe(join(homedir(), 'w.txt'))
  })

  test('the permission matcher matches the file path against a rule pattern', async () => {
    const match = await FileWriteTool.preparePermissionMatcher!({ file_path: '/repo/a.ts', content: '' })
    expect(match('/repo/*')).toBe(true)
    expect(match('/elsewhere/*')).toBe(false)
  })

  test('checkPermissions denies a path a deny rule covers', async () => {
    const p = env.file('denied-perm.txt', 'x\n')
    const decision = await FileWriteTool.checkPermissions({ file_path: p, content: 'y' }, denyingContext(p))
    expect(decision.behavior).toBe('deny')
  })

  test('advise has nothing to say outside memory', () => {
    expect(FileWriteTool.advise!({ file_path: join(env.dir(), 'plain.txt'), content: 'x' })).toBeNull()
  })
})

describe('validateInput refusals before the read gate', () => {
  test('a secret written into team memory is refused', async () => {
    const key = ['AKIA', 'Q'.repeat(16)].join('')
    const r = await FileWriteTool.validateInput({ file_path: join(getTeamMemPath(), 'cover-w.md'), content: key }, env.ctx())
    expect(r).toMatchObject({ result: false, errorCode: 0 })
    expect(r.result === false && r.message).toContain('potential secrets')
  })

  test('a path a deny rule covers is refused', async () => {
    const p = env.file('denied.txt', 'x\n')
    const r = await FileWriteTool.validateInput({ file_path: p, content: 'y' }, denyingContext(p))
    expect(r).toMatchObject({ result: false, errorCode: 1 })
  })

  test('a new file passes', async () => {
    expect(await FileWriteTool.validateInput({ file_path: join(env.dir(), 'brand-new.txt'), content: 'x' }, env.ctx())).toEqual({
      result: true,
    })
  })

  test('a stat failure other than ENOENT propagates', async () => {
    const p = env.file('eacces.txt', 'x\n')
    setFsImplementation({
      ...NodeFsOperations,
      stat: async () => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      },
    })
    await expect(FileWriteTool.validateInput({ file_path: p, content: 'y' }, env.ctx())).rejects.toThrow('EACCES')
  })
})

describe('call()', () => {
  test('a new file is created, cached as read, and reported as created', async () => {
    const p = join(env.dir(), 'sub', 'created.txt')
    const { data } = await call(p, 'hello\n')
    expect(readFileSync(p, 'utf8')).toBe('hello\n')
    expect(data).toMatchObject({ type: 'create', filePath: p, originalFile: null, structuredPatch: [] })
    expect(env.ctx().readFileState.get(p)).toMatchObject({ content: 'hello\n', offset: undefined, limit: undefined })
    expect(FileWriteTool.mapToolResultToToolResultBlockParam(data as Output, 't').content).toBe(
      `File created successfully at: ${p}`,
    )
  })

  test('an existing UTF-8 file read whole is replaced and reported as updated, with a patch', async () => {
    const p = env.file('updated.txt', 'one\ntwo\n')
    const { data } = await call(p, 'one\nTWO\n')
    expect(readFileSync(p, 'utf8')).toBe('one\nTWO\n')
    expect(data).toMatchObject({ type: 'update', originalFile: 'one\ntwo\n' })
    expect((data as Output).structuredPatch.length).toBeGreaterThan(0)
    expect(FileWriteTool.mapToolResultToToolResultBlockParam(data as Output, 't').content).toBe(
      `The file ${p} has been updated successfully.`,
    )
  })

  test('the content is written with the endings the model sent, even over a CRLF file', async () => {
    const p = env.file('crlf.txt', 'a\r\nb\r\n')
    await call(p, 'a\nb\n')
    expect(readFileSync(p, 'utf8')).toBe('a\nb\n')
  })

  test('a target that cannot be read as a file rethrows', async () => {
    const d = join(env.dir(), 'a-dir')
    mkdirSync(d)
    await expect(call(d, 'x')).rejects.toThrow()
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
    await call(p, 'const a = 2\n')
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(changed).toEqual([p])
    expect(saved).toEqual([p])
    const logged = logSpy.mock.calls.map(c => (c[0] as Error).message)
    expect(logged).toContain('change refused')
    expect(logged).toContain('save refused')
  })
})
