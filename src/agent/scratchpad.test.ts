import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'

import { getTaskOutputPath } from 'src/agent/tasks/diskOutput.js'
import { getOriginalCwd, getSessionId, setOriginalCwd, switchSession } from 'src/platform/bootstrap/state.js'
import { getClaudeTempDir, getProjectTempDir } from 'src/platform/tmpdir.js'
import type { SessionId } from 'src/shared/types/ids.js'
import {
  createScratchpadDirOnSessionSwitch,
  ensureScratchpadDir,
  getScratchpadDir,
  isInScratchpad,
  isScratchpadEnabled,
} from 'src/agent/scratchpad.js'

const ENV = 'CLAUDIN_SCRATCHPAD'
const saved = process.env[ENV]

afterEach(() => {
  if (saved === undefined) delete process.env[ENV]
  else process.env[ENV] = saved
})

// Everything these tests create goes under a temp root of their own, the
// per-project dir included: the recursive mkdir creates that one too where it
// was missing (a fresh CI runner, a new worktree), and the real /tmp keeps it.
const savedTmpdir = process.env.CLAUDIN_TMPDIR
let root: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'scratchpad-test-'))
  process.env.CLAUDIN_TMPDIR = root
  getClaudeTempDir.cache.clear?.()
})

afterAll(() => {
  if (savedTmpdir === undefined) delete process.env.CLAUDIN_TMPDIR
  else process.env.CLAUDIN_TMPDIR = savedTmpdir
  getClaudeTempDir.cache.clear?.()
  rmSync(root, { recursive: true, force: true })
})

describe('isScratchpadEnabled', () => {
  test('on unless CLAUDIN_SCRATCHPAD=0', () => {
    delete process.env[ENV]
    expect(isScratchpadEnabled()).toBe(true)
    process.env[ENV] = '0'
    expect(isScratchpadEnabled()).toBe(false)
  })
})

// Every command that uses the directory spells its path, and so does most of
// what those commands print: 20,000 times in 25 days at 105 characters.
describe('the directory is short', () => {
  const project = (cwd: string): string => {
    const before = getOriginalCwd()
    setOriginalCwd(cwd)
    try {
      return relative(getClaudeTempDir(), getProjectTempDir())
    } finally {
      setOriginalCwd(before)
    }
  }

  test('the project by its name and a hash of its path, the session by a hash of its id', () => {
    expect(getProjectTempDir().startsWith(realpathSync(root))).toBe(true)
    expect(project('/Users/someone/work/claudin')).toMatch(/^claudin-[0-9a-f]{6}$/)
    expect(relative(getProjectTempDir(), getScratchpadDir())).toMatch(/^[0-9a-f]{8}$/)
  })

  // A host may pass ids that start with the time (UUIDv7).
  test('two sessions whose ids start the same do not share it', () => {
    const before = getSessionId()
    const dirOf = (id: string): string => {
      switchSession(id as SessionId)
      return getScratchpadDir()
    }
    try {
      expect(dirOf('019b7b2c-4e10-7a31-8c55-1f0e6d2b9a01')).not.toBe(dirOf('019b7b2c-ea50-7c02-9b1f-77aa01d4ce55'))
    } finally {
      switchSession(before)
    }
  })

  test('two projects of one name do not share it, and one project always gets the same', () => {
    expect(project('/a/app')).not.toBe(project('/b/app'))
    expect(project('/a/app')).toBe(project('/a/app'))
  })

  test('a name is kept plain and bounded, whatever the directory is called', () => {
    expect(project('/x/My App (v2)')).toMatch(/^My-App-v2-[0-9a-f]{6}$/)
    expect(project(`/x/${'long-name-'.repeat(10)}`)).toMatch(/^[\w-]{1,24}-[0-9a-f]{6}$/)
    expect(project('/')).toMatch(/^[\w-]+-[0-9a-f]{6}$/)
  })

  // A `rm -rf` of everything in the scratchpad must not take them.
  test('the outputs of background tasks are not in it', () => {
    expect(isInScratchpad(getTaskOutputPath('b1'))).toBe(false)
  })
})

// Permission checking allowlists this directory and Write skips its read gate
// there, so a path that only looks like it is under it must not pass.
describe('isInScratchpad', () => {
  test('the directory and anything under it', () => {
    delete process.env[ENV]
    expect(isInScratchpad(getScratchpadDir())).toBe(true)
    expect(isInScratchpad(join(getScratchpadDir(), 'a', 'b.json'))).toBe(true)
  })

  test('not a `..` out of it, a sibling sharing its prefix, or the session dir', () => {
    delete process.env[ENV]
    expect(isInScratchpad(`${getScratchpadDir()}/../escaped.json`)).toBe(false)
    expect(isInScratchpad(`${getScratchpadDir()}-evil/x.json`)).toBe(false)
    expect(isInScratchpad(join(getProjectTempDir(), getSessionId()))).toBe(false)
  })

  test('nothing with the killswitch set', () => {
    process.env[ENV] = '0'
    expect(isInScratchpad(join(getScratchpadDir(), 'notes.txt'))).toBe(false)
  })
})

describe('ensureScratchpadDir', () => {
  test('creates the current session directory, owner-only, and returns it', async () => {
    delete process.env[ENV]
    const dir = await ensureScratchpadDir()
    expect(dir).toBe(getScratchpadDir())
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })

  test('refuses when the killswitch is set', async () => {
    process.env[ENV] = '0'
    await expect(ensureScratchpadDir()).rejects.toThrow('not enabled')
  })
})

// init() creates the first session's directory. /clear, /new, /resume and
// --resume move getScratchpadDir() to a new id, which the system prompt
// then names: a shell write into it failed on the missing directory.
describe('a session switch', () => {
  let unsubscribe: () => void
  beforeAll(() => {
    unsubscribe = createScratchpadDirOnSessionSwitch()
  })
  afterAll(() => unsubscribe())

  function switchAndBack(check: (next: string) => void): void {
    const before = getSessionId()
    const next = randomUUID() as SessionId
    switchSession(next)
    try {
      check(next)
    } finally {
      switchSession(before)
    }
  }

  test('creates the new session directory', () => {
    delete process.env[ENV]
    switchAndBack(() => {
      expect(existsSync(getScratchpadDir())).toBe(true)
      expect(statSync(getScratchpadDir()).mode & 0o777).toBe(0o700)
    })
  })

  test('creates nothing with the killswitch set', () => {
    process.env[ENV] = '0'
    switchAndBack(next => {
      expect(existsSync(join(getProjectTempDir(), next.slice(0, 8)))).toBe(false)
    })
  })

  // init() is the whole boot sequence; the call is pinned on its text.
  test('init() subscribes it after creating the first directory', () => {
    const init = readFileSync(
      new URL('../platform/entrypoints/init.ts', import.meta.url),
      'utf8',
    )
    expect(init).toMatch(
      /await ensureScratchpadDir\(\)\s+createScratchpadDirOnSessionSwitch\(\)/,
    )
  })
})
