/**
 * Runs the test suite as parallel `bun test` processes: one alone runs every
 * file on one core, on the 4-vCPU CI runner and on a 16-core dev box alike.
 * Bun's own `--parallel` sizes the run by the cores, and here memory is the
 * limit that bites.
 *
 *   bun run test:parallel             sized by cores and free memory
 *   bun run test:parallel --jobs 4    a fixed worker count
 *
 * The worker count is the smaller of 80% of the cores and what half the
 * available memory holds at WORKER_BUDGET_MB each: twelve workers beside
 * another session pushed this 48 GB box past systemd-oomd's 90%, and oomd
 * killed the whole terminal tab (2026-12-15). A
 * watchdog samples each worker's process tree every second and kills a worker
 * past WORKER_CAP_MB, or the largest one when all of them pass 75% of the
 * memory that was free at start; a killed worker fails the run by name.
 *
 * Every file runs isolated, as in `bun run test`: what one leaves in a module,
 * a global, the environment or a timer goes when it ends, so it does not
 * matter which files share a worker.
 *
 * Each worker gets its own TMPDIR and CLAUDIN_CONFIG_DIR: parallel processes
 * never write the same ~/.claudin, no test reaches the developer's own
 * settings.json, and what a test leaves in the temp dir (on a tmpfs /tmp, in
 * RAM) goes when its worker ends. A worker's output is buffered and printed
 * whole when it ends, so lines never interleave, and bun's `::error`
 * annotations reach Actions as they are. The exit status follows the workers'
 * exit codes, not their fail counts: a file that cannot load exits 1 with
 * `0 fail`.
 */
import type { Subprocess } from 'bun'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { availableParallelism, freemem, tmpdir } from 'node:os'
import { join } from 'node:path'
import { REPO_ROOT } from '../repoRoot.js'

/** What bun discovers as a test file; every one of them is tracked, so `git ls-files` sees the set CI runs. */
export const TEST_FILE_RE = /(\.|_)(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/

const CORE_SHARE = 0.8
const MEMORY_SHARE = 0.5
// Measured 2026-12-16: one worker of eight peaked at 1.6 GB, and one process
// running the whole suite at 2.6 GB.
const WORKER_BUDGET_MB = 2048
const WORKER_CAP_MB = 4096
const CEILING_SHARE = 0.75
const WATCH_INTERVAL_MS = 1000
const COUNT_RE = /^\s*(\d+) (pass|fail|skip)$/gm
const RAN_RE = /^Ran (\d+) tests? across (\d+) files?/m
const FAIL_LINE_RE = /^\(fail\) .*$/gm
const MEM_AVAILABLE_RE = /^MemAvailable:\s+(\d+) kB$/m
const WHITESPACE_RE = /\s+/

export function workerCount(cores: number, availableMb: number, files: number): number {
  const byCores = Math.floor(cores * CORE_SHARE)
  const byMemory = Math.floor((availableMb * MEMORY_SHARE) / WORKER_BUDGET_MB)
  return Math.max(1, Math.min(files, byCores, byMemory))
}

/** Sorted, then dealt round robin, so the heavy neighbours of one directory land in different workers. */
export function split(files: readonly string[], workers: number): string[][] {
  const groups: string[][] = Array.from({ length: workers }, () => [])
  ;[...files].sort().forEach((file, i) => groups[i % workers]!.push(file))
  return groups.filter(group => group.length > 0)
}

export type Counts = { pass: number; fail: number; skip: number; tests: number; files: number }

/** The summary bun prints last; zeros for a worker that died before it. */
export function parseCounts(output: string): Counts {
  const counts: Counts = { pass: 0, fail: 0, skip: 0, tests: 0, files: 0 }
  for (const [, n, kind] of output.matchAll(COUNT_RE)) counts[kind as 'pass' | 'fail' | 'skip'] = Number(n)
  const ran = RAN_RE.exec(output)
  if (ran) {
    counts.tests = Number(ran[1])
    counts.files = Number(ran[2])
  }
  return counts
}

export function exitStatus(codes: readonly number[]): number {
  return codes.some(code => code !== 0) ? 1 : 0
}

export type ProcessRow = { pid: number; ppid: number; rssKb: number }

/** `ps -eo pid=,ppid=,rss=` output, one row per process. */
export function parsePs(output: string): ProcessRow[] {
  return output
    .split('\n')
    .map(line => line.trim().split(WHITESPACE_RE).map(Number))
    .filter(cols => cols.length === 3 && cols.every(Number.isFinite))
    .map(([pid, ppid, rssKb]) => ({ pid: pid!, ppid: ppid!, rssKb: rssKb! }))
}

/** A process and every descendant: what a worker holds, test children included. */
export function processTree(rows: readonly ProcessRow[], root: number): { pids: number[]; mb: number } {
  const children = new Map<number, ProcessRow[]>()
  for (const row of rows) children.set(row.ppid, [...(children.get(row.ppid) ?? []), row])
  const self = rows.find(row => row.pid === root)
  if (!self) return { pids: [], mb: 0 }
  const pids: number[] = []
  let kb = 0
  const stack = [self]
  while (stack.length > 0) {
    const row = stack.pop()!
    pids.push(row.pid)
    kb += row.rssKb
    stack.push(...(children.get(row.pid) ?? []))
  }
  return { pids, mb: Math.round(kb / 1024) }
}

/** The worker to kill, if any: one past its own cap, else the largest once all of them pass the ceiling. */
export function overLimit(
  trees: ReadonlyMap<number, number>,
  capMb: number,
  ceilingMb: number,
): { worker: number; reason: string } | null {
  for (const [worker, mb] of trees) {
    if (mb > capMb) return { worker, reason: `${mb} MB, over the ${capMb} MB per-worker cap` }
  }
  const total = [...trees.values()].reduce((sum, mb) => sum + mb, 0)
  if (total <= ceilingMb) return null
  const [largest] = [...trees].sort((a, b) => b[1] - a[1])
  return largest ? { worker: largest[0], reason: `the workers reached ${total} MB, over the ${ceilingMb} MB ceiling; this one held ${largest[1]} MB` } : null
}

/** MemAvailable on Linux; os.freemem() elsewhere, which reports MemFree there and is lower. */
function availableMemoryMb(): number {
  try {
    const match = MEM_AVAILABLE_RE.exec(readFileSync('/proc/meminfo', 'utf8'))
    if (match) return Math.floor(Number(match[1]) / 1024)
  } catch (error) {
    // Not Linux: fall back to freemem().
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return Math.floor(freemem() / 1024 / 1024)
}

function listTestFiles(): string[] {
  const run = Bun.spawnSync(['git', 'ls-files', '-z'], { cwd: REPO_ROOT })
  if (run.exitCode !== 0) throw new Error(`git ls-files failed: ${run.stderr.toString()}`)
  return run.stdout
    .toString()
    .split('\0')
    .filter(file => TEST_FILE_RE.test(file))
}

function parseJobs(argv: readonly string[]): number | null {
  const at = argv.indexOf('--jobs')
  if (at === -1) return null
  const jobs = Number(argv[at + 1])
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error(`--jobs takes a positive integer, got ${argv[at + 1]}`)
  return jobs
}

type Worker = { index: number; child: Subprocess; killed?: string }
type WorkerResult = { files: number; code: number; seconds: number; output: string; killed?: string }

const running = new Map<number, Worker>()

async function runWorker(index: number, files: readonly string[]): Promise<WorkerResult> {
  const scratch = mkdtempSync(join(tmpdir(), `claudin-test-w${index + 1}-`))
  const configDir = join(scratch, 'config')
  mkdirSync(configDir)
  const started = performance.now()
  // sh folds stderr into stdout, so the worker's lines keep their order, and
  // its exec leaves the bun pid as the tree's root. The `./` makes bun read
  // each argument as a path, not as a name filter.
  const child = Bun.spawn(['sh', '-c', 'exec "$0" test --isolate "$@" 2>&1', process.execPath, ...files.map(file => `./${file}`)], {
    cwd: REPO_ROOT,
    env: { ...process.env, TMPDIR: scratch, CLAUDIN_CONFIG_DIR: configDir },
    stdout: 'pipe',
    stderr: 'inherit',
  })
  const worker: Worker = { index, child }
  running.set(child.pid, worker)
  const output = await new Response(child.stdout).text()
  const code = await child.exited
  running.delete(child.pid)
  rmSync(scratch, { recursive: true, force: true })
  return { files: files.length, code, seconds: (performance.now() - started) / 1000, output, killed: worker.killed }
}

/** Every second: size each worker's tree and kill the one over a limit. Stops itself where `ps` is missing. */
function watchMemory(ceilingMb: number): () => void {
  const timer = setInterval(() => {
    const ps = Bun.spawnSync(['ps', '-eo', 'pid=,ppid=,rss='])
    if (ps.exitCode !== 0) {
      console.error('test:parallel: `ps` failed, so worker memory is no longer watched')
      clearInterval(timer)
      return
    }
    const rows = parsePs(ps.stdout.toString())
    const trees = new Map([...running.keys()].map(pid => [pid, processTree(rows, pid)] as const))
    const verdict = overLimit(new Map([...trees].map(([pid, tree]) => [pid, tree.mb])), WORKER_CAP_MB, ceilingMb)
    if (!verdict) return
    const worker = running.get(verdict.worker)!
    worker.killed = verdict.reason
    console.error(`test:parallel: killing worker ${worker.index + 1}: ${verdict.reason}`)
    for (const pid of trees.get(verdict.worker)!.pids) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch (error) {
        // Already gone.
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }
  }, WATCH_INTERVAL_MS)
  return () => clearInterval(timer)
}

function summary(results: readonly WorkerResult[]): string {
  const row = (label: string, files: number, c: Counts, code: string, seconds: string) =>
    `${label.padEnd(7)}${String(files).padStart(6)}${String(c.tests).padStart(8)}${String(c.pass).padStart(8)}${String(c.fail).padStart(6)}${String(c.skip).padStart(6)}${code.padStart(6)}${seconds.padStart(9)}`
  const counts = results.map(result => parseCounts(result.output))
  const total = counts.reduce((sum, c) => ({
    pass: sum.pass + c.pass,
    fail: sum.fail + c.fail,
    skip: sum.skip + c.skip,
    tests: sum.tests + c.tests,
    files: sum.files + c.files,
  }))
  const lines = [
    '',
    '── test:parallel summary ──',
    `${'worker'.padEnd(7)}${'files'.padStart(6)}${'tests'.padStart(8)}${'pass'.padStart(8)}${'fail'.padStart(6)}${'skip'.padStart(6)}${'exit'.padStart(6)}${'time'.padStart(9)}`,
    ...results.map((result, i) =>
      row(`${i + 1}/${results.length}`, result.files, counts[i]!, String(result.code), `${result.seconds.toFixed(1)}s`),
    ),
    row(
      'total',
      results.reduce((sum, result) => sum + result.files, 0),
      total,
      String(exitStatus(results.map(result => result.code))),
      `${Math.max(...results.map(result => result.seconds)).toFixed(1)}s`,
    ),
  ]
  const killed = results.flatMap((result, i) => (result.killed ? [`  worker ${i + 1}: ${result.killed}`] : []))
  if (killed.length > 0) lines.push('', 'killed:', ...killed)
  // bun repeats every `(fail)` line in the recap at the end of its output.
  const failures = results.flatMap(result => [...new Set(result.output.match(FAIL_LINE_RE) ?? [])])
  if (failures.length > 0) lines.push('', 'failures:', ...failures.map(line => `  ${line}`))
  return lines.join('\n')
}

async function main(): Promise<number> {
  const files = listTestFiles()
  const cores = availableParallelism()
  const availableMb = availableMemoryMb()
  const groups = split(files, parseJobs(process.argv.slice(2)) ?? workerCount(cores, availableMb, files.length))
  const ceilingMb = Math.floor(availableMb * CEILING_SHARE)
  console.log(
    `test:parallel: ${files.length} files in ${groups.length} workers (${cores} cores, ${(availableMb / 1024).toFixed(1)} GB available, ceiling ${(ceilingMb / 1024).toFixed(1)} GB)`,
  )
  process.on('SIGINT', () => {
    for (const { child } of running.values()) child.kill()
    process.exit(130)
  })
  const stopWatching = watchMemory(ceilingMb)
  const results = await Promise.all(
    groups.map(async (group, i) => {
      const result = await runWorker(i, group)
      process.stdout.write(
        `\n── worker ${i + 1}/${groups.length}: ${result.files} files, exit ${result.code}, ${result.seconds.toFixed(1)}s ──\n${result.output}`,
      )
      return result
    }),
  )
  stopWatching()
  // The same stream as the worker blocks: into a pipe, console.log overtakes
  // a process.stdout.write still draining and lands inside the last block.
  process.stdout.write(`${summary(results)}\n`)
  return exitStatus(results.map(result => result.code))
}

if (import.meta.main) {
  process.exitCode = await main()
}
