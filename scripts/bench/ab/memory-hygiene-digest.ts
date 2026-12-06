#!/usr/bin/env bun
/**
 * The dream digest the hygiene eval's seeded mess produces, rendered offline:
 * the same audits a dream's harness runs (hygiene, links, the team layout),
 * on a fresh copy of the seed, with no model call. When a planted case fails
 * on the new arm, this tells "the dream was never told" from "the dream was
 * told and did not act".
 *
 *   bun scripts/bench/ab/memory-hygiene-digest.ts [--keep]
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDreamDigest } from 'src/memory/autoDream/dreamDigest.js'
import { declaredSubjects, indexedMemoriesOnDisk, teamSubjects } from 'src/memory/memdir/derivedIndex.js'
import { codeContextOf, readMemoryFiles } from 'src/memory/memdir/memoryAudit.js'
import { findHygieneFindings } from 'src/memory/memdir/memoryHygiene.js'
import { findLinkFindings } from 'src/memory/memdir/memoryLinks.js'
import { testMemoryDirs } from 'src/memory/memdir/__testutils__/memoryDirs.js'
import { PROJECT_FILES, seedMemories, writeMemories } from './memory-hygiene-eval'
import { gitWorkspace, MEMORY_REL } from './memory-write-ab'

const base = mkdtempSync(join(tmpdir(), 'hygiene-digest-'))
const ws = join(base, 'ws')
gitWorkspace(ws, PROJECT_FILES, 'chore: import relay-kit 0.1.0')
const roots = { memory: join(ws, MEMORY_REL), global: join(base, 'global') }
writeMemories(roots, seedMemories())

const dirs = testMemoryDirs({ private: roots.memory, team: join(roots.memory, 'team'), global: roots.global })
const files = await readMemoryFiles(dirs)
const team = dirs.find(dir => dir.scope === 'team')!
const preface = readFileSync(team.index, 'utf8')
const layout = {
  teamRoot: team.root,
  subjects: [...new Set([...declaredSubjects(preface), ...teamSubjects(team.root).map(s => s.name)])].sort(),
  unsorted: indexedMemoriesOnDisk(team.root, 'team', '').map(m => m.rel).filter(rel => !rel.endsWith('/MEMORY.md')),
}
console.log(
  buildDreamDigest({
    sinceMs: 0,
    plans: [],
    sessions: [],
    commitSubjects: [],
    hygiene: findHygieneFindings(files, dirs, codeContextOf(ws)),
    links: findLinkFindings(files, dirs),
    layout,
    cwd: ws,
  }),
)
if (!process.argv.includes('--keep')) rmSync(base, { recursive: true, force: true })
else console.error(`workspace kept: ${ws}`)
