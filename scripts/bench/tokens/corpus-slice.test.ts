import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { findSessions, parseSliceArgs, slice } from './corpus-slice.ts'

let root = ''
let from = ''
const OLD = new Date('2026-12-13T20:15:00Z')

function session(slug: string, id: string, withDir: boolean): void {
  const dir = join(from, 'projects', slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${id}.jsonl`), `{"type":"user","sessionId":"${id}"}\n`)
  utimesSync(join(dir, `${id}.jsonl`), OLD, OLD)
  if (withDir) {
    mkdirSync(join(dir, id, 'subagents'), { recursive: true })
    writeFileSync(join(dir, id, 'subagents', 'agent-1.jsonl'), '{}\n')
    utimesSync(join(dir, id, 'subagents', 'agent-1.jsonl'), OLD, OLD)
  }
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'corpus-slice-'))
  from = join(root, 'config')
  session('-home-u-repo', 'dbda1102-8674-4e6a-8fa8-0d1eedf19fdf', true)
  session('-home-u-repo', '64b47fe7-5979-4fbf-85f4-2d285e29e459', false)
  session('-Users-u-work', '71b4a902-0874-4f0a-ba1b-f147247c43f9', true)
  session('-Users-u-work', '71b4dddd-0000-0000-0000-000000000000', false)
  // An AppleDouble file an archive from a Mac carries.
  writeFileSync(join(from, 'projects', '-Users-u-work', '._64b47fe7.jsonl'), 'x')
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('corpus-slice', () => {
  test('copies the sessions it names, with their dirs, and keeps every mtime', () => {
    const out = join(root, 'out-1')
    const sliced = slice({ from, sessions: ['dbda1102', '64b47fe7'], out })
    expect(sliced).toEqual([
      { slug: '-home-u-repo', session: 'dbda1102-8674-4e6a-8fa8-0d1eedf19fdf', withDir: true },
      { slug: '-home-u-repo', session: '64b47fe7-5979-4fbf-85f4-2d285e29e459', withDir: false },
    ])
    const main = join(out, 'projects', '-home-u-repo', 'dbda1102-8674-4e6a-8fa8-0d1eedf19fdf.jsonl')
    const sub = join(out, 'projects', '-home-u-repo', 'dbda1102-8674-4e6a-8fa8-0d1eedf19fdf', 'subagents', 'agent-1.jsonl')
    expect(statSync(main).mtime.getTime()).toBe(OLD.getTime())
    expect(statSync(sub).mtime.getTime()).toBe(OLD.getTime())
    expect(existsSync(join(out, 'projects', '-Users-u-work'))).toBe(false)
  })

  test('a prefix must name exactly one session', () => {
    expect(() => findSessions(from, ['71b4'])).toThrow('71b4 names 2 sessions')
    expect(() => findSessions(from, ['ffffffff'])).toThrow('no session starts with ffffffff')
    expect(findSessions(from, ['71b4a902'])).toEqual([
      { slug: '-Users-u-work', session: '71b4a902-0874-4f0a-ba1b-f147247c43f9', withDir: true },
    ])
  })

  test('arguments: all three are required, and ~ is the home dir', () => {
    expect(() => parseSliceArgs(['--from=/a', '--out=/b'])).toThrow('usage:')
    const args = parseSliceArgs(['--from=~/.claudin', '--sessions=a1, b2', '--out=/tmp/x'])
    expect(args.sessions).toEqual(['a1', 'b2'])
    expect(args.from.endsWith('/.claudin')).toBe(true)
    expect(args.from.startsWith('~')).toBe(false)
  })
})
