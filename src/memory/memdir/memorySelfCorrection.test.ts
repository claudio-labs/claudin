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

// Memory that corrects itself between sessions (plan humming-inventing-dolphin.md):
// each case states what memory should do, R1–R10 of the plan's "Reproduced on main".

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
