import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { enrichLogs, extractLastTag } from 'src/sessions/indexing/liteMetadata.js'
import type { LogOption } from 'src/shared/types/logs.js'

const SESSION_ID = '00000000-0000-4000-8000-000000000001'

const tag = (value: string): string =>
  JSON.stringify({ type: 'tag', tag: value, sessionId: SESSION_ID })
const prompt = JSON.stringify({
  type: 'user',
  isSidechain: false,
  sessionId: SESSION_ID,
  message: { role: 'user', content: 'publish the release' },
})
/** A tool call whose input has a field of the same name. */
const release = JSON.stringify({
  type: 'assistant',
  isSidechain: false,
  sessionId: SESSION_ID,
  message: { content: [{ type: 'tool_use', name: 'mcp__gh__release', input: { type: 'tag', tag: 'v1.2.0' } }] },
})

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'last-tag-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

async function listedTag(lines: string[]): Promise<string | undefined> {
  const fullPath = join(dir, `${SESSION_ID}.jsonl`)
  writeFileSync(fullPath, `${lines.join('\n')}\n`)
  const log: LogOption = {
    date: '',
    messages: [],
    isLite: true,
    fullPath,
    fileSize: statSync(fullPath).size,
    value: 0,
    created: new Date(),
    modified: new Date(),
    firstPrompt: '',
    messageCount: 0,
    isSidechain: false,
    sessionId: SESSION_ID,
  }
  const { logs } = await enrichLogs([log], 0, 1)
  return logs[0]!.tag
}

test('the last tag entry wins, and an empty one clears it', () => {
  expect(extractLastTag([tag('login'), prompt, tag('sign-in')].join('\n'))).toBe('sign-in')
  expect(extractLastTag([tag('login'), tag('')].join('\n'))).toBeUndefined()
  expect(extractLastTag(tag('say "hi"'))).toBe('say "hi"')
  expect(extractLastTag(prompt)).toBeUndefined()
})

test('the list reads a session’s tag from its entry, not from a tool input that has one', async () => {
  expect(await listedTag([prompt, release])).toBeUndefined()
  expect(await listedTag([prompt, tag('login'), release])).toBe('login')
})
