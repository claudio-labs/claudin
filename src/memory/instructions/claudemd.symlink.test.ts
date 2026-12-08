/**
 * A memory file reached through a symlink loads once, as its original.
 *
 * `processMemoryFile` used to check only the path it was handed before
 * resolving it, so a link processed after its target (`AGENTS.md`, then
 * `.claudin/CLAUDE.md -> ../AGENTS.md`) loaded the same content a second time,
 * and a link processed first recorded the link's path instead of the file it
 * points at. Repos that keep one instruction file for several agents link them
 * this way, so both orders are pinned here.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { processMemoryFile } from 'src/memory/instructions/claudemd.js'

let root: string
let original: string
let link: string

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'claudemd-symlink-')))
  original = join(root, 'AGENTS.md')
  writeFileSync(original, '# Shared instructions\n')
  mkdirSync(join(root, '.claudin'))
  link = join(root, '.claudin', 'CLAUDE.md')
  symlinkSync('../AGENTS.md', link)
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('processMemoryFile — a symlinked memory file', () => {
  test('the link adds nothing when its original was processed first', async () => {
    const processed = new Set<string>()

    const first = await processMemoryFile(original, 'Project', processed, true)
    const second = await processMemoryFile(link, 'Project', processed, true)

    expect(first.map(f => f.path)).toEqual([original])
    expect(second).toEqual([])
  })

  test('the link processed first loads under the original path, and the original adds nothing', async () => {
    const processed = new Set<string>()

    const first = await processMemoryFile(link, 'Project', processed, true)
    const second = await processMemoryFile(original, 'Project', processed, true)

    expect(first.map(f => f.path)).toEqual([original])
    expect(first[0]?.content).toBe('# Shared instructions\n')
    expect(second).toEqual([])
  })
})
