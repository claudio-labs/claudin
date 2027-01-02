import { describe, expect, test } from 'bun:test'
import { getClaudeMdDelta } from 'src/memory/instructions/claudeMdDelta.js'

// Fake minimal attachment-message shape — mirrors the Message union's
// AttachmentMessage but without dragging in the whole message type
// graph (which includes many unrelated imports). The scanner only
// touches `type` and `attachment.type`/`attachment.contentHash`.
type FakeMsg = {
  type: string
  attachment?: { type: string; contentHash?: string; blockHashes?: Record<string, string>; partial?: boolean }
}

function announced(hash: string): FakeMsg {
  return {
    type: 'attachment',
    attachment: { type: 'claude_md_delta', contentHash: hash },
  }
}

describe('getClaudeMdDelta', () => {
  test('returns null when history is empty AND current content is empty', () => {
    expect(getClaudeMdDelta('', [])).toBeNull()
    expect(getClaudeMdDelta(null, [])).toBeNull()
    expect(getClaudeMdDelta(undefined, [])).toBeNull()
  })

  test('emits full content on turn 1 when content is non-empty', () => {
    const delta = getClaudeMdDelta('# Project rules\nUse bun.', [])
    expect(delta).not.toBeNull()
    expect(delta!.addedContent).toBe('# Project rules\nUse bun.')
    expect(delta!.isInitial).toBe(true)
    // Hash is opaque — we only care it's non-empty and deterministic.
    // Specific length depends on djb2Hash base36 encoding (varies by input).
    expect(delta!.contentHash.length).toBeGreaterThan(0)
  })

  test('returns null when content matches the last announced hash', () => {
    const first = getClaudeMdDelta('stable content', [])!
    const history: FakeMsg[] = [announced(first.contentHash)]
    expect(getClaudeMdDelta('stable content', history)).toBeNull()
  })

  test('emits a new delta when content drifts', () => {
    const first = getClaudeMdDelta('version 1', [])!
    const history: FakeMsg[] = [announced(first.contentHash)]
    const second = getClaudeMdDelta('version 2', history)
    expect(second).not.toBeNull()
    expect(second!.addedContent).toBe('version 2')
    expect(second!.isInitial).toBe(false)
    expect(second!.contentHash).not.toBe(first.contentHash)
  })

  test('copy elision: two identical calls return consistent no-op', () => {
    const v1 = getClaudeMdDelta('same body', [])!
    const history: FakeMsg[] = [announced(v1.contentHash)]
    // A stateless repeat scan should still report no-op.
    expect(getClaudeMdDelta('same body', history)).toBeNull()
    expect(getClaudeMdDelta('same body', history)).toBeNull()
  })

  test('content becoming empty after prior announcement emits retraction', () => {
    const v1 = getClaudeMdDelta('will vanish', [])!
    const history: FakeMsg[] = [announced(v1.contentHash)]
    const delta = getClaudeMdDelta('', history)
    expect(delta).not.toBeNull()
    expect(delta!.addedContent).toBe('')
    // Hash for empty string is the empty sentinel.
    expect(delta!.contentHash).toBe('')
  })

  test('ignores unrelated attachment types in history', () => {
    const history: FakeMsg[] = [
      { type: 'user' },
      {
        type: 'attachment',
        attachment: { type: 'mcp_instructions_delta' },
      },
      { type: 'attachment', attachment: { type: 'git_status_delta' } },
    ]
    const delta = getClaudeMdDelta('fresh', history)
    expect(delta).not.toBeNull()
    expect(delta!.isInitial).toBe(true)
  })
})

describe('getClaudeMdDelta — one file at a time', () => {
  type Block = { path: string; text: string }
  const block = (path: string, marker: string): Block => ({ path, text: `Contents of ${path}:\n\n${marker} ${'rule. '.repeat(200)}` })
  const FAMILY: Block[] = [
    block('/repo/AGENTS.md', 'AGENTS-MARK'),
    block('/repo/.claudin/rules/git.md', 'GIT-MARK-V1'),
    block('/repo/CLAUDE.local.md', 'LOCAL-MARK'),
  ]
  const join = (blocks: Block[]) => blocks.map(b => b.text).join('\n\n')
  const deltaFor = (blocks: Block[], history: FakeMsg[]) => getClaudeMdDelta(join(blocks), history, blocks)
  const asMsg = (delta: NonNullable<ReturnType<typeof getClaudeMdDelta>>): FakeMsg => ({
    type: 'attachment',
    attachment: { type: 'claude_md_delta', ...delta },
  })
  const swap = (blocks: Block[], path: string, marker: string) => blocks.map(b => (b.path === path ? block(path, marker) : b))

  test('the first one carries the family and the hash of each file', () => {
    const first = deltaFor(FAMILY, [])!
    expect(first).toMatchObject({ isInitial: true, addedContent: join(FAMILY) })
    expect(Object.keys(first.blockHashes!)).toEqual(FAMILY.map(b => b.path))
    expect(first.partial).toBeUndefined()
  })

  test('one changed file is the whole payload, and the map is the whole family again', () => {
    const first = deltaFor(FAMILY, [])!
    const next = swap(FAMILY, '/repo/.claudin/rules/git.md', 'GIT-MARK-V2')
    const delta = deltaFor(next, [asMsg(first)])!
    expect(delta).toMatchObject({ isInitial: false, partial: true, addedContent: next[1]!.text })
    expect(Object.keys(delta.blockHashes!)).toEqual(FAMILY.map(b => b.path))
    expect(delta.removedPaths).toBeUndefined()
  })

  test('a file that appeared is sent; one that went away is named', () => {
    const first = deltaFor(FAMILY, [])!
    const next = [FAMILY[0]!, FAMILY[1]!, block('/repo/.claudin/rules/new.md', 'NEW-MARK')]
    const delta = deltaFor(next, [asMsg(first)])!
    expect(delta.addedContent).toBe(next[2]!.text)
    expect(delta.removedPaths).toEqual(['/repo/CLAUDE.local.md'])
  })

  test('a file only removed: nothing to add, the path to name', () => {
    const first = deltaFor(FAMILY, [])!
    const delta = deltaFor(FAMILY.slice(0, 2), [asMsg(first)])!
    expect(delta).toMatchObject({ addedContent: '', partial: true, removedPaths: ['/repo/CLAUDE.local.md'] })
  })

  test('the map of a partial delta is what the next one diffs against', () => {
    const first = deltaFor(FAMILY, [])!
    const afterGit = swap(FAMILY, '/repo/.claudin/rules/git.md', 'GIT-MARK-V2')
    const second = deltaFor(afterGit, [asMsg(first)])!
    const afterLocal = swap(afterGit, '/repo/CLAUDE.local.md', 'LOCAL-MARK-V2')
    expect(deltaFor(afterLocal, [asMsg(first), asMsg(second)])!.addedContent).toBe(afterLocal[2]!.text)
  })

  test('the whole family when the last delta kept no map, when the family went empty, or a path is there twice', () => {
    const changed = swap(FAMILY, '/repo/.claudin/rules/git.md', 'GIT-MARK-V2')
    expect(deltaFor(changed, [announced('old-hash')])).toMatchObject({ addedContent: join(changed), isInitial: false })
    const first = deltaFor(FAMILY, [])!
    expect(deltaFor([], [asMsg(first)])).toMatchObject({ addedContent: '', isInitial: false })
    expect(deltaFor([], [asMsg(first)])!.partial).toBeUndefined()
    const twice = [...changed, block('/repo/AGENTS.md', 'AGENTS-AGAIN')]
    expect(deltaFor(twice, [asMsg(first)])).toMatchObject({ addedContent: join(twice) })
  })

  test('after a compaction that kept a partial delta and summarized the whole one, the whole family again', () => {
    // compact.ts partialCompactConversation 'up_to' keeps the tail as it is:
    // here a delta that carried only git.md. AGENTS.md left context with the
    // summarized whole one, so it must come back (review of 2026-12-19).
    const first = deltaFor(FAMILY, [])!
    const afterGit = swap(FAMILY, '/repo/.claudin/rules/git.md', 'GIT-MARK-V2')
    const partial = deltaFor(afterGit, [asMsg(first)])!
    const afterLocal = swap(afterGit, '/repo/CLAUDE.local.md', 'LOCAL-MARK-V2')
    const next = deltaFor(afterLocal, [asMsg(partial)])!
    expect(next.partial).toBeUndefined()
    expect(next.addedContent).toBe(join(afterLocal))
  })

  test('a family that comes back after it went empty comes back whole', () => {
    const first = deltaFor(FAMILY, [])!
    const emptied = deltaFor([], [asMsg(first)])!
    const back = deltaFor(FAMILY, [asMsg(first), asMsg(emptied)])!
    expect(back.partial).toBeUndefined()
    expect(back.addedContent).toBe(join(FAMILY))
  })

  test('without blocks it is the whole-family delta, as before', () => {
    const delta = getClaudeMdDelta(join(FAMILY), [])!
    expect(delta).toEqual({ addedContent: join(FAMILY), contentHash: delta.contentHash, isInitial: true })
  })

  const inWorktree = (b: Block): Block => {
    const path = b.path.replace('/repo', '/repo/wt')
    return { path, text: b.text.replace(b.path, path) }
  }

  // Every file of a worktree has another path, so a move there sent the same text again: $5 in two weeks.
  test('a file that only moved is a line that says where its text stands, there and back', () => {
    const first = deltaFor(FAMILY, [])!
    const moved = FAMILY.map(inWorktree)
    const there = deltaFor(moved, [asMsg(first)])!
    expect(there.addedContent.split('\n\n')).toEqual(
      moved.map((b, i) => `Contents of ${b.path}: the same text as first given above for ${FAMILY[i]!.path}.`),
    )
    // The line names the old path, so it is not reported as gone as well.
    expect(there.removedPaths).toBeUndefined()
    expect(Object.keys(there.blockHashes!)).toEqual(moved.map(b => b.path))

    const back = deltaFor(FAMILY, [asMsg(first), asMsg(there)])!
    expect(back.addedContent.split('\n\n')).toEqual(FAMILY.map(b => `Contents of ${b.path}: the same text as first given above.`))
    expect(back.removedPaths).toEqual(moved.map(b => b.path))
  })

  // Two texts of the file stand above by then, so the line has to say which.
  test('a file put back to what it was points at the first text', () => {
    const first = deltaFor(FAMILY, [])!
    const second = deltaFor(swap(FAMILY, '/repo/.claudin/rules/git.md', 'GIT-MARK-V2'), [asMsg(first)])!
    expect(deltaFor(FAMILY, [asMsg(first), asMsg(second)])!.addedContent).toBe(
      'Contents of /repo/.claudin/rules/git.md: the same text as first given above.',
    )
  })

  // A later announcement rides on a tool_result, and a clip may have taken it since.
  test('a text that only a later announcement gave goes whole when its file moves', () => {
    const first = deltaFor(FAMILY, [])!
    const edited = swap(FAMILY, '/repo/.claudin/rules/git.md', 'GIT-MARK-V2')
    const second = deltaFor(edited, [asMsg(first)])!
    const moved = edited.map(inWorktree)
    const delta = deltaFor(moved, [asMsg(first), asMsg(second)])!
    expect(delta.addedContent).toContain(moved[1]!.text)
    expect(delta.addedContent).toContain('Contents of /repo/wt/AGENTS.md: the same text as first given above for /repo/AGENTS.md.')
    expect(delta.addedContent).not.toContain('AGENTS-MARK')
  })

  test('control: a file that moved and changed goes whole, and the old path is named as gone', () => {
    const first = deltaFor(FAMILY, [])!
    const other = inWorktree(block('/repo/AGENTS.md', 'AGENTS-OF-THE-BRANCH'))
    const delta = deltaFor([other, FAMILY[1]!, FAMILY[2]!], [asMsg(first)])!
    expect(delta.addedContent).toBe(other.text)
    expect(delta.removedPaths).toEqual(['/repo/AGENTS.md'])
  })
})
