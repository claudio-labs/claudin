#!/usr/bin/env bun
/**
 * Read-credit E2E — the two read features of perf/cat-read-and-batch-read (the Bash
 * credit behind its flags; the batch Read on by default, `=0` its killswitch),
 * driven through the BUILT bundle (bin/claudin → dist/cli.mjs) by a scripted mock
 * model. Zero real API calls. Plan: .claudin/plans/composed-squishing-twilight.md,
 * "Verificação" → E2E.
 *
 * A local mock answers every /v1/messages POST (ANTHROPIC_BASE_URL), the way
 * resume-wire-probe.ts does. It keeps no turn counter: for a main-loop request it
 * reads the last user message — the phase's prompt token, or the tool_result of a
 * tool_use it issued — and answers with the next step of the phase's script. Any
 * other request (title, forks, side queries) gets "ok". The checks read what the
 * CLI sent back in those tool_results — text and is_error, what a model would see —
 * and the files on disk after each phase.
 *
 *   1. credit on  — CLAUDIN_BASH_READ_LANE=1 CLAUDIN_BASH_READ_CREDIT=1
 *      p1: Bash `cat a.ts b.ts` → Patch a.ts → text; p2 (--resume): Patch b.ts → text
 *   2. credit off — p1 as in 1; the Patch is refused as never read (and not resent);
 *      p2 (--resume): Patch b.ts is refused too — the control that makes 1's p2 mean
 *      "rebuilt from the transcript" rather than "a resumed process lets it through"
 *   3. batch on   — the default: CLAUDIN_READ_MULTI unset
 *      p1: Read file_paths [a.ts, b.ts] → Patch b.ts → text; p2 (--resume): Patch a.ts → text
 *   4. batch off  — CLAUDIN_READ_MULTI=0, the killswitch: Read file_paths → the strict schema refuses it
 *   5. hooks      — the default, with a PreToolUse hook on Read that denies any path ending
 *      in `.secret` and a PostToolUse hook on Read that logs the tool_input.file_path it gets
 *      (settings.json in the scenario's config dir). p1: Read [a.ts, b.secret] → denied,
 *      naming b.secret; Read [a.ts, b.ts] → both read, and the post log holds each path once,
 *      one per line, with no `file_paths` — hooks see a batch as one Read per file
 *
 * Scenarios 6-10 are CLAUDIN_READ_GLOBS=1, a glob in `file_paths` that
 * FileReadTool.resolveInput expands (readGlobs.ts; plan
 * .claudin/plans/synchronous-conjuring-creek.md, lever 2). Their workspace is a git
 * repo, which is what makes ripgrep, and so the expansion, respect .gitignore. It
 * holds src/one.ts, src/two.ts and src/gen.ts, which .gitignore lists.
 *
 *   6. globs on       — p1: Read file_paths ["src/*.ts"], relative → a section for one.ts
 *      and two.ts in path order, none for gen.ts → Patch src/one.ts → text
 *   7. globs resumed  — p1: Read ["src/*.ts"], which the transcript keeps as sent; then
 *      src/three.ts is written. p2 (--resume): Patch src/two.ts → text, its section
 *      credited back under the glob; Patch src/three.ts, which the glob matches but p1's
 *      result cannot have shown → refused
 *   8. globs outside  — Read ["/etc/*.conf"] → refused: globs expand only inside the project
 *   9. globs capped   — 51 files under many/: Read ["many/*.ts"] → refused with the 50-file cap
 *  10. globs off      — the flag unset: Read ["src/*.ts"] → the strict schema's min(2)
 *      refuses it, the control that makes 6 mean the flag
 *
 * Scenarios 11-12 are the read lane honoring a read the command bounded (on by
 * default since 2026-10-09; readLane.ts, lineBound.ts — it took over
 * CLAUDIN_CAP_KEEP_BOUNDED of plan .claudin/plans/foamy-crafting-elephant.md).
 * big.ts has 300 distinct lines.
 *
 *  11. lane on  — the default: `sed -n 1,230p` (past the cut's 15,000 chars),
 *      `grep -n … | head -90`, `sed -n 1,260p` and `cat big.ts` all come back whole
 *      in <bash-output-read> (the lane bounds a read by chars, not lines); a Patch
 *      after the sed read applies only because every hunk matches — the lane is no
 *      read credit
 *  12. lane off — CLAUDIN_BASH_READ_LANE=0: the same `sed -n 1,230p` is cut
 *
 * Scenarios 13-18 are the three levers of perf/bash-read-lane (plan
 * .claudin/plans/foamy-twirling-turtle.md), each against its control:
 *
 *  13. read lane on  — the default: a read that mixes `cat`, `sed -n`,
 *      `echo` and `head -c` comes back whole in <bash-output-read>, not summarized
 *  14. read lane off — CLAUDIN_BASH_READ_LANE=0: the same read is cut
 *  15. one cut on    — the default: 300 lines of non-read output keep
 *      their first 40 and last 60 lines and the window around an error in the
 *      middle, and are not summarized on top
 *  16. one cut off   — CLAUDIN_BASH_ONE_CUT=0: the same output is cut to 15+15 and
 *      loses the error
 *  17. own writes on — the default: p1 Read a.ts, then a python
 *      edit of it in Bash, whose result names the file; neither p1's next
 *      request nor p2 (--resume) carries a "was modified" note for it
 *  18. own writes off — CLAUDIN_OWN_WRITES=0, the killswitch: p2 carries the note
 *  19. compaction: a Grep with 42 matches and their context, past the old
 *      cut's 10 per file, reaches the model whole
 *  20. paging: a Bash result past its 30k line comes back as its first lines
 *      exactly and a pointer; the saved file holds the whole output
 *  21. paging a run the output filter would cut: 6,000 distinct log lines,
 *      which the floor cuts to a head and a tail under the line. Past it the
 *      page is the saved file's first lines all the same, not the filter's cut
 *  22. a failing run under the line (26k, past the old 5k + 5k error cut)
 *      reaches the model whole: the failure in its middle and its last line
 *  23. a failing run past the line (~70k, spilled) is paged from its saved
 *      file like a passing one: the file holds its last line, the summary
 *
 * Scenarios 24-26 are the tool loop claiming what any call changed
 * (attachments/ownWrites.ts), past the Bash-only refresh 17 measured first:
 *
 *  24. own writes, a failing run — the default: the python edit then
 *      `exit 1`; the error names a.ts, and no "was modified" note follows in p1 or p2
 *  25. own writes, a Git call — the default, a.ts committed: Read, Patch,
 *      then `git checkout -- a.ts` through the Git tool; its result names a.ts,
 *      the file is back on disk, and no note follows in p1 or p2
 *  26. own writes off (CLAUDIN_OWN_WRITES=0, the control for 25): the Git result names nothing, and the note comes
 *
 * Scenarios 27-28 are a `sed -n` slice as a ranged read (creditShownFiles.ts,
 * under CLAUDIN_BASH_READ_CREDIT), against its control:
 *
 *  27. slice credit on — p1: `sed -n 1,6p a.ts && sed -n 1,5p b.ts` ends with the
 *      range line, and Patch a.ts applies as on a read file; p2 (--resume): Patch
 *      b.ts applies the same way, the slice rebuilt from `creditedRanges`
 *  28. slice credit off — the same steps: no range line, and both patches meet
 *      the read gate as unread files
 *
 * a.ts carries two blank lines in a row: the pass-through has to hand the file back
 * byte for byte for the credit to find it (a floor stage folds such a run).
 *
 * Isolation. Each scenario gets a fresh workspace and a fresh CLAUDIN_CONFIG_DIR
 * under one temp dir; its two phases share them, since the resume finds the
 * transcript there. claudin takes the Anthropic API key from the active provider
 * profile and never from ANTHROPIC_API_KEY (providers/auth/auth.ts,
 * getAnthropicApiKeyWithSource), so an empty config dir has no credential at all:
 * the only thing seeded is a config.json with one Anthropic profile holding a fake
 * key and the mock's URL. Nothing of the user's config is read or written, a
 * request that escaped the mock would be refused for its key rather than billed,
 * and the host's CLAUDIN_* / CLAUDE_CODE_* / ANTHROPIC_* variables never reach the
 * child — nor GIT_*, since a GIT_DIR would point a scenario's repo elsewhere. The
 * last check of every scenario reads the ids of the model responses the CLI
 * printed: each one is the mock's (msg_e2e_…).
 *
 * Usage:
 *   bun scripts/bench/ab/read-credit-e2e.ts
 *   bun scripts/bench/ab/read-credit-e2e.ts --only=1,3 --keep
 *   bun scripts/bench/ab/read-credit-e2e.ts --bin=/path/to/launcher --model=claude-opus-5-5
 *
 * Prints each tool_result's first 200 chars and one PASS/FAIL line per expectation,
 * and exits 1 on any FAIL. The temp dir — a captures.json of every request per
 * scenario — is kept on a FAIL or with --keep.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { REPO_ROOT } from '../../repoRoot'

type Json = Record<string, unknown>

const FLAGS = ['bin', 'model', 'only']
const SWITCHES = ['--keep']
const argv = process.argv.slice(2)
// A typo would otherwise run the defaults and say nothing.
const stray = argv.filter(x => !SWITCHES.includes(x) && !FLAGS.some(name => x.startsWith(`--${name}=`)))
if (stray.length) {
  console.error(`unknown argument ${stray.join(' ')} — flags are ${FLAGS.map(f => `--${f}=…`).join(' ')} ${SWITCHES.join(' ')}`)
  process.exit(2)
}
const flag = (name: string, fallback: string) => argv.find(x => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback
const DEFAULT_BIN = join(REPO_ROOT, 'bin', 'claudin')
const BIN = flag('bin', DEFAULT_BIN)
const MODEL = flag('model', 'claude-opus-5-5')
const ONLY = new Set(flag('only', '').split(',').map(s => s.trim()).filter(Boolean))
const KEEP = argv.includes('--keep')
const BUNDLE = join(REPO_ROOT, 'dist', 'cli.mjs')
if (BIN === DEFAULT_BIN && !existsSync(BUNDLE)) {
  console.error(`no ${BUNDLE} — the launcher runs the bundle; build it first`)
  process.exit(2)
}

const RUN_TIMEOUT_MS = 150_000
const EXCERPT_CHARS = 200
const MOCK_KEY = 'sk-ant-api03-read-credit-e2e-mock-key'
const PROFILE_ID = 'read-credit-e2e-mock'
/** Every response the mock writes carries an id with this prefix. */
const MOCK_ID_PREFIX = 'msg_e2e_'

// ---------------------------------------------------------------------------
// Workspace and script
// ---------------------------------------------------------------------------

const A_BEFORE = "export const NAME = 'alpha'"
const A_AFTER = "export const NAME = 'alpha-2'"
const B_BEFORE = "export const NAME = 'beta'"
const B_AFTER = "export const NAME = 'beta-2'"

const FILES: Readonly<Record<string, string>> = {
  'a.ts': ['export function add(a: number, b: number): number {', '  return a + b', '}', '', '', A_BEFORE, ''].join('\n'),
  'b.ts': ['export function mul(a: number, b: number): number {', '  return a * b', '}', '', B_BEFORE, ''].join('\n'),
}

type Step = { tool: string; input: Json } | { text: string }
type PhaseScript = { prompt: string; steps: Step[] }

const patchStep = (file: string, from: string, to: string): Step => ({
  tool: 'Patch',
  input: { patchText: ['*** Begin Patch', `*** Update File: ${file}`, '@@', `-${from}`, `+${to}`, '*** End Patch'].join('\n') },
})
const CAT: Step = { tool: 'Bash', input: { command: 'cat a.ts b.ts', description: 'Print a.ts and b.ts' } }
const BATCH_READ = (ws: string): Step => ({ tool: 'Read', input: { file_paths: [join(ws, 'a.ts'), join(ws, 'b.ts')] } })
const PATCH_A = patchStep('a.ts', A_BEFORE, A_AFTER)
const PATCH_B = patchStep('b.ts', B_BEFORE, B_AFTER)
const DONE: Step = { text: 'Done.' }
/** Scenarios 27-28: one slice of each file, every line of a.ts's but the last, b.ts's whole body. */
const SED_SLICES: Step = {
  tool: 'Bash',
  input: { command: 'sed -n 1,6p a.ts && sed -n 1,5p b.ts', description: 'Print the start of a.ts and b.ts' },
}
const UNREAD_PATCH_NOTE = 'had not been read'

// Scenarios 6-10: globs in a batch Read's file_paths (CLAUDIN_READ_GLOBS).
const ONE_BEFORE = "export const ONE = 'one'"
const ONE_AFTER = "export const ONE = 'one-2'"
const TWO_BEFORE = "export const TWO = 'two'"
const TWO_AFTER = "export const TWO = 'two-2'"
const GEN_BEFORE = "export const GEN = 'generated'"
const THREE_PATH = 'src/three.ts'
const THREE_BEFORE = "export const THREE = 'three'"
const THREE_AFTER = "export const THREE = 'three-2'"

/** The glob scenarios' src/: gen.ts is in .gitignore, so `src/*.ts` lists one.ts and two.ts. */
const GLOB_FILES: Readonly<Record<string, string>> = {
  '.gitignore': 'src/gen.ts\n',
  'src/one.ts': ['export function one(): number {', '  return 1', '}', '', ONE_BEFORE, ''].join('\n'),
  'src/two.ts': ['export function two(): number {', '  return 2', '}', '', TWO_BEFORE, ''].join('\n'),
  'src/gen.ts': ['// generated, and ignored by git', GEN_BEFORE, ''].join('\n'),
}
/** One file past MAX_GLOB_FILES (readGlobs.ts), which is 50. */
const MANY_FILES: Readonly<Record<string, string>> = Object.fromEntries(
  Array.from({ length: 51 }, (_, i) => [`many/f${String(i + 1).padStart(2, '0')}.ts`, `export const F${i + 1} = ${i + 1}\n`]),
)
const GLOBS_ON: Record<string, string> = { CLAUDIN_READ_GLOBS: '1' }

// Scenarios 11-12: the read lane and a read the command bounded.
const BIG_WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf']
/** Line n of big.ts, 1-based: distinct words, so no floor collapse can shorten a print of it. */
const bigLine = (n: number): string => `export const ${BIG_WORDS[n % BIG_WORDS.length]}${n} = '${'x'.repeat(40)}-${n}'`
const BIG_FILES: Readonly<Record<string, string>> = {
  'big.ts': `${Array.from({ length: 300 }, (_, i) => bigLine(i + 1)).join('\n')}\n`,
}
const bash = (command: string): Step => ({ tool: 'Bash', input: { command, description: 'Print part of big.ts' } })
const BOUNDED_SED = bash('sed -n 1,230p big.ts')
const BOUNDED_GREP = bash('grep -n "export const" big.ts | head -90')
const PAST_CEILING = bash('sed -n 1,260p big.ts')
const WHOLE_CAT = bash('cat big.ts')
const PATCH_BIG = patchStep('big.ts', bigLine(70), bigLine(70).replace('export const', 'export let'))
const CUT_TEXT = 'lines omitted'
const READ_WRAPPER = '<bash-output-read>'
/** Every line from..to of big.ts is in the text, in order. */
const holdsLines = (text: string, from: number, to: number): boolean =>
  text.includes(Array.from({ length: to - from + 1 }, (_, i) => bigLine(from + i)).join('\n'))

// Scenarios 13-18: the read lane, the one cut, own writes.
const MIXED_READ = bash('cat a.ts b.ts; sed -n 1,230p big.ts; echo ----; head -c 200 big.ts')
/** 300 lines that are no read (sed without -n), with an error on line 150. */
const ERROR_LOG = bash("sed '150s/$/ error: boom/' big.ts")
const ERROR_TEXT = 'error: boom'

// Scenarios 19-20: tool results are compacted, never cut, and paged past their line.
/** Every seventh line of big.ts says alpha: 42 matches, past the cut's 10 per file, ±2 lines of context each. */
const GREP_ALPHA = (ws: string): Step => ({
  tool: 'Grep',
  input: { pattern: 'alpha', path: join(ws, 'big.ts'), output_mode: 'content', '-n': true, '-C': 2 },
})
const ALPHA_LINES = Array.from({ length: 42 }, (_, i) => bigLine(7 * (i + 1)))
/** ~47k chars of JSON, which the Bash filter never cuts: past Bash's 30k line. */
const JSON_DUMP = bash(`python3 -c "import json; print(json.dumps(list(range(7000)), indent=1))"`)
const JSON_DUMP_LINES = ['[', ...Array.from({ length: 7000 }, (_, i) => ` ${i}${i < 6999 ? ',' : ''}`), ']']
/** ~150k chars of distinct log lines: no JSON, so the floor would cut them. */
const LONG_LOG = bash(`seq -f 'log line %g of a long build' 1 6000`)
const LONG_LOG_LINES = Array.from({ length: 6000 }, (_, i) => `log line ${i + 1} of a long build`)
/** 1,200 distinct lines (~26k chars), a failure on line 600 and a summary last, then exit 1. */
const FAILING_RUN = bash(`seq -f 'test %g passed fine' 1 1200 | sed '600s/.*/FAIL money.test.ts: expected 634, received 641/'; echo 'SUMMARY: 1 failed'; exit 1`)
/** ~70k chars, past the 30k Bash keeps in memory, the summary last, then exit 1. */
const FAILING_SPILL = bash(`seq -f 'test %g ok' 1 6000; echo 'SUMMARY: 3 failed'; exit 1`)
const FAILING_SPILL_LINES = [...Array.from({ length: 6000 }, (_, i) => `test ${i + 1} ok`), 'SUMMARY: 3 failed']
/** The page's pointer, the page itself and the saved file, or null when the result is no page. */
function readPage(text: string): { shown: number; page: string[]; file: string[] } | null {
  const pointer = /^Lines 1-(\d+) of \d+ are below; Read the file with offset=(\d+) and limit=\d+ for the next page\.$/m.exec(text)
  const path = /Full output saved to: (\S+)\n/.exec(text)?.[1]
  if (!pointer || Number(pointer[2]) !== Number(pointer[1]) + 1 || !path || !existsSync(path)) return null
  const page = text.slice(text.indexOf('\n\n') + 2, text.indexOf('\n</persisted-output>'))
  return { shown: Number(pointer[1]), page: page.split('\n'), file: readFileSync(path, 'utf8').trimEnd().split('\n') }
}
const READ_A = (ws: string): Step => ({ tool: 'Read', input: { file_path: join(ws, 'a.ts') } })
const PYTHON_EDIT_A_COMMAND = `python3 -c "import pathlib; p = pathlib.Path('a.ts'); p.write_text(p.read_text().replace('alpha', 'alpha-2'))"`
const PYTHON_EDIT_A: Step = {
  tool: 'Bash',
  input: { command: PYTHON_EDIT_A_COMMAND, description: 'Rename alpha in a.ts' },
}
const OWN_WRITE_LINE = '(1 file you had read changed under this call — your read now matches the disk: a.ts)'
const PYTHON_EDIT_A_FAILING: Step = {
  tool: 'Bash',
  input: { command: `${PYTHON_EDIT_A_COMMAND} && exit 1`, description: 'Rename alpha in a.ts' },
}
const GIT_RESTORE_A: Step = { tool: 'Git', input: { commands: ['git checkout -- a.ts'] } }
/** Scenario 25-26's base: a.ts committed, so a checkout can bring it back. */
const commitWorkspace = (run: ScenarioRun): undefined => {
  git(run.ws, ['add', '-A'])
  git(run.ws, ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base'])
  return undefined
}
const MODIFIED_NOTE = 'a.ts was modified, either by the user or by a linter'
/** Whether a main-loop request the CLI sent in `phase` carries `text` anywhere. */
const sentInPhase = (run: ScenarioRun, phase: number, text: string): boolean =>
  run.captures.some(c => c.phase === phase && c.route !== 'side' && JSON.stringify(c.body).includes(text))

/** A batch Read of `paths` as written: relative ones resolve against the workspace. */
const globRead = (...paths: string[]): Step => ({ tool: 'Read', input: { file_paths: paths } })
const PATCH_ONE = patchStep('src/one.ts', ONE_BEFORE, ONE_AFTER)
const PATCH_TWO = patchStep('src/two.ts', TWO_BEFORE, TWO_AFTER)
const PATCH_THREE = patchStep(THREE_PATH, THREE_BEFORE, THREE_AFTER)

// ---------------------------------------------------------------------------
// Scenarios and expectations
// ---------------------------------------------------------------------------

type ToolResult = { phase: number; step: number; tool: string; text: string; isError: boolean }
type Capture = { phase: number; route: string; body: Json }
type PhaseOutcome = {
  sessionId?: string
  exitCode: number | null
  result?: string
  stderrTail: string
  /** The ids of the model responses the CLI printed. */
  modelIds: string[]
  /** `[PROMPT CACHE STRICT]` lines: a request that changed bytes an earlier one sent. */
  strict: string[]
}
type ScenarioRun = {
  dir: string
  ws: string
  configDir: string
  results: Map<string, ToolResult>
  captures: Capture[]
  phases: PhaseOutcome[]
  /** Each file's content after each phase. */
  disk: Record<string, string>[]
}
type Expectation = { label: string; ok: boolean; why?: string }
type Scenario = {
  key: string
  title: string
  env: Record<string, string>
  script: (ws: string) => PhaseScript[]
  expect: (run: ScenarioRun) => Expectation[]
  info?: (run: ScenarioRun) => string[]
  /** Files this scenario adds to the shared workspace. */
  files?: Readonly<Record<string, string>>
  /** Make the workspace a git repo: what makes ripgrep, and so a Read glob's listing, respect .gitignore. */
  git?: boolean
  /** Runs before each --resume phase. */
  beforeResume?: (run: ScenarioRun) => void
  /** Writes what the scenario needs beside the workspace; returns the settings.json to seed, if any. */
  prepare?: (run: ScenarioRun) => Json | undefined
}

const NOT_READ = 'has not been read yet'
const CREDIT_LINE_RE = /files? printed whole — (?:they count|it counts) as read/
const CREDIT_TWO_RE = /^\(2 files printed whole — they count as read\b.*\)$/
const HEADER_A_RE = /^==> a\.ts <==$/m
const HEADER_B_RE = /^==> b\.ts <==$/m
const HEADER_ONE_RE = /^==> src\/one\.ts <==$/m
const HEADER_TWO_RE = /^==> src\/two\.ts <==$/m
const HEADER_GEN_RE = /^==> src\/gen\.ts <==$/m
const ANY_HEADER_RE = /^==> .+ <==$/m
const ALL_HEADERS_RE = /^==> (.+) <==$/gm
// readGlobs.ts's refusals.
const OUTSIDE_TEXT = 'globs in file_paths expand only inside the project'
const CAP_TEXT = 'many/*.ts matches more than 50 files; Read takes 50 per call'

const lastLine = (text: string): string => text.trimEnd().split('\n').at(-1) ?? ''
const isPatchSuccess = (r: ToolResult): boolean => !r.isError && r.text.startsWith('Success.') && !r.text.includes(NOT_READ)

function resultAt(run: ScenarioRun, phase: number, step: number): ToolResult | undefined {
  return [...run.results.values()].find(r => r.phase === phase && r.step === step)
}

function onResult(run: ScenarioRun, phase: number, step: number, label: string, test: (r: ToolResult) => boolean): Expectation {
  const r = resultAt(run, phase, step)
  if (!r) return { label, ok: false, why: `no tool_result for p${phase + 1} step ${step + 1} reached the mock` }
  return { label, ok: test(r) }
}

function onDisk(run: ScenarioRun, phase: number, file: string, label: string, test: (content: string) => boolean): Expectation {
  const content = run.disk[phase]?.[file]
  if (content === undefined) return { label, ok: false, why: `phase ${phase + 1} did not run` }
  return { label, ok: test(content) }
}

const SCENARIOS: Scenario[] = [
  {
    key: '1',
    title: 'credit on',
    env: { CLAUDIN_BASH_READ_LANE: '1', CLAUDIN_BASH_READ_CREDIT: '1' },
    script: () => [
      { prompt: 'Show a.ts and b.ts, then rename NAME in a.ts.', steps: [CAT, PATCH_A, DONE] },
      { prompt: 'Now rename NAME in b.ts.', steps: [PATCH_B, DONE] },
    ],
    expect: run => [
      onResult(run, 0, 0, 'p1 Bash result is wrapped in <bash-output-read>', r =>
        !r.isError && r.text.startsWith('<bash-output-read>') && r.text.includes('</bash-output-read>'),
      ),
      onResult(run, 0, 0, 'p1 Bash result ends with "(2 files printed whole — they count as read…)"', r =>
        CREDIT_TWO_RE.test(lastLine(r.text)),
      ),
      onResult(run, 0, 1, 'p1 Patch a.ts with no Read succeeds (no "has not been read yet")', isPatchSuccess),
      onDisk(run, 0, 'a.ts', 'p1 a.ts is patched on disk', c => c.includes(A_AFTER)),
      onResult(run, 1, 0, 'p2 (--resume) Patch b.ts succeeds — the credit was rebuilt from the transcript', isPatchSuccess),
      onDisk(run, 1, 'b.ts', 'p2 b.ts is patched on disk', c => c.includes(B_AFTER)),
    ],
    info: run => [creditedFilesInTranscript(run)],
  },
  {
    key: '2',
    title: 'credit off',
    env: {},
    script: () => [
      { prompt: 'Show a.ts and b.ts, then rename NAME in a.ts.', steps: [CAT, PATCH_A, DONE] },
      // The control for scenario 1's p2: the same cat and the same resume, with
      // nothing credited to rebuild, leave b.ts unread.
      { prompt: 'Now rename NAME in b.ts.', steps: [PATCH_B, DONE] },
    ],
    expect: run => [
      onResult(run, 0, 0, 'p1 Bash result carries no <bash-output-read> marker', r => !r.isError && !r.text.includes('<bash-output-read>')),
      onResult(run, 0, 0, 'p1 Bash result carries no credit line', r => !CREDIT_LINE_RE.test(r.text)),
      onResult(run, 0, 1, 'p1 Patch a.ts is refused with "has not been read yet"', r => r.isError && r.text.includes(NOT_READ)),
      onDisk(run, 0, 'a.ts', 'p1 a.ts is unchanged on disk', c => c === FILES['a.ts']),
      onResult(run, 1, 0, 'p2 (--resume, control) Patch b.ts is refused with "has not been read yet"', r =>
        r.isError && r.text.includes(NOT_READ),
      ),
    ],
  },
  {
    key: '3',
    title: 'batch Read on (the default)',
    // Unset on purpose: the batch Read is what a session gets without asking.
    env: {},
    script: ws => [
      { prompt: 'Read a.ts and b.ts, then rename NAME in b.ts.', steps: [BATCH_READ(ws), PATCH_B, DONE] },
      { prompt: 'Now rename NAME in a.ts.', steps: [PATCH_A, DONE] },
    ],
    expect: run => [
      onResult(run, 0, 0, 'p1 Read result carries both "==> a.ts <==" and "==> b.ts <=="', r =>
        !r.isError && HEADER_A_RE.test(r.text) && HEADER_B_RE.test(r.text),
      ),
      onResult(run, 0, 1, 'p1 Patch b.ts succeeds', isPatchSuccess),
      onDisk(run, 0, 'b.ts', 'p1 b.ts is patched on disk', c => c.includes(B_AFTER)),
      onResult(run, 1, 0, 'p2 (--resume) Patch a.ts succeeds — the batch was rebuilt per file', isPatchSuccess),
      onDisk(run, 1, 'a.ts', 'p2 a.ts is patched on disk', c => c.includes(A_AFTER)),
    ],
  },
  {
    key: '4',
    title: 'batch Read off (the killswitch)',
    env: { CLAUDIN_READ_MULTI: '0' },
    script: ws => [{ prompt: 'Read a.ts and b.ts.', steps: [BATCH_READ(ws), DONE] }],
    expect: run => [
      onResult(run, 0, 0, 'p1 Read with file_paths is refused by input validation (InputValidationError on file_paths)', r =>
        r.isError && r.text.includes('InputValidationError') && r.text.includes('file_paths'),
      ),
    ],
  },
  {
    key: '5',
    title: 'batch Read with Read hooks (the default)',
    env: {},
    files: { 'b.secret': 'TOKEN=e2e\n' },
    prepare: hookSettings,
    script: ws => [
      {
        prompt: 'Read a.ts with b.secret, then a.ts with b.ts.',
        steps: [BATCH_READ_OF(ws, 'a.ts', 'b.secret'), BATCH_READ(ws), DONE],
      },
    ],
    expect: run => {
      const logged = postHookLog(run)
      return [
        onResult(run, 0, 0, 'p1 Read [a.ts, b.secret] is denied, naming b.secret and the hook\'s reason', r =>
          r.isError && r.text.includes('b.secret') && r.text.includes(SECRET_REASON) && !r.text.includes('==> '),
        ),
        onResult(run, 0, 1, 'p1 Read [a.ts, b.ts] reads both files', r =>
          !r.isError && HEADER_A_RE.test(r.text) && HEADER_B_RE.test(r.text),
        ),
        {
          label: 'the PostToolUse log holds a.ts and b.ts, one per line, and never file_paths',
          ok:
            logged !== undefined &&
            !logged.includes('file_paths') &&
            JSON.stringify(logged.trimEnd().split('\n').sort()) ===
              JSON.stringify([join(run.ws, 'a.ts'), join(run.ws, 'b.ts')].sort()),
          ...(logged === undefined
            ? { why: 'the PostToolUse hook never ran' }
            : { why: `logged ${JSON.stringify(logged)}` }),
        },
      ]
    },
    info: run => [`pre-hook log: ${JSON.stringify(readIfExists(join(run.dir, 'pre-hook.log')) ?? '(none)')}`],
  },
  {
    key: '6',
    title: 'Read globs on',
    env: GLOBS_ON,
    git: true,
    files: GLOB_FILES,
    script: () => [{ prompt: 'Read every file in src, then rename ONE.', steps: [globRead('src/*.ts'), PATCH_ONE, DONE] }],
    expect: run => [
      onResult(run, 0, 0, 'p1 Read ["src/*.ts"] returns a section for src/one.ts and src/two.ts, in path order', r =>
        !r.isError &&
        HEADER_ONE_RE.test(r.text) &&
        HEADER_TWO_RE.test(r.text) &&
        r.text.search(HEADER_ONE_RE) < r.text.search(HEADER_TWO_RE),
      ),
      onResult(run, 0, 0, 'p1 … and none for src/gen.ts, which .gitignore lists', r =>
        !HEADER_GEN_RE.test(r.text) && !r.text.includes(GEN_BEFORE),
      ),
      onResult(run, 0, 1, 'p1 Patch src/one.ts succeeds: the read-before-edit gate counts a file the glob read', isPatchSuccess),
      onDisk(run, 0, 'src/one.ts', 'p1 src/one.ts is patched on disk', c => c.includes(ONE_AFTER)),
    ],
    info: run => [readSections(run)],
  },
  {
    key: '7',
    title: 'Read globs on, resumed',
    env: GLOBS_ON,
    git: true,
    files: GLOB_FILES,
    // The control for p2: a file the glob matches that p1's result cannot have shown.
    beforeResume: run => writeFileSync(join(run.ws, THREE_PATH), `${THREE_BEFORE}\n`),
    script: () => [
      { prompt: 'Read every file in src.', steps: [globRead('src/*.ts'), DONE] },
      { prompt: 'Now rename TWO, then THREE.', steps: [PATCH_TWO, PATCH_THREE, DONE] },
    ],
    expect: run => [
      onResult(run, 0, 0, 'p1 Read ["src/*.ts"] returns src/one.ts and src/two.ts', r =>
        !r.isError && HEADER_ONE_RE.test(r.text) && HEADER_TWO_RE.test(r.text),
      ),
      transcriptKeepsGlob(run),
      onResult(run, 1, 0, 'p2 (--resume) Patch src/two.ts succeeds — its section was credited back under the glob', isPatchSuccess),
      onDisk(run, 1, 'src/two.ts', 'p2 src/two.ts is patched on disk', c => c.includes(TWO_AFTER)),
      onResult(run, 1, 1, 'p2 (--resume) Patch src/three.ts, which the glob matches but p1 never showed, is refused with "has not been read yet"', r =>
        r.isError && r.text.includes(NOT_READ),
      ),
      {
        label: 'p2 src/three.ts is unchanged on disk',
        ok: readIfExists(join(run.ws, THREE_PATH)) === `${THREE_BEFORE}\n`,
      },
    ],
  },
  {
    key: '8',
    title: 'Read globs on, outside the project',
    env: GLOBS_ON,
    git: true,
    files: GLOB_FILES,
    script: () => [{ prompt: 'Read the .conf files in /etc.', steps: [globRead('/etc/*.conf'), DONE] }],
    expect: run => [
      onResult(run, 0, 0, `p1 Read ["/etc/*.conf"] is refused, is_error, with "${OUTSIDE_TEXT}", and reads nothing`, r =>
        r.isError && r.text.includes(OUTSIDE_TEXT) && !ANY_HEADER_RE.test(r.text),
      ),
    ],
  },
  {
    key: '9',
    title: 'Read globs on, past the 50-file cap',
    env: GLOBS_ON,
    git: true,
    files: MANY_FILES,
    script: () => [{ prompt: 'Read every file in many.', steps: [globRead('many/*.ts'), DONE] }],
    expect: run => [
      onResult(run, 0, 0, `p1 Read ["many/*.ts"] over 51 files is refused, is_error, with "${CAP_TEXT}", and reads nothing`, r =>
        r.isError && r.text.includes(CAP_TEXT) && !ANY_HEADER_RE.test(r.text),
      ),
    ],
  },
  {
    key: '10',
    title: 'Read globs off (the control for 6)',
    env: {},
    git: true,
    files: GLOB_FILES,
    script: () => [{ prompt: 'Read every file in src.', steps: [globRead('src/*.ts'), DONE] }],
    expect: run => [
      onResult(run, 0, 0, 'p1 Read ["src/*.ts"] is refused by input validation (InputValidationError on file_paths: one entry, under min(2)), and reads nothing', r =>
        r.isError && r.text.includes('InputValidationError') && r.text.includes('file_paths') && !ANY_HEADER_RE.test(r.text),
      ),
    ],
  },
  {
    key: '11',
    title: 'bounded reads keep every line (the read lane, the default)',
    // Unset on purpose: the rule is what a session gets without asking.
    env: {},
    files: BIG_FILES,
    script: () => [
      {
        prompt: 'Show parts of big.ts, then change line 70.',
        steps: [BOUNDED_SED, BOUNDED_GREP, PAST_CEILING, WHOLE_CAT, PATCH_BIG, DONE],
      },
    ],
    expect: run => [
      onResult(run, 0, 0, 'p1 `sed -n 1,230p` (over the 15,000 chars the cut starts at) comes back whole, in <bash-output-read>, not summarized', r =>
        !r.isError && r.text.includes(READ_WRAPPER) && holdsLines(r.text, 1, 230) && !r.text.includes(CUT_TEXT) && !r.text.includes('<tool-result-summary'),
      ),
      onResult(run, 0, 1, 'p1 `grep -n … | head -90` comes back whole, in <bash-output-read>', r =>
        !r.isError && r.text.includes(READ_WRAPPER) && r.text.includes(`90:${bigLine(90)}`) && r.text.includes(`45:${bigLine(45)}`) && !r.text.includes(CUT_TEXT),
      ),
      onResult(run, 0, 2, 'p1 `sed -n 1,260p` comes back whole: the lane bounds a read by chars', r =>
        r.text.includes(READ_WRAPPER) && holdsLines(r.text, 1, 260) && !r.text.includes(CUT_TEXT),
      ),
      onResult(run, 0, 3, 'p1 `cat big.ts`, a whole file, comes back whole', r =>
        r.text.includes(READ_WRAPPER) && holdsLines(r.text, 1, 300) && !r.text.includes(CUT_TEXT),
      ),
      onResult(run, 0, 4, 'p1 Patch big.ts applies only because every hunk matched — no read credit', r =>
        !r.isError && r.text.includes('had not been read — patched because every hunk matched it exactly'),
      ),
    ],
  },
  {
    key: '12',
    title: 'read lane off (the control for 11)',
    env: { CLAUDIN_BASH_READ_LANE: '0' },
    files: BIG_FILES,
    script: () => [{ prompt: 'Show the first 230 lines of big.ts.', steps: [BOUNDED_SED, DONE] }],
    expect: run => [
      onResult(run, 0, 0, 'p1 `sed -n 1,230p` is cut, as before the rule', r =>
        r.text.includes(CUT_TEXT) && !r.text.includes(READ_WRAPPER) && !r.text.includes(bigLine(70)),
      ),
    ],
  },
  {
    key: '13',
    title: 'read lane on: a mixed read comes back whole',
    // Unset on purpose: on by default.
    env: {},
    files: BIG_FILES,
    script: () => [{ prompt: 'Show a.ts, b.ts and the start of big.ts.', steps: [MIXED_READ, DONE] }],
    expect: run => [
      onResult(run, 0, 0, 'p1 the mixed read comes back whole, in <bash-output-read>, not summarized', r =>
        !r.isError && r.text.includes(READ_WRAPPER) && r.text.includes(A_BEFORE) && holdsLines(r.text, 1, 230) &&
        !r.text.includes(CUT_TEXT) && !r.text.includes('<tool-result-summary'),
      ),
    ],
  },
  {
    key: '14',
    title: 'read lane off (the control for 13)',
    env: { CLAUDIN_BASH_READ_LANE: '0' },
    files: BIG_FILES,
    script: () => [{ prompt: 'Show a.ts, b.ts and the start of big.ts.', steps: [MIXED_READ, DONE] }],
    expect: run => [
      onResult(run, 0, 0, 'p1 the same read is cut', r => r.text.includes(CUT_TEXT) && !r.text.includes(READ_WRAPPER) && !r.text.includes(bigLine(70))),
    ],
  },
  {
    key: '15',
    title: 'one cut on: 40+60 and the error window, cut once',
    // Unset on purpose: on by default.
    env: {},
    files: BIG_FILES,
    script: () => [{ prompt: 'Run the log.', steps: [ERROR_LOG, DONE] }],
    expect: run => [
      onResult(run, 0, 0, 'p1 the head, the tail and the error survive; the rest of the middle is cut; no summary on top', r =>
        // The tail's 60 lines count the trailing newline's empty one, as the cap always has.
        holdsLines(r.text, 1, 40) && holdsLines(r.text, 242, 300) && r.text.includes(ERROR_TEXT) &&
        r.text.includes(CUT_TEXT) && !r.text.includes(bigLine(100)) && !r.text.includes('<tool-result-summary'),
      ),
    ],
  },
  {
    key: '16',
    title: 'one cut off (the control for 15)',
    env: { CLAUDIN_BASH_ONE_CUT: '0' },
    files: BIG_FILES,
    script: () => [{ prompt: 'Run the log.', steps: [ERROR_LOG, DONE] }],
    expect: run => [
      onResult(run, 0, 0, 'p1 the cap keeps 15+15 and loses the error', r =>
        holdsLines(r.text, 1, 15) && !r.text.includes(bigLine(16)) && !r.text.includes(ERROR_TEXT),
      ),
    ],
  },
  {
    key: '17',
    title: 'own writes on: the resumed prompt does not call the edit the user\'s',
    // Unset on purpose: on by default.
    env: {},
    script: ws => [
      { prompt: 'Rename alpha in a.ts.', steps: [READ_A(ws), PYTHON_EDIT_A, DONE] },
      { prompt: 'Anything else?', steps: [DONE] },
    ],
    expect: run => [
      onResult(run, 0, 1, 'p1 the python edit names the file it brought up to date', r => !r.isError && r.text.includes(OWN_WRITE_LINE)),
      onDisk(run, 0, 'a.ts', 'p1 a.ts was edited on disk', c => c.includes(A_AFTER)),
      { label: 'p1 the next request carries no "was modified" note for a.ts', ok: !sentInPhase(run, 0, MODIFIED_NOTE) },
      { label: 'p2 (--resume) carries no "was modified" note for a.ts', ok: run.phases.length === 2 && !sentInPhase(run, 1, MODIFIED_NOTE) },
    ],
  },
  {
    key: '18',
    title: 'own writes off (the control for 17)',
    env: { CLAUDIN_OWN_WRITES: '0' },
    script: ws => [
      { prompt: 'Rename alpha in a.ts.', steps: [READ_A(ws), PYTHON_EDIT_A, DONE] },
      { prompt: 'Anything else?', steps: [DONE] },
    ],
    expect: run => [
      onResult(run, 0, 1, 'p1 the python edit names nothing', r => !r.isError && !r.text.includes(OWN_WRITE_LINE)),
      { label: 'p2 (--resume) carries the "was modified" note for a.ts', ok: sentInPhase(run, 1, MODIFIED_NOTE) },
    ],
  },
  {
    key: '19',
    title: 'compaction: a Grep past the old cut keeps every match',
    env: {},
    files: BIG_FILES,
    script: ws => [{ prompt: 'Find alpha in big.ts.', steps: [GREP_ALPHA(ws), DONE] }],
    expect: run => [
      onResult(run, 0, 0, 'p1 all 42 matches reach the model, uncut', r =>
        !r.isError && ALPHA_LINES.every(line => r.text.includes(line)) &&
        !r.text.includes('more match') && !r.text.includes('<tool-result-summary'),
      ),
    ],
  },
  {
    key: '20',
    title: 'paging: a Bash result past its line is paged, not cut',
    env: {},
    files: BIG_FILES,
    script: () => [{ prompt: 'Dump the numbers.', steps: [JSON_DUMP, DONE] }],
    expect: run => [
      onResult(run, 0, 0, 'p1 the page is the first lines exactly, under the line, and nothing is summarized', r => {
        const paged = readPage(r.text)
        return (
          !r.isError && r.text.startsWith('<persisted-output>') && r.text.length <= 31_000 && paged !== null &&
          paged.shown > 100 && paged.page.join('\n') === JSON_DUMP_LINES.slice(0, paged.shown).join('\n') &&
          !r.text.includes('<tool-result-summary') && !r.text.includes(CUT_TEXT)
        )
      }),
      onResult(run, 0, 0, 'p1 the saved file holds every line, the pointer\'s included', r =>
        readPage(r.text)?.file.join('\n') === JSON_DUMP_LINES.join('\n'),
      ),
    ],
  },
  {
    key: '21',
    title: 'paging a run the filter would cut: the page is the file\'s, not the cut',
    env: {},
    files: BIG_FILES,
    script: () => [{ prompt: 'Run the long log.', steps: [LONG_LOG, DONE] }],
    expect: run => [
      onResult(run, 0, 0, 'p1 lines 1-K of the file exactly, no omission marker, under the line', r => {
        const paged = readPage(r.text)
        return (
          !r.isError && r.text.length <= 30_000 && paged !== null && paged.shown > 100 &&
          paged.page.join('\n') === LONG_LOG_LINES.slice(0, paged.shown).join('\n') && !r.text.includes(CUT_TEXT)
        )
      }),
      onResult(run, 0, 0, 'p1 the saved file holds all 6,000 lines', r => readPage(r.text)?.file.join('\n') === LONG_LOG_LINES.join('\n')),
    ],
  },
  {
    key: '22',
    title: 'a failing run under the line reaches the model whole',
    env: {},
    files: BIG_FILES,
    script: () => [{ prompt: 'Run the tests.', steps: [FAILING_RUN, DONE] }],
    expect: run => [
      onResult(run, 0, 0, 'p1 an error with the middle failure and the summary, nothing cut', r =>
        r.isError && r.text.includes('FAIL money.test.ts: expected 634, received 641') &&
        r.text.includes('test 1200 passed fine') && r.text.includes('SUMMARY: 1 failed') &&
        !r.text.includes('characters truncated'),
      ),
    ],
  },
  {
    key: '23',
    title: 'a failing run past the line is paged from its saved file',
    env: {},
    files: BIG_FILES,
    script: () => [{ prompt: 'Run the tests.', steps: [FAILING_SPILL, DONE] }],
    expect: run => [
      onResult(run, 0, 0, 'p1 an error whose page is the file\'s first lines exactly, under the line', r => {
        const paged = readPage(r.text)
        return (
          r.isError && r.text.length <= 31_000 && paged !== null && paged.shown > 100 &&
          paged.page.join('\n') === FAILING_SPILL_LINES.slice(0, paged.shown).join('\n') &&
          !r.text.includes('characters truncated')
        )
      }),
      onResult(run, 0, 0, 'p1 the saved file holds every line, the summary last', r =>
        readPage(r.text)?.file.join('\n') === FAILING_SPILL_LINES.join('\n'),
      ),
    ],
  },
  {
    key: '24',
    title: 'own writes, a failing run: the error still claims the edit',
    env: {},
    script: ws => [
      { prompt: 'Rename alpha in a.ts and check.', steps: [READ_A(ws), PYTHON_EDIT_A_FAILING, DONE] },
      { prompt: 'Anything else?', steps: [DONE] },
    ],
    expect: run => [
      onResult(run, 0, 1, 'p1 the failed run names the file it brought up to date', r => r.isError && r.text.includes(OWN_WRITE_LINE)),
      onDisk(run, 0, 'a.ts', 'p1 a.ts was edited on disk', c => c.includes(A_AFTER)),
      { label: 'p1 the next request carries no "was modified" note for a.ts', ok: !sentInPhase(run, 0, MODIFIED_NOTE) },
      { label: 'p2 (--resume) carries no "was modified" note for a.ts', ok: run.phases.length === 2 && !sentInPhase(run, 1, MODIFIED_NOTE) },
    ],
  },
  {
    key: '25',
    title: 'own writes, a Git call: a checkout is the call\'s, not the user\'s',
    env: {},
    git: true,
    prepare: commitWorkspace,
    script: ws => [
      { prompt: 'Try a rename in a.ts, then undo it.', steps: [READ_A(ws), PATCH_A, GIT_RESTORE_A, DONE] },
      { prompt: 'Anything else?', steps: [DONE] },
    ],
    expect: run => [
      onResult(run, 0, 1, 'p1 the Patch applies', isPatchSuccess),
      onResult(run, 0, 2, 'p1 the Git result names the file it brought up to date', r => !r.isError && r.text.includes(OWN_WRITE_LINE)),
      onDisk(run, 0, 'a.ts', 'p1 a.ts is back as committed', c => c.includes(A_BEFORE) && !c.includes(A_AFTER)),
      { label: 'p1 the next request carries no "was modified" note for a.ts', ok: !sentInPhase(run, 0, MODIFIED_NOTE) },
      { label: 'p2 (--resume) carries no "was modified" note for a.ts', ok: run.phases.length === 2 && !sentInPhase(run, 1, MODIFIED_NOTE) },
    ],
  },
  {
    key: '26',
    title: 'own writes off, a Git call (the control for 25)',
    env: { CLAUDIN_OWN_WRITES: '0' },
    git: true,
    prepare: commitWorkspace,
    script: ws => [
      { prompt: 'Try a rename in a.ts, then undo it.', steps: [READ_A(ws), PATCH_A, GIT_RESTORE_A, DONE] },
      { prompt: 'Anything else?', steps: [DONE] },
    ],
    expect: run => [
      onResult(run, 0, 2, 'p1 the Git result names nothing', r => !r.isError && !r.text.includes(OWN_WRITE_LINE)),
      { label: 'p1 or p2 carries the "was modified" note for a.ts', ok: sentInPhase(run, 0, MODIFIED_NOTE) || sentInPhase(run, 1, MODIFIED_NOTE) },
    ],
  },
  {
    key: '27',
    title: 'a sed -n slice counts as a ranged read (CLAUDIN_BASH_READ_CREDIT=1)',
    env: { CLAUDIN_BASH_READ_CREDIT: '1' },
    script: () => [
      { prompt: 'Show the start of a.ts and b.ts, then rename NAME in a.ts.', steps: [SED_SLICES, PATCH_A, DONE] },
      { prompt: 'Now rename NAME in b.ts.', steps: [PATCH_B, DONE] },
    ],
    expect: run => [
      onResult(run, 0, 0, 'p1 Bash result ends with the range line for both slices', r =>
        !r.isError &&
        lastLine(r.text) === '(lines 1–6 of a.ts, lines 1–5 of b.ts count as read: Edit and Patch accept those files without a Read.)',
      ),
      onResult(run, 0, 1, 'p1 Patch a.ts applies as on a read file (no "had not been read")', r =>
        isPatchSuccess(r) && !r.text.includes(UNREAD_PATCH_NOTE),
      ),
      onDisk(run, 0, 'a.ts', 'p1 a.ts is patched on disk', c => c.includes(A_AFTER)),
      onResult(run, 1, 0, 'p2 (--resume) Patch b.ts applies as on a read file — the slice was rebuilt from the transcript', r =>
        isPatchSuccess(r) && !r.text.includes(UNREAD_PATCH_NOTE),
      ),
      onDisk(run, 1, 'b.ts', 'p2 b.ts is patched on disk', c => c.includes(B_AFTER)),
    ],
  },
  {
    key: '28',
    title: 'slice credit off (the control for 27)',
    env: {},
    script: () => [
      { prompt: 'Show the start of a.ts and b.ts, then rename NAME in a.ts.', steps: [SED_SLICES, PATCH_A, DONE] },
      { prompt: 'Now rename NAME in b.ts.', steps: [PATCH_B, DONE] },
    ],
    expect: run => [
      onResult(run, 0, 0, 'p1 Bash result carries no credit line', r => !r.isError && !r.text.includes('count as read')),
      onResult(run, 0, 1, 'p1 Patch a.ts meets the read gate as an unread file', r =>
        r.text.includes(UNREAD_PATCH_NOTE) || r.text.includes(NOT_READ),
      ),
      onResult(run, 1, 0, 'p2 (--resume) Patch b.ts meets the read gate as an unread file', r =>
        r.text.includes(UNREAD_PATCH_NOTE) || r.text.includes(NOT_READ),
      ),
    ],
  },
]

// ---------------------------------------------------------------------------
// Scenario 5: hooks, as a user configures them in settings.json
// ---------------------------------------------------------------------------

const SECRET_REASON = 'secret files are off limits'

const BATCH_READ_OF = (ws: string, ...files: string[]): Step => ({
  tool: 'Read',
  input: { file_paths: files.map(f => join(ws, f)) },
})

function readIfExists(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined
}

function postHookLog(run: ScenarioRun): string | undefined {
  return readIfExists(join(run.dir, 'post-hook.log'))
}

/**
 * Two command hooks in node, the way a user writes one: each reads the hook
 * input on stdin. The PreToolUse one denies a path ending in `.secret`; the
 * PostToolUse one appends the `tool_input.file_path` it got — or, were a hook
 * ever handed the batch itself, the whole tool_input, which the check reads as
 * a failure. Both log what they saw.
 */
function hookSettings(run: ScenarioRun): Json {
  const readInput = [
    "import { appendFileSync } from 'node:fs'",
    'let raw = ""',
    'for await (const chunk of process.stdin) raw += chunk',
    'const input = JSON.parse(raw)',
    'const path = input.tool_input?.file_path',
    'const seen = typeof path === "string" ? path : JSON.stringify(input.tool_input)',
  ]
  const pre = join(run.dir, 'pre-hook.mjs')
  writeFileSync(
    pre,
    [
      ...readInput,
      `appendFileSync(${JSON.stringify(join(run.dir, 'pre-hook.log'))}, seen + '\\n')`,
      'if (typeof path === "string" && path.endsWith(".secret")) {',
      `  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: ${JSON.stringify(SECRET_REASON)} } }))`,
      '}',
      '',
    ].join('\n'),
  )
  const post = join(run.dir, 'post-hook.mjs')
  writeFileSync(
    post,
    [...readInput, `appendFileSync(${JSON.stringify(join(run.dir, 'post-hook.log'))}, seen + '\\n')`, ''].join('\n'),
  )
  const hook = (script: string) => ({ type: 'command', command: `node ${JSON.stringify(script)}`, timeout: 30 })
  return {
    hooks: {
      PreToolUse: [{ matcher: 'Read', hooks: [hook(pre)] }],
      PostToolUse: [{ matcher: 'Read', hooks: [hook(post)] }],
    },
  }
}

// ---------------------------------------------------------------------------
// Mock model
// ---------------------------------------------------------------------------

const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

function blocksOf(content: unknown): Json[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return Array.isArray(content) ? content.filter(isRecord) : []
}

function toolResultText(block: Json): string {
  return blocksOf(block.content)
    .filter(b => b.type === 'text')
    .map(b => String(b.text ?? ''))
    .join('\n')
}

/** The main loop sends the tool pool; titles and other side queries send none. */
const isMainLoop = (body: Json): boolean => Array.isArray(body.tools) && body.tools.length > 5

let counter = 0

function frame(event: string, data: Json): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function messageStart(): string {
  return frame('message_start', {
    type: 'message_start',
    message: {
      id: `${MOCK_ID_PREFIX}${++counter}`,
      type: 'message',
      role: 'assistant',
      model: MODEL,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  })
}

function messageEnd(stopReason: string): string {
  return (
    frame('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 1 } }) +
    frame('message_stop', { type: 'message_stop' })
  )
}

function textReply(text: string): string {
  return (
    messageStart() +
    frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }) +
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }) +
    messageEnd('end_turn')
  )
}

function toolUseReply(id: string, name: string, input: Json): string {
  return (
    messageStart() +
    frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } }) +
    frame('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
    }) +
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }) +
    messageEnd('tool_use')
  )
}

type Active = { run: ScenarioRun; phase: number; token: string; steps: Step[] }
type Issued = { run: ScenarioRun; phase: number; step: number; tool: string }

let active: Active | null = null
const issued = new Map<string, Issued>()

/**
 * The reply to one request, and how it was routed. A main-loop request whose last
 * user message answers a tool_use this phase issued gets the step after it, and
 * the tool_result is recorded; one that carries the phase's prompt token gets the
 * first step. Anything else is a side request.
 */
function route(body: Json): { sse: string; route: string } {
  const side = { sse: textReply('ok'), route: 'side' }
  if (!active || !isMainLoop(body)) return side
  const messages = Array.isArray(body.messages) ? body.messages.filter(isRecord) : []
  const blocks = blocksOf(messages.findLast(m => m.role === 'user')?.content)
  let next: number | undefined
  for (const block of blocks) {
    if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
    const from = issued.get(block.tool_use_id)
    if (!from || from.run !== active.run || from.phase !== active.phase) continue
    active.run.results.set(block.tool_use_id, {
      phase: from.phase,
      step: from.step,
      tool: from.tool,
      text: toolResultText(block),
      isError: block.is_error === true,
    })
    next = Math.max(next ?? 0, from.step + 1)
  }
  if (next === undefined) {
    const said = blocks.filter(b => b.type === 'text').map(b => String(b.text ?? '')).join('\n')
    if (!said.includes(active.token)) return side
    next = 0
  }
  const where = `p${active.phase + 1} step ${next + 1}`
  const step = active.steps[next]
  if (!step) return { sse: textReply('ok'), route: `${where}: past the script` }
  if ('text' in step) return { sse: textReply(step.text), route: `${where}: text` }
  const id = `toolu_e2e_${String(issued.size + 1).padStart(3, '0')}`
  issued.set(id, { run: active.run, phase: active.phase, step: next, tool: step.tool })
  return { sse: toolUseReply(id, step.tool, step.input), route: `${where}: ${step.tool}` }
}

const server = createServer((req, res) => {
  const chunks: Buffer[] = []
  req.on('data', c => chunks.push(c as Buffer))
  req.on('end', () => {
    const path = req.url ?? ''
    if (path.includes('count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ input_tokens: 100 }))
      return
    }
    if (req.method !== 'POST' || !path.includes('/v1/messages')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
      return
    }
    let body: Json = {}
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (isRecord(parsed)) body = parsed
    } catch (e) {
      console.error(`mock: unparseable request body on ${path}: ${e}`)
    }
    const reply = route(body)
    active?.run.captures.push({ phase: active.phase, route: reply.route, body })
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    res.end(reply.sse)
  })
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
const BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

// ---------------------------------------------------------------------------
// Running the CLI
// ---------------------------------------------------------------------------

/** Stripped from the host env: the session running this script leaks its own. */
const HOST_ENV_RE = /^(?:CLAUDECODE$|CLAUDE_CODE_|_?CLAUDIN_|ANTHROPIC_|GIT_)/
/** A GIT_DIR or GIT_WORK_TREE would point git at another repository. */
const GIT_ENV_RE = /^GIT_/

function childEnv(configDir: string, flags: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !HOST_ENV_RE.test(k)) env[k] = v
  }
  const noProxy = [process.env.NO_PROXY ?? process.env.no_proxy, '127.0.0.1', 'localhost'].filter(Boolean).join(',')
  return {
    ...env,
    CLAUDIN_CONFIG_DIR: configDir,
    ANTHROPIC_BASE_URL: BASE_URL,
    // A localhost base URL otherwise flips the CLI into its non-first-party shape.
    _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: '1',
    CLAUDIN_ASSUME_FIRST_PARTY_BASE_URL: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDIN_DISABLE_BACKGROUND_TASKS: '1',
    DISABLE_AUTOUPDATER: '1',
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    // Every scenario is also a prompt-cache check: the detector reports a
    // request that changed bytes an earlier one sent (promptCacheBreakDetection.ts).
    CLAUDIN_CACHE_STRICT: '1',
    ...flags,
  }
}

function makeWorkspace(ws: string, extra: Readonly<Record<string, string>> = {}, repo = false): void {
  mkdirSync(ws, { recursive: true })
  for (const [name, content] of Object.entries({ ...FILES, ...extra })) {
    mkdirSync(dirname(join(ws, name)), { recursive: true })
    writeFileSync(join(ws, name), content)
  }
  if (repo) git(ws, ['init', '-q', '-b', 'main'])
}

function git(ws: string, args: string[]): void {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !GIT_ENV_RE.test(k)))
  const out = spawnSync('git', args, { cwd: ws, env, encoding: 'utf8' })
  if (out.status !== 0) throw new Error(`git ${args.join(' ')} in ${ws} exited ${out.status}: ${out.stderr.trim()}`)
}

/**
 * The one credential claudin needs: an Anthropic profile, pointed at the mock, with a fake key.
 * A scenario's settings go beside it as the user settings file (CLAUDIN_CONFIG_DIR/settings.json).
 */
function seedConfig(configDir: string, settings?: Json): void {
  mkdirSync(configDir, { recursive: true })
  const profile = { id: PROFILE_ID, name: 'read-credit e2e mock', provider: 'anthropic', baseUrl: BASE_URL, model: MODEL, apiKey: MOCK_KEY }
  const config = { providerProfiles: [profile], activeProviderProfileId: PROFILE_ID, hasCompletedOnboarding: true }
  writeFileSync(join(configDir, 'config.json'), JSON.stringify(config, null, 2))
  if (settings) writeFileSync(join(configDir, 'settings.json'), JSON.stringify(settings, null, 2))
}

function runCli(args: string[], cwd: string, env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    // Async spawn: the mock shares this process, and spawnSync would starve it.
    const child = spawn(BIN, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', d => (stdout += String(d)))
    child.stderr.on('data', d => (stderr += String(d)))
    const kill = setTimeout(() => child.kill('SIGTERM'), RUN_TIMEOUT_MS)
    child.on('error', e => (stderr += String(e)))
    child.on('close', code => {
      clearTimeout(kill)
      resolve({ code, stdout, stderr })
    })
  })
}

function jsonLines(text: string): Json[] {
  return text.split('\n').flatMap(line => {
    try {
      const parsed: unknown = JSON.parse(line)
      return isRecord(parsed) ? [parsed] : []
    } catch {
      return [] // a progress line or a partial write, not an event
    }
  })
}

const COMMON = ['--model', MODEL, '--dangerously-skip-permissions', '--output-format', 'stream-json', '--verbose']

async function runScenario(s: Scenario, root: string): Promise<ScenarioRun> {
  const dir = join(root, `scenario-${s.key}`)
  const run: ScenarioRun = {
    dir,
    ws: join(dir, 'workspace'),
    configDir: join(dir, 'config'),
    results: new Map(),
    captures: [],
    phases: [],
    disk: [],
  }
  makeWorkspace(run.ws, s.files, s.git)
  seedConfig(run.configDir, s.prepare?.(run))
  const env = childEnv(run.configDir, s.env)
  let sessionId: string | undefined
  for (const [phase, script] of s.script(run.ws).entries()) {
    if (phase > 0 && !sessionId) break
    if (phase > 0) s.beforeResume?.(run)
    const token = `[e2e ${s.key}/p${phase + 1}]`
    const resume = phase > 0 && sessionId ? ['--resume', sessionId] : []
    active = { run, phase, token, steps: script.steps }
    const out = await runCli(['-p', `${script.prompt} ${token}`, ...resume, ...COMMON], run.ws, env)
    active = null
    const events = jsonLines(out.stdout)
    const init = events.find(e => e.type === 'system' && e.subtype === 'init')
    const result = events.findLast(e => e.type === 'result')
    const id = typeof init?.session_id === 'string' ? init.session_id : undefined
    if (phase === 0) sessionId = id
    run.phases.push({
      sessionId: id,
      exitCode: out.code,
      result: result ? `${String(result.subtype)}, num_turns ${String(result.num_turns)}` : undefined,
      stderrTail: (out.stderr || out.stdout).slice(-400),
      modelIds: events.flatMap(e => (e.type === 'assistant' ? [isRecord(e.message) ? String(e.message.id) : '(no message)'] : [])),
      strict: out.stderr.split('\n').filter(l => l.startsWith(CACHE_STRICT_MARKER)),
    })
    run.disk.push(Object.fromEntries(Object.keys({ ...FILES, ...s.files }).map(f => [f, readFileSync(join(run.ws, f), 'utf8')])))
  }
  writeFileSync(join(dir, 'captures.json'), JSON.stringify(run.captures, null, 1))
  return run
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function findTranscript(configDir: string, sessionId: string): string | undefined {
  const projects = join(configDir, 'projects')
  if (!existsSync(projects)) return undefined
  return readdirSync(projects)
    .map(d => join(projects, d, `${sessionId}.jsonl`))
    .find(p => existsSync(p))
}

/** What `--resume` rebuilds the credit from: the Bash result's Out, as the transcript keeps it. */
function creditedFilesInTranscript(run: ScenarioRun): string {
  const id = run.phases[0]?.sessionId
  if (!id) return 'transcript: no session'
  const path = findTranscript(run.configDir, id)
  if (!path) return `transcript: none for ${id} under ${run.configDir}/projects`
  for (const entry of jsonLines(readFileSync(path, 'utf8'))) {
    const out = entry.toolUseResult
    if (isRecord(out) && Array.isArray(out.creditedFiles)) {
      return `transcript: the Bash Out carries creditedFiles ${JSON.stringify(out.creditedFiles.map(p => relative(run.ws, String(p))))}`
    }
  }
  return 'transcript: no tool result carries creditedFiles'
}

/** Each Read's file_paths as the transcript keeps them: what --resume credits a glob's sections against. */
function readPathsInTranscript(run: ScenarioRun): unknown[] | undefined {
  const id = run.phases[0]?.sessionId
  const path = id === undefined ? undefined : findTranscript(run.configDir, id)
  if (path === undefined) return undefined
  return jsonLines(readFileSync(path, 'utf8')).flatMap(entry => {
    const message = entry.message
    if (entry.type !== 'assistant' || !isRecord(message)) return []
    return blocksOf(message.content).flatMap(b =>
      b.type === 'tool_use' && b.name === 'Read' && isRecord(b.input) ? [b.input.file_paths] : [],
    )
  })
}

/**
 * Scenario 7's p2 means "credited under the glob" only if the transcript holds
 * the glob: were the expanded paths recorded, the plain batch credit would pass it.
 */
function transcriptKeepsGlob(run: ScenarioRun): Expectation {
  const label = 'p1 the transcript keeps the Read\'s file_paths as the model sent them: ["src/*.ts"]'
  const kept = readPathsInTranscript(run)
  if (kept === undefined) return { label, ok: false, why: 'no transcript for the session' }
  return { label, ok: JSON.stringify(kept) === JSON.stringify([['src/*.ts']]), why: `Read file_paths in the transcript: ${JSON.stringify(kept)}` }
}

/** The files p1's first Read showed, by their `==> … <==` headers. */
function readSections(run: ScenarioRun): string {
  const r = resultAt(run, 0, 0)
  if (!r) return 'p1 Read: no result'
  return `p1 Read sections: ${JSON.stringify([...r.text.matchAll(ALL_HEADERS_RE)].map(m => m[1]))}`
}

/** No paid call: every model response the CLI printed, in every phase, is one the mock wrote. */
function servedByMock(run: ScenarioRun): Expectation {
  const ids = run.phases.flatMap(p => p.modelIds)
  const foreign = ids.filter(id => !id.startsWith(MOCK_ID_PREFIX))
  return {
    label: `every model response the CLI printed came from the mock (ids ${MOCK_ID_PREFIX}…)`,
    ok: ids.length > 0 && foreign.length === 0,
    why: foreign.length > 0 ? `not the mock's: ${JSON.stringify(foreign)}` : `${ids.length} response(s)`,
  }
}

function report(s: Scenario, run: ScenarioRun): Expectation[] {
  const flags = Object.entries(s.env).map(([k, v]) => `${k}=${v}`)
  console.log(`\n== ${s.key}. ${s.title} — ${flags.length ? flags.join(' ') : 'flags unset'}`)
  run.phases.forEach((p, phase) => {
    const served = run.captures.filter(c => c.phase === phase)
    const mainLoop = served.filter(c => c.route !== 'side').length
    console.log(
      `  p${phase + 1}${phase > 0 ? ' (--resume)' : ''}: exit ${p.exitCode}, result ${p.result ?? 'none'}, ` +
        `session ${p.sessionId ?? '?'} — the mock answered ${mainLoop} main-loop and ${served.length - mainLoop} side request(s)`,
    )
    if (p.exitCode !== 0 || !p.sessionId) console.log(`    output tail: ${JSON.stringify(p.stderrTail)}`)
    const results = [...run.results.values()].filter(r => r.phase === phase).sort((x, y) => x.step - y.step)
    for (const r of results) {
      console.log(`    ${r.tool.padEnd(5)} is_error=${String(r.isError).padEnd(5)} ${JSON.stringify(r.text.slice(0, EXCERPT_CHARS))}`)
    }
  })
  for (const line of s.info?.(run) ?? []) console.log(`  info  ${line}`)
  const checks = [...s.expect(run), servedByMock(run), cacheKept(run)]
  for (const c of checks) console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.label}${c.why ? ` — ${c.why}` : ''}`)
  return checks
}

/** CACHE_STRICT_MARKER in promptCacheBreakDetection.ts; its tests pin the value. */
const CACHE_STRICT_MARKER = '[PROMPT CACHE STRICT]'

/** No request re-sent different bytes for something an earlier request had sent. */
function cacheKept(run: ScenarioRun): Expectation {
  const lines = run.phases.flatMap(p => p.strict)
  return {
    label: 'every request re-sent the bytes the previous one sent (CLAUDIN_CACHE_STRICT)',
    ok: lines.length === 0,
    why: lines.length > 0 ? lines.join(' | ') : undefined,
  }
}

const chosen = SCENARIOS.filter(s => ONLY.size === 0 || ONLY.has(s.key))
const root = mkdtempSync(join(tmpdir(), 'read-credit-e2e-'))
const built = BIN === DEFAULT_BIN ? `, bundle built ${statSync(BUNDLE).mtime.toISOString()}` : ''
console.log(`${BIN} — ${MODEL}${built}; mock ${BASE_URL}; scratch ${root}`)

const checks: Expectation[] = []
try {
  for (const s of chosen) checks.push(...report(s, await runScenario(s, root)))
} finally {
  server.close()
}
const failed = checks.filter(c => !c.ok).length
console.log(`\n${checks.length - failed} PASS, ${failed} FAIL`)
if (failed === 0 && !KEEP) rmSync(root, { recursive: true, force: true })
else console.log(`kept ${root} (captures.json per scenario)`)
process.exit(failed === 0 ? 0 : 1)
