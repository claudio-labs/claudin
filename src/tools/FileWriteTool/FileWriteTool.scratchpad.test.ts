// Census 12-18 W1: a Write to a file the session's own Bash had just created
// in the session scratchpad was refused as "has not been read yet". 6 of the
// window's 7 never-read refusals were there (ferrous-dns 08c613e1 ×4 from
// sub-agents, claudin 64b47fe7, mac dc514d31), after `echo '{}' >`, `cp` or
// `gh … >`. The scratchpad is the session's throwaway directory
// (agent/scratchpad.ts), so a never-read file there is written. Everything
// else keeps the gate: a file outside it, a `..` out of it, another session's
// scratchpad, and a file read and then changed by another writer ("modified
// since read" — the one case where overwriting loses someone's work).
//
// Driven through the real validateInput and call() against real files. The
// session is switched to a fresh id, so getScratchpadDir() is a directory
// this file creates and removes.
import { randomUUID } from 'crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import { getScratchpadDir } from 'src/agent/scratchpad.js'
import { getSessionId, getSessionProjectDir, switchSession } from 'src/platform/bootstrap/state.js'
import { getFileModificationTime } from 'src/shared/fs/file.js'
import {
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
} from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import { asSessionId } from 'src/shared/types/ids.js'
import { FILE_UNEXPECTEDLY_MODIFIED_ERROR } from 'src/tools/FileEditTool/constants.js'
import { FileWriteTool } from 'src/tools/FileWriteTool/FileWriteTool.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'

const savedSession = getSessionId()
const savedProjectDir = getSessionProjectDir()
const savedCheckpointing = process.env.CLAUDIN_DISABLE_FILE_CHECKPOINTING
const session = randomUUID()
const otherSession = randomUUID()
/** <project tmp>/<hash of the session id> */
let pad = ''
/** The same of another session. */
let otherPad = ''
let outside = ''
let ctx: ToolUseContext

beforeAll(() => {
  setOriginalFsImplementation()
  // call() would back the file up under the config dir otherwise.
  process.env.CLAUDIN_DISABLE_FILE_CHECKPOINTING = '1'
  switchSession(asSessionId(otherSession))
  otherPad = getScratchpadDir()
  switchSession(asSessionId(session))
  pad = getScratchpadDir()
  mkdirSync(pad, { recursive: true, mode: 0o700 })
  outside = mkdtempSync(join(tmpdir(), 'write-scratchpad-outside-'))
  expect(dirname(pad)).toBe(dirname(otherPad))
  expect(pad).not.toBe(otherPad)
  expect(outside.startsWith(pad)).toBe(false)
})

afterAll(() => {
  switchSession(savedSession, savedProjectDir)
  if (savedCheckpointing === undefined) delete process.env.CLAUDIN_DISABLE_FILE_CHECKPOINTING
  else process.env.CLAUDIN_DISABLE_FILE_CHECKPOINTING = savedCheckpointing
  // Never their parent: it holds the scratchpad of every session of this project, one that runs these tests included.
  rmSync(pad, { recursive: true, force: true })
  rmSync(otherPad, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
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

/** What `echo '{}' > $D/new-queries.json` left behind (08c613e1 seq 3651): bytes the model never read. */
function bashCreated(path: string, text = '{}\n'): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return path
}

const NEW = '{\n  "Clear filters": { "fr": "Effacer les filtres" }\n}\n'

function validate(path: string) {
  return FileWriteTool.validateInput({ file_path: path, content: NEW }, ctx)
}

function write(path: string, content = NEW) {
  return FileWriteTool.call(
    { file_path: path, content },
    ctx,
    undefined as never,
    { uuid: randomUUID() } as never,
  )
}

async function refusal(p: ReturnType<typeof validate>) {
  const r = await p
  if (r.result) throw new Error('expected a refusal, got a pass')
  return r
}

describe('a never-read file in the session scratchpad is written', () => {
  test('census 12-18: ferrous-dns 08c613e1 seq 3654 — validateInput accepts new-queries.json after `echo > `', async () => {
    const p = bashCreated(join(pad, 'i18n/new-queries.json'))
    expect(await validate(p)).toEqual({ result: true })
  })

  test('census 12-18: claudin 64b47fe7 seq 13897 — call() writes paths-scale.test.ts with no read entry', async () => {
    // call() runs its own staleness check (FileWriteTool.ts:429): no entry → "unexpectedly modified".
    const p = bashCreated(join(pad, 'perf44/paths-scale.test.ts'), "import { test } from 'bun:test'\n")
    await write(p)
    expect(readFileSync(p, 'utf8')).toBe(NEW)
  })
})

// The scratchpad pass skips the read gate, not the checks every Write gets:
// content that elides part of the file is still refused (elisionGuard.ts).
describe('the scratchpad pass keeps the elision guard', () => {
  const savedGuard = process.env.CLAUDIN_ELISION_GUARD
  beforeEach(() => {
    delete process.env.CLAUDIN_ELISION_GUARD
  })
  afterEach(() => {
    if (savedGuard === undefined) delete process.env.CLAUDIN_ELISION_GUARD
    else process.env.CLAUDIN_ELISION_GUARD = savedGuard
  })

  test('a never-read scratchpad file written with `// ... rest of the file unchanged ...` is refused (errorCode 5)', async () => {
    const p = bashCreated(join(pad, 'gen/never-read.ts'), 'export const a = 1\nexport const b = 2\n')
    const r = await refusal(
      FileWriteTool.validateInput(
        { file_path: p, content: 'export const a = 10\n// ... rest of the file unchanged ...\n' },
        ctx,
      ),
    )
    expect(r.errorCode).toBe(5)
    expect(r.message).toContain('Write refused: content line 2')
  })
})

describe('controls', () => {
  test('a never-read file outside the scratchpad is still refused (errorCode 2)', async () => {
    const p = bashCreated(join(outside, 'new-dns-filter.json'))
    const r = await refusal(validate(p))
    expect(r.errorCode).toBe(2)
    expect(r.message).toStartWith('File has not been read yet.')
  })

  test('call() on an existing never-read file outside the scratchpad throws and leaves its bytes as they were', async () => {
    const before = '{\n  "kept": true\n}\n'
    const p = bashCreated(join(outside, 'never-read-call.json'), before)
    await expect(write(p)).rejects.toThrow(FILE_UNEXPECTEDLY_MODIFIED_ERROR)
    expect(readFileSync(p, 'utf8')).toBe(before)
  })

  test('a `scratchpad/../` path is not the scratchpad', async () => {
    const escaped = bashCreated(join(dirname(pad), `${session}.json`))
    try {
      // Kept literal: the check must normalize the `..`, not trust the prefix.
      const r = await refusal(validate(`${pad}/../${session}.json`))
      expect(r.errorCode).toBe(2)
    } finally {
      rmSync(escaped)
    }
  })

  test("another session's scratchpad is not this one's", async () => {
    const p = bashCreated(join(otherPad, 'pr-body.md'), '## Summary\n')
    const r = await refusal(validate(p))
    expect(r.errorCode).toBe(2)
  })

  test('a scratchpad file read whole, then changed on disk, keeps "modified since read" (errorCode 3)', async () => {
    const p = bashCreated(join(pad, 'i18n/stale.json'))
    ctx.readFileState.set(p, {
      content: readFileSync(p, 'utf8'),
      timestamp: getFileModificationTime(p),
      offset: undefined,
      limit: undefined,
    })
    // A parallel sub-agent's write: the mtime moves past the entry's.
    const later = new Date(Date.now() + 10_000)
    utimesSync(p, later, later)
    const r = await refusal(validate(p))
    expect(r.errorCode).toBe(3)
    expect(r.message).toContain('modified since read')
  })

  test('a brand-new scratchpad file needs no read', async () => {
    expect(await validate(join(pad, 'fresh.json'))).toEqual({ result: true })
  })
})
