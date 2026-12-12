// Shared setup for the suites that pin what Edit, Patch and Write do to a
// file's BYTES (encoding, BOM, line endings, final newline, symlinks): a temp
// dir, a tool context, file checkpointing off, and the three tools driven the
// way the agent loop drives them — validateInput, then call(). Call
// useFileBytesEnv() at a test file's top level so its hooks register in that
// file's scope.
//
// This is NOT a `*.test.ts` file: it declares no tests and bun does not
// collect it. It is only ever imported.
import { randomUUID } from 'crypto'
import { afterAll, beforeAll, beforeEach } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getFileModificationTime } from 'src/shared/fs/file.js'
import {
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
} from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import { runApplyPatch } from 'src/tools/ApplyPatchTool/applyPatch.js'
import { FileEditTool } from 'src/tools/FileEditTool/FileEditTool.js'
import type { FileEditInput } from 'src/tools/FileEditTool/types.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import { FileWriteTool } from 'src/tools/FileWriteTool/FileWriteTool.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'

type FileBytesEnv = {
  ctx: () => ToolUseContext
  dir: () => string
  /** A file holding exactly these bytes, marked as read whole (as UTF-8, CRLF folded). */
  file: (name: string, bytes: Buffer | string) => string
  /** A file holding exactly these bytes, NOT marked as read. */
  unread: (name: string, bytes: Buffer | string) => string
  markRead: (path: string) => void
  /** validateInput, then call(); a refusal throws `refused: <message>`. */
  edit: (input: FileEditInput) => Promise<unknown>
  /** The refusal or thrown error message, or null when the edit applied. */
  editError: (input: FileEditInput) => Promise<string | null>
  patch: (body: string) => ReturnType<typeof runApplyPatch>
  /** The thrown error message, or null when the patch applied. */
  patchError: (body: string) => Promise<string | null>
  write: (path: string, content: string) => Promise<unknown>
  /** FileReadTool.call with this context; returns the model-facing text. */
  read: (path: string, extra?: Record<string, unknown>) => Promise<string>
}

export const hex = (p: string): string => readFileSync(p).toString('hex')
/** Byte-exact view with `\r` visible, for line-ending assertions. */
export const raw = (p: string): string => JSON.stringify(readFileSync(p, 'latin1'))

export function useFileBytesEnv(prefix: string): FileBytesEnv {
  const saved = {
    CLAUDIN_DISABLE_FILE_CHECKPOINTING: process.env.CLAUDIN_DISABLE_FILE_CHECKPOINTING,
    CLAUDIN_SIMPLE: process.env.CLAUDIN_SIMPLE,
    CLAUDIN_DISABLE_TOOL_RESULT_CACHE: process.env.CLAUDIN_DISABLE_TOOL_RESULT_CACHE,
  }
  let dir = ''
  let ctx: ToolUseContext
  let n = 0

  beforeAll(() => {
    setOriginalFsImplementation()
    // call() would back the file up under the config dir otherwise.
    process.env.CLAUDIN_DISABLE_FILE_CHECKPOINTING = '1'
    // Skill discovery walks the real tree; the result cache short-circuits Read.
    process.env.CLAUDIN_SIMPLE = '1'
    process.env.CLAUDIN_DISABLE_TOOL_RESULT_CACHE = '1'
    dir = mkdtempSync(join(tmpdir(), prefix))
  })

  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })

  beforeEach(() => {
    const toolPermissionContext = getEmptyToolPermissionContext()
    ctx = {
      abortController: new AbortController(),
      readFileState: createFileStateCacheWithSizeLimit(READ_FILE_STATE_CACHE_SIZE),
      updateFileHistoryState: () => {},
      agentId: undefined,
      getAppState: () => ({ toolPermissionContext }),
      setAppState: () => {},
      options: {},
    } as unknown as ToolUseContext
  })

  const markRead = (p: string): void => {
    ctx.readFileState.set(p, {
      content: readFileSync(p, 'utf8').replaceAll('\r\n', '\n'),
      timestamp: getFileModificationTime(p),
      offset: undefined,
      limit: undefined,
    })
  }
  const unread = (name: string, bytes: Buffer | string): string => {
    const p = join(dir, `${n++}-${name}`)
    writeFileSync(p, bytes)
    return p
  }
  const edit = async (input: FileEditInput): Promise<unknown> => {
    const verdict = await FileEditTool.validateInput(input, ctx)
    if (!verdict.result) throw new Error(`refused: ${verdict.message}`)
    const { data } = await FileEditTool.call(input, ctx, undefined as never, { uuid: randomUUID() } as never)
    return data
  }
  const patch = (body: string) =>
    runApplyPatch({ patchText: `*** Begin Patch\n${body}\n*** End Patch` }, ctx, randomUUID())

  return {
    ctx: () => ctx,
    dir: () => dir,
    markRead,
    unread,
    file: (name, bytes) => {
      const p = unread(name, bytes)
      markRead(p)
      return p
    },
    edit,
    editError: async input => {
      try {
        await edit(input)
        return null
      } catch (e) {
        return e instanceof Error ? e.message : String(e)
      }
    },
    patch,
    patchError: async body => {
      try {
        await patch(body)
        return null
      } catch (e) {
        return e instanceof Error ? e.message : String(e)
      }
    },
    write: async (p, content) => {
      const input = { file_path: p, content }
      const verdict = await FileWriteTool.validateInput(input, ctx)
      if (!verdict.result) throw new Error(`refused: ${verdict.message}`)
      return FileWriteTool.call(input, ctx, undefined as never, { uuid: randomUUID() } as never)
    },
    read: async (p, extra = {}) => {
      const { data } = await FileReadTool.call(
        { file_path: p, ...extra } as never,
        ctx,
        undefined as never,
        undefined as never,
      )
      const block = FileReadTool.mapToolResultToToolResultBlockParam(data as never, 'read-id')
      const content = block.content
      return typeof content === 'string' ? content : JSON.stringify(content)
    },
  }
}
