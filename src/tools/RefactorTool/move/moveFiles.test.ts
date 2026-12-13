import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import {
  checkMoveFilesPermissions,
  type MoveFilesRequest,
  runMoveFiles,
} from 'src/tools/RefactorTool/move/moveFiles.js'
import type { Resolvers } from 'src/tools/RefactorTool/references/index.js'
import type { CandidateFile, MoveContext, ReferenceEdit } from 'src/tools/RefactorTool/references/types.js'

beforeAll(() => {
  setOriginalFsImplementation()
})

let dir: string

function makeContext(): ToolUseContext {
  const toolPermissionContext = { ...getEmptyToolPermissionContext(), mode: 'bypassPermissions' as const }
  return {
    abortController: new AbortController(),
    readFileState: new FileStateCache(100, 10_000_000),
    updateFileHistoryState: () => {},
    agentId: undefined,
    getAppState: () => ({ toolPermissionContext }),
  } as unknown as ToolUseContext
}

function write(rel: string, body: string): string {
  const abs = join(dir, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body)
  return abs
}

const read = (rel: string): string => readFileSync(join(dir, rel), 'utf8')

/**
 * The engine's stand-in for the language resolvers: a root-relative path
 * string naming a moved file is rewritten to where it lands.
 */
const rootPaths: Resolvers = {
  path: {
    searchTerms: (ctx: MoveContext) => ctx.moves.map(move => relative(ctx.root, move.from)),
    references(file: CandidateFile, ctx: MoveContext) {
      const edits: ReferenceEdit[] = []
      for (const move of ctx.moves) {
        const before = relative(ctx.root, move.from)
        for (let at = file.source.indexOf(before); at >= 0; at = file.source.indexOf(before, at + 1)) {
          edits.push({ file: file.absPath, offset: at, before, after: relative(ctx.root, move.to), kind: 'path' })
        }
      }
      return { edits, skipped: [] }
    },
  },
  names: [],
}

async function move(request: MoveFilesRequest, context = makeContext()) {
  return runWithCwdOverride(dir, async () => {
    const decision = await checkMoveFilesPermissions(request, context, rootPaths)
    if (decision.behavior !== 'allow') throw new Error(`not allowed: ${decision.behavior}`)
    return runMoveFiles(request, context, randomUUID(), rootPaths)
  })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-move-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('runMoveFiles', () => {
  // The changed-files watcher diffs every read-state entry whose file later
  // changes on disk. Every file a move wrote joined the read state, so a
  // move that rewrote importers the model never read made each later change
  // to one of them a snippet in the next request.
  test('only the files the model had read join the read state', async () => {
    const foo = write('src/a/foo.ts', 'export const self = 1\n')
    const main = write('src/main.ts', "import { self } from 'src/a/foo.ts'\n")
    const other = write('src/other.ts', "import { self } from 'src/a/foo.ts'\n")
    const context = makeContext()
    const seen = { timestamp: Date.now(), offset: undefined, limit: undefined }
    context.readFileState.set(foo, { ...seen, content: 'export const self = 1\n' })
    context.readFileState.set(main, { ...seen, content: "import { self } from 'src/a/foo.ts'\n" })
    await move({ from: 'src/a/foo.ts', to: 'src/b/foo.ts' }, context)

    expect(context.readFileState.get(main)?.isPartialView).toBe(true)
    expect(context.readFileState.has(join(dir, 'src/b/foo.ts'))).toBe(true)
    expect(context.readFileState.has(foo)).toBe(false)
    expect(context.readFileState.has(other)).toBe(false)
  })

  test('moves the file and rewrites the references, its own included', async () => {
    write('src/a/foo.ts', "export const self = 'src/a/foo.ts'\n")
    write('src/main.ts', "import { self } from 'src/a/foo.ts'\n")
    const { output } = await move({ from: 'src/a/foo.ts', to: 'src/b/foo.ts' })

    expect(existsSync(join(dir, 'src/a/foo.ts'))).toBe(false)
    expect(read('src/b/foo.ts')).toBe("export const self = 'src/b/foo.ts'\n")
    expect(read('src/main.ts')).toBe("import { self } from 'src/b/foo.ts'\n")
    expect(output).toMatchObject({ type: 'move', siteCount: 2, excluded: 0, repair: false })
    if (output.type !== 'move') throw new Error(output.type)
    expect(output.text).toBe(
      [
        'Moved src/a/foo.ts → src/b/foo.ts.',
        'Rewrote 2 reference(s) in 2 file(s):',
        '  src/a/foo.ts  1 path',
        '    src/a/foo.ts → src/b/foo.ts',
        '  src/main.ts  1 path',
        '    src/a/foo.ts → src/b/foo.ts',
      ].join('\n'),
    )
    expect(output.files.map(file => [file.type, relative(dir, file.absPath), file.movePath && relative(dir, file.movePath)])).toEqual([
      ['move', 'src/a/foo.ts', 'src/b/foo.ts'],
      ['update', 'src/main.ts', undefined],
    ])
  })

  test('a preview writes nothing and lists each site with an id and a token', async () => {
    write('src/a/foo.ts', 'x\n')
    write('src/main.ts', "import 'src/a/foo.ts'\n")
    const { output } = await move({ from: 'src/a/foo.ts', to: 'src/b/foo.ts', mode: 'preview' })

    expect(read('src/main.ts')).toBe("import 'src/a/foo.ts'\n")
    expect(existsSync(join(dir, 'src/a/foo.ts'))).toBe(true)
    if (output.type !== 'movePreview') throw new Error(output.type)
    expect(output.text.split('\n')).toEqual([
      `Refactor move preview: src/a/foo.ts → src/b/foo.ts. 1 reference(s) to rewrite in 1 file(s). sitesToken: ${output.sitesToken}`,
      'src/main.ts',
      "  s01  L1  path        src/a/foo.ts → src/b/foo.ts",
      `Apply with mode:"apply"; to leave sites untouched, add exclude:["s01", …] and sitesToken:"${output.sitesToken}".`,
    ])
  })

  test('excluded sites stay as they are, and need the preview token', async () => {
    write('src/a/foo.ts', 'x\n')
    write('src/one.ts', "'src/a/foo.ts'\n")
    write('src/two.ts', "'src/a/foo.ts'\n")
    const { output: preview } = await move({ from: 'src/a/foo.ts', to: 'src/b/foo.ts', mode: 'preview' })
    if (preview.type !== 'movePreview') throw new Error(preview.type)

    await expect(move({ from: 'src/a/foo.ts', to: 'src/b/foo.ts', exclude: ['s02'], sitesToken: 'stale' })).rejects.toThrow(
      'the tree changed since that preview',
    )
    await expect(
      move({ from: 'src/a/foo.ts', to: 'src/b/foo.ts', exclude: ['s09'], sitesToken: preview.sitesToken }),
    ).rejects.toThrow('no such site id: s09')

    const { output } = await move({ from: 'src/a/foo.ts', to: 'src/b/foo.ts', exclude: ['s02'], sitesToken: preview.sitesToken })
    expect(read('src/one.ts')).toBe("'src/b/foo.ts'\n")
    expect(read('src/two.ts')).toBe("'src/a/foo.ts'\n")
    expect(output).toMatchObject({ type: 'move', siteCount: 1, excluded: 1 })
  })

  test('a file already moved by git mv only gets its references fixed', async () => {
    write('src/b/foo.ts', "export const self = 'src/a/foo.ts'\n")
    write('src/main.ts', "import 'src/a/foo.ts'\n")
    const { output } = await move({ from: 'src/a/foo.ts', to: 'src/b/foo.ts' })

    expect(read('src/b/foo.ts')).toBe("export const self = 'src/b/foo.ts'\n")
    expect(read('src/main.ts')).toBe("import 'src/b/foo.ts'\n")
    if (output.type !== 'move') throw new Error(output.type)
    expect(output.repair).toBe(true)
    expect(output.text.split('\n')[0]).toBe('Repaired the move src/a/foo.ts → src/b/foo.ts.')
    expect(output.files.every(file => file.type === 'update')).toBe(true)
  })

  test('a directory move takes every file and leaves no empty directory behind', async () => {
    write('src/a/one.ts', 'one\n')
    write('src/a/deep/two.ts', "'src/a/one.ts'\n")
    const { output } = await move({ from: 'src/a', to: 'lib/a' })

    expect(existsSync(join(dir, 'src/a'))).toBe(false)
    expect(read('lib/a/one.ts')).toBe('one\n')
    expect(read('lib/a/deep/two.ts')).toBe("'lib/a/one.ts'\n")
    if (output.type !== 'move') throw new Error(output.type)
    expect(output.text.split('\n')[0]).toBe('Moved src/a → lib/a (2 files).')
  })

  test('a file that starts referring to the move after approval is refused, nothing written', async () => {
    write('src/a/foo.ts', 'x\n')
    write('src/main.ts', "'src/a/foo.ts'\n")
    const context = makeContext()
    const request = { from: 'src/a/foo.ts', to: 'src/b/foo.ts' }
    await runWithCwdOverride(dir, () => checkMoveFilesPermissions(request, context, rootPaths))
    write('src/late.ts', "'src/a/foo.ts'\n")
    await expect(
      runWithCwdOverride(dir, () => runMoveFiles(request, context, randomUUID(), rootPaths)),
    ).rejects.toThrow('1 file(s) started referring to the moved files after this call was approved (src/late.ts)')
    expect(existsSync(join(dir, 'src/a/foo.ts'))).toBe(true)
    expect(read('src/main.ts')).toBe("'src/a/foo.ts'\n")
  })

  test('without a permission record the write fails closed', async () => {
    write('src/a/foo.ts', 'x\n')
    await expect(
      runWithCwdOverride(dir, () =>
        runMoveFiles({ from: 'src/a/foo.ts', to: 'src/never/approved.ts' }, makeContext(), randomUUID(), rootPaths),
      ),
    ).rejects.toThrow('the approved file set for this call is no longer on record')
    expect(existsSync(join(dir, 'src/a/foo.ts'))).toBe(true)
  })

  test('call() plans again, against an importer edited since the approval', async () => {
    write('src/a/foo.ts', 'x\n')
    write('src/main.ts', "'src/a/foo.ts'\n")
    const context = makeContext()
    const request = { from: 'src/a/foo.ts', to: 'src/b/foo.ts' }
    await runWithCwdOverride(dir, () => checkMoveFilesPermissions(request, context, rootPaths))
    writeFileSync(join(dir, 'src/main.ts'), "// edited\n'src/a/foo.ts'\n")
    const { output } = await runWithCwdOverride(dir, () => runMoveFiles(request, context, randomUUID(), rootPaths))
    expect(read('src/main.ts')).toBe("// edited\n'src/b/foo.ts'\n")
    expect(output.type).toBe('move')
  })
})

// checkPermissions and call() plan the same input; call() takes the
// permission pass's plan while the tree answers every question it asked the
// same way, and plans again the moment one answer differs.
describe('the permission pass plans once', () => {
  /** rootPaths, prefixing each rewrite with `prefix.txt` (a config every importer depends on), counting the files resolved. */
  function prefixed(resolved: string[]): Resolvers {
    return {
      path: {
        searchTerms: rootPaths.path.searchTerms,
        references(file, ctx) {
          resolved.push(relative(dir, file.absPath))
          const prefix = ctx.readConfig(join(ctx.root, 'prefix.txt'))?.trim() ?? ''
          const { edits, skipped } = rootPaths.path.references(file, ctx)
          return { edits: edits.map(edit => ({ ...edit, after: `${prefix}${edit.after}` })), skipped }
        },
      },
      names: [],
    }
  }

  async function checkThenCall(between: () => void, resolved: string[]) {
    const context = makeContext()
    const request = { from: 'src/a/foo.ts', to: 'src/b/foo.ts' }
    await runWithCwdOverride(dir, () => checkMoveFilesPermissions(request, context, prefixed(resolved)))
    between()
    return runWithCwdOverride(dir, () => runMoveFiles(request, context, randomUUID(), prefixed(resolved)))
  }

  test('an unchanged tree: call() writes the plan already made, resolving nothing again', async () => {
    write('src/a/foo.ts', 'x\n')
    write('src/main.ts', "'src/a/foo.ts'\n")
    write('prefix.txt', './\n')
    const resolved: string[] = []
    await checkThenCall(() => {}, resolved)
    expect(read('src/main.ts')).toBe("'./src/b/foo.ts'\n")
    expect(resolved.sort()).toEqual(['src/a/foo.ts', 'src/main.ts'])
  })

  test('a config the plan read changed since: call() plans again', async () => {
    write('src/a/foo.ts', 'x\n')
    write('src/main.ts', "'src/a/foo.ts'\n")
    write('prefix.txt', './\n')
    const resolved: string[] = []
    await checkThenCall(() => writeFileSync(join(dir, 'prefix.txt'), '@/\n'), resolved)
    expect(read('src/main.ts')).toBe("'@/src/b/foo.ts'\n")
    expect(resolved.length).toBe(4)
  })

  test('a file added to a moved directory since: refused as unapproved, not left behind', async () => {
    write('src/a/foo.ts', 'x\n')
    write('src/main.ts', "'src/a/foo.ts'\n")
    const context = makeContext()
    const request = { from: 'src/a', to: 'src/b' }
    await runWithCwdOverride(dir, () => checkMoveFilesPermissions(request, context, rootPaths))
    write('src/a/late.ts', 'y\n')
    await expect(runWithCwdOverride(dir, () => runMoveFiles(request, context, randomUUID(), rootPaths))).rejects.toThrow(
      'after this call was approved (src/a/late.ts, src/b/late.ts)',
    )
    expect(read('src/a/foo.ts')).toBe('x\n')
  })
})
