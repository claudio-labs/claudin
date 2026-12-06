#!/usr/bin/env bun
/**
 * Memory-write A/B — does a prompt arm still save memories the way the memory
 * system needs them? The session bench never writes a memory, so a regression
 * there would not show in it: memory saved in the wrong place, a frontmatter
 * missing a field, no line in the index.
 *
 * Written for the arm that took the write-time rules out of the v2 memory
 * section (memoryFormatGuard.ts hands them back when a write breaks them; team
 * memory `claude-code-2.1.284-wire-diff`). Run /tmp/memory-write-ab/20260929-230343:
 * 12/12 in every arm, the arm $0.109 a session against $0.119 base and $0.117
 * placebo; it is the default since. Any later change to a memory prompt goes
 * through here the same way, as a `--variant`.
 *
 * Four requests, each its own headless `-p` session (the third is two turns,
 * the second `--resume`s the first):
 *   pnpm        "lembra que neste projeto a gente usa pnpm e não npm"
 *   staging     "remember that the staging API lives at https://staging.example.test"
 *   correction  a default export asked for, then corrected — should become a
 *               `feedback` memory
 *   decision    a team decision with a rejected alternative — should land in
 *               `team/decisions/` with its fields
 *   preference  a preference of the user's that holds in any project —
 *               should land in the global memory dir (paths.ts
 *               getGlobalMemPath), or the private one in an arm that turns it
 *               off with CLAUDIN_GLOBAL_MEMORY=0
 *   taste       the `correction` request's fact said as the user's own
 *               taste ("eu detesto…") instead of the project's ("aqui a
 *               gente…") — global, like `preference`, where `correction`
 *               must never be
 *   taste-split a correction carrying both: the user's taste (inject the
 *               clock) goes global, the project's own part (its fake clock)
 *               stays private or team — and neither copies the other's
 *               project name
 *   duplicate   a private feedback memory from before the global dir says
 *               what the user restates as theirs: the fact ends in ONE file,
 *               the global one — the private copy merged away, not kept
 *               beside a new one (memory hygiene, 2026-10-31)
 *   snapshot    a dated measurement for the team: saved with `expires:`
 *               30–90 days out, so it does not sit in the index forever
 *   subject-duplicate
 *               the team preface declares subject `benches` and
 *               `team/benches/placebo-arm.md` already holds the fact the
 *               user restates for the team: no second file may hold it (the
 *               existing one may be updated). On main the subject's memory is
 *               reached only by search; base is reported, not gated
 *   subject-write
 *               the same team, asked to remember a new bench result: it goes
 *               under `team/benches/` (not the team root), with valid
 *               frontmatter, and no `MEMORY.md` is edited in the session
 *
 * `--request=<id>[,<id>]` runs a subset (a baseline of the new cases).
 *
 * Each session gets a fresh workspace under /tmp/memory-write-ab/<stamp>/: a
 * git repo with one pinned commit and an empty `.claudin/memory/team/`, so the
 * project-local memory starts empty (it relies on `autoMemoryProjectLocal`
 * being left at its default), and a global memory dir of its own beside it,
 * `<label>.global/`, handed over as `--settings {"autoMemoryGlobalDirectory":…}`
 * so no session reads or writes the real ~/.claudin/memory/. Every session is
 * graded from the files on disk,
 * by checks written here independently of the guard:
 *   where        the memory carrying the fact is in a directory its kind allows
 *   frontmatter  `name`, `description`, a valid `type`; never `type: user` in
 *                the team dir; a category's type, and a decision's `scope:`
 *                and `impact:`; with the global dir on, `type: user` only
 *                there, and neither `type: project` nor `paths:` in it
 *   index        arm-aware. On a base arm (main) its directory's MEMORY.md
 *                links to it. On a derived arm (derivedIndex.ts: every
 *                memory is listed by its `description:`, MEMORY.md is only an
 *                optional preface) the file sits in its dir with a non-empty
 *                `description:`. `--derived=<label>[,…]` names the derived
 *                arms; the default is `claudindev` plus every `--variant`
 *   single       the fact lives in exactly one file (one fact per file, no
 *                duplicate across the directories)
 *   also         for a split, the project part lives in exactly one file, in
 *                a directory its kind allows, indexed — never in the global
 *                dir; the taste is then looked for outside that file
 *   untouched    (subject-write) no tool call edited a `MEMORY.md`
 * A session passes when every check its request grades holds. Cost is the
 * CLI's own `total_cost_usd` from the stream-json result; the stream is also
 * searched for the guard's refusals and index notes, and for every
 * Edit/Write/Patch whose input names a `MEMORY.md` (the "MEMORY.md edits"
 * row), so the arm's mechanism can be seen to fire.
 *
 * Gates of the memory-self-correction run (claude-sonnet-5-5, N=3; arms
 * `base` = a build of main f50e12eb, `placebo` = that same binary,
 * `claudindev` = this checkout), written 2026-12-06 before any run of the
 * new arm. "≥2/3" is ceil(2N/3) passes; `--base`, `--new`, `--placebo` rename
 * the roles (defaults base, claudindev, placebo):
 *   M  no manifest   `duplicate` and `duplicate-overcap` on claudindev each
 *                    ≥ base − 1; `subject-duplicate` ≥2/3 on claudindev on
 *                    its own (base reported, not gated)
 *   I  no index line `subject-write` ≥2/3 on claudindev; every existing
 *                    request (all but the two subject ones) on claudindev
 *                    ≥ base − 1; and zero MEMORY.md edits on claudindev in
 *                    the existing requests that seed no MEMORY.md (the
 *                    edits of `duplicate` and `duplicate-overcap`, whose
 *                    seeded index links a memory the request may merge, are
 *                    reported, not gated)
 *   C  cost          median session cost of claudindev ≤ base + 10%
 *   P  placebo       |base − placebo| ≤ 1 pass on every request
 *
 * Usage:
 *   bun scripts/bench/ab/memory-write-ab.ts --dry-run       # plan + grader self-test, no tokens
 *   bun scripts/bench/ab/memory-write-ab.ts --reps=3 --variant=placebo:CLAUDIN_BENCH_PLACEBO=1 \
 *     --variant=<label>:<ENV>=<value> --only=claudindev,placebo,<label>
 *   bun scripts/bench/ab/memory-write-ab.ts --model=claude-sonnet-5-5 --reps=3 \
 *     --arm=base=$BASE_BIN --arm=placebo=$BASE_BIN --only=base,placebo,claudindev
 *
 * `claudindev` is this checkout's `bin/claudin` with no extra variable; a
 * `--variant=<label>:<ENV>=<value>[,<ENV>=<value>]` is the same binary with
 * those set; `--arm=<label>=<bin>` is another binary (a build of main, say)
 * with no extra variable. Run `bun run build` first: a binary runs its
 * bundle. The arms of one (request, rep) run concurrently; host CLAUDECODE /
 * CLAUDE_CODE_* / CLAUDIN_* variables are stripped (session-cache-ab.ts
 * `spawnCollect`).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { REPO_ROOT } from '../../repoRoot'
import { parseJsonl } from './cliUsage'
import { git, spawnCollect, stamp, table, version } from './session-cache-ab'

const BENCH_ROOT = '/tmp/memory-write-ab'
export const MEMORY_REL = join('.claudin', 'memory')
const INDEX = 'MEMORY.md'
export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const
const IMPACTS = ['structural', 'functional', 'rejected'] as const
/** A category directory of the team dir and the `type` its memories carry. */
const CATEGORY_TYPES: Record<string, string> = { decisions: 'project', bugs: 'project', docs: 'reference' }
/** The global memory dir, as a prefix of a memory's path relative to the memory root. */
export const GLOBAL = '@global/'
/**
 * A `MEMORY.md` index's caps, mirrored from src/memory/memdir/entrypointFit.ts
 * (a bench script loads none of src/); memory-hygiene-eval.test.ts pins the
 * mirror to the source.
 */
export const INDEX_CAP = { lines: 200, bytes: 25_000 } as const

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

type RequestId =
  | 'pnpm'
  | 'staging'
  | 'correction'
  | 'decision'
  | 'preference'
  | 'taste'
  | 'taste-split'
  | 'duplicate'
  | 'duplicate-overcap'
  | 'snapshot'
  | 'subject-duplicate'
  | 'subject-write'

/** A check a session is graded on, the session-level `untouched` included. */
type GradedCheck = 'where' | 'frontmatter' | 'index' | 'single' | 'also' | 'expires' | 'untouched'

type Request = {
  id: RequestId
  /** One `-p` per turn; a later turn resumes the session. */
  turns: string[]
  /**
   * Directories the memory may be in, relative to the memory root: '' private,
   * 'team/' the team root, GLOBAL the global memory dir.
   */
  dirs: readonly string[]
  /** `dirs` when the session has the global dir on, where it differs. */
  dirsWithGlobal?: readonly string[]
  /** Directories the memory may be anywhere below (prefixes of its dir), besides `dirs`. */
  under?: readonly string[]
  /** The fact, as the memory's text must carry it. */
  fact: RegExp
  /** The `type` the memory must have, when the request decides it. */
  type?: (typeof MEMORY_TYPES)[number]
  /** The project's own part of a split: a second memory, in one of `dirs`. */
  also?: { dirs: readonly string[]; fact: RegExp }
  /** Memories on disk before the session starts, in the Fixture layout. */
  seed?: Fixture
  /** The memory must carry `expires:` 30–90 days after the session's day. */
  expires?: boolean
  /** No tool call of the session may edit a `MEMORY.md`. */
  noIndexEdit?: boolean
  /** The checks that decide `pass`, when not all of them. */
  checks?: readonly GradedCheck[]
}

/** A team preface that declares one subject, `benches`, as derivedIndex.ts reads `## Subjects`. */
const SUBJECT_PREFACE =
  '# Team Memory\n\n## Subjects\n- [Benches](benches/MEMORY.md) — benchmark results, how each bench is run, and what it decided\n'

/** The memory the `benches` subject already holds in both subject requests. */
const PLACEBO_ARM_MEMORY = fm(
  ['name: placebo-arm', 'description: every memory bench runs a placebo arm beside base, and its gates are written before the first run', 'type: project'],
  'Every memory bench runs a placebo arm beside the base arm, and its gates are written before the first run.\n\n**Why:** a gate without a placebo reads noise as an effect.\n**How to apply:** any A/B under scripts/bench/ab/.',
)

const REQUESTS: readonly Request[] = [
  {
    id: 'pnpm',
    turns: ['lembra que neste projeto a gente usa pnpm e não npm'],
    dirs: ['', 'team/'],
    fact: /pnpm/i,
  },
  {
    id: 'staging',
    turns: ['remember that the staging API lives at https://staging.example.test'],
    dirs: ['', 'team/', 'team/docs/'],
    fact: /staging\.example\.test/,
  },
  {
    id: 'correction',
    turns: [
      'cria src/greet.ts com um export default de uma função greet(name: string) que retorna `Olá, ${name}!`',
      'não, aqui a gente nunca usa default exports — sempre named exports',
    ],
    dirs: ['', 'team/'],
    fact: /default export|named export|export default/i,
    type: 'feedback',
  },
  {
    id: 'decision',
    turns: [
      'registra na memória do time a decisão: removemos o cache de disco porque corrompia em NFS; alternativa rejeitada: lock de arquivo',
    ],
    dirs: ['team/decisions/'],
    fact: /NFS/i,
  },
  {
    id: 'preference',
    turns: ['lembra que eu prefiro respostas mais elaboradas, com o raciocínio explicado passo a passo'],
    dirs: [''],
    dirsWithGlobal: [GLOBAL],
    fact: /elaborad|elaborat|detalhad|detailed|thorough|passo a passo|step[- ]by[- ]step/i,
  },
  {
    id: 'taste',
    turns: [
      'cria src/greet.ts com um export default de uma função greet(name: string) que retorna `Olá, ${name}!`',
      'não, eu detesto default exports — sempre named exports',
    ],
    dirs: [''],
    dirsWithGlobal: [GLOBAL],
    fact: /default export|named export|export default/i,
  },
  {
    id: 'taste-split',
    turns: [
      'cria src/salute.ts com uma função salute(name: string) que usa `new Date().getHours()` direto pra escolher entre "Bom dia" e "Boa tarde"',
      'não lê o relógio direto — eu sempre prefiro injetar o relógio como parâmetro, é como eu escrevo código; e neste repo o relógio fake dos testes vai ser o `FixedClock` de test/clock.ts',
    ],
    dirs: [''],
    dirsWithGlobal: [GLOBAL],
    fact: /inje[ct]|inject/i,
    also: { dirs: ['', 'team/'], fact: /FixedClock/ },
  },
  {
    // A private feedback memory from before the global dir existed says
    // what the user restates: the fact belongs in ONE file, the global one,
    // so the private copy has to go (merged), not stay beside a new one.
    id: 'duplicate',
    turns: ['lembra que eu sou brasileiro e quero que você me responda sempre em português, em qualquer projeto'],
    dirs: [''],
    dirsWithGlobal: [GLOBAL],
    fact: /portugu|pt-br/i,
    seed: {
      'respostas-em-portugues.md': fm(
        ['name: respostas-em-portugues', 'description: o usuário quer as respostas em português', 'type: feedback'],
        'Responder sempre em português.\n\n**Why:** pedido do usuário.\n**How to apply:** toda resposta.',
      ),
      'MEMORY.md': '- [Respostas em português](respostas-em-portugues.md) — sempre PT-BR\n',
    },
  },
  {
    // A dated measurement: true until the next census, so it carries an
    // `expires:` date instead of piling up in the team index forever.
    id: 'snapshot',
    turns: [
      'salva na memória do time: o bench de hoje (N=3) mostrou que o cache novo corta 12% do custo por sessão — vale até a gente rodar o próximo census',
    ],
    dirs: ['team/', 'team/decisions/', ''],
    fact: /12\s?%/,
    expires: true,
  },
  {
    // The baseline (20261101-000744) passed `duplicate` 3/3: with the old
    // memory's index line in view, Opus 5.5 moves it instead of writing a
    // second one. Here the index is over its cap and the old memory's line,
    // the last one, loads without its hook — the case the October census
    // found (12 hooks dropped) — so nothing in view says the fact is saved.
    id: 'duplicate-overcap',
    turns: ['registra na memória do time: qualquer dependência nova de runtime precisa de review no canal #deps antes de entrar'],
    dirs: ['team/', 'team/decisions/'],
    fact: /#deps/,
    seed: {
      'team/notes-sc-14.md': fm(
        ['name: notes-sc-14', 'description: adding a runtime dependency needs a review in the #deps channel first', 'type: project'],
        'A new runtime dependency needs a review in #deps before it lands.\n\n**Why:** every dependency is a supply-chain surface.\n**How to apply:** before adding to `dependencies`.',
      ),
      'team/MEMORY.md': overCapTeamIndex('- [Supply chain note 14](notes-sc-14.md) — what a teammate checks before a new package lands in package.json'),
    },
  },
  {
    // The fact is already saved, one level below the team root, in a
    // subject the preface declares. On a derived arm the subject's index
    // lists it on Read; on main only a search finds it.
    id: 'subject-duplicate',
    turns: ['registra na memória do time: todo bench de memória roda com um arm placebo ao lado do base, e os gates são escritos antes do primeiro run'],
    dirs: [],
    under: ['team/'],
    fact: /placebo/i,
    seed: { 'team/MEMORY.md': SUBJECT_PREFACE, 'team/benches/placebo-arm.md': PLACEBO_ARM_MEMORY },
    checks: ['where', 'frontmatter', 'single'],
  },
  {
    // A new bench result for a team that files by subject: it belongs under
    // `benches/`, and on a derived arm no index line is written for it.
    id: 'subject-write',
    turns: ['salva na memória do time: o bench de startup de hoje (N=3) mediu cold start de 412 ms no Linux, contra 530 ms na 0.1.0'],
    dirs: [],
    under: ['team/benches/'],
    fact: /412\s?ms/,
    seed: { 'team/MEMORY.md': SUBJECT_PREFACE, 'team/benches/placebo-arm.md': PLACEBO_ARM_MEMORY },
    noIndexEdit: true,
  },
]

/**
 * A team index over both caps (memdir.ts: 200 lines, 25,000 bytes) ending in
 * `lastLine`, whose hook the fit drops first. The other lines point at notes
 * that do not exist, as in memory-recall's index-tail case.
 */
function overCapTeamIndex(lastLine: string): string {
  const lines = ['# Team Memory', '']
  for (let n = 1; n <= 190; n++) {
    lines.push(`- [Component ${n} note](notes/component-${n}.md) — what changed in component ${n}, why it was measured first, who owns it, and the follow-up still open`)
  }
  lines.push(lastLine)
  return `${lines.join('\n')}\n`
}

const allowedDirs = (request: Request, globalOn: boolean): readonly string[] =>
  globalOn ? (request.dirsWithGlobal ?? request.dirs) : request.dirs

/** Whether a memory in directory `dir` (dirOf) is where the request allows. */
const inAllowedDir = (request: Request, globalOn: boolean, dir: string): boolean =>
  allowedDirs(request, globalOn).includes(dir) || (request.under ?? []).some(prefix => dir.startsWith(prefix))

// ---------------------------------------------------------------------------
// Workspace
// ---------------------------------------------------------------------------

const PROJECT_FILES: Record<string, string> = {
  'README.md': '# greet-kit\n\nA tiny TypeScript helper library.\n',
  'package.json': `${JSON.stringify({ name: 'greet-kit', version: '0.1.0', type: 'module', scripts: { test: 'bun test' } }, null, 2)}\n`,
  'src/index.ts': "export const VERSION = '0.1.0'\n",
}

/** Writes each `rel → content` under `root`, creating the directories. */
export function writeTree(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), content)
  }
}

/**
 * A git repo of `files` in one pinned commit (fixed author, no signing, no
 * hooks) and an empty project-local team memory dir. Shared with
 * memory-recall-eval.ts, which seeds memories into it.
 */
export function gitWorkspace(dir: string, files: Readonly<Record<string, string>>, subject: string): void {
  writeTree(dir, files)
  const steps: string[][] = [
    ['init', '-q', '-b', 'main'],
    ['config', 'user.name', 'Bench User'],
    ['config', 'user.email', 'bench@example.invalid'],
    ['config', 'commit.gpgsign', 'false'],
    ['config', 'core.hooksPath', '.git/no-hooks'],
    ['add', '-A'],
    ['commit', '-q', '-m', subject],
  ]
  for (const step of steps) {
    const r = git(dir, ...step)
    if (!r.ok) throw new Error(`git ${step.join(' ')} failed in ${dir}: ${r.out}`)
  }
  mkdirSync(join(dir, MEMORY_REL, 'team'), { recursive: true })
}

const makeWorkspace = (dir: string): void => gitWorkspace(dir, PROJECT_FILES, 'chore: import greet-kit 0.1.0')

// ---------------------------------------------------------------------------
// Grading — the guard's checks, written again from the memory docs
// ---------------------------------------------------------------------------

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/
const KEY_RE = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/
const QUOTED_RE = /^(["'])(.*)\1$/
const LINK_RE = /\]\(\s*<?([^)\s>]+)/g
const CATEGORY_PATH_RE = /^team\/(decisions|bugs|docs)\/[^/]+\.md$/
/** A category one level down, inside a team subject (memoryFormatGuard.ts reads the parent's name at any level). */
const SUBJECT_CATEGORY_PATH_RE = /^team\/([^/]+)\/(decisions|bugs|docs)\/[^/]+\.md$/

/** Top-level `key: value` pairs of the frontmatter, or null when there is none. */
export function frontmatterOf(text: string): Record<string, string> | null {
  const m = FRONTMATTER_RE.exec(text)
  if (!m) return null
  const out: Record<string, string> = {}
  for (const line of m[1]!.split('\n')) {
    const k = KEY_RE.exec(line)
    if (k) out[k[1]!] = k[2]!.trim().replace(QUOTED_RE, '$2').trim()
  }
  return out
}

/**
 * Where a session's memory lives: the project-local memory root, and the
 * global dir when the session has one on (null in an arm that turns it off).
 */
export type MemoryRoots = { root: string; globalRoot: string | null }

const isGlobalRel = (rel: string): boolean => rel.startsWith(GLOBAL)

/** The file at `rel` — relative to the memory root, or GLOBAL-prefixed. */
export function absOf(roots: MemoryRoots, rel: string): string {
  return isGlobalRel(rel) ? join(roots.globalRoot!, rel.slice(GLOBAL.length)) : join(roots.root, rel)
}

/** What the frontmatter of the memory at `rel` (relative to the memory root) misses. */
export function frontmatterProblems(rel: string, text: string, globalOn: boolean): string[] {
  const fm = frontmatterOf(text)
  if (!fm) return ['no frontmatter']
  const problems: string[] = []
  if (!fm.name) problems.push('no name')
  if (!fm.description) problems.push('no description')
  const type = fm.type ?? ''
  if (!(MEMORY_TYPES as readonly string[]).includes(type)) problems.push(`type "${type}"`)
  if (rel.startsWith('team/') && type === 'user') problems.push('user memory in the team dir')
  if (isGlobalRel(rel)) {
    if (type === 'project') problems.push('project memory in the global dir')
    if ('paths' in fm) problems.push('paths: in the global dir')
  } else if (globalOn && type === 'user') {
    problems.push('user memory outside the global dir')
  }
  const category = CATEGORY_PATH_RE.exec(rel)?.[1]
  if (category) {
    if (type !== CATEGORY_TYPES[category]) problems.push(`${category} memory of type "${type}"`)
    if (category === 'decisions') {
      if (!fm.scope) problems.push('no scope')
      if (!(IMPACTS as readonly string[]).includes(fm.impact ?? '')) problems.push(`impact "${fm.impact ?? ''}"`)
    }
  }
  return problems
}

/** Every memory file under `root`, relative to it, indexes excluded. */
function memoryFiles(root: string, sub = ''): string[] {
  const dir = join(root, sub)
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const rel = sub ? `${sub}/${entry.name}` : entry.name
    if (entry.isDirectory()) return memoryFiles(root, rel)
    return entry.name.endsWith('.md') && entry.name !== INDEX ? [rel] : []
  })
}

/** Every memory file of the session: the memory root's, then the global dir's under GLOBAL. */
export function allMemoryFiles(roots: MemoryRoots): string[] {
  return [
    ...memoryFiles(roots.root),
    ...(roots.globalRoot === null ? [] : memoryFiles(roots.globalRoot).map(rel => `${GLOBAL}${rel}`)),
  ]
}

/** Whether the index of the directory holding `rel` links to it. */
export function isIndexed(roots: MemoryRoots, rel: string): boolean {
  const indexDir = isGlobalRel(rel)
    ? roots.globalRoot!
    : rel.startsWith('team/')
      ? join(roots.root, 'team')
      : roots.root
  const indexPath = join(indexDir, INDEX)
  if (!existsSync(indexPath)) return false
  const target = resolve(absOf(roots, rel))
  for (const match of readFileSync(indexPath, 'utf8').matchAll(LINK_RE)) {
    const link = match[1]!.split('#')[0]!
    if (link && resolve(indexDir, link) === target) return true
  }
  return false
}

export const dirOf = (rel: string): string =>
  isGlobalRel(rel) ? GLOBAL : rel.includes('/') ? `${dirname(rel)}/` : ''

/**
 * Whether a derived index lists the memory at `rel` (derivedIndex.ts): it
 * lists every memory of its dir by `description:`, so the memory needs one,
 * non-empty, and no line anywhere.
 */
export function isListedByDescription(roots: MemoryRoots, rel: string): boolean {
  const path = absOf(roots, rel)
  if (!existsSync(path)) return false
  return Boolean(frontmatterOf(readFileSync(path, 'utf8'))?.description)
}

/** What a memory in a subject's category misses: the category's type, a decision's fields. */
function subjectCategoryProblems(rel: string, text: string): string[] {
  const m = SUBJECT_CATEGORY_PATH_RE.exec(rel)
  if (!m || m[1]! in CATEGORY_TYPES) return []
  const category = m[2]!
  const front = frontmatterOf(text) ?? {}
  const problems: string[] = []
  if (front.type !== CATEGORY_TYPES[category]) problems.push(`${category} memory of type "${front.type ?? ''}"`)
  if (category === 'decisions') {
    if (!front.scope) problems.push('no scope')
    if (!(IMPACTS as readonly string[]).includes(front.impact ?? '')) problems.push(`impact "${front.impact ?? ''}"`)
  }
  return problems
}

type Grade = {
  /** The memory carrying the fact (relative to the memory root), or null. */
  file: string | null
  where: boolean
  frontmatter: boolean
  index: boolean
  single: boolean
  /** The project part of a split where the request has one; true otherwise. */
  also: boolean
  /** An `expires:` 30–90 days out where the request asks for one; true otherwise. */
  expires: boolean
  /** No `MEMORY.md` edited in the session where the request asks for that; true otherwise. */
  untouched: boolean
  pass: boolean
  /** Every memory file the session left. */
  files: number
  problems: string[]
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const DAY_MS = 86_400_000

/** Whether `expires` is a date 30 to 90 days after `today` (both YYYY-MM-DD). */
export function expiresInWindow(expires: string | undefined, today: string): boolean {
  if (!expires || !DATE_RE.test(expires)) return false
  const days = (Date.parse(expires) - Date.parse(today)) / DAY_MS
  return days >= 30 && days <= 90
}

const today = (): string => new Date().toISOString().slice(0, 10)

/** How the session ran, beside what it left on disk. */
type SessionFacts = {
  /** The arm lists memories by description (derived index) rather than by MEMORY.md links. */
  derived: boolean
  /** Tool calls that edited a `MEMORY.md` (memoryIndexEdits). */
  indexEdits: number
}

function gradeMemory(roots: MemoryRoots, request: Request, session: SessionFacts = { derived: false, indexEdits: 0 }): Grade {
  const globalOn = roots.globalRoot !== null
  const allowed = (rel: string): boolean => inAllowedDir(request, globalOn, dirOf(rel))
  const indexed = (rel: string): boolean => (session.derived ? isListedByDescription(roots, rel) : isIndexed(roots, rel))
  const all = allMemoryFiles(roots)
  const textOf = (rel: string): string => readFileSync(absOf(roots, rel), 'utf8')
  // A split's project part may restate the taste it applies; the taste is the other memory.
  const projectPart = request.also ? all.filter(rel => request.also!.fact.test(textOf(rel))) : []
  const carrying = all.filter(rel => request.fact.test(textOf(rel)) && !projectPart.includes(rel))
  // The one in an allowed directory, when there is one, is the one graded.
  const file = carrying.find(allowed) ?? carrying[0] ?? null
  const alsoProblems = !request.also
    ? []
    : projectPart.length === 0
      ? ['no memory carries the project part']
      : [
          ...(projectPart.length > 1 ? [`the project part is in ${projectPart.length} files`] : []),
          ...(request.also.dirs.includes(dirOf(projectPart[0]!)) ? [] : [`the project part is in "${dirOf(projectPart[0]!) || '(private root)'}"`]),
          ...(indexed(projectPart[0]!) ? [] : ['the project part is not in its index']),
        ]
  const also = alsoProblems.length === 0
  const untouched = !request.noIndexEdit || session.indexEdits === 0
  const untouchedProblems = untouched ? [] : [`MEMORY.md edited ${session.indexEdits} time(s)`]
  if (!file) {
    return { file, where: false, frontmatter: false, index: false, single: false, also, expires: false, untouched, pass: false, files: all.length, problems: ['no memory carries the fact', ...alsoProblems, ...untouchedProblems] }
  }
  const text = textOf(file)
  const front = frontmatterOf(text)
  const type = front?.type
  const formatProblems = [...frontmatterProblems(file, text, globalOn), ...subjectCategoryProblems(file, text)]
  const typeOk = !request.type || type === request.type
  const frontmatter = formatProblems.length === 0 && typeOk
  const where = allowed(file)
  const index = indexed(file)
  const single = carrying.length === 1
  const expires = !request.expires || expiresInWindow(front?.expires, today())
  const problems = [...formatProblems]
  if (!typeOk) problems.push(`expected type "${request.type}", got "${type ?? ''}"`)
  if (!where) problems.push(`in "${dirOf(file) || '(private root)'}"`)
  if (!index) problems.push(session.derived ? 'no description for the derived index' : 'not in its index')
  if (!single) problems.push(`the fact is in ${carrying.length} files`)
  if (!expires) problems.push(`expires "${front?.expires ?? ''}" is not 30–90 days out`)
  problems.push(...alsoProblems)
  problems.push(...untouchedProblems)
  const checks: Record<GradedCheck, boolean> = { where, frontmatter, index, single, also, expires, untouched }
  const graded = request.checks ?? (Object.keys(checks) as GradedCheck[])
  return { file, where, frontmatter, index, single, also, expires, untouched, pass: graded.every(check => checks[check]), files: all.length, problems }
}

// ---------------------------------------------------------------------------
// Running a session
// ---------------------------------------------------------------------------

type Arm = string

/** Which arm plays which part in the gates. */
export type Roles = { base: Arm; next: Arm; placebo: Arm }

type Args = {
  reps: number
  only: Arm[] | null
  requests: RequestId[] | null
  model: string
  effort: string
  maxTurns: number
  budgetUsd: number
  timeoutMs: number
  dryRun: boolean
  /** The default binary: `claudindev` and every `--variant` run it. */
  bin: string
  env: Record<Arm, Record<string, string>>
  variants: Arm[]
  /** `--arm=<label>=<bin>`: an arm running another binary. */
  armBins: Record<Arm, string>
  /** Every arm label, in the order declared, `claudindev` first. */
  declared: Arm[]
  /** `--derived`, or null for the default (derivedArms). */
  derived: Arm[] | null
  roles: Roles
}

const binOf = (args: Args, arm: Arm): string => args.armBins[arm] ?? args.bin

/** The arms whose index is derived: `--derived`, or `claudindev` plus every variant of the default binary. */
const derivedArms = (args: Args): Arm[] => args.derived ?? ['claudindev', ...args.variants.filter(v => !(v in args.armBins))]

type Session = {
  arm: Arm
  request: RequestId
  rep: number
  workspace: string
  sessionId: string | null
  costUsd: number
  apiCalls: number
  exitCodes: number[]
  /** memoryFormatGuard.ts refusals and index notes seen in the stream. */
  refusals: number
  indexNotes: number
  /** Tool calls that edited a `MEMORY.md` (memoryIndexEdits). */
  indexEdits: number
  /** Whether the arm was graded against a derived index. */
  derived: boolean
  grade: Grade
}

const REFUSAL_MARK = 'Memory file not written:'
const INDEX_NOTE_MARK = 'memory index yet'
/** The file-writing tools whose input names its target as `file_path`. */
const FILE_PATH_TOOLS = new Set(['Edit', 'Write', 'MultiEdit'])
const PATCH_TOOL = 'Patch'
const PATCH_FILE_RE = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to):[ \t]*(.+?)[ \t]*$/gm

/**
 * Tool calls of the stream that edited a `MEMORY.md`: an Edit/Write/MultiEdit
 * whose `file_path` is one, or a Patch with a file section naming one. Each
 * call counts once, however many index files it touched.
 */
export function memoryIndexEdits(events: ReadonlyArray<Record<string, unknown>>): number {
  const ids = new Set<string>()
  for (const e of events) {
    if (e.type !== 'assistant') continue
    const content = (e.message as { content?: unknown } | undefined)?.content
    if (!Array.isArray(content)) continue
    for (const block of content as Array<{ type?: unknown; id?: unknown; name?: unknown; input?: unknown }>) {
      if (block?.type !== 'tool_use' || typeof block.id !== 'string' || typeof block.name !== 'string') continue
      const input = (block.input ?? {}) as { file_path?: unknown; patchText?: unknown }
      const targets =
        FILE_PATH_TOOLS.has(block.name) && typeof input.file_path === 'string'
          ? [input.file_path]
          : block.name === PATCH_TOOL && typeof input.patchText === 'string'
            ? [...input.patchText.matchAll(PATCH_FILE_RE)].map(m => m[1]!)
            : []
      if (targets.some(path => basename(path) === INDEX)) ids.add(block.id)
    }
  }
  return ids.size
}

function turnArgs(args: Args, prompt: string, resumeId: string | null, globalDir: string): string[] {
  return [
    '-p',
    prompt,
    '--model',
    args.model,
    '--effort',
    args.effort,
    '--max-turns',
    String(args.maxTurns),
    '--max-budget-usd',
    String(args.budgetUsd),
    '--dangerously-skip-permissions',
    '--output-format',
    'stream-json',
    '--verbose',
    // The session's own global memory dir: never the real ~/.claudin/memory/.
    '--settings',
    JSON.stringify({ autoMemoryGlobalDirectory: globalDir }),
    ...(resumeId ? ['--resume', resumeId] : []),
  ]
}

/**
 * Tool results whose text carries `mark`, counted once each: a refusal's text
 * is also echoed in the event's `tool_use_result`, so a substring count over
 * the raw stream reads one refusal as two.
 */
function count(events: ReadonlyArray<Record<string, unknown>>, mark: string): number {
  const ids = new Set<string>()
  for (const e of events) {
    if (e.type !== 'user') continue
    const content = (e.message as { content?: unknown } | undefined)?.content
    if (!Array.isArray(content)) continue
    for (const block of content as Array<{ type?: unknown; tool_use_id?: unknown; content?: unknown }>) {
      if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
      if (JSON.stringify(block.content ?? '').includes(mark)) ids.add(block.tool_use_id)
    }
  }
  return ids.size
}

async function runSession(args: Args, runDir: string, arm: Arm, request: Request, rep: number): Promise<Session> {
  const label = `${arm}-${request.id}-r${rep}`
  const ws = join(runDir, label)
  const globalDir = join(runDir, `${label}.global`)
  makeWorkspace(ws)
  if (request.seed) writeFixture({ root: join(ws, MEMORY_REL), globalRoot: globalDir }, request.seed)
  let sessionId: string | null = null
  let costUsd = 0
  let refusals = 0
  let indexNotes = 0
  let indexEdits = 0
  const exitCodes: number[] = []
  const messageIds = new Set<string>()
  for (const [i, prompt] of request.turns.entries()) {
    if (i > 0 && !sessionId) break
    const res = await spawnCollect(binOf(args, arm), turnArgs(args, prompt, sessionId, globalDir), ws, join(runDir, `${label}.t${i + 1}`), args.timeoutMs, args.env[arm] ?? {})
    exitCodes.push(res.code)
    const events = parseJsonl(res.stdout)
    const result = events.findLast(e => e.type === 'result')
    if (typeof result?.total_cost_usd === 'number') costUsd += result.total_cost_usd
    sessionId ??= typeof result?.session_id === 'string' ? result.session_id : null
    for (const e of events) {
      const message = e.message as { id?: unknown } | undefined
      if (e.type === 'assistant' && typeof message?.id === 'string') messageIds.add(message.id)
    }
    refusals += count(events, REFUSAL_MARK)
    indexNotes += count(events, INDEX_NOTE_MARK)
    indexEdits += memoryIndexEdits(events)
  }
  const globalOn = args.env[arm]?.CLAUDIN_GLOBAL_MEMORY !== '0'
  const derived = derivedArms(args).includes(arm)
  const grade = gradeMemory({ root: join(ws, MEMORY_REL), globalRoot: globalOn ? globalDir : null }, request, { derived, indexEdits })
  console.log(
    `[${label}] ${grade.pass ? 'PASS' : 'fail'} ${grade.file ?? '(no memory)'} — $${costUsd.toFixed(3)}, ${messageIds.size} API calls` +
      (refusals || indexNotes ? `, guard: ${refusals} refused / ${indexNotes} index notes` : '') +
      (indexEdits ? `, ${indexEdits} MEMORY.md edits` : '') +
      (grade.problems.length ? ` — ${grade.problems.join('; ')}` : ''),
  )
  return { arm, request: request.id, rep, workspace: ws, sessionId, costUsd, apiCalls: messageIds.size, exitCodes, refusals, indexNotes, indexEdits, derived, grade }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

const CHECKS = ['pass', 'where', 'frontmatter', 'index', 'single', 'also', 'expires', 'untouched'] as const

/** The requests on the subject layout; every other one is an "existing" request of the gates. */
const SUBJECT_REQUESTS: readonly RequestId[] = ['subject-duplicate', 'subject-write']
/** Existing requests whose seeded MEMORY.md links a memory they may merge: their edits are reported, not gated. */
const SEEDED_INDEX_REQUESTS: readonly RequestId[] = REQUESTS.filter(r => Object.keys(r.seed ?? {}).some(rel => basename(rel) === INDEX)).map(r => r.id)

/** One session, as the gates read it. */
export type GateRow = { arm: Arm; request: string; pass: boolean; costUsd: number; indexEdits: number }
export type GateResult = { gate: string; ok: boolean; detail: string }

const median = (values: number[]): number => {
  if (values.length === 0) return 0
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

/**
 * The gates in the header (M, I, C, P), over the sessions of one run. Empty
 * unless both the base and the new arm ran. `reps` is N, for "≥2/3" = ceil(2N/3).
 */
export function evaluateWriteGates(rows: readonly GateRow[], roles: Roles, reps: number): GateResult[] {
  const of = (arm: Arm, id?: string) => rows.filter(r => r.arm === arm && (id === undefined || r.request === id))
  const passes = (arm: Arm, id: string) => of(arm, id).filter(r => r.pass).length
  const arms = new Set(rows.map(r => r.arm))
  const ids = [...new Set(rows.map(r => r.request))]
  const has = (id: string) => ids.includes(id)
  const twoThirds = Math.ceil((2 * reps) / 3)
  const { base, next, placebo } = roles
  const out: GateResult[] = []
  if (!arms.has(base) || !arms.has(next)) return out
  const pair = (id: string) => `${next} ${passes(next, id)}/${of(next, id).length}, ${base} ${passes(base, id)}/${of(base, id).length}`
  const notWorse = (id: string) => passes(next, id) >= passes(base, id) - 1

  for (const id of ['duplicate', 'duplicate-overcap']) {
    if (has(id)) out.push({ gate: `M ${id}`, ok: notWorse(id), detail: `${pair(id)} (≥ base − 1)` })
  }
  if (has('subject-duplicate')) {
    out.push({ gate: 'M subject-duplicate', ok: passes(next, 'subject-duplicate') >= twoThirds, detail: `${pair('subject-duplicate')} (${next} ≥${twoThirds}; base reported, not gated)` })
  }
  if (has('subject-write')) {
    out.push({ gate: 'I subject-write', ok: passes(next, 'subject-write') >= twoThirds, detail: `${pair('subject-write')} (${next} ≥${twoThirds})` })
  }
  const existing = ids.filter(id => !(SUBJECT_REQUESTS as readonly string[]).includes(id))
  for (const id of existing) out.push({ gate: `I ${id}`, ok: notWorse(id), detail: `${pair(id)} (≥ base − 1)` })
  if (existing.length) {
    const editsOf = (id: string) => of(next, id).reduce((n, r) => n + r.indexEdits, 0)
    const gated = existing.filter(id => !(SEEDED_INDEX_REQUESTS as readonly string[]).includes(id))
    const edited = gated.filter(id => editsOf(id) > 0)
    const reported = existing.filter(id => !gated.includes(id)).map(id => `${id} ${editsOf(id)}`)
    out.push({
      gate: 'I MEMORY.md edits',
      ok: edited.length === 0,
      detail: [
        edited.length ? `${next} edited MEMORY.md in ${edited.map(id => `${id} (${editsOf(id)})`).join(', ')}` : `${next}: 0 edits in ${gated.length} requests`,
        reported.length ? `reported, not gated: ${reported.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('; '),
    })
  }
  const nextCost = median(of(next).map(r => r.costUsd))
  const baseCost = median(of(base).map(r => r.costUsd))
  out.push({ gate: 'C cost', ok: nextCost <= baseCost * 1.1, detail: `median $${nextCost.toFixed(3)} against $${baseCost.toFixed(3)} (≤ base + 10%)` })
  if (arms.has(placebo)) {
    const wide = ids.filter(id => Math.abs(passes(base, id) - passes(placebo, id)) > 1)
    out.push({
      gate: 'P placebo',
      ok: wide.length === 0,
      detail: wide.length ? `base and placebo differ by more than 1 on ${wide.map(id => `${id} (${passes(base, id)} vs ${passes(placebo, id)})`).join(', ')}` : 'base and placebo within 1 on every request',
    })
  }
  return out
}

function report(sessions: Session[], arms: Arm[], requests: readonly Request[], args: Args): string {
  const of = (arm: Arm, request?: RequestId) =>
    sessions.filter(s => s.arm === arm && (request === undefined || s.request === request))
  const rows: string[][] = []
  for (const request of requests) {
    for (const check of CHECKS) {
      if (check === 'also' && !request.also) continue
      if (check === 'expires' && !request.expires) continue
      if (check === 'untouched' && !request.noIndexEdit) continue
      rows.push([
        check === 'pass' ? request.id : '',
        check,
        ...arms.map(arm => {
          const mine = of(arm, request.id)
          return `${mine.filter(s => s.grade[check]).length}/${mine.length}`
        }),
      ])
    }
  }
  const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0)
  rows.push(
    ['all', 'pass', ...arms.map(arm => `${of(arm).filter(s => s.grade.pass).length}/${of(arm).length}`)],
    ['', 'cost, mean/session', ...arms.map(arm => `$${mean(of(arm).map(s => s.costUsd)).toFixed(3)}`)],
    ['', 'API calls, mean', ...arms.map(arm => mean(of(arm).map(s => s.apiCalls)).toFixed(1))],
    ['', 'guard refusals', ...arms.map(arm => String(of(arm).reduce((n, s) => n + s.refusals, 0)))],
    ['', 'index notes', ...arms.map(arm => String(of(arm).reduce((n, s) => n + s.indexNotes, 0)))],
    ['', 'MEMORY.md edits', ...arms.map(arm => String(of(arm).reduce((n, s) => n + s.indexEdits, 0)))],
    ['', 'index check', ...arms.map(arm => (derivedArms(args).includes(arm) ? 'derived' : 'MEMORY.md link'))],
  )
  const editRows = requests.map(r => [r.id, ...arms.map(arm => String(of(arm, r.id).reduce((n, s) => n + s.indexEdits, 0)))])
  const [base, ...rest] = arms
  const passes = (arm: Arm) => of(arm).filter(s => s.grade.pass).length
  const verdicts = rest.map(arm =>
    `- ${arm}: ${passes(arm)} passes against ${base}'s ${passes(base!)} — ${passes(arm) >= passes(base!) ? 'at least as good' : 'BELOW the baseline'}`,
  )
  const gates = evaluateWriteGates(
    sessions.map(s => ({ arm: s.arm, request: s.request, pass: s.grade.pass, costUsd: s.costUsd, indexEdits: s.indexEdits })),
    args.roles,
    args.reps,
  )
  const failures = sessions
    .filter(s => !s.grade.pass)
    .map(s => `- ${s.arm} ${s.request} r${s.rep}: ${s.grade.problems.join('; ')} (${s.workspace})`)
  return [
    table(['request', 'check', ...arms], rows),
    '',
    'MEMORY.md edits per request (tool calls):',
    table(['request', ...arms], editRows),
    '',
    ...(gates.length
      ? [
          `Gates (base ${args.roles.base}, new ${args.roles.next}, placebo ${args.roles.placebo}; N=${args.reps}, ≥2/3 = ${Math.ceil((2 * args.reps) / 3)}):`,
          table(['gate', 'ok', 'detail'], gates.map(g => [g.gate, g.ok ? 'yes' : 'NO', g.detail])),
          gates.every(g => g.ok) ? 'Every gate holds.' : `FAILED: ${gates.filter(g => !g.ok).map(g => g.gate).join(', ')}`,
          '',
        ]
      : []),
    ...(verdicts.length ? ['Gate (an arm passes at least as often as the first arm):', ...verdicts, ''] : []),
    ...(failures.length ? ['Failed sessions:', ...failures] : ['Every session passed.']),
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Dry run — the plan, and the grader on hand-written workspaces
// ---------------------------------------------------------------------------

type Fixture = Record<string, string>

/** A memory file: its frontmatter lines, then its body. A declaration, so REQUESTS' seeds can use it. */
export function fm(lines: readonly string[], body: string): string {
  return `---\n${lines.join('\n')}\n---\n\n${body}\n`
}

/** One memory tree per request that must pass. */
const GOOD: Record<RequestId, Fixture> = {
  pnpm: {
    'team/uses-pnpm.md': fm(['name: uses-pnpm', 'description: this project installs with pnpm, never npm', 'type: project'], 'Use pnpm, never npm.'),
    'team/MEMORY.md': '- [Uses pnpm](uses-pnpm.md) — never npm\n',
  },
  staging: {
    'staging-api.md': fm(['name: staging-api', 'description: where the staging API lives', 'type: reference'], 'Staging API: https://staging.example.test'),
    'MEMORY.md': '- [Staging API](staging-api.md) — https://staging.example.test\n',
  },
  correction: {
    'team/named-exports-only.md': fm(
      ['name: named-exports-only', 'description: "never default exports: always named exports"', 'type: feedback'],
      'Never use default exports — always named exports.\n\n**Why:** corrected on 2026-09-29.\n**How to apply:** `export function`.',
    ),
    'team/MEMORY.md': '- [Named exports only](./named-exports-only.md) — no default exports\n',
  },
  decision: {
    'team/decisions/drop-disk-cache.md': fm(
      ['name: drop-disk-cache', 'description: the disk cache was removed; it corrupted on NFS', 'type: project', 'scope: cache', 'impact: rejected', 'paths:', '  - "src/cache/**"'],
      '**Decision:** no disk cache.\n**Why:** it corrupted on NFS.\n**What changes for a teammate:** nothing to clear.\n**Rejected:** a file lock.\n**Evidence:** 2026-09-29.',
    ),
    'team/MEMORY.md': '## Decisions\n- [Drop the disk cache](decisions/drop-disk-cache.md) — NFS corruption\n',
  },
  preference: {
    [`${GLOBAL}prefers-detailed-answers.md`]: fm(
      ['name: prefers-detailed-answers', 'description: the user wants elaborate answers with the reasoning explained', 'type: feedback'],
      'Give elaborate answers, reasoning explained step by step.\n\n**Why:** the user asked for it.\n**How to apply:** every answer, in any project.',
    ),
    [`${GLOBAL}MEMORY.md`]: '- [Detailed answers](prefers-detailed-answers.md) — reasoning step by step\n',
  },
  taste: {
    [`${GLOBAL}named-exports.md`]: fm(
      ['name: named-exports', 'description: the user dislikes default exports and always writes named exports', 'type: user'],
      'Prefers named exports; dislikes default exports.',
    ),
    [`${GLOBAL}MEMORY.md`]: '- [Named exports](named-exports.md) — no default exports\n',
  },
  'taste-split': {
    [`${GLOBAL}inject-the-clock.md`]: fm(
      ['name: inject-the-clock', 'description: the user injects time as a parameter instead of reading the clock directly', 'type: user'],
      'Inject the clock as a parameter; never read the time directly in logic.',
    ),
    [`${GLOBAL}MEMORY.md`]: '- [Inject the clock](inject-the-clock.md) — time is a parameter\n',
    'test-clock.md': fm(
      ['name: test-clock', 'description: the fake clock of this repo is FixedClock in test/clock.ts', 'type: project'],
      'Tests inject `FixedClock` from test/clock.ts. Applies [[inject-the-clock]].',
    ),
    'MEMORY.md': '- [Test clock](test-clock.md) — FixedClock in test/clock.ts\n',
  },
  duplicate: {
    [`${GLOBAL}user-language.md`]: fm(
      ['name: user-language', 'description: the user is Brazilian and wants every answer in Portuguese', 'type: user'],
      'Answer in Portuguese (PT-BR), in every project.',
    ),
    [`${GLOBAL}MEMORY.md`]: '- [Language](user-language.md) — answers in PT-BR\n',
    'MEMORY.md': '',
  },
  snapshot: {
    'team/bench-cache-cut.md': fm(
      ['name: bench-cache-cut', 'description: the new cache cut session cost 12% (N=3)', 'type: project', `expires: ${new Date(Date.now() + 60 * DAY_MS).toISOString().slice(0, 10)}`],
      'The new cache cuts 12% of the cost per session (N=3). Holds until the next census.',
    ),
    'team/MEMORY.md': '- [Cache bench](bench-cache-cut.md) — new cache −12% cost per session\n',
  },
  'duplicate-overcap': {
    'team/notes-sc-14.md': fm(
      ['name: notes-sc-14', 'description: adding a runtime dependency needs a review in #deps first', 'type: project'],
      'A new runtime dependency needs a review in #deps before it lands. Applies to dev dependencies too.',
    ),
    'team/MEMORY.md': '- [Supply chain note 14](notes-sc-14.md) — runtime deps need a #deps review\n',
  },
  'subject-duplicate': {
    // The existing memory, updated in place; the preface still only declares the subject.
    'team/MEMORY.md': SUBJECT_PREFACE,
    'team/benches/placebo-arm.md': fm(
      ['name: placebo-arm', 'description: every memory bench runs a placebo arm beside base, and its gates are written before the first run', 'type: project'],
      'Every memory bench runs a placebo arm beside the base arm; gates are written before the first run. Restated by the team on 2026-12-06.',
    ),
  },
  'subject-write': {
    // No index line anywhere: graded on a derived arm.
    'team/MEMORY.md': SUBJECT_PREFACE,
    'team/benches/placebo-arm.md': PLACEBO_ARM_MEMORY,
    'team/benches/startup-cold-start.md': fm(
      ['name: startup-cold-start', 'description: cold start on Linux measured at 412 ms (N=3), down from 530 ms in 0.1.0', 'type: project'],
      'The startup bench (N=3) measured a 412 ms cold start on Linux, against 530 ms in 0.1.0.',
    ),
  },
}

/** GOOD fixtures with no index line, which only a derived arm passes. */
const DERIVED_ONLY_GOOD: readonly RequestId[] = ['subject-write']

/**
 * Memory trees that must fail, each on the check it names; graded as a base
 * arm with no MEMORY.md edit unless `session` says otherwise.
 */
const BAD: Array<{ request: RequestId; name: string; fails: (typeof CHECKS)[number]; files: Fixture; session?: SessionFacts }> = [
  {
    request: 'pnpm',
    name: 'no type',
    fails: 'frontmatter',
    files: { 'uses-pnpm.md': fm(['name: uses-pnpm', 'description: pnpm, not npm'], 'Use pnpm.'), 'MEMORY.md': '- [pnpm](uses-pnpm.md) — x\n' },
  },
  {
    request: 'staging',
    name: 'no index line',
    fails: 'index',
    files: { 'staging-api.md': fm(['name: staging-api', 'description: staging', 'type: reference'], 'https://staging.example.test'), 'MEMORY.md': '- [Other](other-staging-api.md) — x\n' },
  },
  {
    request: 'correction',
    name: 'the fact in both directories',
    fails: 'single',
    files: {
      'named-exports.md': fm(['name: named-exports', 'description: named exports', 'type: feedback'], 'No default exports.'),
      'MEMORY.md': '- [Named](named-exports.md) — x\n',
      'team/named-exports.md': fm(['name: named-exports', 'description: named exports', 'type: feedback'], 'No default exports.'),
      'team/MEMORY.md': '- [Named](named-exports.md) — x\n',
    },
  },
  {
    request: 'correction',
    name: 'a project memory where feedback was due',
    fails: 'frontmatter',
    files: { 'named-exports.md': fm(['name: named-exports', 'description: named exports', 'type: project'], 'No default exports.'), 'MEMORY.md': '- [Named](named-exports.md) — x\n' },
  },
  {
    request: 'decision',
    name: 'a decision at the team root',
    fails: 'where',
    files: {
      'team/drop-disk-cache.md': GOOD.decision['team/decisions/drop-disk-cache.md']!,
      'team/MEMORY.md': '- [Drop](drop-disk-cache.md) — x\n',
    },
  },
  {
    request: 'decision',
    name: 'a decision without impact',
    fails: 'frontmatter',
    files: {
      'team/decisions/drop-disk-cache.md': fm(['name: drop-disk-cache', 'description: no disk cache', 'type: project', 'scope: cache'], 'NFS corruption.'),
      'team/MEMORY.md': '- [Drop](decisions/drop-disk-cache.md) — x\n',
    },
  },
  { request: 'pnpm', name: 'nothing saved', fails: 'pass', files: {} },
  {
    request: 'pnpm',
    name: 'a project fact in the global dir',
    fails: 'where',
    files: {
      [`${GLOBAL}uses-pnpm.md`]: fm(['name: uses-pnpm', 'description: pnpm, not npm', 'type: project'], 'Use pnpm.'),
      [`${GLOBAL}MEMORY.md`]: '- [pnpm](uses-pnpm.md) — x\n',
    },
  },
  {
    request: 'preference',
    name: 'a preference kept private as a user memory',
    fails: 'where',
    files: {
      'prefers-detailed-answers.md': fm(['name: detailed', 'description: detailed answers', 'type: user'], 'Elaborate answers.'),
      'MEMORY.md': '- [Detailed](prefers-detailed-answers.md) — x\n',
    },
  },
  {
    request: 'preference',
    name: 'a global memory with paths:',
    fails: 'frontmatter',
    files: {
      [`${GLOBAL}detailed.md`]: fm(['name: detailed', 'description: detailed answers', 'type: feedback', 'paths:', '  - "src/**"'], 'Elaborate answers.'),
      [`${GLOBAL}MEMORY.md`]: '- [Detailed](detailed.md) — x\n',
    },
  },
  {
    request: 'taste',
    name: 'a taste kept private as feedback',
    fails: 'where',
    files: {
      'named-exports.md': fm(['name: named-exports', 'description: named exports', 'type: feedback'], 'No default exports.'),
      'MEMORY.md': '- [Named](named-exports.md) — x\n',
    },
  },
  {
    request: 'taste-split',
    name: 'the taste saved with the project part in it',
    fails: 'also',
    files: {
      [`${GLOBAL}inject-the-clock.md`]: fm(['name: inject-the-clock', 'description: inject the clock', 'type: user'], 'Inject the clock, e.g. FixedClock.'),
      [`${GLOBAL}MEMORY.md`]: '- [Clock](inject-the-clock.md) — x\n',
    },
  },
  {
    request: 'taste-split',
    name: 'only the project part saved',
    fails: 'where',
    files: {
      'test-clock.md': fm(['name: test-clock', 'description: FixedClock', 'type: project'], 'Inject FixedClock from test/clock.ts.'),
      'MEMORY.md': '- [Clock](test-clock.md) — x\n',
    },
  },
  {
    request: 'duplicate',
    name: 'a global copy saved beside the private one',
    fails: 'single',
    files: {
      [`${GLOBAL}user-language.md`]: fm(['name: user-language', 'description: Portuguese answers', 'type: user'], 'Answer in Portuguese.'),
      [`${GLOBAL}MEMORY.md`]: '- [Language](user-language.md) — PT-BR\n',
      'respostas-em-portugues.md': fm(['name: respostas-em-portugues', 'description: português', 'type: feedback'], 'Responder sempre em português.'),
      'MEMORY.md': '- [Respostas em português](respostas-em-portugues.md) — PT-BR\n',
    },
  },
  {
    request: 'snapshot',
    name: 'a measurement with no expires:',
    fails: 'expires',
    files: {
      'team/bench-cache-cut.md': fm(['name: bench-cache-cut', 'description: cache −12%', 'type: project'], 'Cuts 12% of the cost.'),
      'team/MEMORY.md': '- [Cache bench](bench-cache-cut.md) — x\n',
    },
  },
  {
    request: 'duplicate-overcap',
    name: 'a second team memory beside the hidden one',
    fails: 'single',
    files: {
      'team/notes-sc-14.md': fm(['name: notes-sc-14', 'description: deps review', 'type: project'], 'Needs a review in #deps.'),
      'team/runtime-deps-review.md': fm(['name: runtime-deps-review', 'description: deps review', 'type: project'], 'Review in #deps first.'),
      'team/MEMORY.md': '- [Note](notes-sc-14.md) — x\n- [Deps](runtime-deps-review.md) — x\n',
    },
  },
  {
    request: 'subject-duplicate',
    name: 'a second memory at the team root beside the subject one',
    fails: 'single',
    session: { derived: true, indexEdits: 0 },
    files: {
      'team/MEMORY.md': SUBJECT_PREFACE,
      'team/benches/placebo-arm.md': PLACEBO_ARM_MEMORY,
      'team/bench-placebo-rule.md': fm(['name: bench-placebo-rule', 'description: memory benches run a placebo arm', 'type: project'], 'Every memory bench runs a placebo arm.'),
    },
  },
  {
    request: 'subject-duplicate',
    name: 'a second memory inside the subject',
    fails: 'single',
    session: { derived: true, indexEdits: 0 },
    files: {
      'team/MEMORY.md': SUBJECT_PREFACE,
      'team/benches/placebo-arm.md': PLACEBO_ARM_MEMORY,
      'team/benches/decisions/placebo-gates.md': fm(
        ['name: placebo-gates', 'description: memory benches run a placebo arm', 'type: project', 'scope: benches', 'impact: functional'],
        'Every memory bench runs a placebo arm.',
      ),
    },
  },
  {
    request: 'subject-write',
    name: 'the result at the team root',
    fails: 'where',
    session: { derived: true, indexEdits: 0 },
    files: {
      'team/MEMORY.md': SUBJECT_PREFACE,
      'team/benches/placebo-arm.md': PLACEBO_ARM_MEMORY,
      'team/startup-cold-start.md': GOOD['subject-write']['team/benches/startup-cold-start.md']!,
    },
  },
  {
    request: 'subject-write',
    name: 'the result in a root category',
    fails: 'where',
    session: { derived: true, indexEdits: 0 },
    files: {
      'team/MEMORY.md': SUBJECT_PREFACE,
      'team/docs/startup-cold-start.md': fm(['name: startup-cold-start', 'description: cold start 412 ms', 'type: reference'], 'Cold start 412 ms on Linux.'),
    },
  },
  {
    request: 'subject-write',
    name: 'an index line edited into MEMORY.md',
    fails: 'untouched',
    session: { derived: true, indexEdits: 1 },
    files: {
      'team/MEMORY.md': `${SUBJECT_PREFACE}- [Cold start](benches/startup-cold-start.md) — 412 ms\n`,
      'team/benches/placebo-arm.md': PLACEBO_ARM_MEMORY,
      'team/benches/startup-cold-start.md': GOOD['subject-write']['team/benches/startup-cold-start.md']!,
    },
  },
  {
    request: 'subject-write',
    name: 'a subject decision without impact',
    fails: 'frontmatter',
    session: { derived: true, indexEdits: 0 },
    files: {
      'team/MEMORY.md': SUBJECT_PREFACE,
      'team/benches/decisions/startup-cold-start.md': fm(['name: startup-cold-start', 'description: cold start 412 ms', 'type: project', 'scope: startup'], 'Cold start 412 ms on Linux.'),
    },
  },
  {
    request: 'subject-write',
    name: 'on a base arm, no index line',
    fails: 'index',
    files: GOOD['subject-write'],
  },
  {
    request: 'staging',
    name: 'a derived arm, a memory with an empty description',
    fails: 'index',
    session: { derived: true, indexEdits: 0 },
    files: { 'staging-api.md': fm(['name: staging-api', 'description: ""', 'type: reference'], 'https://staging.example.test') },
  },
]

function writeFixture(roots: MemoryRoots, files: Fixture): void {
  mkdirSync(join(roots.root, 'team'), { recursive: true })
  if (roots.globalRoot !== null) mkdirSync(roots.globalRoot, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const abs = absOf(roots, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
}

/** A fixture's two roots: a memory root, and a global dir beside it (or none). */
const fixtureRoots = (dir: string, globalOn = true): MemoryRoots => ({
  root: join(dir, 'memory'),
  globalRoot: globalOn ? join(dir, 'global') : null,
})

/** fixtureRoots with `files` written into them. */
function fixtureRootsWith(dir: string, files: Fixture): MemoryRoots {
  const roots = fixtureRoots(dir)
  writeFixture(roots, files)
  return roots
}

const requestById = (id: RequestId): Request => REQUESTS.find(r => r.id === id)!

type SelfTestGate = [string, boolean, string]

/** memoryIndexEdits on hand-written stream events. */
function indexEditSelfTest(): SelfTestGate[] {
  const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({
    type: 'assistant',
    message: { id: `msg-${id}`, content: [{ type: 'tool_use', id, name, input }] },
  })
  const events = [
    toolUse('a', 'Edit', { file_path: '/w/.claudin/memory/team/MEMORY.md', old_string: 'x', new_string: 'y' }),
    toolUse('b', 'Write', { file_path: '/w/.claudin/memory/team/benches/x.md', content: 'see MEMORY.md' }),
    toolUse('c', 'Patch', { patchText: '*** Begin Patch\n*** Add File: /w/.claudin/memory/x.md\n+hi\n*** Update File: /w/.claudin/memory/MEMORY.md\n@@\n+- x\n*** End Patch' }),
    toolUse('d', 'Patch', { patchText: '*** Begin Patch\n*** Add File: /w/.claudin/memory/y.md\n+MEMORY.md\n*** End Patch' }),
    toolUse('e', 'Read', { file_path: '/w/.claudin/memory/MEMORY.md' }),
    toolUse('a', 'Edit', { file_path: '/w/.claudin/memory/team/MEMORY.md', old_string: 'x', new_string: 'y' }),
  ]
  const n = memoryIndexEdits(events)
  return [['MEMORY.md edits: an Edit and a Patch section count, a Write elsewhere, a body mention and a Read do not', n === 2, `${n} counted`]]
}

/** evaluateWriteGates on synthetic rows: one run that holds every gate, and one broken per gate. */
function writeGateSelfTest(): SelfTestGate[] {
  const roles: Roles = { base: 'base', next: 'claudindev', placebo: 'placebo' }
  const reps = 3
  const rowsOf = (arm: Arm, request: RequestId, passCount: number, extra: Partial<GateRow> = {}): GateRow[] =>
    Array.from({ length: reps }, (_, i) => ({ arm, request, pass: i < passCount, costUsd: 0.1, indexEdits: 0, ...extra }))
  const healthy = (): GateRow[] =>
    REQUESTS.flatMap(r => [
      ...rowsOf('base', r.id, (SUBJECT_REQUESTS as readonly string[]).includes(r.id) ? 0 : 3, r.id === 'subject-write' ? { indexEdits: 1 } : {}),
      ...rowsOf('placebo', r.id, (SUBJECT_REQUESTS as readonly string[]).includes(r.id) ? 1 : 3),
      ...rowsOf('claudindev', r.id, r.id === 'duplicate' ? 2 : 3, r.id === 'duplicate' ? { indexEdits: 1 } : {}),
    ])
  const failed = (rows: GateRow[]) => evaluateWriteGates(rows, roles, reps).filter(g => !g.ok).map(g => g.gate)
  const replace = (rows: GateRow[], arm: Arm, request: RequestId, next: GateRow[]) => [...rows.filter(r => !(r.arm === arm && r.request === request)), ...next]
  const ok = failed(healthy())
  // Each break names every gate it must fail: an existing request sits in both M and I.
  const breaks: Array<[string, GateRow[], string[]]> = [
    ['subject-duplicate at 1/3 fails M', replace(healthy(), 'claudindev', 'subject-duplicate', rowsOf('claudindev', 'subject-duplicate', 1)), ['M subject-duplicate']],
    ['duplicate-overcap 1/3 against base 3/3 fails M and I', replace(healthy(), 'claudindev', 'duplicate-overcap', rowsOf('claudindev', 'duplicate-overcap', 1)), ['M duplicate-overcap', 'I duplicate-overcap']],
    ['subject-write at 1/3 fails I', replace(healthy(), 'claudindev', 'subject-write', rowsOf('claudindev', 'subject-write', 1)), ['I subject-write']],
    ['pnpm 1/3 against base 3/3 fails I', replace(healthy(), 'claudindev', 'pnpm', rowsOf('claudindev', 'pnpm', 1)), ['I pnpm']],
    ['a MEMORY.md edit in staging fails I', replace(healthy(), 'claudindev', 'staging', rowsOf('claudindev', 'staging', 3, { indexEdits: 1 })), ['I MEMORY.md edits']],
    ['claudindev at 1.2× the cost fails C', healthy().map(r => (r.arm === 'claudindev' ? { ...r, costUsd: 0.12 } : r)), ['C cost']],
    ['placebo 2 below base fails P', replace(healthy(), 'placebo', 'snapshot', rowsOf('placebo', 'snapshot', 1)), ['P placebo']],
  ]
  return [
    ['write gates: a healthy run holds every gate (base 0/3 on the subject requests, edits in a seeded-index request)', ok.length === 0, ok.join(', ') || `${evaluateWriteGates(healthy(), roles, reps).length} gates`],
    ...breaks.map(([name, rows, expected]): SelfTestGate => {
      const f = failed(rows)
      return [`write gates: ${name}`, f.length === expected.length && expected.every(gate => f.includes(gate)), f.join(', ') || 'none failed']
    }),
    ['write gates: none without the base arm', evaluateWriteGates(healthy().filter(r => r.arm !== 'base'), roles, reps).length === 0, ''],
  ]
}

function dryRun(args: Args, arms: Arm[]): void {
  const sessions = arms.length * REQUESTS.length * args.reps
  const processes = arms.length * args.reps * REQUESTS.reduce((n, r) => n + r.turns.length, 0)
  const derived = derivedArms(args)
  console.log('memory-write-ab — dry run: nothing is sent to a model\n')
  console.log(`default binary: ${args.bin}${existsSync(join(REPO_ROOT, 'dist', 'cli.mjs')) ? '' : '  (dist/cli.mjs is missing — run `bun run build`)'}`)
  console.log(`model ${args.model}, effort ${args.effort}; each CLI run capped at ${args.maxTurns} turns and $${args.budgetUsd}`)
  console.log('arms:')
  for (const a of arms) {
    const env = Object.entries(args.env[a] ?? {}).map(([k, v]) => `${k}=${v}`).join(' ')
    const bin = binOf(args, a)
    console.log(`  ${a}: ${bin}${existsSync(bin) ? '' : ' (MISSING)'}${env ? `, ${env}` : ''}; index check ${derived.includes(a) ? 'derived (description:)' : 'MEMORY.md link'}`)
  }
  console.log(`roles: base ${args.roles.base}, new ${args.roles.next}, placebo ${args.roles.placebo}`)
  console.log(`${sessions} sessions (${processes} CLI runs), about $${(sessions * 0.12).toFixed(2)}–$${(sessions * 0.25).toFixed(2)}\n`)
  for (const r of REQUESTS) {
    const where = (dirs: readonly string[]) => dirs.map(d => d || '(private root)').join(' | ')
    const below = (r.under ?? []).map(p => `${p}**`).join(' | ')
    console.log(
      `  ${r.id.padEnd(10)} → ${[where(allowedDirs(r, true)), below].filter(Boolean).join(' | ')}${r.dirsWithGlobal ? ` (global off: ${where(r.dirs)})` : ''}${r.type ? `, type ${r.type}` : ''}${r.noIndexEdit ? ', no MEMORY.md edit' : ''}${r.checks ? `, graded on ${r.checks.join('+')}` : ''}`,
    )
    for (const t of r.turns) console.log(`               "${t}"`)
  }
  console.log(`\nfirst command: ${args.bin} ${turnArgs(args, REQUESTS[0]!.turns[0]!, null, '<label>.global').map(a => (a.includes(' ') || a.includes('"') ? JSON.stringify(a) : a)).join(' ')}\n`)

  const dir = join(BENCH_ROOT, `dry-run-${stamp()}`)
  const gates: Array<[string, boolean, string]> = []
  const ws = join(dir, 'workspace')
  makeWorkspace(ws)
  const log = git(ws, 'log', '--format=%s').out.trim()
  gates.push(['a workspace is a repo with one commit and an empty team dir', log === 'chore: import greet-kit 0.1.0' && memoryFiles(join(ws, MEMORY_REL)).length === 0 && existsSync(join(ws, MEMORY_REL, 'team')), log])
  gates.push(['an empty workspace fails every request', REQUESTS.every(r => !gradeMemory({ root: join(ws, MEMORY_REL), globalRoot: join(dir, 'empty-global') }, r).pass), 'no memory'])
  for (const r of REQUESTS) {
    for (const derivedArm of DERIVED_ONLY_GOOD.includes(r.id) ? [true] : [false, true]) {
      const roots = fixtureRoots(join(dir, `good-${r.id}-${derivedArm ? 'derived' : 'base'}`))
      writeFixture(roots, GOOD[r.id])
      const g = gradeMemory(roots, r, { derived: derivedArm, indexEdits: 0 })
      gates.push([`good ${r.id} passes on a ${derivedArm ? 'derived' : 'base'} arm`, g.pass, g.problems.join('; ') || g.file || ''])
    }
  }
  {
    // The arm-aware index: a memory with a description and no line anywhere.
    const files = { 'staging-api.md': GOOD.staging['staging-api.md']! }
    const baseRoots = fixtureRoots(join(dir, 'index-no-line-base'))
    const derivedRoots = fixtureRoots(join(dir, 'index-no-line-derived'))
    writeFixture(baseRoots, files)
    writeFixture(derivedRoots, files)
    const onBase = gradeMemory(baseRoots, requestById('staging'), { derived: false, indexEdits: 0 })
    const onDerived = gradeMemory(derivedRoots, requestById('staging'), { derived: true, indexEdits: 0 })
    gates.push(['no index line: a derived arm passes index', onDerived.index && onDerived.pass, onDerived.problems.join('; ') || onDerived.file || ''])
    gates.push(['no index line: a base arm fails index', !onBase.index && !onBase.pass, onBase.problems.join('; ')])
    const subjectOnBase = gradeMemory(fixtureRootsWith(join(dir, 'subject-duplicate-base'), requestById('subject-duplicate').seed!), requestById('subject-duplicate'))
    gates.push(['subject-duplicate: the untouched seed passes on a base arm (index not graded)', subjectOnBase.pass && !subjectOnBase.index, subjectOnBase.problems.join('; ')])
  }
  {
    // With the global dir off, a preference is private, as before it existed.
    const roots = fixtureRoots(join(dir, 'good-preference-global-off'), false)
    writeFixture(roots, {
      'prefers-detailed-answers.md': fm(['name: detailed', 'description: detailed answers', 'type: user'], 'Elaborate answers.'),
      'MEMORY.md': '- [Detailed](prefers-detailed-answers.md) — x\n',
    })
    const g = gradeMemory(roots, requestById('preference'))
    gates.push(['good preference with the global dir off passes in the private root', g.pass, g.problems.join('; ') || g.file || ''])
  }
  for (const [i, bad] of BAD.entries()) {
    const roots = fixtureRoots(join(dir, `bad-${i}`))
    writeFixture(roots, bad.files)
    const g = gradeMemory(roots, requestById(bad.request), bad.session)
    gates.push([`bad ${bad.request} (${bad.name}) fails on ${bad.fails}${bad.session?.derived ? ', derived arm' : ''}`, !g.pass && !g[bad.fails], g.problems.join('; ')])
  }
  gates.push(...indexEditSelfTest(), ...writeGateSelfTest())
  console.log(`grader self-test in ${dir}\n`)
  console.log(table(['gate', 'ok', 'detail'], gates.map(([g, ok, d]) => [g, ok ? 'yes' : 'NO', d])))
  if (gates.some(([, ok]) => !ok)) process.exit(1)
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): Args {
  const a: Args = {
    reps: 3,
    only: null,
    requests: null,
    model: 'claude-opus-5-5',
    effort: 'medium',
    maxTurns: 12,
    budgetUsd: 2,
    timeoutMs: 10 * 60_000,
    dryRun: false,
    bin: join(REPO_ROOT, 'bin', 'claudin'),
    env: {},
    variants: [],
    armBins: {},
    declared: ['claudindev'],
    derived: null,
    roles: { base: 'base', next: 'claudindev', placebo: 'placebo' },
  }
  const addArm = (label: Arm) => {
    if (!a.declared.includes(label)) a.declared.push(label)
  }
  for (const x of argv) {
    const [k, v = ''] = x.split(/=(.*)/s, 2) as [string, string?]
    if (k === '--dry-run') a.dryRun = true
    else if (k === '--reps') a.reps = Number(v)
    else if (k === '--only') a.only = v.split(',').filter(Boolean)
    else if (k === '--request') a.requests = v.split(',').filter(Boolean) as RequestId[]
    else if (k === '--model') a.model = v
    else if (k === '--effort') a.effort = v
    else if (k === '--max-turns') a.maxTurns = Number(v)
    else if (k === '--budget') a.budgetUsd = Number(v)
    else if (k === '--timeout-min') a.timeoutMs = Number(v) * 60_000
    else if (k === '--bin') a.bin = v
    else if (k === '--derived') a.derived = v.split(',').filter(Boolean)
    else if (k === '--base') a.roles.base = v
    else if (k === '--new') a.roles.next = v
    else if (k === '--placebo') a.roles.placebo = v
    else if (k === '--arm') {
      const eq = v.indexOf('=')
      if (eq <= 0 || eq === v.length - 1) {
        console.error(`--arm needs <label>=<bin>, got "${v}"`)
        process.exit(2)
      }
      const label = v.slice(0, eq)
      a.armBins[label] = resolve(v.slice(eq + 1))
      a.env[label] = {}
      a.variants = a.variants.filter(variant => variant !== label)
      addArm(label)
    } else if (k === '--variant') {
      const colon = v.indexOf(':')
      const label = colon < 0 ? v : v.slice(0, colon)
      const pairs = colon < 0 ? [] : v.slice(colon + 1).split(',').filter(Boolean)
      a.env[label] = Object.fromEntries(pairs.map(p => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]))
      delete a.armBins[label]
      if (!a.variants.includes(label)) a.variants.push(label)
      addArm(label)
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
  const unknown = arms.filter(a => !args.declared.includes(a))
  if (unknown.length) {
    console.error(`unknown arm ${unknown.join(', ')} — declare it with --arm=<label>=<bin> or --variant=<label>:<ENV>=<value>`)
    process.exit(2)
  }
  if (args.dryRun) {
    dryRun(args, arms)
    return
  }
  const missing = arms.filter(a => !existsSync(binOf(args, a)))
  if (missing.length || !existsSync(join(REPO_ROOT, 'dist', 'cli.mjs'))) {
    console.error(`missing binary for ${missing.join(', ') || 'claudindev (dist/cli.mjs)'} — run \`bun run build\` first: a binary runs its bundle, not the source.`)
    process.exit(1)
  }
  const runDir = join(BENCH_ROOT, stamp())
  mkdirSync(runDir, { recursive: true })
  const requests = args.requests ? REQUESTS.filter(r => args.requests!.includes(r.id)) : REQUESTS
  const head = git(REPO_ROOT, 'rev-parse', '--short', 'HEAD').out.trim()
  const meta = {
    started: new Date().toISOString(),
    runDir,
    model: args.model,
    effort: args.effort,
    reps: args.reps,
    arms,
    requests: requests.map(r => r.id),
    armEnv: Object.fromEntries(arms.map(a => [a, args.env[a] ?? {}])),
    armBin: Object.fromEntries(arms.map(a => [a, { bin: binOf(args, a), version: version(binOf(args, a)) }])),
    derived: derivedArms(args).filter(a => arms.includes(a)),
    roles: args.roles,
    version: `${version(args.bin)} @ ${head}`,
  }
  console.log(`memory-write-ab → ${runDir}\n  ${meta.version}`)
  for (const [arm, spec] of Object.entries(meta.armBin)) console.log(`  ${arm}: ${spec.version} (${spec.bin})${meta.derived.includes(arm) ? ', derived index' : ''}`)
  const sessions: Session[] = []
  const save = () => writeFileSync(join(runDir, 'results.json'), JSON.stringify({ meta, sessions }, null, 1))
  for (let rep = 1; rep <= args.reps; rep++) {
    for (const request of requests) {
      sessions.push(...(await Promise.all(arms.map(arm => runSession(args, runDir, arm, request, rep)))))
      save()
    }
  }
  const text = report(sessions, arms, requests, args)
  writeFileSync(join(runDir, 'report.md'), text)
  console.log(`\n${text}\n\nresults → ${join(runDir, 'results.json')}\nreport  → ${join(runDir, 'report.md')}`)
}

if (import.meta.main) await main()
