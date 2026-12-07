import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { collectDreamDigest, type DreamDigestDeps } from 'src/memory/autoDream/dreamDigest.js'
import { buildExtractCombinedPrompt } from 'src/memory/extract/prompts.js'
import { prunePatchProblem } from 'src/memory/forkToolGate.js'
import { safelyReadMemoryFileAsync } from 'src/memory/instructions/claudemd/parsing.js'
import { testMemoryDirs } from 'src/memory/memdir/__testutils__/memoryDirs.js'
import { auditHygiene } from 'src/memory/memdir/memoryAudit.js'
import type { LinkFinding } from 'src/memory/memdir/memoryLinks.js'
import { getPathScopedIndex, resetPathScopedMemoryCache } from 'src/memory/memdir/pathScopedMemories.js'
import { getGlobalMemPath, getPrivateMemPath } from 'src/memory/memdir/paths.js'
import { getProjectRoot, setProjectRoot } from 'src/platform/bootstrap/state.js'
import { applyPatchMemoryNotes } from 'src/tools/ApplyPatchTool/applyPatch.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import { makeContext } from 'src/tools/FileReadTool/__testutils__/fileReadHarness.js'
import { mapReadResultToToolResultBlock } from 'src/tools/FileReadTool/resultContent.js'

// Memory that corrects itself between sessions (team decision memory-self-correction):
// each case states what memory should do, red on main (R1–R10) or before its review fix (R11–R23).

const ENV_KEYS = ['CLAUDIN_CONFIG_DIR', 'CLAUDIN_DISABLE_AUTO_MEMORY', 'CLAUDIN_MEMORY_HYGIENE', 'CLAUDIN_SIMPLE', 'CLAUDE_COWORK_MEMORY_PATH_OVERRIDE'] as const

const savedEnv = new Map<string, string | undefined>()
let savedProjectRoot: string
let root: string
let memDir: string

beforeAll(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key])
  for (const key of ENV_KEYS) delete process.env[key]
  root = mkdtempSync(join(tmpdir(), 'memory-self-correction-'))
  mkdirSync(join(root, 'project', '.git'), { recursive: true })
  process.env.CLAUDIN_CONFIG_DIR = join(root, 'config')
  savedProjectRoot = getProjectRoot()
  setProjectRoot(join(root, 'project'))
  getPrivateMemPath.cache.clear?.()
  getGlobalMemPath.cache.clear?.()
  memDir = getPrivateMemPath()
  mkdirSync(join(memDir, 'team'), { recursive: true })
})

afterAll(() => {
  setProjectRoot(savedProjectRoot)
  getPrivateMemPath.cache.clear?.()
  getGlobalMemPath.cache.clear?.()
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(root, { recursive: true, force: true })
})

/** Three memory dirs of their own, outside the session's, for the pure audits. */
function workspace() {
  const base = mkdtempSync(join(root, 'ws-'))
  const roots = { private: join(base, 'private'), team: join(base, 'private', 'team'), global: join(base, 'global') }
  for (const dir of Object.values(roots)) mkdirSync(dir, { recursive: true })
  return { roots, dirs: testMemoryDirs(roots) }
}

const memory = (name: string, type: string, body: string, extra = '') =>
  `---\nname: ${name}\ndescription: ${name} description\ntype: ${type}\n${extra}---\n\n${body}\n`

describe('R1 the dream hears about broken links', () => {
  test('a broken link the audit finds reaches the digest', async () => {
    const broken: LinkFinding = { kind: 'broken-link', scope: 'team', path: join(memDir, 'team', 'census-a.md'), target: '[[gate-placebo]]' }
    const deps = {
      listPlans: async () => [],
      listSessions: async () => [],
      commitSubjectsSince: async () => [],
      listMemoryHeaders: async () => [],
      listHygieneFindings: async () => [],
      listLinkFindings: async () => [broken],
    } as DreamDigestDeps
    const digest = await collectDreamDigest(0, [], deps)
    expect(digest).toContain('[[gate-placebo]]')
  })
})

describe('R2 an index near its cap is reported before it is cut', () => {
  test('an index at 99.9% of its byte cap gets an index finding', async () => {
    const { roots, dirs } = workspace()
    const line = (n: number) => `- [Note ${n}](note-${n}.md) — ${'x'.repeat(100)}`
    let index = ''
    for (let n = 0; Buffer.byteLength(index) < 24_900; n++) index += `${line(n)}\n`
    writeFileSync(join(roots.team, 'MEMORY.md'), index.trimEnd())
    const findings = await auditHygiene(dirs)
    expect(findings.some(f => f.kind.startsWith('index-'))).toBe(true)
  })
})

describe('R3 a team subject has an index nobody writes', () => {
  test('team/<subject>/MEMORY.md is derived from the descriptions of what the subject holds', async () => {
    const team = join(memDir, 'team')
    mkdirSync(join(team, 'providers', 'decisions'), { recursive: true })
    writeFileSync(join(team, 'MEMORY.md'), '## Subjects\n- [Providers](providers/MEMORY.md) — presets and wires\n')
    writeFileSync(join(team, 'providers', 'decisions', 'native-wire.md'), memory('native-wire', 'project', 'Gemini speaks its own wire.', 'scope: providers\nimpact: functional\n'))
    writeFileSync(join(team, 'providers', 'kimi-oauth.md'), memory('kimi-oauth', 'reference', 'Device flow.'))
    const { subjectIndexFor } = await import('src/memory/memdir/derivedIndex.js')
    const index: string | null = subjectIndexFor(join(team, 'providers', 'MEMORY.md'))
    expect(index).toContain('decisions/native-wire.md')
    expect(index).toContain('kimi-oauth.md')
    expect(index).toContain('native-wire description')
  })

  test('a Read of it returns that index; a subject with no memory has none, so its Read fails as any missing file', async () => {
    const path = join(memDir, 'team', 'providers', 'MEMORY.md')
    const result = await FileReadTool.call({ file_path: path }, makeContext(), undefined as never, undefined as never)
    expect(JSON.stringify(result.data)).toContain('decisions/native-wire.md')
    mkdirSync(join(memDir, 'team', 'empty-subject'), { recursive: true })
    const { subjectIndexFor } = await import('src/memory/memdir/derivedIndex.js')
    expect(subjectIndexFor(join(memDir, 'team', 'empty-subject', 'MEMORY.md'))).toBeNull()
    expect(subjectIndexFor(join(memDir, 'team', 'MEMORY.md'))).toBeNull()
    expect(subjectIndexFor(join(memDir, 'team', 'decisions', 'MEMORY.md'))).toBeNull()
  })
})

describe('R4 a memory citing code that no longer exists is reported', () => {
  test('a body citing a deleted source file shows up in the audit', async () => {
    // The repository has a src/ — the code a memory cites starts with a top-level directory
    mkdirSync(join(root, 'project', 'src'), { recursive: true })
    const { roots, dirs } = workspace()
    writeFileSync(join(roots.team, 'MEMORY.md'), '- [Old](old-path.md) — cites moved code\n')
    writeFileSync(join(roots.team, 'old-path.md'), memory('old-path', 'project', 'The guard lives in `src/utils/teamMemGuard.ts`.'))
    const findings = await auditHygiene(dirs)
    expect(findings.some(f => JSON.stringify(f).includes('src/utils/teamMemGuard.ts'))).toBe(true)
  })

  test('a Read of such a memory names the code that is gone', async () => {
    mkdirSync(join(root, 'project', 'src'), { recursive: true })
    const path = join(memDir, 'team', 'guard-location.md')
    writeFileSync(path, memory('guard-location', 'project', 'The guard lives in `src/utils/teamMemGuard.ts`.'))
    const { data } = await FileReadTool.call({ file_path: path }, makeContext(), undefined as never, undefined as never)
    const block = JSON.stringify(mapReadResultToToolResultBlock(data as never, 'toolu_1'))
    expect(block).toContain('It cites `src/utils/teamMemGuard.ts`, which the repository no longer has')
  })
})

describe('R5 a private memory marked obsolete can be retired', () => {
  test('the dream may delete a private memory that carries `obsolete:`, with no survivor', () => {
    const path = join(memDir, 'stale-flag.md')
    writeFileSync(path, memory('stale-flag', 'project', 'The flag gates nothing now.', 'obsolete: the flag was removed in #300\n'))
    const patch = ['*** Begin Patch', `*** Delete File: ${path}`, '*** End Patch'].join('\n')
    expect(prunePatchProblem(patch, ['global'])).toBeNull()
  })

  test('a Read of a memory marked obsolete says not to rely on it', async () => {
    const path = join(memDir, 'stale-flag-read.md')
    writeFileSync(path, memory('stale-flag-read', 'project', 'The flag gates nothing now.', 'obsolete: the flag was removed in #300\n'))
    const { data } = await FileReadTool.call({ file_path: path }, makeContext(), undefined as never, undefined as never)
    expect(JSON.stringify(mapReadResultToToolResultBlock(data as never, 'toolu_1'))).toContain(
      'It is marked obsolete — the flag was removed in #300. Do not rely on it.',
    )
  })
})

describe('R6 a private feedback that holds in any repo is offered to the global dir', () => {
  test('it shows up as misplaced', async () => {
    const { roots, dirs } = workspace()
    writeFileSync(join(roots.private, 'MEMORY.md'), '- [Cover](cover-first.md) — cover before touching\n')
    writeFileSync(join(roots.private, 'cover-first.md'), memory('cover-first', 'feedback', 'Cover a file with tests before changing it.'))
    const findings = await auditHygiene(dirs)
    expect(findings.some(f => f.kind === 'misplaced' && JSON.stringify(f).includes('cover-first'))).toBe(true)
  })
})

describe('R7 a merge that drops a fact says so', () => {
  test('deleting a memory whose PR number the survivor lacks is noted', () => {
    const team = join(memDir, 'team')
    const gone = join(team, 'deploy-a.md')
    const survivor = join(team, 'deploy-b.md')
    writeFileSync(gone, memory('deploy-a', 'project', 'Deploys go through the staging gate since #4242.'))
    writeFileSync(survivor, memory('deploy-b', 'project', 'Deploys go through the staging gate.'))
    const patchText = [
      '*** Begin Patch',
      `*** Update File: ${survivor}`,
      '@@',
      ' Deploys go through the staging gate.',
      '+Rollbacks use the same gate.',
      `*** Delete File: ${gone}`,
      '*** End Patch',
    ].join('\n')
    const advice = applyPatchMemoryNotes({ patchText })
    expect(advice?.message ?? '').toContain('#4242')
  })
})

describe('R8 a paths: memory inside a team subject still loads on demand', () => {
  test('team/providers/decisions/x.md is in the on-demand index', async () => {
    const { roots } = workspace()
    const nested = join(roots.team, 'providers', 'decisions')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(nested, 'wire.md'), memory('wire', 'project', 'body', 'paths:\n  - "src/providers/**"\n'))
    mkdirSync(join(roots.team, 'decisions'), { recursive: true })
    writeFileSync(join(roots.team, 'decisions', 'flat.md'), memory('flat', 'project', 'body', 'paths:\n  - "src/x/**"\n'))
    resetPathScopedMemoryCache()
    const entries = JSON.stringify(await getPathScopedIndex(roots.private))
    resetPathScopedMemoryCache()
    expect(entries).toContain('flat.md') // today's depth
    expect(entries).toContain('wire.md')
  })
})

describe('R9 the extraction is not handed a manifest of every memory', () => {
  test('the extraction prompt carries no list of existing memory files, and no deps build one', async () => {
    // Red on main through the old signature, which took the list as its second argument
    expect(buildExtractCombinedPrompt(5)).not.toContain('## Existing memory files')
    const extraction = await import('src/memory/extract/extractMemories.js')
    expect(Object.keys(extraction)).not.toContain('existingMemoryManifest')
    expect(Object.keys(extraction.defaultExtractMemoriesDeps)).not.toContain('existingMemoryManifest')
  })
})

describe('R10 a memory with no index line still shows in its index', () => {
  test('the loaded private index lists a memory from its description', async () => {
    writeFileSync(join(memDir, 'MEMORY.md'), '# Private memory\n')
    writeFileSync(join(memDir, 'terse-replies.md'), memory('terse-replies', 'feedback', 'Answer in two sentences.'))
    const { info } = await safelyReadMemoryFileAsync(join(memDir, 'MEMORY.md'), 'AutoMem')
    expect(info?.content).toContain('terse-replies.md')
    expect(info?.content).toContain('terse-replies description')
    expect(readFileSync(join(memDir, 'MEMORY.md'), 'utf8')).toBe('# Private memory\n') // the file is not rewritten
  })

  test('a directory with memories and no MEMORY.md still has an index; one with neither has none', async () => {
    const globalDir = getGlobalMemPath()
    const empty = join(root, 'empty-dir')
    mkdirSync(globalDir, { recursive: true })
    mkdirSync(empty, { recursive: true })
    writeFileSync(join(globalDir, 'replies-ptbr.md'), memory('replies-ptbr', 'feedback', 'Reply in PT-BR.'))
    const { info } = await safelyReadMemoryFileAsync(join(globalDir, 'MEMORY.md'), 'GlobalMem')
    expect(info?.content).toBe('- replies-ptbr.md — replies-ptbr description')
    expect((await safelyReadMemoryFileAsync(join(empty, 'MEMORY.md'), 'GlobalMem')).info).toBeNull()
  })
})

// The review round of 2026-12-06: each case states what the three reviewers
// found memory doing wrong, red before its fix.

const digestInputs = { sinceMs: 0, plans: [], sessions: [], commitSubjects: [], cwd: '/repo' }

describe('R11 what one edit retires reaches the dream, whatever drifts', () => {
  test('60 memories citing gone code leave the obsolete, misplaced and index findings in the digest', async () => {
    const { buildDreamDigest } = await import('src/memory/autoDream/dreamDigest.js')
    const drift = Array.from({ length: 60 }, (_, i) => ({
      kind: 'code-drift' as const,
      scope: 'team' as const,
      path: `/repo/.claudin/memory/team/m${i}.md`,
      missing: [`src/gone-${i}.ts`],
    }))
    const digest = buildDreamDigest({
      ...digestInputs,
      hygiene: [
        ...drift,
        { kind: 'obsolete', scope: 'private', path: '/repo/.claudin/memory/old-flag.md', reason: 'the flag was removed' },
        { kind: 'misplaced', scope: 'private', path: '/repo/.claudin/memory/feedback-cover.md', reason: 'cross-project' },
        { kind: 'index-over-cap', scope: 'team', path: '/repo/.claudin/memory/team/MEMORY.md', bytes: 24_977, lines: 199, shortened: 0, near: true },
      ],
    })
    const lines = digest.split('\n').filter(line => line.startsWith('- '))
    expect(lines[0]).toStartWith('- obsolete: `.claudin/memory/old-flag.md`')
    expect(digest).toContain('- may hold in any repository: `.claudin/memory/feedback-cover.md`')
    expect(digest).toContain('- index near its cap: `.claudin/memory/team/MEMORY.md`')
    expect(lines.filter(line => line.startsWith('- code gone:'))).toHaveLength(8)
    expect(digest).toContain('- code gone in 52 more memories: the next runs list them')
  })
})

describe('R12 a curated index line shows its memory state too', () => {
  test('a memory the preface links is marked obsolete and contradicted on its curated line', async () => {
    const dir = mkdtempSync(join(root, 'curated-'))
    writeFileSync(join(dir, 'old.md'), memory('old', 'project', 'x', 'obsolete: replaced by backoff\ncontradicts: retry-new\n'))
    writeFileSync(join(dir, 'grouped.md'), memory('grouped', 'project', 'x', 'obsolete: folded\n'))
    writeFileSync(join(dir, 'kept.md'), memory('kept', 'project', 'x'))
    writeFileSync(join(dir, 'MEMORY.md'), '- [Old](old.md) — curated hook\n- Group: [Grouped](grouped.md) · [Kept](kept.md) — two\n')
    const { info } = await safelyReadMemoryFileAsync(join(dir, 'MEMORY.md'), 'AutoMem')
    expect(info!.content).toContain('- [Old](old.md) — curated hook [obsolete: replaced by backoff; contradicts retry-new]')
    expect(info!.content).toContain('- Group: [Grouped](grouped.md) · [Kept](kept.md) — two [grouped.md: obsolete: folded]')
  })
})

describe('R13 the user retires a global memory marked obsolete through /memory tidy', () => {
  test('tidy may delete a memory marked obsolete once the user agrees, and nothing else it found', async () => {
    const { buildMemoryTidyPrompt } = await import('src/commands/memory/tidyPrompt.js')
    const { dirs, roots } = workspace()
    const prompt = buildMemoryTidyPrompt(dirs, [{ kind: 'obsolete', scope: 'global', path: join(roots.global, 'feedback-editor.md'), reason: 'switched to Zed' }])
    expect(prompt).toContain('except a memory marked `obsolete:`: show the user its reason, and delete it once they agree')
  })
})

describe('R14 an index the cap cuts says so in the transcript', () => {
  test('250 memories under a one-line preface load as "N of 250"', async () => {
    const { toMemoryIndexSummary } = await import('src/agent/attachments/injections.js')
    const { formatMemoryIndexCounts, hasTruncatedMemoryIndex } = await import('src/agent/ui/messages/memoryIndexLine.js')
    const dir = mkdtempSync(join(root, 'cut-'))
    for (let n = 0; n < 250; n++) writeFileSync(join(dir, `m${n}.md`), memory(`m${n}`, 'project', 'x'))
    writeFileSync(join(dir, 'MEMORY.md'), '# Private memory\n')
    const { info } = await safelyReadMemoryFileAsync(join(dir, 'MEMORY.md'), 'AutoMem')
    const summary = toMemoryIndexSummary(info!)
    expect(formatMemoryIndexCounts([summary])).toContain(' of 250')
    expect(hasTruncatedMemoryIndex([summary])).toBe(true)
  })
})

describe('R15 CLAUDIN_MEMORY_HYGIENE=0 turns the drift note off with the others', () => {
  test('a Read note under the killswitch names no missing code', async () => {
    const { memoryReadNote } = await import('src/memory/memdir/memoryAge.js')
    process.env.CLAUDIN_MEMORY_HYGIENE = '0'
    try {
      expect(memoryReadNote({ mtimeMs: Date.now(), expires: null, missingCode: ['src/gone.ts'] })).not.toContain('src/gone.ts')
    } finally {
      delete process.env.CLAUDIN_MEMORY_HYGIENE
    }
  })
})

describe('R16 a memory not yet committed takes no code-changed slot', () => {
  test('with one slot, the stale committed memory wins over one written today', async () => {
    const { codeChangedSince } = await import('src/memory/autoDream/dreamDigest.js')
    const commits = [
      { ts: 200, files: ['src/a.ts'] },
      { ts: 100, files: ['.claudin/memory/team/stale.md'] },
    ]
    const memories = [
      { path: '/r/.claudin/memory/team/stale.md', rel: '.claudin/memory/team/stale.md', cited: ['src/a.ts'] },
      { path: '/r/.claudin/memory/team/fresh.md', rel: '.claudin/memory/team/fresh.md', cited: ['src/a.ts'], pending: true },
    ]
    expect(codeChangedSince(commits, memories, 1).map(c => c.path)).toEqual(['/r/.claudin/memory/team/stale.md'])
  })
})

describe('R17 a preface link inside an HTML comment places nothing', () => {
  test('a memory linked only in a comment is listed with its description, as any unlinked memory is', async () => {
    const dir = mkdtempSync(join(root, 'comment-'))
    writeFileSync(join(dir, 'old.md'), memory('old', 'project', 'x'))
    writeFileSync(join(dir, 'MEMORY.md'), '# Index\n\n<!-- - [Old](old.md) — retired, hidden on purpose -->\n')
    const { info } = await safelyReadMemoryFileAsync(join(dir, 'MEMORY.md'), 'AutoMem')
    // Was a bare `- old.md`: the comment counted as a link, so no description was read
    expect(info!.content).toContain('- old.md — old description')
  })
})

describe('R18 the dream names each retired memory once', () => {
  test('a retirement reported twice, by a resent Patch, is one memory', async () => {
    const { retiredLine } = await import('src/memory/autoDream/autoDream.js')
    const retired = { path: '/m/retire-me.md', reason: 'superseded by b' }
    expect(retiredLine([retired, retired], () => false)).toBe('Dream retired 1 obsolete memory: retire-me.md (superseded by b)')
  })
})

describe('R19 a memory the dream verified is left alone until what it cites changes', () => {
  test('code-changed skips a memory verified after its code changed', async () => {
    const { codeChangedSince } = await import('src/memory/autoDream/dreamDigest.js')
    const commits = [
      { ts: 200, files: ['src/a.ts'] },
      { ts: 100, files: ['.claudin/memory/team/checked.md'] },
    ]
    const checked = { path: '/r/checked.md', rel: '.claudin/memory/team/checked.md', cited: ['src/a.ts'], verified: 300 }
    expect(codeChangedSince(commits, [checked], 8)).toEqual([])
    expect(codeChangedSince(commits, [{ ...checked, verified: 150 }], 8).map(c => c.path)).toEqual(['/r/checked.md'])
  })

  test('the audit finds no code drift and no promotion candidate in a verified memory', async () => {
    mkdirSync(join(root, 'project', 'src'), { recursive: true })
    const { roots, dirs } = workspace()
    writeFileSync(join(roots.team, 'drop-ws.md'), memory('drop-ws', 'project', 'The transport `src/ws.ts` was removed on purpose.', 'verified: 2026-12-06\n'))
    writeFileSync(join(roots.private, 'feedback-here.md'), memory('feedback-here', 'feedback', 'Keep commits small.', 'verified: 2026-12-06\n'))
    const findings = await auditHygiene(dirs)
    expect(findings.filter(f => f.kind === 'code-drift' || f.kind === 'misplaced')).toEqual([])
  })

  test('a Read of a verified memory carries no drift note', async () => {
    mkdirSync(join(root, 'project', 'src'), { recursive: true })
    const path = join(memDir, 'team', 'verified-removal.md')
    writeFileSync(path, memory('verified-removal', 'project', 'The transport `src/ws.ts` was removed on purpose.', 'verified: 2026-12-06\n'))
    const { data } = await FileReadTool.call({ file_path: path }, makeContext(), undefined as never, undefined as never)
    expect(JSON.stringify(mapReadResultToToolResultBlock(data as never, 'toolu_1'))).not.toContain('which the repository no longer has')
  })

  test('the format guard refuses a `verified:` that is not a date', async () => {
    const { checkMemoryFileFormatIn } = await import('src/memory/memdir/memoryFormatGuard.js')
    const { roots, dirs } = workspace()
    const refusal = checkMemoryFileFormatIn(dirs, join(roots.private, 'x.md'), memory('x', 'project', 'x', 'verified: someday\n'))
    expect(refusal).toContain('`verified: someday` is not a date')
  })
})

describe('R20 team memory the preface places at the root is not "outside a subject"', () => {
  test('a convention the team index links stays off the list; an unlinked census is on it', async () => {
    const { teamLayoutOf } = await import('src/memory/autoDream/dreamDigest.js')
    const { roots, dirs } = workspace()
    mkdirSync(join(roots.team, 'censuses'), { recursive: true })
    writeFileSync(join(roots.team, 'censuses', 'census-old.md'), memory('census-old', 'project', 'x'))
    writeFileSync(join(roots.team, 'conventions-x.md'), memory('conventions-x', 'project', 'x'))
    writeFileSync(join(roots.team, 'census-new.md'), memory('census-new', 'project', 'x'))
    writeFileSync(join(roots.team, 'MEMORY.md'), '## Subjects\n- [Censuses](censuses/MEMORY.md) — dated\n\n## Conventions\n- [X](conventions-x.md) — a rule\n')
    const layout = teamLayoutOf(dirs.find(dir => dir.scope === 'team')!)
    expect(layout?.subjects).toEqual(['censuses'])
    expect(layout?.unsorted).toEqual(['census-new.md'])
  })
})

describe('R21 the dream keeps a record of what it retired', () => {
  test('each retired memory that is gone becomes a line of retired.log, with its reason', async () => {
    const { appendRetiredLog } = await import('src/memory/autoDream/autoDream.js')
    const dir = mkdtempSync(join(root, 'retired-'))
    const log = join(dir, 'retired.log')
    appendRetiredLog(log, [{ path: '/m/team/a.md', reason: 'the flag was removed' }, { path: '/m/kept.md', reason: 'its Patch failed' }], path => path === '/m/kept.md', '2026-12-06')
    appendRetiredLog(log, [{ path: '/m/b.md', reason: 'superseded' }], () => false, '2026-12-07')
    expect(readFileSync(log, 'utf8')).toBe('2026-12-06 /m/team/a.md — the flag was removed\n2026-12-07 /m/b.md — superseded\n')
  })
})

describe('R22 a team bug that says it is fixed is folded and retired', () => {
  test('the audit finds a fixed bug in team bugs/, a subject one included, and nothing else', async () => {
    const { roots, dirs } = workspace()
    mkdirSync(join(roots.team, 'bugs'), { recursive: true })
    mkdirSync(join(roots.team, 'tui', 'bugs'), { recursive: true })
    const bug = (name: string, description: string) =>
      `---\nname: ${name}\ndescription: ${description}\ntype: project\n---\n\n**Symptom:** x\n`
    writeFileSync(join(roots.team, 'bugs', 'panel.md'), bug('panel', 'Docker panel never restarted after idle — FIXED 12-05'))
    writeFileSync(join(roots.team, 'tui', 'bugs', 'glyph.md'), bug('glyph', 'the down triangle is tofu; fixed in #365'))
    writeFileSync(join(roots.team, 'bugs', 'open.md'), bug('open', 'background timeout never fires — not fixed'))
    writeFileSync(join(roots.team, 'note.md'), bug('note', 'how the fixed-width table renders'))
    // Some fixed, some still open: one that names anything open is no fixed bug (the real memory had three)
    writeFileSync(join(roots.team, 'bugs', 'partial.md'), bug('partial', 'login edge cases — open: access_denied shown as no code; fixed in #382: the refresh race'))
    writeFileSync(join(roots.team, 'bugs', 'gaps.md'), bug('gaps', 'febf362a fixed the clobber; three known gaps remain unfixed'))
    writeFileSync(join(roots.team, 'bugs', 'still.md'), bug('still', 'FIXED 10-15 — the marker held back; the mutated-at-14 breaks are still open'))
    const fixed = (await auditHygiene(dirs)).filter(f => f.kind === ('fixed-bug' as never)).map(f => f.path)
    expect(fixed.sort()).toEqual([join(roots.team, 'bugs', 'panel.md'), join(roots.team, 'tui', 'bugs', 'glyph.md')])
  })
})

describe('R23 a memory goes only where an index lists it', () => {
  test('a file below a subject that is no category, or below a category, is refused', async () => {
    const { checkMemoryFileFormatIn } = await import('src/memory/memdir/memoryFormatGuard.js')
    const { roots, dirs } = workspace()
    const ok = memory('x', 'project', 'x')
    for (const rel of ['providers/notes/x.md', 'decisions/old/x.md', 'providers/decisions/deep/x.md']) {
      expect(checkMemoryFileFormatIn(dirs, join(roots.team, rel), ok)).toContain('sits where no index lists it')
    }
    expect(checkMemoryFileFormatIn(dirs, join(roots.private, 'sub', 'x.md'), ok)).toContain('no index lists')
    for (const rel of ['x.md', 'providers/x.md']) expect(checkMemoryFileFormatIn(dirs, join(roots.team, rel), ok)).toBeNull()
  })
})
