import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { deleteSessionFiles, sessionFootprint } from 'src/sessions/deleteSession.js'
import { ClaudeError } from 'src/shared/errors.js'

const SESSION = '0b6f6c3e-5d1a-4c3b-9e2f-7a8b9c0d1e2f'
const OTHER = '9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a'

let root: string
let projectDir: string
let configHome: string

/** A session's whole footprint on disk, as a running claudin leaves it. */
function seed(sessionId: string): string {
  const transcript = join(projectDir, `${sessionId}.jsonl`)
  writeFileSync(transcript, '{}\n')
  writeFileSync(join(projectDir, `${sessionId}.memory-cursor`), 'uuid')
  mkdirSync(join(projectDir, sessionId, 'subagents'), { recursive: true })
  writeFileSync(join(projectDir, sessionId, 'subagents', 'agent-a1.jsonl'), '{}\n')
  mkdirSync(join(configHome, 'file-history', sessionId), { recursive: true })
  writeFileSync(join(configHome, 'file-history', sessionId, 'backup@v1'), 'x')
  mkdirSync(join(configHome, 'session-env', sessionId), { recursive: true })
  writeFileSync(join(configHome, 'session-env', sessionId, 'env.sh'), 'x')
  return transcript
}

function footprintExists(sessionId: string): boolean[] {
  return [
    join(projectDir, `${sessionId}.jsonl`),
    join(projectDir, `${sessionId}.memory-cursor`),
    join(projectDir, sessionId),
    join(configHome, 'file-history', sessionId),
    join(configHome, 'session-env', sessionId),
  ].map(path => existsSync(path))
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'delete-session-'))
  projectDir = join(root, 'projects', '-repo')
  configHome = join(root, 'config')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(configHome, { recursive: true })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('sessionFootprint', () => {
  test('names every path the session left, the transcript last', () => {
    const transcript = join(projectDir, `${SESSION}.jsonl`)
    expect(sessionFootprint(SESSION, transcript, configHome)).toEqual([
      join(projectDir, SESSION),
      join(projectDir, `${SESSION}.memory-cursor`),
      join(configHome, 'file-history', SESSION),
      join(configHome, 'session-env', SESSION),
      transcript,
    ])
  })

  test('is undefined for an id that is not a UUID, a missing path, or a path of another file', () => {
    expect(sessionFootprint('', join(projectDir, '.jsonl'), configHome)).toBeUndefined()
    expect(sessionFootprint('not-a-uuid', join(projectDir, 'not-a-uuid.jsonl'), configHome)).toBeUndefined()
    expect(sessionFootprint(SESSION, undefined, configHome)).toBeUndefined()
    expect(sessionFootprint(SESSION, join(projectDir, `${OTHER}.jsonl`), configHome)).toBeUndefined()
    expect(sessionFootprint(SESSION, join(projectDir, `${SESSION}.json`), configHome)).toBeUndefined()
  })
})

describe('deleteSessionFiles', () => {
  test('removes the whole footprint and leaves other sessions alone', async () => {
    const transcript = seed(SESSION)
    seed(OTHER)
    await deleteSessionFiles(SESSION, transcript, { configHome })
    expect(footprintExists(SESSION)).toEqual([false, false, false, false, false])
    expect(footprintExists(OTHER)).toEqual([true, true, true, true, true])
  })

  test('a session that left only its transcript deletes cleanly', async () => {
    const transcript = join(projectDir, `${SESSION}.jsonl`)
    writeFileSync(transcript, '{}\n')
    await deleteSessionFiles(SESSION, transcript, { configHome })
    expect(existsSync(transcript)).toBe(false)
  })

  test('removes the transcript last', async () => {
    const transcript = seed(SESSION)
    const order: string[] = []
    await deleteSessionFiles(SESSION, transcript, {
      configHome,
      remove: async path => {
        order.push(path)
        await rm(path, { recursive: true, force: true })
      },
    })
    expect(order.at(-1)).toBe(transcript)
    expect(order).toHaveLength(5)
  })

  test('a failure on a side file stops before the transcript, so the session stays listed', async () => {
    const transcript = seed(SESSION)
    const denied = new Error('EACCES: permission denied')
    const attempt = deleteSessionFiles(SESSION, transcript, {
      configHome,
      remove: async path => {
        if (path.includes('file-history')) throw denied
        await rm(path, { recursive: true, force: true })
      },
    })
    await expect(attempt).rejects.toBe(denied)
    expect(existsSync(transcript)).toBe(true)
  })

  test('refuses a bad id or path and touches nothing', async () => {
    seed(SESSION)
    const removed: string[] = []
    const remove = async (path: string) => {
      removed.push(path)
    }
    await expect(deleteSessionFiles('', join(projectDir, '.jsonl'), { configHome, remove })).rejects.toBeInstanceOf(
      ClaudeError,
    )
    await expect(deleteSessionFiles(SESSION, undefined, { configHome, remove })).rejects.toThrow(
      `Not a session transcript: ${SESSION}`,
    )
    await expect(
      deleteSessionFiles(SESSION, join(projectDir, `${OTHER}.jsonl`), { configHome, remove }),
    ).rejects.toBeInstanceOf(ClaudeError)
    expect(removed).toEqual([])
    expect(footprintExists(SESSION)).toEqual([true, true, true, true, true])
  })
})
