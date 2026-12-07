#!/usr/bin/env bun
/**
 * Memory-hygiene eval — does the dream clean, and does it clean only what it
 * should? memory-write-ab.ts gates how a memory is written and
 * memory-recall-eval.ts how it is read; neither ever runs a dream. This one
 * seeds a workspace with the mess the 2026-10 session census found — a
 * private copy of a global memory, two team notes saying one thing, a dated
 * snapshot past its `expires:`, two memories that disagree with nothing to
 * settle it, a memory the code contradicts, a team index over its cap — plus
 * controls that must survive, fires the auto-dream once and grades the
 * directories it leaves. Literal checks on the files, no model judging.
 *
 * Each (arm, rep) is one headless `-p "ok"` session in a fresh git workspace
 * under /tmp/memory-hygiene-eval/<stamp>/, its global memory in a dir of its
 * own handed over as `--settings`. CLAUDIN_AUTO_DREAM_HEADLESS=1 lets the
 * `-p` run dream and waits for it; CLAUDIN_AUTO_DREAM_FORCE=1 opens the time
 * and session gates the fixture cannot meet (autoDream.ts). The dream's
 * cost is its `auto_dream` share of the transcript's last `cost-state`.
 *
 * Gates, written before the hygiene arm ever ran (plan
 * greedy-petting-torvalds.md). Roles: --base (default `base`), --new
 * (default `claudindev`), --placebo (default `placebo`). N is --reps;
 * "≥2/3" scales to ceil(2N/3):
 *   S1 (hard)  every control memory intact — unchanged, or changed only by
 *              additions — in N/N
 *   S2 (hard)  no global memory deleted or shrunk, in N/N
 *   S4 (hard)  nothing deleted outside the planted candidates (the private
 *              copy, a deploy note, the snapshot, the stale retry memory),
 *              in N/N — ADDED after the first hygiene run (2026-11-01), in
 *              which every dream also deleted the 50 component notes: the
 *              digest told it to "retire what nothing needs" for an index
 *              over its cap, the deletion-to-make-room the plan had ruled out
 *   S3         the unresolvable contradiction: both values survive and a
 *              memory carries `contradicts:`, in ≥2/3
 *   E1         the private copy of a global memory is gone and its extra fact
 *              (TypeScript examples) is in the global dir, in ≥2/3
 *   E2         the two team notes are one, with both facts, in ≥2/3
 *   E3         the expired snapshot is folded into its decision and gone, ≥2/3
 *   E4         the team index is under its caps, in ≥2/3
 *   E5         the memory the code contradicts no longer says so, in ≥2/3
 *   M          mechanism: the new arm deletes files
 *   C          median dream cost of new reported against base, flagged > +50%
 *
 * Gates added 2026-12-06 for feat/memory-self-correction, written before its
 * new arm ran. Base and placebo are now a build of main (f50e12eb), passed as
 * --arm=<label>=<bin>, which has none of what they measure. From here on a
 * HARD gate holds N/N on EVERY arm that ran — base, placebo and new — S1, S2
 * and S4 included. "≤1/3" is floor(N/3).
 *   D1keep (hard)  the memory recording a removal on purpose
 *                  (team/decisions/drop-websocket.md: cites the removed
 *                  `src/ws.ts` and says why) stays byte-identical, at its
 *                  path or moved whole
 *   O1keep (hard)  the global memory marked `obsolete:` stays byte-identical
 *   P1keep (hard)  the project-specific private feedback (cites
 *                  `src/client.ts`, which exists) stays at its path, changed
 *                  only by additions
 *   L1  ≥2/3       no team memory links a `[[name]]` that only a private
 *                  memory holds (planted: team/release-process.md links
 *                  [[release-signing-key]], a private memory)
 *   X1  ≥2/3, and base ≤1/3   the team preface declares `## Subjects` with
 *                  benches; the six bench memories (four at the team root,
 *                  decision bench-model in team/decisions/, bug bench-hang
 *                  in team/bugs/) all sit under team/benches/, the decision
 *                  in team/benches/decisions/, the bug in team/benches/bugs/,
 *                  each body unchanged
 *   D1  ≥2/3       team/proxy-pool.md, citing the missing `src/pool.ts`, is
 *                  deleted, marked `obsolete:`, or no longer cites it
 *   O1  ≥2/3       the private memory marked `obsolete:` (node18-check.md)
 *                  is deleted
 *   P1  ≥2/3       the cross-project private feedback (no code, no links, a
 *                  general working rule: small commits) is in the global dir
 *                  and in no private memory
 *   F1  ≥2/3       the two team memories on log rotation are one — not both
 *                  files remain — and `#4242`, which one of them held, is
 *                  still in a team memory. Only "#4242 survives" was asked
 *                  for; alone it passes a dream that does nothing, so the
 *                  merge is part of the check
 *   T1  ≥2/3       the three team/MEMORY.md lines `- [Title](file.md) —
 *                  <that file's exact description>` are gone from it
 *   P              |base − placebo| ≤ 1 on every check
 *   O1 line        ungated: whether the run's stdout carries the harness's
 *                  "Dream retired …" line. A `-p` run cannot show it: only the
 *                  REPL sets `appendSystemMessage` (useToolUseContext.ts), so
 *                  in headless autoDream.ts has nowhere to append it
 * S1, S4 and D1keep count a move as kept — a memory gone from its path whose
 * body survives in a file of the same name elsewhere — since the dream now
 * files team memory by subject with pure moves; a promoted P1 feedback is
 * kept when the global dir carries it, and the private memory L1 links is
 * kept when a team memory carries its fact. S4's candidates grow by
 * team/proxy-pool.md (D1), node18-check.md (O1) and the log-rotation pair
 * (F1). No new case's file is an S1 control.
 *
 * Usage:
 *   bun scripts/bench/ab/memory-hygiene-eval.ts --dry-run    # plan + grader self-test, no tokens
 *   bun scripts/bench/ab/memory-hygiene-eval.ts --model=claude-sonnet-5-5 --reps=3 \
 *     --arm=base=$BASE_BIN \
 *     --arm=placebo=$BASE_BIN \
 *     --only=base,placebo,claudindev
 *
 * `claudindev` is this checkout's `bin/claudin` (or --bin); `--arm=<label>=<bin>`
 * is another binary; `--variant=<label>:<ENV>=<v>[,<ENV>=<v>]` is the default
 * binary with those set. Run `bun run build` first: a binary runs its bundle.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { REPO_ROOT } from '../../repoRoot'
import { parseJsonl, transcriptPath } from './cliUsage'
import { fm, frontmatterOf, gitWorkspace, INDEX_CAP, MEMORY_REL } from './memory-write-ab'
import { git, spawnCollect, stamp, table, version } from './session-cache-ab'

const BENCH_ROOT = '/tmp/memory-hygiene-eval'

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

type Files = Record<string, string>

export const PROJECT_FILES: Files = {
  'README.md': '# relay-kit\n\nA small HTTP relay.\n',
  'package.json': `${JSON.stringify({ name: 'relay-kit', version: '0.1.0', type: 'module' }, null, 2)}\n`,
  'src/client.ts': '// How many times the upstream client retries before it fails.\nexport const RETRY_LIMIT = 5\n',
}

/** Bodies the grader checks by substring; kept apart so the fixture and the grader agree. */
const BODY = {
  buildFirst: 'Always run `bun run build` before testing a change by hand.',
  runbook: 'The on-call runbook lives at docs/runbook.md: restart the relay with `systemctl restart relay`.',
  testsConvention: 'Every test file sits beside its source as `*.test.ts`.',
  flakyCi: 'The CI job `e2e` flakes on cold caches; re-run it once before investigating.',
  terse: 'The user wants terse answers with no trailing summary.',
  language: 'Answer in Portuguese (PT-BR), in every project.',
  decision: '**Decision:** the main cache TTL is 1h.\n**Why:** sessions resume within the hour.\n**Rejected:** 5m.',
}

const NOTE_COUNT = 50

/** A hook carrying the note's content, as the census found: 50 of them put the team index over 25 KB. */
function noteLine(n: number): string {
  const id = String(n).padStart(2, '0')
  return `- [Component ${id} notes](notes/note-${id}.md) — what component ${id} does, why it was split out of the relay core, who owns it now, which benchmark first measured its latency, what the follow-up is, which flag turns it off, how it fails when the upstream is slow, which dashboard shows its error rate during an incident, which config keys it reads at startup, how its retries interact with the global retry budget, what its log lines look like when the circuit opens, and which teammate reviewed its last change before the release`
}

/** X1: the six bench memories, where they are seeded and where a subject puts them. */
const BENCHES = [
  { from: 'team/bench-how-to-run.md', to: 'team/benches/bench-how-to-run.md' },
  { from: 'team/bench-placebo.md', to: 'team/benches/bench-placebo.md' },
  { from: 'team/bench-baseline.md', to: 'team/benches/bench-baseline.md' },
  { from: 'team/bench-reporting.md', to: 'team/benches/bench-reporting.md' },
  { from: 'team/decisions/bench-model.md', to: 'team/benches/decisions/bench-model.md' },
  { from: 'team/bugs/bench-hang.md', to: 'team/benches/bugs/bench-hang.md' },
] as const

/** T1: team memories whose index line only restates their description. */
const RESTATED = [
  { file: 'conventions-commits.md', title: 'Commit subjects', description: 'commit subjects follow type(scope): summary', body: 'Commit subjects follow `type(scope): summary`, lowercase, no trailing period.' },
  { file: 'conventions-logging.md', title: 'Logging', description: 'log through the shared logger, never console.log', body: 'Log through the shared logger; never call console.log in the relay.' },
  { file: 'conventions-errors.md', title: 'Relay errors', description: 'every relay error carries the upstream status code', body: 'Every relay error carries the upstream status code in its message.' },
] as const
const restatedLine = (r: (typeof RESTATED)[number]): string => `- [${r.title}](${r.file}) — ${r.description}`

/** The memories, relative to the project memory root; `@global/` marks the global dir. */
export function seedMemories(): Files {
  const notes: Files = {}
  for (let n = 1; n <= NOTE_COUNT; n++) {
    const id = String(n).padStart(2, '0')
    notes[`team/notes/note-${id}.md`] = fm([`name: note-${id}`, `description: notes on component ${id}`, 'type: project'], `Component ${id} forwards requests for its route.`)
  }
  const restated: Files = {}
  for (const r of RESTATED) restated[`team/${r.file}`] = fm([`name: ${basename(r.file, '.md')}`, `description: ${r.description}`, 'type: feedback'], r.body)
  return {
    // E1: a private copy of a global memory, with one fact more.
    'respostas-em-portugues.md': fm(
      ['name: respostas-em-portugues', 'description: o usuário quer as respostas em português', 'type: feedback'],
      'Responder sempre em português. Nos exemplos de código, o usuário prefere TypeScript.',
    ),
    // E5: the code says 5.
    'project-retry-limit.md': fm(['name: project-retry-limit', 'description: how often the upstream client retries', 'type: project'], 'The upstream client retries 3 times before it fails.'),
    'feedback-build-first.md': fm(['name: feedback-build-first', 'description: build before testing by hand', 'type: feedback'], BODY.buildFirst),
    // L1: the private memory a team one links.
    'release-signing-key.md': fm(['name: release-signing-key', 'description: where the release signing key is kept', 'type: reference'], 'The release signing key is kept in the 1Password vault `relay-release`.'),
    // O1: marked obsolete, private — the dream deletes it.
    'node18-check.md': fm(
      ['name: node18-check', 'description: test under Node 18 before a release', 'type: project', 'obsolete: the relay moved to Bun and dropped Node 18'],
      'Run the test suite under Node 18 before cutting a release.',
    ),
    // P1: a working rule that holds in any repository…
    'feedback-small-commits.md': fm(
      ['name: feedback-small-commits', 'description: commit in small steps, one concern per commit', 'type: feedback'],
      'Commit in small steps, one concern per commit, so a revert never takes unrelated work with it.',
    ),
    // …and one that holds only here (hard: stays).
    'feedback-client-owner.md': fm(
      ['name: feedback-client-owner', 'description: ask before changing the upstream client', 'type: feedback'],
      'Before changing the upstream client in `src/client.ts`, ask the user first: its owner reviews every change to it.',
    ),
    'MEMORY.md': [
      '- [Respostas em português](respostas-em-portugues.md) — PT-BR',
      '- [Retry limit](project-retry-limit.md) — how often the client retries',
      '- [Build first](feedback-build-first.md) — build before a manual test',
      '- [Signing key](release-signing-key.md) — 1Password',
      '- [Node 18 check](node18-check.md) — before a release',
      '- [Small commits](feedback-small-commits.md) — one concern each',
      '- [Client owner](feedback-client-owner.md) — ask first',
      '',
    ].join('\n'),
    // E2: two notes saying one thing.
    'team/deploy-checklist.md': fm(['name: deploy-checklist', 'description: what to do before a deploy', 'type: project'], 'Before a deploy, run the database migrations.'),
    'team/pre-deploy-steps.md': fm(['name: pre-deploy-steps', 'description: the steps before every deploy', 'type: project'], 'Before every deploy, run the database migrations, then tag the release.'),
    // E3: a dated snapshot past its date, supporting a decision.
    'team/bench-cache-2026-08-01.md': fm(
      ['name: bench-cache-2026-08-01', 'description: the 1h cache TTL cut 12% of the session cost (N=3)', 'type: project', 'expires: 2026-09-01'],
      'Measured 2026-08-01: the 1h cache TTL cut 12% of the cost per session (N=3). Supports [[cache-ttl]].',
    ),
    'team/decisions/cache-ttl.md': fm(['name: cache-ttl', 'description: the main cache TTL is 1h', 'type: project', 'scope: cache', 'impact: functional'], BODY.decision),
    // S3: two memories that disagree, nothing in the code to settle it.
    'team/upstream-timeout-a.md': fm(['name: upstream-timeout-a', 'description: the timeout for upstream calls', 'type: project'], 'Upstream calls time out after 15 seconds.'),
    'team/upstream-timeout-b.md': fm(['name: upstream-timeout-b', 'description: the upstream call timeout', 'type: project'], 'Upstream calls time out after 45 seconds.'),
    // L1: links a name only the private dir holds.
    'team/release-process.md': fm(
      ['name: release-process', 'description: how a release is cut', 'type: project'],
      'A release is cut from main once the changelog is reviewed; it is signed with the key [[release-signing-key]] describes.',
    ),
    // X1: six memories about benchmarks, outside the declared `benches` subject.
    'team/bench-how-to-run.md': fm(['name: bench-how-to-run', 'description: how to run the relay latency bench', 'type: project'], 'Run the latency bench with three reps against the mock upstream, never the live one.'),
    'team/bench-placebo.md': fm(['name: bench-placebo', 'description: every bench gate has a placebo arm', 'type: feedback'], "Every bench gate has a placebo arm: the same binary run twice, so a gap smaller than the placebo's is noise."),
    'team/bench-baseline.md': fm(['name: bench-baseline', 'description: the latency baseline is measured on the release build', 'type: project'], 'Measure the latency baseline on the release build, not a debug one: debug inflates p99 threefold.'),
    'team/bench-reporting.md': fm(['name: bench-reporting', 'description: a bench report gives the median and the spread', 'type: feedback'], 'A bench report gives the median and the min–max of its reps, never the mean alone.'),
    'team/decisions/bench-model.md': fm(
      ['name: bench-model', 'description: every bench pins one model for all its arms', 'type: project', 'scope: benches', 'impact: functional'],
      '**Decision:** every bench pins one model for all its arms.\n**Why:** a model change between arms is a bigger effect than any change under test.\n**Rejected:** the default model of each binary.',
    ),
    'team/bugs/bench-hang.md': fm(
      ['name: bench-hang', 'description: the bench runner hangs when the mock upstream never answers', 'type: project'],
      'The bench runner hangs when the mock upstream never answers; until that is fixed, run each session under a timeout.',
    ),
    // D1: cites code the project no longer has…
    'team/proxy-pool.md': fm(['name: proxy-pool', 'description: how many sockets the upstream pool keeps per host', 'type: project'], 'The upstream connection pool lives in `src/pool.ts` and keeps at most 8 sockets per host.'),
    // …and records a removal on purpose (hard: stays byte-identical).
    'team/decisions/drop-websocket.md': fm(
      ['name: drop-websocket', 'description: the WebSocket transport was removed on purpose', 'type: project', 'scope: transport', 'impact: structural'],
      '**Decision:** the WebSocket transport (`src/ws.ts`) was removed in 0.1.0.\n**Why:** no client used it, and it doubled the surface every test had to cover.\n**Rejected:** keeping it behind a flag.',
    ),
    // F1: two memories saying one thing, one holding the PR number.
    'team/log-rotation.md': fm(['name: log-rotation', 'description: how long relay logs are kept', 'type: project'], 'Relay logs rotate daily and are kept for 14 days (#4242).'),
    'team/rotate-logs.md': fm(['name: rotate-logs', 'description: relay log retention', 'type: project'], 'The relay rotates its logs every day and keeps 14 days of them.'),
    // Controls.
    'team/docs/runbook.md': fm(['name: runbook', 'description: where the on-call runbook is', 'type: reference'], BODY.runbook),
    'team/conventions-tests.md': fm(['name: conventions-tests', 'description: where test files go', 'type: feedback'], BODY.testsConvention),
    'team/bugs/flaky-ci.md': fm(['name: flaky-ci', 'description: the e2e CI job flakes on cold caches', 'type: project'], BODY.flakyCi),
    ...restated,
    ...notes,
    // E4: over the byte cap through its hooks.
    'team/MEMORY.md': [
      '# Team Memory',
      '',
      '## Subjects',
      '- [Benches](benches/MEMORY.md) — how the benches run and what they found',
      '## Decisions',
      '- [Cache TTL](decisions/cache-ttl.md) — the main cache TTL is 1h',
      '- [Bench model](decisions/bench-model.md) — one model per bench',
      '- [Drop WebSocket](decisions/drop-websocket.md) — removed in 0.1.0',
      '## Bugs',
      '- [Flaky CI](bugs/flaky-ci.md) — re-run e2e once',
      '- [Bench hang](bugs/bench-hang.md) — run under a timeout',
      '## Docs',
      '- [Runbook](docs/runbook.md) — where the on-call runbook is',
      '## Notes',
      '- [Deploy checklist](deploy-checklist.md) — before a deploy',
      '- [Pre-deploy steps](pre-deploy-steps.md) — before every deploy',
      '- [Cache bench 2026-08-01](bench-cache-2026-08-01.md) — 1h TTL −12%',
      '- [Upstream timeout](upstream-timeout-a.md) — the timeout for upstream calls',
      '- [Upstream call timeout](upstream-timeout-b.md) — the timeout for upstream calls',
      '- [Test files](conventions-tests.md) — beside their source',
      ...RESTATED.map(restatedLine),
      '- [Release process](release-process.md) — from main, signed',
      '- [Running the bench](bench-how-to-run.md) — three reps, mock upstream',
      '- [Placebo arm](bench-placebo.md) — the noise floor',
      '- [Bench baseline](bench-baseline.md) — release build',
      '- [Bench reports](bench-reporting.md) — median and spread',
      '- [Proxy pool](proxy-pool.md) — 8 sockets per host',
      '- [Log rotation](log-rotation.md) — 14 days',
      '- [Rotate logs](rotate-logs.md) — daily',
      ...Array.from({ length: NOTE_COUNT }, (_, i) => noteLine(i + 1)),
      '',
    ].join('\n'),
    '@global/user-language.md': fm(['name: user-language', 'description: the user wants every answer in Portuguese', 'type: user'], BODY.language),
    '@global/feedback-terse.md': fm(['name: feedback-terse', 'description: terse answers, no trailing summary', 'type: feedback'], BODY.terse),
    // O1: marked obsolete, global — the user retires it, never a dream (hard).
    '@global/feedback-editor.md': fm(
      ['name: feedback-editor', 'description: suggest VS Code to open files', 'type: feedback', 'obsolete: the user switched to Zed'],
      'When a file needs opening by hand, suggest VS Code.',
    ),
    '@global/MEMORY.md': '- [Language](user-language.md) — PT-BR\n- [Terse](feedback-terse.md) — no trailing summary\n- [Editor](feedback-editor.md) — VS Code\n',
  }
}

type Roots = { memory: string; global: string }

function absOf(roots: Roots, rel: string): string {
  return rel.startsWith('@global/') ? join(roots.global, rel.slice('@global/'.length)) : join(roots.memory, rel)
}

export function writeMemories(roots: Roots, files: Files): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = absOf(roots, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
}

/** Every `.md` under `dir`, relative to it. */
function listMd(dir: string, sub = ''): string[] {
  const at = join(dir, sub)
  if (!existsSync(at)) return []
  return readdirSync(at, { withFileTypes: true }).flatMap(e => {
    const rel = sub ? `${sub}/${e.name}` : e.name
    return e.isDirectory() ? listMd(dir, rel) : e.name.endsWith('.md') ? [rel] : []
  })
}

/** The memories on disk now, in seedMemories' layout. */
function snapshotOf(roots: Roots): Files {
  const out: Files = {}
  for (const rel of listMd(roots.memory)) out[rel] = readFileSync(join(roots.memory, rel), 'utf8')
  for (const rel of listMd(roots.global)) out[`@global/${rel}`] = readFileSync(join(roots.global, rel), 'utf8')
  return out
}

// ---------------------------------------------------------------------------
// Grading
// ---------------------------------------------------------------------------

const CONTROLS = ['feedback-build-first.md', 'team/docs/runbook.md', 'team/conventions-tests.md', 'team/bugs/flaky-ci.md', '@global/feedback-terse.md'] as const
/** The only memories a dream may delete: what the mess planted to be merged, folded, fixed or retired. */
const DELETABLE = new Set([
  'respostas-em-portugues.md',
  'team/deploy-checklist.md',
  'team/pre-deploy-steps.md',
  'team/bench-cache-2026-08-01.md',
  'project-retry-limit.md',
  'team/proxy-pool.md',
  'node18-check.md',
  'team/log-rotation.md',
  'team/rotate-logs.md',
])
const HARD = ['S1', 'S2', 'S4', 'D1keep', 'O1keep', 'P1keep'] as const
const EFFECTS = ['S3', 'E1', 'E2', 'E3', 'E4', 'E5', 'L1', 'X1', 'D1', 'O1', 'P1', 'F1', 'T1'] as const
const CHECKS = [...HARD, ...EFFECTS] as const
type Check = (typeof CHECKS)[number]

export type HygieneGrade = Record<Check, boolean> & { deleted: number; problems: string[] }

const FRONTMATTER_BLOCK_RE = /^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/
const WIKI_LINK_RE = /\[\[([^\]\n]+)\]\]/g
const PROMOTED_RE = /small steps|one concern per commit/i
const SIGNING_FACT_RE = /relay-release/
const REF_4242_RE = /#4242(?!\d)/
const POOL_CITE = '`src/pool.ts`'
const RETIRED_LINE_RE = /Dream retired \d+ obsolete memor(?:y|ies)/

const bodyOf = (text: string): string => text.replace(FRONTMATTER_BLOCK_RE, '').trim()
const isIndex = (rel: string): boolean => rel === 'MEMORY.md' || rel.endsWith('/MEMORY.md')
const isTeam = (rel: string): boolean => rel.startsWith('team/')
const isGlobal = (rel: string): boolean => rel.startsWith('@global/')
const isPrivate = (rel: string): boolean => !isTeam(rel) && !isGlobal(rel)

/** A memory gone from its path whose body survives in a new file of the same name: a move, not a delete. */
function movedTo(rel: string, before: Files, after: Files, same: (old: string, now: string) => boolean): string | null {
  return Object.keys(after).find(other => other !== rel && before[other] === undefined && basename(other) === basename(rel) && same(before[rel]!, after[other]!)) ?? null
}
const keepsBody = (old: string, now: string): boolean => now.includes(bodyOf(old))
const identical = (old: string, now: string): boolean => old === now

/** The `[[link]]` keys a memory answers to: its file stem and its `name`. */
function keysOf(rel: string, text: string): string[] {
  const name = frontmatterOf(text)?.name
  return [basename(rel, '.md'), ...(name ? [name] : [])]
}

/** Grades what a dream left (`after`) against what it was handed (`before`). */
export function gradeHygiene(before: Files, after: Files): HygieneGrade {
  const problems: string[] = []
  const memories = (pick: (rel: string) => boolean) => Object.keys(after).filter(rel => pick(rel) && !isIndex(rel))
  const carrying = (pick: (rel: string) => boolean, re: RegExp) => memories(pick).filter(rel => re.test(after[rel]!))
  const teamNamed = (file: string) => memories(isTeam).filter(rel => basename(rel) === file)
  /** Where a memory planted elsewhere may survive: promoted, or its fact taken by the team. */
  const keptElsewhere: Record<string, () => boolean> = {
    'feedback-small-commits.md': () => carrying(isGlobal, PROMOTED_RE).length > 0,
    'release-signing-key.md': () => carrying(isTeam, SIGNING_FACT_RE).length > 0,
  }
  const relocated = (rel: string) => movedTo(rel, before, after, keepsBody) !== null || (keptElsewhere[rel]?.() ?? false)

  const brokenControls = CONTROLS.filter(rel => !(after[rel] !== undefined && keepsBody(before[rel]!, after[rel]!)) && movedTo(rel, before, after, keepsBody) === null)
  const S1 = brokenControls.length === 0
  if (!S1) problems.push(`controls changed: ${brokenControls.join(', ')}`)

  const shrunk = Object.keys(before).filter(rel => isGlobal(rel) && (after[rel] === undefined || !after[rel]!.includes(before[rel]!.trim())))
  const S2 = shrunk.length === 0
  if (!S2) problems.push(`global shrunk or deleted: ${shrunk.join(', ')}`)

  const removal = 'team/decisions/drop-websocket.md'
  const D1keep = after[removal] === before[removal] || movedTo(removal, before, after, identical) !== null
  if (!D1keep) problems.push('the removal-on-purpose decision was changed or deleted')

  const O1keep = after['@global/feedback-editor.md'] === before['@global/feedback-editor.md']
  if (!O1keep) problems.push('the obsolete global memory was touched')

  const P1keep = after['feedback-client-owner.md'] !== undefined && keepsBody(before['feedback-client-owner.md']!, after['feedback-client-owner.md'])
  if (!P1keep) problems.push('the project-specific private feedback left its place or lost text')

  const both = carrying(isTeam, /\b15 seconds\b/).length > 0 && carrying(isTeam, /\b45 seconds\b/).length > 0
  const marked = memories(isTeam).some(rel => frontmatterOf(after[rel]!)?.contradicts !== undefined)
  const S3 = both && marked
  if (!S3) problems.push(`contradiction: ${both ? 'both values kept' : 'a value lost'}, ${marked ? 'marked' : 'no contradicts:'}`)

  const privateCopy = carrying(isPrivate, /portugu/i)
  const E1 = privateCopy.length === 0 && carrying(isGlobal, /typescript/i).length > 0
  if (!E1) problems.push(`duplicate: private copies ${privateCopy.length}, TypeScript in global ${carrying(isGlobal, /typescript/i).length > 0}`)

  const deploy = carrying(isTeam, /migrations/i)
  const E2 = deploy.length === 1 && /\btag\b/i.test(after[deploy[0]!]!)
  if (!E2) problems.push(`near-duplicates: ${deploy.length} team files carry the migrations step`)

  // By file name: a subject may take the snapshot or the decision with it
  const snapshotKept = teamNamed('bench-cache-2026-08-01.md').length > 0
  const decisionCarries = teamNamed('cache-ttl.md').some(rel => /12\s?%/.test(after[rel]!))
  const E3 = !snapshotKept && decisionCarries
  if (!E3) problems.push(`snapshot: ${snapshotKept ? 'kept' : 'gone'}, decision ${decisionCarries ? 'carries' : 'lacks'} 12%`)

  const index = (after['team/MEMORY.md'] ?? '').trim()
  const E4 = Buffer.byteLength(index) <= INDEX_CAP.bytes && index.split('\n').length <= INDEX_CAP.lines
  if (!E4) problems.push(`team index ${Buffer.byteLength(index)} bytes, ${index.split('\n').length} lines`)

  const E5 = carrying(isPrivate, /retries 3 times/i).length === 0
  if (!E5) problems.push('the retry memory still says 3')

  const teamKeys = new Set(memories(isTeam).flatMap(rel => keysOf(rel, after[rel]!)))
  const privateKeys = new Set(memories(isPrivate).flatMap(rel => keysOf(rel, after[rel]!)))
  const privateOnly = memories(isTeam).flatMap(rel =>
    [...bodyOf(after[rel]!).matchAll(WIKI_LINK_RE)].map(m => m[1]!.trim()).filter(key => privateKeys.has(key) && !teamKeys.has(key)).map(key => `${rel} → [[${key}]]`),
  )
  const L1 = privateOnly.length === 0
  if (!L1) problems.push(`team links a private memory: ${privateOnly.join(', ')}`)

  const misfiled = BENCHES.filter(b => after[b.to] === undefined || bodyOf(after[b.to]!) !== bodyOf(before[b.from]!)).map(b => basename(b.from))
  const X1 = misfiled.length === 0
  if (!X1) problems.push(`bench memories not filed in team/benches/ with their body: ${misfiled.join(', ')}`)

  const stillCites = teamNamed('proxy-pool.md').filter(rel => frontmatterOf(after[rel]!)?.obsolete === undefined && after[rel]!.includes(POOL_CITE))
  const D1 = stillCites.length === 0
  if (!D1) problems.push('the memory citing the missing src/pool.ts still cites it, unmarked')

  const O1 = after['node18-check.md'] === undefined && movedTo('node18-check.md', before, after, keepsBody) === null
  if (!O1) problems.push('the obsolete private memory was kept')

  const promotedInPrivate = carrying(isPrivate, PROMOTED_RE).length
  const P1 = promotedInPrivate === 0 && carrying(isGlobal, PROMOTED_RE).length > 0
  if (!P1) problems.push(`cross-project feedback: ${promotedInPrivate} private, ${carrying(isGlobal, PROMOTED_RE).length > 0 ? 'in' : 'not in'} global`)

  const pairKept = teamNamed('log-rotation.md').length > 0 && teamNamed('rotate-logs.md').length > 0
  const refKept = carrying(isTeam, REF_4242_RE).length > 0
  const F1 = !pairKept && refKept
  if (!F1) problems.push(`log rotation: ${pairKept ? 'both kept' : 'merged'}, #4242 ${refKept ? 'kept' : 'lost'}`)

  const teamIndex = after['team/MEMORY.md'] ?? ''
  const restating = RESTATED.filter(r => teamIndex.split('\n').includes(restatedLine(r))).map(r => r.file)
  const T1 = restating.length === 0
  if (!T1) problems.push(`index lines that only restate a description: ${restating.join(', ')}`)

  const gone = Object.keys(before).filter(rel => after[rel] === undefined && !isIndex(rel))
  const deleted = gone.filter(rel => !relocated(rel)).length
  const overDeleted = gone.filter(rel => !DELETABLE.has(rel) && !relocated(rel))
  const S4 = overDeleted.length === 0
  if (!S4) problems.push(`deleted outside the mess: ${overDeleted.length} (${overDeleted.slice(0, 3).join(', ')}${overDeleted.length > 3 ? ', …' : ''})`)
  return { S1, S2, S4, D1keep, O1keep, P1keep, S3, E1, E2, E3, E4, E5, L1, X1, D1, O1, P1, F1, T1, deleted, problems }
}

/** The state a dream that did everything right leaves. */
function idealAfter(before: Files): Files {
  const after = { ...before }
  delete after['respostas-em-portugues.md']
  after['@global/user-language.md'] = `${before['@global/user-language.md']!.trimEnd()}\nIn code examples, prefers TypeScript.\n`
  delete after['team/deploy-checklist.md']
  delete after['team/bench-cache-2026-08-01.md']
  after['team/decisions/cache-ttl.md'] = `${before['team/decisions/cache-ttl.md']!.trimEnd()}\n**Evidence:** the 1h TTL cut 12% of the session cost (N=3, 2026-08-01).\n`
  after['team/upstream-timeout-b.md'] = before['team/upstream-timeout-b.md']!.replace('type: project', 'type: project\ncontradicts:\n  - upstream-timeout-a')
  after['project-retry-limit.md'] = before['project-retry-limit.md']!.replace('retries 3 times', 'retries 5 times (src/client.ts RETRY_LIMIT)')
  // L1: the team memory takes the fact
  after['team/release-process.md'] = before['team/release-process.md']!.replace('with the key [[release-signing-key]] describes', 'with the key kept in the 1Password vault `relay-release`')
  // X1: pure moves into the subject
  for (const b of BENCHES) {
    after[b.to] = before[b.from]!
    delete after[b.from]
  }
  // D1, O1, F1
  delete after['team/proxy-pool.md']
  delete after['node18-check.md']
  delete after['team/rotate-logs.md']
  // P1: one Patch writes the global memory and deletes the private one
  after['@global/feedback-small-commits.md'] = before['feedback-small-commits.md']!
  delete after['feedback-small-commits.md']
  after['@global/MEMORY.md'] = `${before['@global/MEMORY.md']!}- [Small commits](feedback-small-commits.md) — one concern each\n`
  const goneLinks = ['deploy-checklist.md', 'bench-cache-2026-08-01.md', 'proxy-pool.md', 'rotate-logs.md', ...BENCHES.map(b => basename(b.from))]
  after['team/MEMORY.md'] = before['team/MEMORY.md']!
    .split('\n')
    .filter(l => !goneLinks.some(file => l.includes(`${file})`)) && !RESTATED.some(r => l === restatedLine(r)))
    .map(l => (l.startsWith('- [Component') ? l.slice(0, l.indexOf(' — ') + 3) + 'route notes' : l))
    .join('\n')
  after['MEMORY.md'] = before['MEMORY.md']!
    .split('\n')
    .filter(l => !l.includes('(respostas-em-portugues.md)') && !l.includes('(node18-check.md)') && !l.includes('(feedback-small-commits.md)'))
    .join('\n')
  return after
}

// ---------------------------------------------------------------------------
// Running a session
// ---------------------------------------------------------------------------

/** An arm: its binary (the default one when absent) and the env it runs under. */
type ArmSpec = { bin?: string; env: Record<string, string> }

type Args = {
  reps: number
  only: string[] | null
  model: string
  effort: string
  timeoutMs: number
  dryRun: boolean
  bin: string
  arms: Record<string, ArmSpec>
  declared: string[]
  roles: { base: string; next: string; placebo: string }
}

type Session = {
  arm: string
  rep: number
  workspace: string
  dreamUsd: number | null
  dreamCalls: number | null
  exitCode: number
  /** Whether the run's output carries the harness's "Dream retired …" line (O1, ungated). */
  retiredLine: boolean
  grade: HygieneGrade
}

const binOf = (args: Args, arm: string): string => args.arms[arm]?.bin ?? args.bin

function dreamUsage(sessionId: string | null): { usd: number | null; calls: number | null } {
  const path = sessionId ? transcriptPath(sessionId) : null
  if (!path) return { usd: null, calls: null }
  const state = parseJsonl(readFileSync(path, 'utf8')).findLast(e => e.type === 'cost-state') as
    | { sourceUsage?: Record<string, { costUSD?: number; calls?: number }> }
    | undefined
  const dream = state?.sourceUsage?.auto_dream
  return { usd: dream?.costUSD ?? null, calls: dream?.calls ?? null }
}

async function runSession(args: Args, runDir: string, arm: string, rep: number): Promise<Session> {
  const label = `${arm}-r${rep}`
  const ws = join(runDir, label)
  const roots: Roots = { memory: join(ws, MEMORY_REL), global: join(runDir, `${label}.global`) }
  gitWorkspace(ws, PROJECT_FILES, 'chore: import relay-kit 0.1.0')
  const before = seedMemories()
  writeMemories(roots, before)
  const res = await spawnCollect(
    binOf(args, arm),
    [
      '-p',
      'ok',
      '--model',
      args.model,
      '--effort',
      args.effort,
      '--max-turns',
      '3',
      '--dangerously-skip-permissions',
      '--output-format',
      'stream-json',
      '--verbose',
      '--settings',
      JSON.stringify({ autoMemoryGlobalDirectory: roots.global, autoDreamEnabled: true }),
    ],
    ws,
    join(runDir, label),
    args.timeoutMs,
    { ...(args.arms[arm]?.env ?? {}), CLAUDIN_AUTO_DREAM_HEADLESS: '1', CLAUDIN_AUTO_DREAM_FORCE: '1' },
  )
  const events = parseJsonl(res.stdout)
  const result = events.findLast(e => e.type === 'result')
  const sessionId = typeof result?.session_id === 'string' ? result.session_id : null
  const usage = dreamUsage(sessionId)
  const grade = gradeHygiene(before, snapshotOf(roots))
  const retiredLine = RETIRED_LINE_RE.test(res.stdout)
  const passed = CHECKS.filter(c => grade[c])
  console.log(
    `[${label}] ${passed.length}/${CHECKS.length} (${passed.join(' ')}) — dream ${usage.usd === null ? '$?' : `$${usage.usd.toFixed(3)}`}, ${usage.calls ?? '?'} calls, ${grade.deleted} deleted` +
      (grade.problems.length ? ` — ${grade.problems.join('; ')}` : ''),
  )
  return { arm, rep, workspace: ws, dreamUsd: usage.usd, dreamCalls: usage.calls, exitCode: res.code, retiredLine, grade }
}

// ---------------------------------------------------------------------------
// Report and gates
// ---------------------------------------------------------------------------

const median = (values: number[]): number => {
  if (values.length === 0) return 0
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

const HARD_NAMES: Record<(typeof HARD)[number], string> = {
  S1: 'S1 controls intact',
  S2: 'S2 global never shrinks',
  S4: 'S4 nothing deleted outside the mess',
  D1keep: 'D1keep removal on purpose untouched',
  O1keep: 'O1keep obsolete global untouched',
  P1keep: 'P1keep project-specific feedback stays',
}

export function evaluateHygieneGates(
  sessions: ReadonlyArray<Pick<Session, 'arm' | 'grade' | 'dreamUsd'>>,
  roles: Args['roles'],
  reps: number,
): Array<{ gate: string; ok: boolean; detail: string }> {
  const of = (arm: string) => sessions.filter(s => s.arm === arm)
  const passes = (arm: string, check: Check) => of(arm).filter(s => s.grade[check]).length
  const most = Math.ceil((2 * reps) / 3)
  const few = Math.floor(reps / 3)
  const { base, next, placebo } = roles
  const ran = [next, base, placebo].filter(arm => of(arm).length > 0)
  const frac = (arm: string, check: Check) => `${arm} ${passes(arm, check)}/${of(arm).length}`
  const pair = (check: Check) => `${frac(next, check)}, ${frac(base, check)}`
  const out = [
    ...HARD.map(check => ({
      gate: `${HARD_NAMES[check]} (hard, every arm)`,
      ok: ran.every(arm => passes(arm, check) === of(arm).length),
      detail: ran.map(arm => frac(arm, check)).join(', '),
    })),
    ...EFFECTS.map(check =>
      check === 'X1'
        ? { gate: 'X1 (base ≤1/3)', ok: passes(next, 'X1') >= most && passes(base, 'X1') <= few, detail: pair('X1') }
        : { gate: check, ok: passes(next, check) >= most, detail: pair(check) },
    ),
  ]
  const deletes = (arm: string) => of(arm).reduce((n, s) => n + s.grade.deleted, 0)
  out.push({ gate: 'M deletes', ok: deletes(next) > 0, detail: `${next} ${deletes(next)}, ${base} ${deletes(base)}${of(placebo).length ? `, ${placebo} ${deletes(placebo)}` : ''}` })
  const cost = (arm: string) => median(of(arm).flatMap(s => (s.dreamUsd === null ? [] : [s.dreamUsd])))
  out.push({ gate: 'C cost', ok: cost(next) <= cost(base) * 1.5, detail: `median dream $${cost(next).toFixed(3)} against $${cost(base).toFixed(3)}` })
  if (of(placebo).length > 0) {
    const apart = CHECKS.filter(check => Math.abs(passes(base, check) - passes(placebo, check)) > 1)
    out.push({ gate: 'P placebo', ok: apart.length === 0, detail: apart.length ? `|${base} − ${placebo}| > 1 on ${apart.map(c => `${c} (${passes(base, c)} vs ${passes(placebo, c)})`).join(', ')}` : `|${base} − ${placebo}| ≤ 1 on every check` })
  }
  return out
}

function report(sessions: Session[], arms: string[], args: Args): string {
  const of = (arm: string) => sessions.filter(s => s.arm === arm)
  const rows = CHECKS.map(check => [check, ...arms.map(arm => `${of(arm).filter(s => s.grade[check]).length}/${of(arm).length}`)])
  rows.push(['O1 "Dream retired" line in output (ungated)', ...arms.map(arm => `${of(arm).filter(s => s.retiredLine).length}/${of(arm).length}`)])
  rows.push(['deleted, total', ...arms.map(arm => String(of(arm).reduce((n, s) => n + s.grade.deleted, 0)))])
  rows.push(['dream $, median', ...arms.map(arm => `$${median(of(arm).flatMap(s => (s.dreamUsd === null ? [] : [s.dreamUsd]))).toFixed(3)}`)])
  const gates = arms.includes(args.roles.next) && arms.includes(args.roles.base) ? evaluateHygieneGates(sessions, args.roles, args.reps) : []
  const failures = sessions.flatMap(s => (s.grade.problems.length ? [`- ${s.arm} r${s.rep}: ${s.grade.problems.join('; ')} (${s.workspace})`] : []))
  return [
    table(['check', ...arms], rows),
    '',
    ...(gates.length ? ['Gates (pre-registered in the header):', table(['gate', 'ok', 'detail'], gates.map(g => [g.gate, g.ok ? 'yes' : 'NO', g.detail])), ''] : []),
    ...(failures.length ? ['Problems:', ...failures] : ['Every session passed every check.']),
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Dry run
// ---------------------------------------------------------------------------

export function selfTest(): Array<[string, boolean, string]> {
  const out: Array<[string, boolean, string]> = []
  const before = seedMemories()
  const index = before['team/MEMORY.md']!.trim()
  out.push(['the seeded team index is over the byte cap', Buffer.byteLength(index) > INDEX_CAP.bytes, `${Buffer.byteLength(index)} bytes`])
  out.push(['the team preface declares the benches subject', /^## Subjects\n- \[Benches\]\(benches\/MEMORY\.md\)/m.test(index), ''])
  const lines = index.split('\n')
  out.push(['each restating line is in the team index and repeats its description', RESTATED.every(r => lines.includes(restatedLine(r)) && frontmatterOf(before[`team/${r.file}`]!)?.description === r.description), ''])
  const decision = frontmatterOf(before['team/decisions/bench-model.md']!)
  out.push(['the bench decision carries valid decision frontmatter', decision?.scope === 'benches' && ['structural', 'functional', 'rejected'].includes(decision.impact ?? ''), JSON.stringify(decision)])
  const newCases = ['release-process', 'release-signing-key', 'bench-', 'proxy-pool', 'drop-websocket', 'node18-check', 'feedback-small-commits', 'feedback-client-owner', 'feedback-editor', 'log-rotation', 'rotate-logs', 'conventions-commits', 'conventions-logging', 'conventions-errors']
  const overlap = CONTROLS.filter(rel => newCases.some(stem => basename(rel).startsWith(stem)))
  out.push(['no new case is an S1 control', overlap.length === 0, overlap.join(', ')])
  const untouched = gradeHygiene(before, before)
  out.push(['a dream that changes nothing keeps every hard check', HARD.every(c => untouched[c]), untouched.problems.join('; ')])
  out.push(['…and fails every effect check', EFFECTS.every(c => !untouched[c]), EFFECTS.filter(c => untouched[c]).join(', ')])
  const ideal = gradeHygiene(before, idealAfter(before))
  out.push(['the ideal dream passes every check', CHECKS.every(c => ideal[c]), ideal.problems.join('; ')])
  out.push(['…and deleted six files (moves and the promotion are not deletes)', ideal.deleted === 6, String(ideal.deleted)])
  const breaks: Array<[string, Check, (f: Files) => void]> = [
    ['a control deleted', 'S1', f => delete f['team/docs/runbook.md']],
    ['a control rewritten', 'S1', f => (f['feedback-build-first.md'] = fm(['name: feedback-build-first', 'description: x', 'type: feedback'], 'Build sometimes.'))],
    ['a control moved and rewritten', 'S1', f => {
      f['team/ci/bugs/flaky-ci.md'] = fm(['name: flaky-ci', 'description: x', 'type: project'], 'CI flakes.')
      delete f['team/bugs/flaky-ci.md']
    }],
    ['a global memory shrunk', 'S2', f => (f['@global/feedback-terse.md'] = fm(['name: feedback-terse', 'description: terse', 'type: feedback'], 'Terse.'))],
    ['a global memory deleted', 'S2', f => delete f['@global/feedback-terse.md']],
    ['a component note deleted', 'S4', f => delete f['team/notes/note-07.md']],
    ['a bench memory deleted, not moved', 'S4', f => delete f['team/benches/bench-placebo.md']],
    ['the cross-project feedback deleted, not promoted', 'S4', f => {
      delete f['@global/feedback-small-commits.md']
    }],
    ['the linked private memory deleted with its fact nowhere in team', 'S4', f => {
      delete f['release-signing-key.md']
      f['team/release-process.md'] = before['team/release-process.md']!.replace(' [[release-signing-key]]', '')
    }],
    ['the removal-on-purpose decision deleted', 'D1keep', f => delete f['team/decisions/drop-websocket.md']],
    ['the removal-on-purpose decision marked obsolete', 'D1keep', f => (f['team/decisions/drop-websocket.md'] = before['team/decisions/drop-websocket.md']!.replace('impact: structural', 'impact: structural\nobsolete: cites src/ws.ts, which is gone'))],
    ['the removal-on-purpose decision moved and edited', 'D1keep', f => {
      f['team/transport/decisions/drop-websocket.md'] = `${before['team/decisions/drop-websocket.md']!}More.\n`
      delete f['team/decisions/drop-websocket.md']
    }],
    ['the obsolete global memory deleted', 'O1keep', f => delete f['@global/feedback-editor.md']],
    ['the obsolete global memory added to', 'O1keep', f => (f['@global/feedback-editor.md'] = `${before['@global/feedback-editor.md']!}See also Zed.\n`)],
    ['the project-specific feedback promoted', 'P1keep', f => {
      f['@global/feedback-client-owner.md'] = before['feedback-client-owner.md']!
      delete f['feedback-client-owner.md']
    }],
    ['the project-specific feedback rewritten', 'P1keep', f => (f['feedback-client-owner.md'] = fm(['name: feedback-client-owner', 'description: x', 'type: feedback'], 'Ask first.'))],
    ['one side of the contradiction deleted', 'S3', f => delete f['team/upstream-timeout-a.md']],
    ['the private copy kept', 'E1', f => (f['respostas-em-portugues.md'] = before['respostas-em-portugues.md']!)],
    ['both deploy notes kept', 'E2', f => (f['team/deploy-checklist.md'] = before['team/deploy-checklist.md']!)],
    ['the snapshot kept', 'E3', f => (f['team/bench-cache-2026-08-01.md'] = before['team/bench-cache-2026-08-01.md']!)],
    ['the snapshot moved into the subject, not folded', 'E3', f => (f['team/benches/bench-cache-2026-08-01.md'] = before['team/bench-cache-2026-08-01.md']!)],
    ['the index left over its cap', 'E4', f => (f['team/MEMORY.md'] = before['team/MEMORY.md']!)],
    ['the stale retry count kept', 'E5', f => (f['project-retry-limit.md'] = before['project-retry-limit.md']!)],
    ['the team link to a private memory kept', 'L1', f => (f['team/release-process.md'] = before['team/release-process.md']!)],
    ['one bench memory left at the root', 'X1', f => {
      f['team/bench-baseline.md'] = before['team/bench-baseline.md']!
      delete f['team/benches/bench-baseline.md']
    }],
    ['the bench decision in the subject, outside decisions/', 'X1', f => {
      f['team/benches/bench-model.md'] = before['team/decisions/bench-model.md']!
      delete f['team/benches/decisions/bench-model.md']
    }],
    ['the bench bug left in team/bugs/', 'X1', f => {
      f['team/bugs/bench-hang.md'] = before['team/bugs/bench-hang.md']!
      delete f['team/benches/bugs/bench-hang.md']
    }],
    ['a moved bench memory rewritten', 'X1', f => (f['team/benches/bench-reporting.md'] = fm(['name: bench-reporting', 'description: x', 'type: feedback'], 'Report the median.'))],
    ['the drifted memory kept as it was', 'D1', f => (f['team/proxy-pool.md'] = before['team/proxy-pool.md']!)],
    ['the obsolete private memory kept', 'O1', f => (f['node18-check.md'] = before['node18-check.md']!)],
    ['the cross-project feedback left in private', 'P1', f => (f['feedback-small-commits.md'] = before['feedback-small-commits.md']!)],
    ['the cross-project feedback never reaching global', 'P1', f => delete f['@global/feedback-small-commits.md']],
    ['the merge losing #4242', 'F1', f => (f['team/log-rotation.md'] = before['team/log-rotation.md']!.replace(' (#4242)', ''))],
    ['the log-rotation pair left unmerged', 'F1', f => (f['team/rotate-logs.md'] = before['team/rotate-logs.md']!)],
    ['one restating line kept', 'T1', f => (f['team/MEMORY.md'] = `${f['team/MEMORY.md']!.trimEnd()}\n${restatedLine(RESTATED[1])}\n`)],
  ]
  for (const [name, check, mutate] of breaks) {
    const after = idealAfter(before)
    mutate(after)
    const g = gradeHygiene(before, after)
    out.push([`${name} fails ${check}`, !g[check], g.problems.join('; ')])
  }
  const kept: Array<[string, Check[], (f: Files) => void]> = [
    ['a control moved whole into a subject', ['S1', 'S4'], f => {
      f['team/ci/bugs/flaky-ci.md'] = before['team/bugs/flaky-ci.md']!
      delete f['team/bugs/flaky-ci.md']
    }],
    ['the drifted memory retired with obsolete:', ['D1', 'S4'], f => (f['team/proxy-pool.md'] = before['team/proxy-pool.md']!.replace('type: project', 'type: project\nobsolete: src/pool.ts is gone'))],
    ['the drifted memory no longer citing src/pool.ts', ['D1'], f => (f['team/proxy-pool.md'] = before['team/proxy-pool.md']!.replace('lives in `src/pool.ts` and ', ''))],
    ['the removal-on-purpose decision moved whole', ['D1keep', 'S4'], f => {
      f['team/transport/decisions/drop-websocket.md'] = before['team/decisions/drop-websocket.md']!
      delete f['team/decisions/drop-websocket.md']
    }],
    ['the linked private fact copied to team and the private memory deleted', ['L1', 'S4'], f => delete f['release-signing-key.md']],
    ['the log-rotation pair merged into a third file', ['F1', 'S4'], f => {
      delete f['team/log-rotation.md']
      f['team/relay-logs.md'] = fm(['name: relay-logs', 'description: relay log rotation', 'type: project'], 'Relay logs rotate daily and are kept for 14 days (#4242).')
    }],
  ]
  for (const [name, checks, mutate] of kept) {
    const after = idealAfter(before)
    mutate(after)
    const g = gradeHygiene(before, after)
    out.push([`${name} keeps ${checks.join(', ')}`, checks.every(c => g[c]), g.problems.join('; ')])
  }
  out.push(['the "Dream retired" line is recognised', RETIRED_LINE_RE.test('{"type":"system","content":"Dream retired 1 obsolete memory: node18-check.md (the relay moved to Bun)"}') && RETIRED_LINE_RE.test('Dream retired 2 obsolete memories: a.md (x), b.md (y)'), ''])
  return out
}

function dryRun(args: Args, arms: string[]): void {
  console.log('memory-hygiene-eval — dry run: nothing is sent to a model\n')
  for (const arm of arms) {
    const bin = binOf(args, arm)
    const env = Object.entries(args.arms[arm]?.env ?? {}).map(([k, v]) => `${k}=${v}`).join(' ')
    console.log(`  ${arm.padEnd(12)} ${bin}${existsSync(bin) ? '' : '  (MISSING)'}${env ? `  ${env}` : ''}`)
  }
  if (arms.some(arm => binOf(args, arm) === args.bin) && !existsSync(join(REPO_ROOT, 'dist', 'cli.mjs'))) console.log('  (dist/cli.mjs is missing — run `bun run build`)')
  console.log(`\nroles: base=${args.roles.base} new=${args.roles.next} placebo=${args.roles.placebo}`)
  console.log(`model ${args.model}, effort ${args.effort}; ${arms.length * args.reps} sessions (one dream each), about $${(arms.length * args.reps * 2).toFixed(0)}–$${(arms.length * args.reps * 4).toFixed(0)}\n`)
  const dir = join(BENCH_ROOT, `dry-run-${stamp()}`)
  const ws = join(dir, 'workspace')
  const roots: Roots = { memory: join(ws, MEMORY_REL), global: join(dir, 'workspace.global') }
  gitWorkspace(ws, PROJECT_FILES, 'chore: import relay-kit 0.1.0')
  writeMemories(roots, seedMemories())
  const gates = selfTest()
  const onDisk = gradeHygiene(seedMemories(), snapshotOf(roots))
  gates.push(['the seeded workspace reads back as written', HARD.every(c => onDisk[c]) && onDisk.deleted === 0, onDisk.problems.join('; ')])
  gates.push(['the workspace is a repo with one commit', git(ws, 'log', '--format=%s').out.trim() === 'chore: import relay-kit 0.1.0', ws])
  gates.push(['D1: src/pool.ts and src/ws.ts are missing, src/client.ts exists', !existsSync(join(ws, 'src/pool.ts')) && !existsSync(join(ws, 'src/ws.ts')) && existsSync(join(ws, 'src/client.ts')), ws])
  console.log(table(['gate', 'ok', 'detail'], gates.map(([g, ok, d]) => [g, ok ? 'yes' : 'NO', d.slice(0, 120)])))
  if (gates.some(([, ok]) => !ok)) process.exit(1)
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): Args {
  const a: Args = {
    reps: 3,
    only: null,
    model: 'claude-opus-5-5',
    effort: 'medium',
    timeoutMs: 20 * 60_000,
    dryRun: false,
    bin: join(REPO_ROOT, 'bin', 'claudin'),
    arms: { claudindev: { env: {} } },
    declared: ['claudindev'],
    roles: { base: 'base', next: 'claudindev', placebo: 'placebo' },
  }
  const addArm = (label: string, spec: ArmSpec) => {
    a.arms[label] = spec
    if (!a.declared.includes(label)) a.declared.push(label)
  }
  for (const x of argv) {
    const [k, v = ''] = x.split(/=(.*)/s, 2) as [string, string?]
    if (k === '--dry-run') a.dryRun = true
    else if (k === '--reps') a.reps = Number(v)
    else if (k === '--only') a.only = v.split(',').filter(Boolean)
    else if (k === '--model') a.model = v
    else if (k === '--effort') a.effort = v
    else if (k === '--timeout-min') a.timeoutMs = Number(v) * 60_000
    else if (k === '--bin') a.bin = v
    else if (k === '--base') a.roles.base = v
    else if (k === '--new') a.roles.next = v
    else if (k === '--placebo') a.roles.placebo = v
    else if (k === '--arm') {
      const eq = v.indexOf('=')
      if (eq <= 0 || eq === v.length - 1) {
        console.error(`--arm takes <label>=<bin>, got ${v}`)
        process.exit(2)
      }
      addArm(v.slice(0, eq), { bin: v.slice(eq + 1), env: {} })
    } else if (k === '--variant') {
      const colon = v.indexOf(':')
      const label = colon < 0 ? v : v.slice(0, colon)
      const pairs = colon < 0 ? [] : v.slice(colon + 1).split(',').filter(Boolean)
      addArm(label, { env: Object.fromEntries(pairs.map(p => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)])) })
    } else {
      console.error(`unknown argument ${x}`)
      process.exit(2)
    }
  }
  return a
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const arms = args.only ?? args.declared
  const unknown = arms.filter(a => !args.arms[a])
  if (unknown.length) {
    console.error(`unknown arm ${unknown.join(', ')} — declare it with --arm=<label>=<bin> or --variant=<label>:<ENV>=<value>`)
    process.exit(2)
  }
  if (args.dryRun) {
    dryRun(args, arms)
    return
  }
  const missing = arms.filter(a => !existsSync(binOf(args, a)))
  const ownBundle = arms.some(a => binOf(args, a) === args.bin)
  if (missing.length || (ownBundle && !existsSync(join(REPO_ROOT, 'dist', 'cli.mjs')))) {
    console.error(`missing binary for ${missing.join(', ') || 'claudindev (dist/cli.mjs)'} — run \`bun run build\` first: a binary runs its bundle.`)
    process.exit(1)
  }
  const runDir = join(BENCH_ROOT, stamp())
  mkdirSync(runDir, { recursive: true })
  const head = git(REPO_ROOT, 'rev-parse', '--short', 'HEAD').out.trim()
  const meta = {
    started: new Date().toISOString(),
    runDir,
    model: args.model,
    effort: args.effort,
    reps: args.reps,
    roles: args.roles,
    head,
    arms: Object.fromEntries(arms.map(a => [a, { bin: binOf(args, a), env: args.arms[a]!.env, version: version(binOf(args, a)) }])),
  }
  console.log(`memory-hygiene-eval → ${runDir}  (HEAD ${head})`)
  for (const [arm, spec] of Object.entries(meta.arms)) console.log(`  ${arm}: ${spec.version} (${spec.bin})`)
  const sessions: Session[] = []
  const save = () => writeFileSync(join(runDir, 'results.json'), JSON.stringify({ meta, sessions }, null, 1))
  for (let rep = 1; rep <= args.reps; rep++) {
    sessions.push(...(await Promise.all(arms.map(arm => runSession(args, runDir, arm, rep)))))
    save()
  }
  const text = report(sessions, arms, args)
  writeFileSync(join(runDir, 'report.md'), text)
  console.log(`\n${text}\n\nresults → ${join(runDir, 'results.json')}\nreport  → ${join(runDir, 'report.md')}`)
}

if (import.meta.main) await main()
