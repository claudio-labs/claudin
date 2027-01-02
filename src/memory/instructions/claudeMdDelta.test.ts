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
  /** `inMainCheckout` of a repository at /repo with a worktree at /repo/wt. */
  const placeOf = (path: string) => path.replace('/repo/wt/', '/repo/')
  const deltaIn = (blocks: Block[], history: FakeMsg[]) => getClaudeMdDelta(join(blocks), history, blocks, placeOf)

  // Every file has another path in a worktree, so each move there and back told the same texts again.
  test('a family that only changed its checkout says nothing, there and back', () => {
    const first = deltaFor(FAMILY, [])!
    expect(deltaIn(FAMILY.map(inWorktree), [asMsg(first)])).toBeNull()
    expect(deltaIn(FAMILY, [asMsg(first)])).toBeNull()
  })

  test('a file with another text there goes whole, its text from before is named as gone, and the rest says nothing', () => {
    const first = deltaFor(FAMILY, [])!
    const there = [block('/repo/wt/AGENTS.md', 'AGENTS-OF-THE-BRANCH'), ...FAMILY.slice(1).map(inWorktree)]
    const second = deltaIn(there, [asMsg(first)])!
    expect(second).toMatchObject({ partial: true, addedContent: there[0]!.text, removedPaths: ['/repo/AGENTS.md'] })
    // The files that only moved are still the ones announced, under the names the conversation has for them.
    expect(Object.keys(second.blockHashes!)).toEqual(['/repo/wt/AGENTS.md', '/repo/.claudin/rules/git.md', '/repo/CLAUDE.local.md'])
    expect(deltaIn(there, [asMsg(first), asMsg(second)])).toBeNull()

    const back = deltaIn(FAMILY, [asMsg(first), asMsg(second)])!
    expect(back).toMatchObject({ addedContent: FAMILY[0]!.text, removedPaths: ['/repo/wt/AGENTS.md'] })
  })

  test('a file edited here, in a checkout without the edit: the edited text is named as gone', () => {
    const first = deltaFor(FAMILY, [])!
    const second = deltaFor(swap(FAMILY, '/repo/.claudin/rules/git.md', 'GIT-MARK-V2'), [asMsg(first)])!
    const there = FAMILY.map(inWorktree)
    expect(deltaIn(there, [asMsg(first), asMsg(second)])).toMatchObject({
      addedContent: there[1]!.text,
      removedPaths: ['/repo/.claudin/rules/git.md'],
    })
  })

  // A nested worktree loads the main checkout's CLAUDE.local.md and its own. With one taken for the other, a text that
  // was withdrawn stayed in force.
  test('two copies of a file in the family each speak for themselves', () => {
    const main = block('/repo/CLAUDE.local.md', 'NEVER-PUSH')
    const own = block('/repo/wt/CLAUDE.local.md', 'NEVER-PUSH')
    const edited = block('/repo/CLAUDE.local.md', 'PUSH-IS-FINE')
    const history: FakeMsg[] = [asMsg(deltaFor([main], [])!)]
    const told = (...blocks: Block[]) => {
      const delta = deltaIn(blocks, history)
      if (delta) history.push(asMsg(delta))
      return delta && { text: delta.addedContent, gone: delta.removedPaths }
    }
    expect(told(main, own)).toEqual({ text: own.text, gone: undefined })
    expect(told(edited, own)).toEqual({ text: edited.text, gone: undefined })
    expect(told(main, own)).toEqual({ text: main.text, gone: undefined })
    expect(told(main)).toEqual({ text: '', gone: [own.path] })
  })

  test('control: the same text in another repository is another file', () => {
    const first = deltaFor(FAMILY, [])!
    const other = { path: '/other/AGENTS.md', text: FAMILY[0]!.text.replace('/repo/AGENTS.md', '/other/AGENTS.md') }
    expect(deltaIn([other, ...FAMILY.slice(1)], [asMsg(first)])).toMatchObject({
      addedContent: other.text,
      removedPaths: ['/repo/AGENTS.md'],
    })
  })
})
