import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { buildConsolidationPrompt } from 'src/memory/autoDream/consolidationPrompt.js'
import { testMemoryDirs } from 'src/memory/memdir/__testutils__/memoryDirs.js'
import { INDEX_LINE_RULE, TEAM_CATEGORIES } from 'src/memory/memdir/memoryTypes.js'

const TRANSCRIPTS = '/home/u/.claudin/projects/-repo'
const DIRS = testMemoryDirs({ private: '/repo/.claudin/memory/', team: '/repo/.claudin/memory/team/' })
const GLOBAL_DIRS = testMemoryDirs({
  private: '/repo/.claudin/memory/',
  team: '/repo/.claudin/memory/team/',
  global: '/home/u/.claudin/memory/',
})

describe('buildConsolidationPrompt', () => {
  test('files categories into the team dir, and asks for no index line', () => {
    const prompt = buildConsolidationPrompt(DIRS, TRANSCRIPTS, '')
    expect(prompt).toContain('## Team categories')
    for (const category of TEAM_CATEGORIES) {
      expect(prompt).toContain(`<dir>${category.dir}/</dir>`)
    }
    expect(prompt).toContain(INDEX_LINE_RULE)
    expect(prompt).not.toContain('- [Title](file.md)')
    expect(prompt).toContain("remove a line that only restates one memory's description — the derived line replaces it")
    expect(prompt).toContain('/repo/.claudin/memory/team/MEMORY.md')
    expect(prompt).not.toContain('team//')
    expect(prompt).toContain('that commit is the review')
    expect(prompt).toContain('naming any team file you created')
  })

  test('files team knowledge by subject with pure moves, one subject a run, and never writes a subject index', () => {
    const prompt = buildConsolidationPrompt(DIRS, TRANSCRIPTS, '')
    expect(prompt).toContain('live under `/repo/.claudin/memory/team/<subject>/`, a decision in `<subject>/decisions/`')
    expect(prompt).toContain("A subject's `MEMORY.md` is derived when it is read: never write one.")
    expect(prompt).toContain('move one subject\'s worth per run in a Patch of pure moves — `*** Update File: <old path>` then `*** Move to: <new path>`, no hunk, after a Read of each file')
    expect(prompt).toContain('A convention, or a decision that spans subjects, stays at the root.')
  })

  test('repairs a broken link and a shared name, the fact moving to team when team links private', () => {
    expect(buildConsolidationPrompt(DIRS, TRANSCRIPTS, '')).toContain(
      '- A broken link the digest lists: point it at the memory that holds the fact, or remove it. A team memory linking a private one takes the fact itself — teammates have no copy of the private dir. Two memories sharing a `name`: give one a name of its own and fix the links to it',
    )
  })

  test('re-verifies a memory whose cited code is gone or changed, and keeps a recorded removal', () => {
    const prompt = buildConsolidationPrompt(DIRS, TRANSCRIPTS, '')
    expect(prompt).toContain('- A memory the digest lists as citing code that is gone or changed: one search tells which case it is — Grep for the file name or a symbol the memory names.')
    expect(prompt).toContain('Nothing found: retire the memory (below), its reason the path that is gone.')
    expect(prompt).toContain('Still true as it stands — a removal recorded on purpose, what was deleted and why, or a claim the change did not touch: add `verified: <today\'s date, YYYY-MM-DD>` to its frontmatter')
  })

  test('retires a memory marked obsolete — marked first, deleted after — and leaves a global one to the user', () => {
    const prompt = buildConsolidationPrompt(GLOBAL_DIRS, TRANSCRIPTS, '')
    expect(prompt).toContain('- A memory marked `obsolete:` — by the user, a session that read it, or a run before this one — no longer holds: delete it, unless it is a global memory, which the user retires.')
    expect(prompt).toContain('first add `obsolete: <why>` to its frontmatter with an Edit, then delete it in a later Patch')
    expect(prompt).toContain('in the Patch that writes that survivor, or one marked `obsolete:` on disk — nothing restores a private file')
    expect(buildConsolidationPrompt(DIRS, TRANSCRIPTS, '')).toContain('no longer holds: delete it. To retire one')
  })

  test('Phase 4 still demotes a verbose index line: a curated line is not derived, and only the dream shortens it', () => {
    expect(buildConsolidationPrompt(DIRS, TRANSCRIPTS, '')).toContain(
      "- Demote verbose entries: if an index line is over ~150 chars, it's carrying content that belongs in the topic file — shorten the line, move the detail",
    )
  })

  test('a drifted memory is traced through the transcript of the session that wrote it', () => {
    expect(buildConsolidationPrompt(DIRS, TRANSCRIPTS, '')).toContain(
      `The digest names the memories each session wrote: when one looks drifted, that session's transcript (the \`.jsonl\` in \`${TRANSCRIPTS}\` whose name starts with its id) holds why it was written`,
    )
  })

  test('asks for an expires: date on a fact with a natural end', () => {
    expect(buildConsolidationPrompt(DIRS, TRANSCRIPTS, '')).toContain(
      'a freeze, a deadline, a rotation, a temporary workaround — `expires: YYYY-MM-DD` in its frontmatter, the last day it holds',
    )
  })

  test('points Phase 2 at the digest as the first source', () => {
    const prompt = buildConsolidationPrompt(DIRS, TRANSCRIPTS, 'DIGEST-BODY')
    const decisionSources = prompt.indexOf('**Decision sources**')
    const dailyLogs = prompt.indexOf('**Daily logs**')
    expect(decisionSources).toBeGreaterThan(0)
    expect(decisionSources).toBeLessThan(dailyLogs)
    expect(prompt).toContain('## Additional context\n\nDIGEST-BODY')
  })

  test("defers each type's scope to the system prompt's # Memory section", () => {
    const prompt = buildConsolidationPrompt(DIRS, TRANSCRIPTS, '')
    expect(prompt).toContain(
      "write or update a memory file in the directory its type's scope names — the `# Memory` section of your system prompt is the source of truth for that",
    )
    expect(prompt).toContain('- the private dir `/repo/.claudin/memory`, at its top level')
  })

  describe('with the global dir', () => {
    const prompt = buildConsolidationPrompt(GLOBAL_DIRS, TRANSCRIPTS, '')

    test('names it, and says it is append-only', () => {
      expect(prompt).toContain(
        '- the global dir `/home/u/.claudin/memory`, shared by every project — add to it only (below)',
      )
      expect(prompt).toContain(
        'add memories and add to them there, but never delete, shrink or rewrite one, nor remove a line from its index',
      )
      expect(prompt).toContain('A global memory this project contradicts stays as it is — name it in your summary instead.')
    })

    test('reads its index beside the project ones, and leaves its MEMORY.md as it is', () => {
      expect(prompt).toContain(
        '— the private one and `/repo/.claudin/memory/team/MEMORY.md` and `/home/u/.claudin/memory/MEMORY.md`',
      )
      expect(prompt).not.toContain('//MEMORY.md')
      expect(prompt).toContain('Leave the global `MEMORY.md` as it is.')
    })

    test('the deleting and contradiction-resolving lines exempt it', () => {
      expect(prompt).toContain('- Deleting contradicted facts (outside the global dir) — if today')
      expect(prompt).toContain(
        '- Resolve contradictions — if two files disagree, fix the wrong one, unless it is a global memory: add `contradicts:` to it instead (an Edit that only adds the key), and name it in your summary',
      )
      expect(prompt).toContain('never a `MEMORY.md`, and nothing in the global dir')
    })

    test('without it the prompt never says "global"', () => {
      const off = buildConsolidationPrompt(DIRS, TRANSCRIPTS, 'X')
      expect(off).not.toContain('global')
      expect(off).toContain('- Deleting contradicted facts — if today')
      expect(off).toContain('- Resolve contradictions — if two files disagree, fix the wrong one\n')
    })

    test('both dream entry points hand it the session dirs, and the auto-dream gate is append-only on global', () => {
      // Asserted on the SOURCE: the auto-dream runner needs a forked agent and
      // /dream a command context, neither of which this file builds.
      for (const rel of ['./autoDream.ts', '../../commands/dream/dream.ts']) {
        const src = readFileSync(new URL(rel, import.meta.url), 'utf8')
        expect(src).toContain('buildConsolidationPrompt(getMemoryDirs(), transcriptDir, extra)')
      }
      const autoDream = readFileSync(new URL('./autoDream.ts', import.meta.url), 'utf8')
      expect(autoDream).toContain("canUseTool: createMemoryCanUseTool(['global'], { patch: prune ? 'prune' : 'none', onRetire: r => retired.push(r) })")
    })
  })

  // memoryHygiene.ts: the dream prunes, decides a disagreement from the code
  // and marks what nothing settles; under CLAUDIN_MEMORY_HYGIENE=0 the prompt
  // is the one before it.
  describe('memory hygiene', () => {
    const saved = process.env.CLAUDIN_MEMORY_HYGIENE
    afterEach(() => {
      if (saved === undefined) delete process.env.CLAUDIN_MEMORY_HYGIENE
      else process.env.CLAUDIN_MEMORY_HYGIENE = saved
    })

    test('on, the dream deletes with Patch within its limits and marks an unsettled contradiction', () => {
      delete process.env.CLAUDIN_MEMORY_HYGIENE
      const prompt = buildConsolidationPrompt(GLOBAL_DIRS, TRANSCRIPTS, '')
      expect(prompt).toContain('delete the files themselves with a Patch `*** Delete File:`')
      expect(prompt).toContain('in the private dir, only a memory you merged into another, in the Patch that writes that survivor')
      expect(prompt).toContain('never delete to make room in an index')
      expect(prompt).toContain('never from which file is newer')
      expect(prompt).toContain('mark one with `contradicts:`')
      expect(prompt).toContain('a bug the digest lists as fixed — once its conclusion is what matters: fold that into the decision, rule or memory it supports, then delete the snapshot (outside the global dir)')
      // What the digest's hygiene findings point at
      expect(prompt).toContain('Two memories that hold one fact: merge them into one survivor')
      expect(prompt).toContain('a private copy of a global memory goes in one Patch')
      expect(prompt).toContain('A memory the digest lists as misplaced: a `type: user` one, write it into the global dir and delete it here, in one Patch.')
      expect(prompt).toContain('A private feedback listed as holding in any repository: read it — when its rule is about how the user works anywhere, move it the same way')
      expect(prompt).toContain('keep its rule short, and move the history into a memory it links to')
    })

    test('off, none of it is said and the old global line is back', () => {
      process.env.CLAUDIN_MEMORY_HYGIENE = '0'
      const prompt = buildConsolidationPrompt(GLOBAL_DIRS, TRANSCRIPTS, '')
      expect(prompt).not.toContain('*** Delete File:')
      expect(prompt).not.toContain('contradicts:')
      expect(prompt).not.toContain('Two memories that hold one fact')
      expect(prompt).not.toContain('lists as misplaced')
      expect(prompt).toContain('unless it is a global memory: name that one in your summary')
    })
  })
})
