import { randomUUID } from 'crypto'
import { spawnSync } from 'child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, expect, test } from 'bun:test'

import {
  countErrors,
  groupMoves,
  type Move,
  parseAddsAndDeletes,
  parseRenames,
  referenceLineStats,
  referenceTokens,
  styleFree,
} from './refactor-replay'

describe('parseRenames', () => {
  test('keeps the R lines of git diff --name-status', () => {
    expect(
      parseRenames(['M\tsrc/a.ts', 'R100\tsrc/b.ts\tlib/b.ts', 'R087\tsrc/c.rs\tsrc/d.rs', 'A\tnew.ts', ''].join('\n')),
    ).toEqual([
      { from: 'src/b.ts', to: 'lib/b.ts' },
      { from: 'src/c.rs', to: 'src/d.rs' },
    ])
  })
})

describe('groupMoves', () => {
  test('a directory every file of which moved is one move; the rest move one by one', () => {
    const renames = [
      { from: 'src/database/mod.rs', to: 'src/persistence/sqlite/database/mod.rs' },
      { from: 'src/database/backup.rs', to: 'src/persistence/sqlite/database/backup.rs' },
      { from: 'src/repositories/a.rs', to: 'src/persistence/sqlite/a.rs' },
      { from: 'src/repositories/row_mapper.rs', to: 'src/persistence/sqlite/client_sql.rs' },
    ]
    const parent = new Set([
      'src/database/mod.rs',
      'src/database/backup.rs',
      'src/repositories/a.rs',
      'src/repositories/row_mapper.rs',
      'src/repositories/stays.rs',
      'src/lib.rs',
    ])
    expect(groupMoves(renames, parent)).toEqual<Move[]>([
      { from: 'src/database', to: 'src/persistence/sqlite/database', kind: 'dir' },
      { from: 'src/repositories/a.rs', to: 'src/persistence/sqlite/a.rs', kind: 'file' },
      { from: 'src/repositories/row_mapper.rs', to: 'src/persistence/sqlite/client_sql.rs', kind: 'file' },
    ])
  })

  test('a directory moving into itself moves file by file', () => {
    const renames = [{ from: 'migrations/1.sql', to: 'migrations/sqlite/1.sql' }]
    expect(groupMoves(renames, new Set(['migrations/1.sql']))).toEqual([
      { from: 'migrations/1.sql', to: 'migrations/sqlite/1.sql', kind: 'file' },
    ])
  })

  // ferrous-dns #425: query_log_repository/ moved whole, but five of its
  // files changed past rename detection or were split, and show as deletes.
  test('a file the commit deleted moves along with its directory', () => {
    const renames = [{ from: 'src/q/mod.rs', to: 'src/s/q/mod.rs' }]
    const parent = new Set(['src/q/mod.rs', 'src/q/reader.rs', 'src/q/helpers.rs'])
    const rewritten = parseAddsAndDeletes('D\tsrc/q/reader.rs\nA\tsrc/s/q/reader.rs\nD\tsrc/q/helpers.rs')
    expect(groupMoves(renames, parent, rewritten)).toEqual([{ from: 'src/q', to: 'src/s/q', kind: 'dir' }])
    expect(groupMoves(renames, parent)).toEqual([{ from: 'src/q/mod.rs', to: 'src/s/q/mod.rs', kind: 'file' }])
  })
})

test('referenceTokens: each end without its extension, and a stem long enough to mean something', () => {
  expect(referenceTokens([{ from: 'src/a/format.ts', to: 'src/b/mod.rs', kind: 'file' }])).toEqual([
    'src/a/format',
    'format',
    'src/b/mod',
  ])
})

test('referenceLineStats: the lines each side changed, and how many agree', () => {
  const tokens = ['format']
  const parent = "import { f } from './a/format.js'\nimport { g } from './a/format.js'\nconst x = 1\n"
  const commit = "import { f } from './b/format.js'\nimport { g } from './b/format.js'\nconst x = 1\n"
  const replay = "import { f } from './b/format.js'\nimport { g } from './c/format.js'\nconst x = 1\n"
  expect(referenceLineStats(parent, replay, commit, tokens)).toEqual({
    changedByCommit: 2,
    changedByReplay: 2,
    agreed: 1,
    onlyCommit: ["import { g } from 'b/format.js'"],
    onlyReplay: ["import { g } from 'c/format.js'"],
  })
})

test('styleFree reads a relative specifier and the src/ alias alike', () => {
  expect(styleFree("import { x } from '../../services/bash/commands.js'")).toBe(styleFree("import { x } from 'src/services/bash/commands.js'"))
})

test('countErrors reads rustc and tsc', () => {
  expect(countErrors('error[E0432]: unresolved import\nwarning: x\nerror: aborting\nsrc/a.ts(1,2): error TS2307: x')).toBe(3)
})

// ---------------------------------------------------------------------------
// The replay itself: REFACTOR_REPLAY=1, see refactor-replay.ts.
// ---------------------------------------------------------------------------

const REPLAY = process.env.REFACTOR_REPLAY === '1'

function git(repo: string, args: string[]): string {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout
}

function check(dir: string, command: string): { errors: number; output: string } {
  const result = spawnSync('bash', ['-lc', command], { cwd: dir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  const output = `${result.stdout}\n${result.stderr}`
  return { errors: countErrors(output), output }
}

describe.if(REPLAY)('replay a commit with Refactor', () => {
  test(
    'moves, compiles and agrees with the commit',
    async () => {
      const repo = process.env.REFACTOR_REPLAY_REPO!
      const commit = process.env.REFACTOR_REPLAY_COMMIT!
      const only = process.env.REFACTOR_REPLAY_ONLY
      const command = process.env.REFACTOR_REPLAY_CHECK
      const out = process.env.REFACTOR_REPLAY_OUT ?? join(tmpdir(), `refactor-replay-${commit}`)
      mkdirSync(out, { recursive: true })

      const { getEmptyToolPermissionContext } = await import('src/tools/Tool.js')
      const { runWithCwdOverride } = await import('src/shared/fs/cwd.js')
      const { FileStateCache } = await import('src/shared/fs/fileStateCache.js')
      const { checkMoveFilesPermissions, runMoveFiles } = await import('src/tools/RefactorTool/move/moveFiles.js')
      const { checkMoveDeclarationsPermissions, runMoveDeclarations } = await import(
        'src/tools/RefactorTool/move/moveDeclarations.js'
      )
      const { DECLARATION_ADAPTERS } = await import('src/tools/RefactorTool/declarations/registry.js')
      const { DEFAULT_RESOLVERS } = await import('src/tools/RefactorTool/references/registry.js')
      const declarationsSpec = process.env.REFACTOR_REPLAY_DECLARATIONS
      const declarations: Array<{ symbols: string; from: string; to: string; reexport: boolean }> = declarationsSpec
        ? JSON.parse(readFileSync(declarationsSpec, 'utf8'))
        : []
      // REFACTOR_REPLAY_BATCH=1: the moves as one call each kind (`moves`, a split's entries), as a
      // model sends them from the batch forms. REFACTOR_REPLAY_REEXPORT=1: file moves keep their old paths.
      const batch = process.env.REFACTOR_REPLAY_BATCH === '1'
      const reexport = process.env.REFACTOR_REPLAY_REEXPORT === '1'

      const nameStatus = git(repo, ['diff', '--name-status', '-M', `${commit}^`, commit])
      const renames = declarationsSpec
        ? []
        : parseRenames(nameStatus).filter(r => only === undefined || r.from.startsWith(only))
      const parentFiles = new Set(git(repo, ['ls-tree', '-r', '--name-only', `${commit}^`]).split('\n').filter(Boolean))
      const moves = groupMoves(renames, parentFiles, parseAddsAndDeletes(nameStatus))

      // A fresh worktree each run: a kept one holds the last replay's moves.
      const worktree = join(out, 'worktree')
      if (existsSync(worktree)) git(repo, ['worktree', 'remove', '--force', worktree])
      git(repo, ['worktree', 'add', '--detach', worktree, `${commit}^`])
      const before = command ? check(worktree, command) : null

      const toolPermissionContext = { ...getEmptyToolPermissionContext(), mode: 'bypassPermissions' as const }
      const context = {
        abortController: new AbortController(),
        readFileState: new FileStateCache(10_000, 500_000_000),
        updateFileHistoryState: () => {},
        agentId: undefined,
        options: { tools: [] },
        getAppState: () => ({ toolPermissionContext }),
      } as never
      const calls: Array<{ move: Move; ok: boolean; text: string }> = []
      const declarationCalls = batch && declarations.length > 1 ? [declarations] : declarations.map(declaration => [declaration])
      for (const group of declarationCalls) {
        const first = group[0]!
        const move: Move =
          group.length === 1
            ? { from: `${first.from} [${first.symbols}]`, to: first.to, kind: 'file' }
            : { from: `${group.length} declaration moves from ${first.from}`, to: '', kind: 'file' }
        try {
          const text = await runWithCwdOverride(worktree, async () => {
            const entries = group.map(declaration => ({
              symbols: declaration.symbols.split(/[\s,]+/).filter(Boolean),
              from: declaration.from,
              to: declaration.to,
            }))
            const request = group.length === 1 ? { ...entries[0]!, reexport: first.reexport } : { entries, reexport: first.reexport }
            const decision = await checkMoveDeclarationsPermissions(request, context, DECLARATION_ADAPTERS)
            if (decision.behavior !== 'allow') throw new Error(`not allowed: ${decision.behavior}`)
            const { output } = await runMoveDeclarations(request, context, randomUUID() as never, DECLARATION_ADAPTERS)
            return output.text
          })
          calls.push({ move, ok: true, text })
        } catch (e) {
          calls.push({ move, ok: false, text: String(e) })
        }
      }
      const moveCalls = batch && moves.length > 1 ? [moves] : moves.map(move => [move])
      for (const group of moveCalls) {
        const move: Move = group.length === 1 ? group[0]! : { from: `${group.length} moves`, to: '', kind: 'dir' }
        try {
          const text = await runWithCwdOverride(worktree, async () => {
            const request =
              group.length === 1
                ? { from: move.from, to: move.to, ...(reexport && { reexport: true }) }
                : { moves: group.map(entry => ({ from: entry.from, to: entry.to })), ...(reexport && { reexport: true }) }
            const decision = await checkMoveFilesPermissions(request, context, DEFAULT_RESOLVERS)
            if (decision.behavior !== 'allow') throw new Error(`not allowed: ${decision.behavior}`)
            const { output } = await runMoveFiles(request, context, randomUUID() as never, DEFAULT_RESOLVERS)
            return output.text
          })
          calls.push({ move, ok: true, text })
        } catch (e) {
          calls.push({ move, ok: false, text: String(e) })
        }
      }
      const after = command ? check(worktree, command) : null

      // Reference lines, in every file the commit and the replay both hold.
      const tokens = referenceTokens(moves)
      const destinationOf = new Map(renames.map(r => [r.to, r.from]))
      const totals = { changedByCommit: 0, changedByReplay: 0, agreed: 0 }
      const differences: Array<{ file: string; onlyCommit: string[]; onlyReplay: string[] }> = []
      for (const file of git(repo, ['ls-tree', '-r', '--name-only', commit]).split('\n').filter(Boolean)) {
        const parentPath = destinationOf.get(file) ?? file
        if (!parentFiles.has(parentPath) || !existsSync(join(worktree, file))) continue
        const stats = referenceLineStats(
          git(repo, ['show', `${commit}^:${parentPath}`]),
          readFileSync(join(worktree, file), 'utf8'),
          git(repo, ['show', `${commit}:${file}`]),
          tokens,
        )
        totals.changedByCommit += stats.changedByCommit
        totals.changedByReplay += stats.changedByReplay
        totals.agreed += stats.agreed
        if (stats.onlyCommit.length > 0 || stats.onlyReplay.length > 0) {
          differences.push({ file, onlyCommit: stats.onlyCommit, onlyReplay: stats.onlyReplay })
        }
      }

      const report = {
        repo,
        commit,
        only,
        batch,
        reexport,
        moves: moves.length,
        renames: renames.length,
        calls: calls.length,
        failedCalls: calls.filter(c => !c.ok),
        check: command ? { command, errorsBefore: before!.errors, errorsAfter: after!.errors } : null,
        // Files that stayed where they were and were rewritten: with reexport, the importers left alone.
        modifiedInPlace: git(worktree, ['status', '--porcelain', '--untracked-files=no'])
          .split('\n')
          .filter(line => line.startsWith(' M') || line.startsWith('M '))
          .map(line => line.slice(3)),
        references: {
          ...totals,
          recall: totals.changedByCommit === 0 ? 1 : totals.agreed / totals.changedByCommit,
          precision: totals.changedByReplay === 0 ? 1 : totals.agreed / totals.changedByReplay,
        },
        differences,
      }
      writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2))
      if (after) writeFileSync(join(out, 'check-after.txt'), after.output)
      writeFileSync(join(out, 'calls.txt'), calls.map(c => `${c.ok ? 'ok ' : 'ERR'} ${c.move.from} -> ${c.move.to}\n${c.text}\n`).join('\n'))
      console.log(JSON.stringify({ ...report, differences: report.differences.length, failedCalls: report.failedCalls.length }, null, 2))
      expect(report.failedCalls).toEqual([])
    },
    { timeout: 3_600_000 },
  )
})
