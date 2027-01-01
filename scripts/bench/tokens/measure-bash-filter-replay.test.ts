/**
 * Replays the Bash output filter over the commands the agent actually ran: of
 * real traffic, what share of the characters it takes out, and from which
 * commands. What it takes out of a capture of one tool is in
 * `reductionFloors.test.ts`, which runs everywhere and is a gate. This one
 * ALWAYS PASSES: a gate keyed on a corpus that exists on one machine would fail
 * for everyone else.
 *
 * Runs as a Bun test so `src/...` imports resolve. Build the corpus first (it
 * lands outside the repo, see the extractor):
 *
 *   bun scripts/bench/tokens/extract-bash-corpus.ts --days 60
 *   bun test scripts/bench/tokens/measure-bash-filter-replay.test.ts
 *
 * With no corpus on disk the test logs how to make one and returns.
 *
 * The transcript holds the output of the command as it ran, filter included. A
 * result that carries its tag or its cut is the filter's work already, so it is
 * left out of the replay and counted apart, by what the tag says it took.
 */
import { test } from 'bun:test'
import { existsSync, readFileSync } from 'fs'
import { applyBashFilterToStdout } from 'src/tools/shared/outputFilter/Bash/index.js'
import { canonicalizeForMatching } from 'src/tools/shared/outputFilter/Bash/registry.js'
import {
  CORPUS_PATH,
  type CorpusEntry,
  LEADING_CD_RE,
  pad,
  padLeft,
  pct,
  readCorpus,
} from './transcriptCorpus.js'

const WS_RE = /\s+/
/** The marker attributes the production filter left behind on an entry. */
const MARKER_RE =
  /^<bash-output-(?:filtered|rewritten)(?:\s[^>]*)?>([\s\S]*)<\/bash-output-(?:filtered|rewritten)>$/
const REDUCTION_ATTR_RE = /\sreduction="(\d+)%"/
/** Subcommand-carrying binaries — `git log` is a head, `git` alone is not. */
const TWO_TOKEN_HEADS = new Set([
  'bun',
  'bunx',
  'cargo',
  'docker',
  'dotnet',
  'gh',
  'git',
  'glab',
  'go',
  'jj',
  'npm',
  'pip',
  'pnpm',
  'poetry',
  'uv',
  'yarn',
])

function head(command: string): string {
  // The leading `cd` is stripped textually rather than via
  // `splitTopLevelSegments`, which returns null for anything holding a pipe —
  // and `cd x && grep … | head` is the single most common shape in the corpus,
  // so asking the splitter files 16% of the traffic under the head `cd`.
  let subject = canonicalizeForMatching(command)
  let stripped = subject.replace(LEADING_CD_RE, '')
  while (stripped !== subject) {
    subject = canonicalizeForMatching(stripped)
    stripped = subject.replace(LEADING_CD_RE, '')
  }
  const parts = subject.split(WS_RE)
  const first = parts[0] ?? ''
  if (!TWO_TOKEN_HEADS.has(first)) return first
  const second = parts[1] ?? ''
  return second.startsWith('-') ? first : `${first} ${second}`.trim()
}

type Bucket = { calls: number; raw: number; kept: number; filtered: number }

function bucket(): Bucket {
  return { calls: 0, raw: 0, kept: 0, filtered: 0 }
}

function add(b: Bucket, raw: number, kept: number, didFilter: boolean): void {
  b.calls += 1
  b.raw += raw
  b.kept += kept
  if (didFilter) b.filtered += 1
}

function saved(b: Bucket): string {
  return pct(b.raw - b.kept, b.raw)
}

/**
 * What the production filter already removed from ONE marked entry.
 *
 * Its tag discloses `reduction="N%"`, measured by `applyPipeline` as
 * `(origLen - bodyLen) / origLen`, so the pre-filter size is recoverable:
 * `origLen = bodyLen / (1 - N/100)`.
 *
 * Returns null when the entry carries no usable marker. N=100 is refused rather
 * than divided by — a body that reduced to nothing gives no ratio to invert.
 */
function productionSaving(entry: CorpusEntry): { raw: number; kept: number } | null {
  if (!entry.alreadyFiltered) return null
  const body = MARKER_RE.exec(entry.text)?.[1]
  if (body === undefined) return null
  const n = Number(REDUCTION_ATTR_RE.exec(entry.text)?.[1] ?? NaN)
  if (!Number.isFinite(n) || n <= 0 || n >= 100) return null
  return { raw: Math.round(body.length / (1 - n / 100)), kept: body.length }
}

test('bash filter replay over recorded sessions', () => {
  if (!existsSync(CORPUS_PATH)) {
    console.log(
      `no corpus at ${CORPUS_PATH} — build one with:\n` +
        '  bun scripts/bench/tokens/extract-bash-corpus.ts --days 60',
    )
    return
  }

  const entries = readCorpus()
  const all = bucket()
  /** Entries whose recorded text IS the raw command output. */
  const clean = bucket()
  /** Reconstructed from the markers: what the filter already did in production. */
  const production = bucket()
  const heads = new Map<string, Bucket>()
  let errorEntries = 0
  let errorChars = 0
  for (const entry of entries) {
    const out = entry.alreadyFiltered ? entry.text : applyBashFilterToStdout(entry.text, entry.isError, entry.command)
    const didFilter = out !== entry.text
    const raw = entry.text.length
    const kept = out.length

    add(all, raw, kept, didFilter)
    if (!entry.alreadyFiltered && !entry.truncatedUpstream) {
      add(clean, raw, kept, didFilter)
    }
    const already = productionSaving(entry)
    if (already) add(production, already.raw, already.kept, true)
    if (entry.isError) {
      errorEntries += 1
      errorChars += raw
    }

    const h = head(entry.command)
    const hb = heads.get(h) ?? bucket()
    add(hb, raw, kept, didFilter)
    heads.set(h, hb)
  }

  console.log(`corpus:  ${entries.length} Bash calls, ${all.raw} chars`)
  console.log(
    `already done in production: ${production.calls} calls, ` +
      `${production.raw - production.kept} chars removed before recording ` +
      `(${saved(production)} of their own pre-filter ${production.raw})`,
  )
  console.log(
    `filtered: ${all.filtered} calls (${pct(all.filtered, all.calls)}), ` +
      `${all.raw - all.kept} chars removed (${saved(all)} of Bash)`,
  )
  // The corpus records POST-filter text, so the pre-filter total is what the
  // commands actually printed: the recorded characters plus the ones production
  // had already removed from the marked entries.
  const productionRemoved = production.raw - production.kept
  const replayRemoved = all.raw - all.kept
  const preFilterChars = all.raw + productionRemoved
  console.log(
    `  → coverage today, counting both: ` +
      `${pct(production.calls + all.filtered, all.calls)} of calls, ` +
      `${pct(productionRemoved + replayRemoved, preFilterChars)} of pre-filter chars removed ` +
      `(${productionRemoved} in production + ${replayRemoved} by this build)`,
  )
  console.log(
    `  excluding already-filtered / upstream-truncated entries: ` +
      `${clean.calls} calls, ${pct(clean.filtered, clean.calls)} covered, ${saved(clean)} removed`,
  )
  console.log(
    `  error results: ${errorEntries} calls, ${errorChars} chars (${pct(errorChars, all.raw)} of Bash)`,
  )

  console.log('\ntop heads by chars')
  console.log(
    `  ${pad('head', 22)} ${padLeft('calls', 6)} ${padLeft('chars', 10)} ${padLeft('%chars', 7)} ${padLeft('cover', 7)} ${padLeft('saved', 7)}`,
  )
  for (const [name, b] of [...heads.entries()]
    .sort((a, b) => b[1].raw - a[1].raw)
    .slice(0, 25)) {
    console.log(
      `  ${pad(name || '(empty)', 22)} ${padLeft(String(b.calls), 6)} ${padLeft(String(b.raw), 10)} ` +
        `${padLeft(pct(b.raw, all.raw), 7)} ${padLeft(pct(b.filtered, b.calls), 7)} ${padLeft(saved(b), 7)}`,
    )
  }
  // A 60-day corpus (~19k calls, 30 MB) replays in ~6 s, past bun's 5 s default.
}, 120_000)
