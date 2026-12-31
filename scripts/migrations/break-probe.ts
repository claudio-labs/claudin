// Break-and-restore, run as a batch.
//
// For each probe: mutate ONE exact string in a production file, run the suite,
// record which tests went red, restore. A probe that turns NOTHING red is the
// finding — it means the line it mutated is not guarded by anything, and the
// test that claims to cover it is passing for another reason.
//
// Two traps this avoids by construction (both have produced green tests that
// guarded nothing in this repo):
//   - mutating a same-looking line elsewhere in the file: `find` must match
//     EXACTLY once or the probe is refused.
//   - leaving the tree dirty on a crash: the original text is held in memory
//     and written back in a finally, and the run re-verifies the file is
//     byte-identical at the end. A SIGINT/SIGTERM — Ctrl+C, or the tool that
//     launched the run being stopped — restores it too: a killed process
//     never reaches the finally, and the mutation used to stay in the source.
//
// Usage:
//   bun run scripts/migrations/break-probe.ts <spec.json>
//
// Spec: { "test": "<path or dir>" | ["<path>", …], "source": "<path>", "probes": [
//          { "name": "...", "find": "...", "replace": "..." } ] }
// `source` may be overridden per probe; `test` may list several suites when
// the probes span more than one area.
//
// `"build": true` runs `bun run build` before every suite run, for suites that
// drive the built CLI (dist/) rather than the source. A probe with
// `"expect": "green"` is a control: a change the suites must NOT flag (a new
// prompt text, say), so going red is its finding.
//
// Written for the giant-file split, kept afterwards: agent-safety.md requires
// break-and-restore for every new test, and doing that by hand is what let
// three tests that guarded nothing ship on this branch's first pass. The specs
// under probes/ are committed beside it — each one is the evidence for the
// suite it names, and re-runnable after any later refactor of that code.
//
// Its relocation-checking sibling was deleted once the splits landed: it only
// answered "did every line survive this move", which is not a question a
// settled tree has.

import { readFileSync, writeFileSync } from 'node:fs'
import { totalmem } from 'node:os'

type Probe = {
  name: string
  find: string
  replace: string
  source?: string
  expect?: 'red' | 'green'
}
type Spec = { test: string | string[]; source: string; probes: Probe[]; build?: boolean }

const specPath = process.argv[2]
if (!specPath) {
  console.error('usage: break-probe.ts <spec.json>')
  process.exit(2)
}
const spec: Spec = JSON.parse(readFileSync(specPath, 'utf8'))

// bun's summary prints ` N pass` and ` N fail` on lines of their own, after
// everything else. A failing test's excerpt can hold the same words — a
// bun-test fixture's " 0 fail" read as the count and hid a red run — so only
// a whole line counts, and the last one wins.
const COUNTS_RE = /^\s*(\d+) pass$/gm
const FAIL_RE = /^\s*(\d+) fail$/gm
const lastCount = (re: RegExp, out: string): number => Number([...out.matchAll(re)].at(-1)?.[1] ?? 0)

// A mutation can leave a loop that allocates without end. The PowerShell
// interrupt-guard probe did on 2026-12-12: with the guard gone the progress
// loop spins, `bun test` reached 41 GB, and systemd-oomd killed the whole
// terminal — this script with it, so no restore ran and the mutation stayed in
// the source, three times in one afternoon. The suite is killed here first, at
// 8 GB or half the machine, whichever is lower, and the kill counts as red: a
// run that cannot finish is not a pass.
const MAX_RSS_KB = Math.min(8 * 1024 * 1024, Math.floor(totalmem() / 1024 / 2))
const RSS_POLL_MS = 500
// A mutation can also leave a suite that never ends: a module broken into a
// hang held one 44 minutes on 2026-12-19. A probe's run is killed at ten times
// the baseline's wall time, and at least a minute, and the kill counts as red
// for the same reason as the memory cap. The baseline runs without a limit.
const RUN_LIMIT_FACTOR = 10
const MIN_RUN_LIMIT_MS = 60_000

/** The resident set of `pid` in KB, 0 once it has exited. `ps` answers on Linux and macOS alike. */
function rssKb(pid: number): number {
  const ps = Bun.spawnSync(['ps', '-o', 'rss=', '-p', String(pid)])
  return Number(ps.stdout.toString().trim()) || 0
}

/** The mutation on disk right now, and the suite run judging it. */
let inFlight: { path: string; original: string } | null = null
let running: { kill: () => void } | null = null

// The suite runs asynchronously so these can fire mid-run; a spawnSync would
// hold them until the whole spec had finished.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    running?.kill()
    if (inFlight) writeFileSync(inFlight.path, inFlight.original)
    process.exit(signal === 'SIGINT' ? 130 : 143)
  })
}

async function runSuite(limitMs?: number): Promise<{ pass: number; fail: number; names: string[]; ms: number }> {
  if (spec.build) {
    const build = Bun.spawn(['bun', 'run', 'build'], { stdout: 'ignore', stderr: 'pipe' })
    running = build
    const [err, code] = await Promise.all([new Response(build.stderr).text(), build.exited])
    running = null
    if (code !== 0) throw new Error(`bun run build failed (${code}): ${err.slice(-400)}`)
  }
  const suites = Array.isArray(spec.test) ? spec.test : [spec.test]
  const startedAt = Date.now()
  const proc = Bun.spawn(['bun', 'test', '--isolate', ...suites], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  running = proc
  let killedAtKb = 0
  let timedOut = false
  const watchdog = setInterval(() => {
    if (limitMs !== undefined && Date.now() - startedAt > limitMs) {
      timedOut = true
      proc.kill('SIGKILL')
      return
    }
    const kb = rssKb(proc.pid)
    if (kb <= MAX_RSS_KB) return
    killedAtKb = kb
    proc.kill('SIGKILL')
  }, RSS_POLL_MS)
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearInterval(watchdog)
  running = null
  const out = `${stdout}\n${stderr}`
  const names: string[] = []
  for (const line of out.split('\n')) {
    const m = /^\(fail\)\s+(.*?)(?:\s+\[[\d.]+ms\])?$/.exec(line.trim())
    if (m?.[1]) names.push(m[1])
  }
  if (killedAtKb > 0) {
    names.push(`killed: bun test reached ${Math.round(killedAtKb / 1024)} MB, over the ${Math.round(MAX_RSS_KB / 1024)} MB cap`)
  }
  if (timedOut) {
    names.push(`killed: bun test ran past ${Math.round(limitMs! / 1000)} s, ${RUN_LIMIT_FACTOR}× the baseline`)
  }
  const fail = lastCount(FAIL_RE, out)
  return {
    pass: lastCount(COUNTS_RE, out),
    fail: killedAtKb > 0 || timedOut ? Math.max(1, fail) : fail,
    names,
    ms: Date.now() - startedAt,
  }
}

const baseline = await runSuite()
console.log(`baseline: ${baseline.pass} pass, ${baseline.fail} fail\n`)
if (baseline.fail > 0) {
  console.error('refusing to probe against a red baseline')
  process.exit(1)
}
const runLimitMs = Math.max(MIN_RUN_LIMIT_MS, baseline.ms * RUN_LIMIT_FACTOR)

const unguarded: string[] = []

for (const probe of spec.probes) {
  const path = probe.source ?? spec.source
  const original = readFileSync(path, 'utf8')
  const hits = original.split(probe.find).length - 1
  if (hits !== 1) {
    console.log(`? ${probe.name}\n    REFUSED: 'find' matches ${hits} times, need exactly 1`)
    unguarded.push(`${probe.name} (refused)`)
    continue
  }

  try {
    inFlight = { path, original }
    // A function, so `$&`, `$'` or `$$` in a replacement are written as typed:
    // as a string they are patterns, and one pasted the rest of the file in.
    writeFileSync(path, original.replace(probe.find, () => probe.replace))
    const result = await runSuite(runLimitMs)
    if (probe.expect === 'green') {
      if (result.fail === 0) {
        console.log(`✓ ${probe.name} — control, stayed green`)
      } else {
        console.log(`✗ ${probe.name}\n    CONTROL WENT RED — the suite flags a change it should accept`)
        for (const n of result.names) console.log(`    ${n}`)
        unguarded.push(`${probe.name} (control went red)`)
      }
    } else if (result.fail === 0) {
      console.log(`✗ ${probe.name}\n    NOTHING WENT RED — this line is not guarded`)
      unguarded.push(probe.name)
    } else {
      console.log(`✓ ${probe.name} — ${result.fail} red`)
      for (const n of result.names) console.log(`    ${n}`)
    }
  } finally {
    writeFileSync(path, original)
    inFlight = null
  }
}

const after = await runSuite()
console.log(`\nrestored: ${after.pass} pass, ${after.fail} fail`)
if (after.fail > 0 || after.pass !== baseline.pass) {
  console.error('RESTORE FAILED — the tree does not match the baseline')
  process.exit(1)
}
if (unguarded.length > 0) {
  console.error(`\n${unguarded.length} probe(s) failed their expectation:`)
  for (const n of unguarded) console.error(`  - ${n}`)
  process.exit(1)
}
console.log('every probe met its expectation: breaks went red, controls stayed green')
