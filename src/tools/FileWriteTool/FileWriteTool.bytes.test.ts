// F1 / F3 for Write (opencode comparison, 2026-12-12): a Write over an
// existing file keeps that file's encoding and its UTF-8 BOM. On main Write
// always encodes the new content as UTF-8 and drops the `ef bb bf` a file
// opened with. Each red asserts the fixed behavior; the controls pin what a
// plain UTF-8 file and a new file do today (and keep doing).
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { hex, useFileBytesEnv } from 'src/tools/shared/__testutils__/fileBytesHarness.js'

const env = useFileBytesEnv('write-bytes-')

const BOM = 'efbbbf'

describe('F3 UTF-8 BOM', () => {
  test('F3 Write over a BOM file keeps the BOM', async () => {
    const p = env.file('bom-write.txt', '\uFEFFhello\n')
    await env.write(p, 'hello world\n')
    expect(readFileSync(p, 'utf8').replace('\uFEFF', '')).toBe('hello world\n') // the write itself happened
    expect(hex(p).slice(0, 6)).toBe(BOM)
  })

  test('control: Write over a file with no BOM writes no BOM', async () => {
    const p = env.file('nobom-write.txt', 'hello\n')
    await env.write(p, 'hello world\n')
    expect(readFileSync(p)).toEqual(Buffer.from('hello world\n'))
  })
})

describe('F1 Write keeps an existing file in its encoding', () => {
  // windows-1252 `name = "ação"\n`
  const CP1252 = Buffer.concat([Buffer.from('name = "a'), Buffer.from([0xe7, 0xe3]), Buffer.from('o"\n')])

  test('F1 Write over a cp1252 file after a Read with encoding writes cp1252', async () => {
    const p = env.unread('cp1252-write.txt', CP1252)
    await env.read(p, { encoding: 'windows-1252' })
    await env.write(p, 'name = "ação"\nnew = 1\n')
    const expected = Buffer.concat([
      Buffer.from('name = "a'),
      Buffer.from([0xe7, 0xe3]),
      Buffer.from('o"\nnew = 1\n'),
    ])
    expect(hex(p)).toBe(expected.toString('hex'))
  })

  test('control: a new file is written as UTF-8', async () => {
    const p = join(env.dir(), 'new-utf8.txt')
    expect(existsSync(p)).toBe(false)
    await env.write(p, 'name = "ação"\n')
    expect(readFileSync(p)).toEqual(Buffer.from('name = "ação"\n'))
  })
})
