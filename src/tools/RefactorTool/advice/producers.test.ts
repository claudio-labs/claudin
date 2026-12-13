// The move notes as Bash, Git and Patch hand them back from `advise` — and
// Bash's one-time refusal in refuse mode — over a small TS project and the
// real resolvers.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import type { ToolUseContext } from 'src/tools/Tool.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import * as applyPatchModule from 'src/tools/ApplyPatchTool/applyPatch.js'
import { ApplyPatchTool } from 'src/tools/ApplyPatchTool/ApplyPatchTool.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { GitTool } from 'src/tools/GitTool/GitTool.js'
import { RefactorTool } from 'src/tools/RefactorTool/RefactorTool.js'
import { resetNoteMemo } from 'src/tools/RefactorTool/advice/moveNote.js'

beforeAll(() => {
  setOriginalFsImplementation()
})

let dir: string
const saved = {
  mode: process.env.CLAUDIN_BASH_REDIRECT,
  off: process.env.CLAUDIN_DISABLE_REFACTOR_REDIRECT,
}

function context(withRefactor = true): ToolUseContext {
  return {
    abortController: new AbortController(),
    options: { tools: withRefactor ? [RefactorTool, BashTool, GitTool, ApplyPatchTool] : [BashTool, GitTool, ApplyPatchTool] },
  } as unknown as ToolUseContext
}

function write(rel: string, body: string): void {
  const abs = join(dir, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body)
}

const inDir = <T>(fn: () => Promise<T>): Promise<T> => runWithCwdOverride(dir, fn)

const MOVE_CALL = 'Refactor({"operation": "move", "from": "src/util/format.ts", "to": "src/text/format.ts"})'

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-advice-'))
  resetNoteMemo()
  delete process.env.CLAUDIN_BASH_REDIRECT
  delete process.env.CLAUDIN_DISABLE_REFACTOR_REDIRECT
  write('src/util/format.ts', 'export const format = 1\n')
  write('src/main.ts', "import { format } from './util/format.js'\n")
  write('src/other.ts', "export { format } from './util/format.js'\n")
  write('src/alone.ts', 'export const alone = 1\n')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  for (const [key, value] of [
    ['CLAUDIN_BASH_REDIRECT', saved.mode],
    ['CLAUDIN_DISABLE_REFACTOR_REDIRECT', saved.off],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('Bash', () => {
  const advise = (command: string, withRefactor = true) =>
    inDir(async () => BashTool.advise!({ command } as never, context(withRefactor)))

  test('a git mv of an imported file: the importers and the filled call', async () => {
    const advice = await advise('mkdir -p src/text && git mv src/util/format.ts src/text/format.ts')
    expect(advice?.suggests).toBe('Refactor')
    expect(advice?.message).toContain('`git mv` leaves 2 files importing src/util/format.ts by its old path (src/main.ts and src/other.ts)')
    expect(advice?.message).toContain(MOVE_CALL)
  })

  test('once per distinct command', async () => {
    const command = 'git mv src/util/format.ts src/text/format.ts'
    expect(await advise(command)).not.toBeNull()
    expect(await advise(command)).toBeNull()
  })

  test('silent for a file nobody imports, and for commands that move nothing', async () => {
    expect(await advise('git mv src/alone.ts src/lone.ts')).toBeNull()
    expect(await advise('ls src && git status')).toBeNull()
  })

  test('silent without Refactor in the toolset, and with the killswitch', async () => {
    expect(await advise('mv src/util/format.ts src/text/format.ts', false)).toBeNull()
    process.env.CLAUDIN_DISABLE_REFACTOR_REDIRECT = '1'
    expect(await advise('mv src/util/format.ts src/text/format.ts')).toBeNull()
  })

  test('a delete asks where it went', async () => {
    const advice = await advise('rm src/util/format.ts')
    expect(advice?.message).toContain('`rm` deletes src/util/format.ts, which 2 files still import')
    expect(advice?.message).toContain('"to": "<its new path>"')
  })

  test('refuse mode refuses once; the same command again runs', async () => {
    process.env.CLAUDIN_BASH_REDIRECT = 'refuse'
    const command = 'git mv src/util/format.ts src/text/format.ts'
    const validate = () => inDir(async () => BashTool.validateInput!({ command } as never, context()))
    const first = await validate()
    expect(first).toMatchObject({ result: false, errorCode: 17 })
    expect(first.result === false && first.message).toContain('send it again unchanged')
    expect(await validate()).toEqual({ result: true })
  })
})

test('Git: a git mv in the batch gets the note; one in another checkout does not', async () => {
  const advise = (input: Record<string, unknown>) => inDir(async () => GitTool.advise!(input as never, context()))
  const advice = await advise({ commands: ['git status', 'git mv src/util/format.ts src/text/format.ts'] })
  expect(advice?.message).toContain(MOVE_CALL)
  expect(await advise({ commands: ['git mv src/util/format.ts src/x.ts'], cwd: '/elsewhere' })).toBeNull()
})

describe('Patch', () => {
  const advise = (patchText: string) => inDir(async () => ApplyPatchTool.advise!({ patchText } as never, context()))

  test('a Move to counts the importers the patch leaves alone', async () => {
    const advice = await advise(
      [
        '*** Begin Patch',
        '*** Update File: src/util/format.ts',
        '*** Move to: src/text/format.ts',
        '@@',
        '-export const format = 1',
        '+export const format = 2',
        '*** Update File: src/main.ts',
        '@@',
        "-import { format } from './util/format.js'",
        "+import { format } from './text/format.js'",
        '*** End Patch',
      ].join('\n'),
    )
    expect(advice?.message).toContain('`Patch` leaves 1 file importing src/util/format.ts by its old path (src/other.ts)')
  })

  test('a patch that fixes every importer itself gets no note', async () => {
    expect(
      await advise(
        [
          '*** Begin Patch',
          '*** Delete File: src/alone.ts',
          '*** End Patch',
        ].join('\n'),
      ),
    ).toBeNull()
  })

  test('with a memory note as well, both arrive as one advice', async () => {
    const spy = spyOn(applyPatchModule, 'applyPatchMemoryNotes').mockReturnValue({ message: 'memory note' })
    try {
      const advice = await advise(
        [
          '*** Begin Patch',
          '*** Update File: src/util/format.ts',
          '*** Move to: src/text/format.ts',
          '@@',
          '-export const format = 1',
          '+export const format = 2',
          '*** End Patch',
        ].join('\n'),
      )
      expect(advice?.message).toStartWith('memory note\n\n')
      expect(advice?.message).toContain('`Patch` leaves 2 files importing src/util/format.ts by its old path')
      expect(advice?.suggests).toBe('Refactor')
    } finally {
      spy.mockRestore()
    }
  })
})
