// A run that ends in the background is judged by what failed in it, not by the
// last command of its pipe: the model wrote `make 2>&1 | tail -30`, it went
// past its timeout, and a red build would read "completed (exit code 0)".
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { resetCommandQueue } from 'src/agent/messageQueueManager.js'
import { extractTag } from 'src/agent/messages/messages.js'
import { ended, WAYS } from 'src/agent/tasks/LocalShellTask/__testutils__/backgroundRun.js'

const T = 20_000

describe('a background run behind a pipe', () => {
  afterEach(() => resetCommandQueue())

  test.each(WAYS)('a failure is one: %s', async way => {
    const { status, code, notice } = await ended("sh -c 'sleep 0.3; echo red; exit 2' 2>&1 | tail -30", way)
    expect({ status, code }).toEqual({ status: 'failed', code: 2 })
    expect(extractTag(notice, 'summary')).toBe('Background command "the build" failed with exit code 2')
  }, T)

  // What the same command is not told of in the foreground.
  test.each([
    ['a search that matched nothing', "printf 'a\\n' | grep zz | wc -l"],
    ['a find that could not read a directory', 'find . -name x 2>/dev/null | head -5'],
    ['an ls of a name that is not there', 'ls a.txt nope.txt 2>/dev/null | cat'],
  ])('control: %s is none', async (_what, command) => {
    const dir = mkdtempSync(join(tmpdir(), 'background-'))
    try {
      writeFileSync(join(dir, 'a.txt'), '')
      mkdirSync(join(dir, 'closed'), { mode: 0o000 })
      expect(await ended(`cd ${dir} && sleep 0.3 && ${command}`, 'past its timeout')).toMatchObject({ status: 'completed', code: 0 })
    } finally {
      chmodSync(join(dir, 'closed'), 0o755)
      rmSync(dir, { recursive: true, force: true })
    }
  }, T)
})
