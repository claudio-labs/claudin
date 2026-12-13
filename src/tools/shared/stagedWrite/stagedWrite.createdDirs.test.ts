// A batch that moves a file into a new directory and then fails part-way
// leaves the tree as it found it: the files restored, and the directories the
// batch created gone with them.

import { randomUUID } from 'crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'

import { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import {
  commitStagedChanges,
  readFileForStaging,
  stageContentReplacement,
  stageMove,
} from 'src/tools/shared/stagedWrite/stagedWrite.js'

const saved = process.env.CLAUDIN_DISABLE_FILE_CHECKPOINTING
let dir: string
let ctx: ToolUseContext

beforeAll(() => {
  setOriginalFsImplementation()
  process.env.CLAUDIN_DISABLE_FILE_CHECKPOINTING = '1'
})

afterAll(() => {
  if (saved === undefined) delete process.env.CLAUDIN_DISABLE_FILE_CHECKPOINTING
  else process.env.CLAUDIN_DISABLE_FILE_CHECKPOINTING = saved
})

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'staged-review-'))
  ctx = {
    abortController: new AbortController(),
    readFileState: new FileStateCache(100, 10_000_000),
    updateFileHistoryState: () => {},
    agentId: undefined,
    getAppState: () => ({}),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
  return () => rmSync(dir, { recursive: true, force: true })
})

test('a failed batch removes the directories its moves created', async () => {
  const a = join(dir, 'a.ts')
  const b = join(dir, 'b.ts')
  writeFileSync(a, "import { b } from './b.js'\n")
  writeFileSync(b, 'export const b = 1\n')
  const move = stageMove(a, join(dir, 'new/deep/a.ts'), {
    base: readFileForStaging(a),
    newContent: "import { b } from '../../b.js'\n",
  })
  const update = stageContentReplacement(b, 'export const b = 2\n', readFileForStaging(b))
  // Someone edits b between staging and commit: the second write is refused.
  writeFileSync(b, 'export const b = 3\n')

  await expect(commitStagedChanges([move, update], ctx, randomUUID())).rejects.toThrow()

  expect(readFileSync(a, 'utf8')).toBe("import { b } from './b.js'\n")
  expect(existsSync(join(dir, 'new/deep/a.ts'))).toBe(false)
  // mkdir -p of new/deep was part of the batch; the rollback leaves it behind.
  expect(existsSync(join(dir, 'new'))).toBe(false)
})
