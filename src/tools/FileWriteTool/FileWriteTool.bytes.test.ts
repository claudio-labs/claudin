// F1 / F3 for Write (opencode comparison, 2026-12-12): a Write over an
// existing file keeps that file's encoding and its UTF-8 BOM. On main Write
// always encodes the new content as UTF-8 and drops the `ef bb bf` a file
// opened with. Each red asserts the fixed behavior; the controls pin what a
// plain UTF-8 file and a new file do today (and keep doing).
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, utimesSync, writeFileSync } from 'fs'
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

  test('F1 a Write refused because the cp1252 file changed shows it in cp1252, and the resubmit writes cp1252', async () => {
    const p = env.unread('cp1252-changed.txt', CP1252)
    await env.read(p, { encoding: 'windows-1252' })
    // Another writer appends a line after the Read.
    writeFileSync(p, Buffer.concat([CP1252, Buffer.from('other = 2\n')]))
    const later = new Date(Date.now() + 60_000)
    utimesSync(p, later, later)

    const refusal = await env.write(p, 'name = "ação"\nother = 3\n').catch((e: Error) => e.message)
    expect(refusal).toContain('modified since read')
    expect(refusal).toContain('ação') // the served file, decoded as the Read decoded it
    expect(refusal).not.toContain('\uFFFD')

    await env.write(p, 'name = "ação"\nother = 3\n')
    expect(hex(p)).toBe(
      Buffer.concat([Buffer.from('name = "a'), Buffer.from([0xe7, 0xe3]), Buffer.from('o"\nother = 3\n')]).toString('hex'),
    )
  })

  test('control: a cp1252 file read with encoding in two slices is written in cp1252', async () => {
    const twoLines = Buffer.concat([CP1252, Buffer.from('b = 1\n')])
    const p = env.unread('cp1252-slices.txt', twoLines)
    await env.read(p, { encoding: 'windows-1252', offset: 1, limit: 1 })
    await env.read(p, { encoding: 'windows-1252', offset: 2, limit: 1 })
    await env.write(p, 'name = "ação"\nb = 2\n')
    expect(hex(p)).toBe(
      Buffer.concat([Buffer.from('name = "a'), Buffer.from([0xe7, 0xe3]), Buffer.from('o"\nb = 2\n')]).toString('hex'),
    )
  })

  // Write keeps the recorded encoding, so new text holding a character it
  // lacks cannot be written; the refusal names the ways to convert the file.
  test('a Write adding a character cp1252 lacks is refused with how to convert the file, file byte-identical', async () => {
    const p = env.unread('cp1252-convert.txt', CP1252)
    await env.read(p, { encoding: 'windows-1252' })
    const refusal = await env.write(p, 'name = "ação ✓"\n').then(
      () => null,
      (e: Error) => e.message,
    )
    expect(refusal).toContain('✓')
    expect(refusal).toMatch(/iconv/)
    expect(refusal).toMatch(/delete/i)
    expect(refusal).toMatch(/UTF-8/)
    expect(hex(p)).toBe(CP1252.toString('hex'))
  })

  test('control: a new file is written as UTF-8', async () => {
    const p = join(env.dir(), 'new-utf8.txt')
    expect(existsSync(p)).toBe(false)
    await env.write(p, 'name = "ação"\n')
    expect(readFileSync(p)).toEqual(Buffer.from('name = "ação"\n'))
  })
})
