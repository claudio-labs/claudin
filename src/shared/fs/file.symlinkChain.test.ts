// F6 (opencode comparison, 2026-12-12): an Edit or Patch through a CHAIN of
// symlinks (a → b → c) writes c and leaves every link in place. On main
// writeFileSyncAndFlush follows one readlink hop: it renames its temp file
// over b, so b stops being a link and c keeps the old bytes. The fix resolves
// the whole chain (realpathSync); the single-link control stays as today.
import { describe, expect, test } from 'bun:test'
import { lstatSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { useFileBytesEnv } from 'src/tools/shared/__testutils__/fileBytesHarness.js'

const env = useFileBytesEnv('symlink-chain-')

function chain(tag: string) {
  const c = join(env.dir(), `${tag}-c.txt`)
  const b = join(env.dir(), `${tag}-b.txt`)
  const a = join(env.dir(), `${tag}-a.txt`)
  writeFileSync(c, 'old\n')
  symlinkSync(c, b)
  symlinkSync(b, a)
  env.markRead(a)
  return { a, b, c }
}
const state = (p: string) => (lstatSync(p).isSymbolicLink() ? `symlink->${readlinkSync(p)}` : 'regular file')

describe('F6 symlink chain', () => {
  test('F6 Edit through a→b→c writes c and leaves both links in place', async () => {
    const { a, b, c } = chain('edit')
    await env.edit({ file_path: a, old_string: 'old', new_string: 'new' })
    expect({ b: state(b), c: readFileSync(c, 'utf8') }).toEqual({ b: `symlink->${c}`, c: 'new\n' })
  })

  test('F6 Patch through a→b→c writes c and leaves both links in place', async () => {
    const { a, b, c } = chain('patch')
    await env.patch(`*** Update File: ${a}\n@@\n-old\n+new`)
    expect({ b: state(b), c: readFileSync(c, 'utf8') }).toEqual({ b: `symlink->${c}`, c: 'new\n' })
  })

  test('control: Edit through a single link a→c writes c and keeps the link', async () => {
    const c = join(env.dir(), 'single-c.txt')
    const a = join(env.dir(), 'single-a.txt')
    writeFileSync(c, 'old\n')
    symlinkSync(c, a)
    env.markRead(a)
    await env.edit({ file_path: a, old_string: 'old', new_string: 'new' })
    expect({ a: state(a), c: readFileSync(c, 'utf8') }).toEqual({ a: `symlink->${c}`, c: 'new\n' })
  })
})
