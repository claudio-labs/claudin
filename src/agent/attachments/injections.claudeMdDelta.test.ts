/**
 * A mid-session claude_md_delta, produced over a project on disk.
 *
 * The delta hashed the joined text of the whole CLAUDE.md family — every
 * instruction file, rule and memory index — and when that hash moved it sent
 * all of it again under "was updated since last turn". Over the 12-13..18
 * census that was 225,892 chars in 9 updates whose line diff was +5,115 /
 * −6,913 (Linux), and 795,514 chars in 14 updates for +9,576 / −35,536 (Mac).
 *
 * The producer is the real getClaudeMdDeltaAttachment; the session is
 * re-rooted at a temp project (rerootSession.test.ts's idiom).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { getClaudeMdDeltaAttachment } from 'src/agent/attachments/injections.js'
import type { Attachment } from 'src/agent/attachments/types.js'
import { getUserContext } from 'src/agent/context.js'
import { normalizeAttachmentForAPI } from 'src/agent/messages/attachments.js'
import { clearMemoryFileCaches } from 'src/memory/instructions/claudemd.js'
import {
  getCachedClaudeMdContent,
  getOriginalCwd,
  getProjectRoot,
  getSessionId,
  getSessionProjectDir,
  setOriginalCwd,
  setProjectRoot,
  switchSession,
} from 'src/platform/bootstrap/state.js'
import { setCwd } from 'src/platform/shell/Shell.js'
import { getProjectDir } from 'src/sessions/pure/paths.js'
import { rerootSession } from 'src/sessions/rerootSession.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import type { Message } from 'src/shared/types/message.js'
import { makeCheckouts } from 'src/vcs/git/__testutils__/checkouts.js'

/** The text the model receives for an attachment. */
function render(attachment: Attachment): string {
  return normalizeAttachmentForAPI(attachment)
    .map(m => {
      const content = m.message.content
      return typeof content === 'string' ? content : content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
    })
    .join('\n')
}

const asMessage = (attachment: Attachment): Message => ({ type: 'attachment', attachment }) as unknown as Message

/** ~2 KB of body per file, so "everything" and "one file" differ by a wide margin. */
const body = (marker: string): string =>
  `# ${marker}\n\n${Array.from({ length: 40 }, (_, i) => `- ${marker} rule ${i + 1}: keep doing the thing.`).join('\n')}\n`

let project = ''
let restore: () => void = () => {}
const rule = (name: string) => join(project, '.claudin', 'rules', `${name}.md`)

async function delta(history: Attachment[], options?: { subagent: boolean }): Promise<Attachment | undefined> {
  clearMemoryFileCaches()
  const [out] = await getClaudeMdDeltaAttachment(history.map(asMessage), options)
  return out
}

const markersIn = (text: string, markers: string[]): string[] => markers.filter(marker => text.includes(marker))

beforeAll(() => {
  getProjectDir.cache.clear?.()
  const processCwd = process.cwd()
  const cwd = getCwd()
  const originalCwd = getOriginalCwd()
  const projectRoot = getProjectRoot()
  const sessionId = getSessionId()
  const sessionProjectDir = getSessionProjectDir()
  restore = () => {
    process.chdir(processCwd)
    setCwd(cwd)
    setOriginalCwd(originalCwd)
    setProjectRoot(projectRoot)
    switchSession(sessionId, sessionProjectDir)
  }
  project = realpathSync(mkdtempSync(join(tmpdir(), 'claude-md-delta-')))
  mkdirSync(join(project, '.claudin', 'rules'), { recursive: true })
  rerootSession(project)
})

afterAll(() => {
  restore()
  getUserContext.cache.clear?.()
  clearMemoryFileCaches()
  getProjectDir.cache.clear?.()
  rmSync(project, { recursive: true, force: true })
})

/** Four files, as on disk: AGENTS.md and three unconditional rules (no `paths:`). */
function writeFamily(): void {
  writeFileSync(join(project, 'AGENTS.md'), body('AGENTS-MARK'))
  writeFileSync(rule('alpha'), body('ALPHA-MARK'))
  writeFileSync(rule('beta'), body('BETA-MARK-V1'))
  writeFileSync(rule('gamma'), body('GAMMA-MARK'))
}

describe('getClaudeMdDeltaAttachment over a project on disk', () => {
  test('the first delta carries the family, and nothing changed is no delta', async () => {
    writeFamily()
    const first = (await delta([]))!
    expect(markersIn(render(first), ['AGENTS-MARK', 'ALPHA-MARK', 'BETA-MARK-V1', 'GAMMA-MARK'])).toHaveLength(4)
    expect(await delta([first])).toBeUndefined()
  })

  test('editing one rule sends that rule only', async () => {
    writeFamily()
    const first = (await delta([]))!
    writeFileSync(rule('beta'), body('BETA-MARK-V2'))
    const text = render((await delta([first]))!)
    expect(text).toContain('BETA-MARK-V2')
    expect(markersIn(text, ['AGENTS-MARK', 'ALPHA-MARK', 'GAMMA-MARK'])).toEqual([])
    expect(text.length).toBeLessThan(render(first).length / 2)
  })

  // Said once, so a clip must not take it with the result it comes behind: a change, and the family after a compaction
  // in the middle of a turn. A sub-agent gets its family behind its first result, and a text there is to stay rare.
  test('all of it outlives a clip on the main thread, and rides the result of a sub-agent as before', async () => {
    writeFamily()
    const first = (await delta([]))!
    expect('outlivesClip' in first).toBe(true)
    expect('outlivesClip' in (await delta([], { subagent: true }))!).toBe(false)
    writeFileSync(rule('beta'), body('BETA-MARK-V2'))
    expect('outlivesClip' in (await delta([first]))!).toBe(true)
  })

  test('a second edit after that sends only the second file', async () => {
    writeFamily()
    const first = (await delta([]))!
    writeFileSync(rule('beta'), body('BETA-MARK-V2'))
    const second = (await delta([first]))!
    writeFileSync(rule('gamma'), body('GAMMA-MARK-V2'))
    const text = render((await delta([first, second]))!)
    expect(text).toContain('GAMMA-MARK-V2')
    expect(markersIn(text, ['AGENTS-MARK', 'ALPHA-MARK', 'BETA-MARK-V2'])).toEqual([])
  })

  test('a rule that went away is named, and the rest is not sent again', async () => {
    writeFamily()
    const first = (await delta([]))!
    unlinkSync(rule('alpha'))
    const text = render((await delta([first]))!)
    expect(text).toContain(rule('alpha'))
    expect(markersIn(text, ['AGENTS-MARK', 'BETA-MARK-V1', 'GAMMA-MARK'])).toEqual([])
  })

  test('after a compaction — no earlier delta in the history — the whole family goes out again', async () => {
    writeFamily()
    writeFileSync(rule('beta'), body('BETA-MARK-V2'))
    const text = render((await delta([]))!)
    expect(markersIn(text, ['AGENTS-MARK', 'ALPHA-MARK', 'BETA-MARK-V2', 'GAMMA-MARK'])).toHaveLength(4)
  })
})

// The auto-mode judge reads the family in front of the transcript: another text there, the same but for its paths
// included, wrote the whole transcript again.
test('a move to a worktree says nothing and leaves the judge its text, until a file there has another one', async () => {
  const repo = makeCheckouts({ 'AGENTS.md': body('AGENTS-MARK'), '.claudin/rules/alpha.md': body('ALPHA-MARK') })
  try {
    const worktree = repo.addWorktree('same')
    rerootSession(repo.main)
    const first = (await delta([]))!
    const judged = getCachedClaudeMdContent()
    expect(judged).toContain('AGENTS-MARK')

    rerootSession(worktree)
    expect(await delta([first])).toBeUndefined()
    expect(getCachedClaudeMdContent()).toBe(judged)
    // A sub-agent that starts there is told everything, under the paths of the worktree.
    expect(await delta([], { subagent: true })).toBeDefined()
    expect(getCachedClaudeMdContent()).toBe(judged)

    writeFileSync(join(worktree, 'AGENTS.md'), body('AGENTS-OF-THE-BRANCH'))
    const text = render((await delta([first]))!)
    expect(markersIn(text, ['AGENTS-OF-THE-BRANCH', 'AGENTS-MARK', 'ALPHA-MARK'])).toEqual(['AGENTS-OF-THE-BRANCH'])
    expect(text).toContain(join(repo.main, 'AGENTS.md'))
    expect(markersIn(getCachedClaudeMdContent()!, ['AGENTS-OF-THE-BRANCH', 'AGENTS-MARK', 'ALPHA-MARK'])).toEqual(['AGENTS-OF-THE-BRANCH', 'ALPHA-MARK'])
  } finally {
    rerootSession(project)
    repo.remove()
  }
})

// The main thread has nothing to say on its next request, and the judge had the text of a place the session has left.
test('the judge has the text in force although a sub-agent was told another one in between', async () => {
  const repo = makeCheckouts({ 'AGENTS.md': body('AGENTS-MARK') })
  try {
    const [same, other] = [repo.addWorktree('same'), repo.addWorktree('other')]
    writeFileSync(join(other, 'AGENTS.md'), body('AGENTS-OF-THE-BRANCH'))
    rerootSession(repo.main)
    const first = (await delta([]))!
    rerootSession(other)
    await delta([], { subagent: true })
    expect(getCachedClaudeMdContent()).toContain('AGENTS-OF-THE-BRANCH')

    rerootSession(same)
    expect(await delta([first])).toBeUndefined()
    expect(markersIn(getCachedClaudeMdContent()!, ['AGENTS-OF-THE-BRANCH', 'AGENTS-MARK'])).toEqual(['AGENTS-MARK'])
  } finally {
    rerootSession(project)
    repo.remove()
  }
})
