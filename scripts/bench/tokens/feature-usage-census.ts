/**
 * Feature-usage census: how the context-relief features were actually used
 * over a date window of recorded sessions.
 *
 *   - Bash output filter — calls / blocked (redirects) / ran, the marker mix
 *     (filtered / rewritten / persisted / raw), reduction distribution and the
 *     estimated chars saved, the heads that produced the biggest RAW results
 *     (the gap), and the anomalies worth a look: a body with MORE lines than
 *     the original, a listing command that had lines omitted, a marginal
 *     reduction that cost more wrapper than it saved.
 *   - Grep output modes — explicit `output_mode` mix, `head_limit` / context /
 *     `path` scoping, the auto-pivot to the symbol map and whether the model
 *     took its hint, `files_with_matches` → `content` re-runs of one pattern,
 *     and the globs with a `/` in them, split by whether `path` is the session
 *     cwd: ripgrep anchors such a glob at the directory it runs in, so before
 *     2026-10-31 they came back empty whenever the search path was elsewhere.
 *   - Read shape — outline / symbol / range / full, the auto-outline pivot and
 *     what the model did NEXT on the same file (symbol / range / full / nothing),
 *     re-reads of one path, and the large full bodies that never pivoted. The
 *     unit is a file read: a batch (`file_paths`) is one read per file.
 *   - WaitFor — why each wait ended, the runs of back-to-back waits (each call
 *     past the first is one more request) and the ones after a timeout, CI
 *     polls, and the `timeout_s` asked for.
 *   - Bash share per session — of the grep, file-read and edit work in each
 *     main-thread session, how much went through Bash rather than Grep, Read
 *     and Edit/Patch/Write. Two sessions of 2026-12-02..09 did 85% and 43% of
 *     their greps and 55% and 46% of their edits through Bash, and finding
 *     them took a walk over --dump.
 *   - Chained commands — `then` per tool (Edit, Patch, Write, Refactor,
 *     WaitFor) and Git's `checks`: how many calls carried them, why the ones
 *     dropped were dropped, what did not run and why, a hook's rewrites, the
 *     commits that rode a `then`, and each WaitFor's end.
 *   - Follow-ups — the call right after a result that each lever above aims
 *     to save: a Read limit (auto outline, over-cap page, text preview) and a
 *     read of the same file within 3 calls; a WaitFor and a read next; a grep
 *     for one identifier and a ranged read of a file it named next.
 *
 * Same walk discipline as session-census.ts: recurses into
 * `<session>/subagents/`, dedupes tool uses by id (a fork mirrors its parent's
 * history), pairs tool_use ↔ tool_result by id, and reports calls / blocked /
 * ran rather than raw grep hits. Transcripts are DATA: only aggregates, command
 * HEADS and basenames are printed.
 *
 * Run:
 *   bun scripts/bench/tokens/feature-usage-census.ts --since=2026-09-14 --until=2026-09-15
 *   bun scripts/bench/tokens/feature-usage-census.ts --since=2026-09-14 --exclude=<sessionId> --json
 *   bun scripts/bench/tokens/feature-usage-census.ts --since=2026-09-14 --project=<a>,<b> --dump=<file.jsonl>
 *
 * `--dump` is for a question the reports do not answer: it writes the paired
 * calls of the window, one JSON row each, to the file it names and prints only
 * the count. 33 one-off python/grep passes over the corpus in 2026-11-19..26,
 * 29 of them in one census, each re-derived this walk.
 *
 * An empty window is an answer and exits 0, with its line on stderr: the
 * census runs its scripts in one response, and an exit 1 there skipped the
 * runs beside it. A `--since`/`--until` that is not one date exits 2.
 */
import { readFileSync, writeFileSync } from 'fs'
import { basename, dirname, isAbsolute, resolve, sep } from 'path'
import { isDirAnchoredGlob, splitGlobInput } from 'src/tools/GrepTool/globAnchor.js'
import {
  contentText,
  linesOfCut,
  pad,
  padLeft,
  pct,
  projectDirs,
  stripLeadingCd,
  transcriptFiles,
  type Block,
} from './transcriptCorpus.js'

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

type Args = {
  since: string
  until: string
  /** `--project=a,b`; empty walks the cwd's project. */
  projects: string[]
  exclude: Set<string>
  json: boolean
  dump: string | null
}

function localDate(ts: number): string {
  const d = new Date(ts)
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

export function parseArgs(argv: string[]): Args {
  const get = (k: string): string | null => {
    const hit = argv.find(a => a.startsWith(`--${k}=`))
    return hit ? hit.slice(k.length + 3) : null
  }
  const today = localDate(Date.now())
  return {
    since: get('since') ?? today,
    until: get('until') ?? today,
    projects: (get('project') ?? '').split(',').filter(Boolean),
    exclude: new Set((get('exclude') ?? '').split(',').filter(Boolean)),
    json: argv.includes('--json'),
    dump: get('dump'),
  }
}

function cwdSlug(): string {
  return process.cwd().replace(/[^a-zA-Z0-9]/g, '-')
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const USAGE =
  'usage: feature-usage-census.ts [--since=YYYY-MM-DD] [--until=YYYY-MM-DD] [--project=<slug>,…] [--exclude=<session>,…] [--json | --dump=<file.jsonl>]'

/** Why a window bound is not one local date, or null. */
function badDate(flag: string, value: string): string | null {
  if (DATE_RE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00`))) return null
  return `${flag}=${value} is not one date (YYYY-MM-DD); a window is --since=A --until=B.`
}

// ---------------------------------------------------------------------------
// Walk
// ---------------------------------------------------------------------------

type Use = {
  id: string
  tool: string
  input: Block
  ts: number
  file: string
  session: string
  sub: boolean
  seq: number
  /** The session cwd the record was written under; `''` when it has none. */
  cwd: string
}

export type Call = Use & {
  text: string
  chars: number
  isError: boolean
  answered: boolean
}

function sessionOf(file: string): { session: string; sub: boolean } {
  const dir = dirname(file)
  if (basename(dir) === 'subagents') {
    return { session: basename(dirname(dir)), sub: true }
  }
  return { session: basename(file, '.jsonl'), sub: false }
}

export function walk(files: readonly string[]): Call[] {
  const uses = new Map<string, Use>()
  const results = new Map<string, { text: string; isError: boolean }>()
  let seq = 0
  for (const file of files) {
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const { session, sub } = sessionOf(file)
    for (const line of raw.split('\n')) {
      if (!line) continue
      let rec: Block
      try {
        rec = JSON.parse(line) as Block
      } catch {
        continue
      }
      const message = rec.message as Block | undefined
      const content = message?.content
      if (!Array.isArray(content)) continue
      const ts = Date.parse(String(rec.timestamp ?? ''))
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        const b = block as Block
        if (rec.type === 'assistant' && b.type === 'tool_use' && typeof b.id === 'string') {
          if (uses.has(b.id)) continue
          uses.set(b.id, {
            id: b.id,
            tool: String(b.name ?? ''),
            input: (b.input as Block) ?? {},
            ts,
            file,
            session,
            sub,
            seq: seq++,
            cwd: typeof rec.cwd === 'string' ? rec.cwd : '',
          })
        } else if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
          if (results.has(b.tool_use_id)) continue
          results.set(b.tool_use_id, { text: contentText(b.content), isError: b.is_error === true })
        }
      }
    }
  }
  const calls: Call[] = []
  for (const u of uses.values()) {
    const r = results.get(u.id)
    calls.push({
      ...u,
      text: r?.text ?? '',
      chars: r?.text.length ?? 0,
      isError: r?.isError ?? false,
      answered: r !== undefined,
    })
  }
  return calls.sort((a, b) => a.seq - b.seq)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const fmt = (n: number): string => Math.round(n).toLocaleString('en-US')
const kb = (n: number): string => `${(n / 1024).toFixed(1)}K`

function median(xs: number[]): number {
  if (xs.length === 0) return 0
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

function bump<K>(m: Map<K, number>, k: K, by = 1): void {
  m.set(k, (m.get(k) ?? 0) + by)
}

function sortedEntries<K>(m: Map<K, number>): [K, number][] {
  return [...m.entries()].sort((a, b) => b[1] - a[1])
}

// ---------------------------------------------------------------------------
// Bash
// ---------------------------------------------------------------------------

const BLOCKED_RE = /^(?:<tool_use_error>)?Blocked:/
const REDIRECT_TARGET_RE = /→\s*([A-Za-z_]+)\(/
const FILTERED_TAG_RE = /^<bash-output-filtered([^>]*)>([\s\S]*)<\/bash-output-filtered>\s*$/
const REWRITTEN_TAG_RE = /^<bash-output-rewritten([^>]*)>/
const PERSISTED_RE = /^<persisted-output/
const ATTR_RE = /(\w+)="([^"]*)"/g
const OMITTED_RE = /…(\d+) lines omitted…/g
const ENV_PREFIX_RE = /^(?:\w+=(?:"[^"]*"|'[^']*'|\S*)\s*;?\s*)+/
const SHAPE_RE = /\s(\|\|?|&&|;)\s/
const TWO_TOKEN_HEADS = new Set(['bun', 'npm', 'npx', 'pnpm', 'yarn', 'git', 'gh', 'docker', 'cargo', 'go', 'python', 'python3'])
const LISTING_HEADS = new Set(['ls', 'find', 'tree', 'du', 'wc'])

function commandHead(command: string): string {
  const c = stripLeadingCd(command.trim()).replace(ENV_PREFIX_RE, '')
  const toks = c.split(/\s+/)
  const first = toks[0] ?? ''
  if (TWO_TOKEN_HEADS.has(first) && toks[1] && !toks[1].startsWith('-')) return `${first} ${toks[1]}`
  return first
}

/** The first line of a refusal, minus the tool_use_error wrapper — harness text, never output. */
function refusalLead(text: string): string {
  return text.replace(/^<tool_use_error>/, '').split('\n')[0]!.slice(0, 90)
}

type BashReport = ReturnType<typeof bashReport>

export function bashReport(calls: Call[]) {
  const bash = calls.filter(c => c.tool === 'Bash')
  const blockedBy = new Map<string, number>()
  const unparsedLeads = new Map<string, number>()
  let blocked = 0
  let errors = 0
  let unanswered = 0
  const ran: Call[] = []
  for (const c of bash) {
    if (!c.answered) {
      unanswered++
      continue
    }
    if (BLOCKED_RE.test(c.text)) {
      blocked++
      const m = REDIRECT_TARGET_RE.exec(c.text)
      bump(blockedBy, m?.[1] ?? '(unparsed)')
      if (!m) bump(unparsedLeads, refusalLead(c.text))
      continue
    }
    if (c.isError) {
      errors++
      continue
    }
    ran.push(c)
  }

  // What the model did after a capped result (a body with `…N lines omitted…`):
  // re-sent the same command, asked again with a narrower shape, moved to a
  // dedicated tool, or went on. Looks at the next 3 calls in the same transcript.
  const afterCap = new Map<string, number>()
  const reaskHeads = new Map<string, number>()
  const cappedHeads = new Map<string, { n: number; orig: number; omitted: number }>()
  const nextCallsOf = (c: Call, k: number): Call[] => {
    const out: Call[] = []
    const start = calls.indexOf(c)
    for (let i = start + 1; i < calls.length && out.length < k; i++) {
      if (calls[i]!.file === c.file) out.push(calls[i]!)
    }
    return out
  }

  let filtered = 0
  let rewrittenOnly = 0
  let persisted = 0
  let raw = 0
  let rawChars = 0
  let filteredWrapped = 0
  let filteredBody = 0
  let filteredEstOriginal = 0
  const reductions: number[] = []
  const reductionBuckets = new Map<string, number>()
  const filteredHeads = new Map<string, { n: number; body: number; saved: number }>()
  const rawHeads = new Map<string, { n: number; chars: number; big: number; compound: number }>()
  const rewrites = new Map<string, number>()
  const anomalies = {
    moreLinesThanOriginal: [] as { head: string; lines: string }[],
    listingOmitted: [] as { head: string; omitted: number; lines: string }[],
    marginal: [] as { head: string; reduction: number; body: number }[],
  }
  const bigRaw: { head: string; chars: number; compound: boolean }[] = []

  for (const c of ran) {
    const command = String(c.input.command ?? '')
    const head = commandHead(command)
    const compound = SHAPE_RE.test(stripLeadingCd(command.trim()))
    const text = c.text
    const fm = FILTERED_TAG_RE.exec(text)
    // Since 2027-01-01 a result the filter cut has no tag: its first marker says how many lines there were.
    const untagged = fm ? null : linesOfCut(text)
    if (fm || untagged) {
      filtered++
      const attrs = new Map<string, string>()
      for (const m of (fm?.[1] ?? '').matchAll(ATTR_RE)) attrs.set(m[1]!, m[2]!)
      if (untagged) {
        attrs.set('lines', `${untagged.kept}/${untagged.total}`)
        attrs.set('reduction', `${Math.round(100 * (1 - untagged.kept / untagged.total))}%`)
      }
      // `original` left the marker on 2026-12-01; the call's own command is the same string.
      if (attrs.get('actual')) bump(rewrites, `${attrs.get('original') ?? command} → ${attrs.get('actual')}`)
      const body = fm?.[2] ?? text
      const reduction = Number((attrs.get('reduction') ?? '0').replace('%', ''))
      const lines = attrs.get('lines') ?? ''
      const [bodyLines, origLines] = lines.split('/').map(Number)
      reductions.push(reduction)
      const bucket =
        reduction < 10 ? '<10%' : reduction < 30 ? '10-30%' : reduction < 50 ? '30-50%' : reduction < 75 ? '50-75%' : '75%+'
      bump(reductionBuckets, bucket)
      const est = reduction < 100 ? body.length / (1 - reduction / 100) : body.length
      filteredWrapped += text.length
      filteredBody += body.length
      filteredEstOriginal += est
      const fh = filteredHeads.get(head) ?? { n: 0, body: 0, saved: 0 }
      fh.n++
      fh.body += body.length
      fh.saved += est - body.length
      filteredHeads.set(head, fh)
      if (bodyLines !== undefined && origLines !== undefined && bodyLines > origLines) {
        anomalies.moreLinesThanOriginal.push({ head, lines })
      }
      const omitted = [...body.matchAll(OMITTED_RE)].reduce((s, m) => s + Number(m[1]), 0)
      if (omitted > 0 && LISTING_HEADS.has(head.split(' ')[0]!)) {
        anomalies.listingOmitted.push({ head, omitted, lines })
      }
      if (omitted > 0) {
        const ch = cappedHeads.get(head) ?? { n: 0, orig: 0, omitted: 0 }
        ch.n++
        ch.orig += origLines ?? 0
        ch.omitted += omitted
        cappedHeads.set(head, ch)
        const next = nextCallsOf(c, 3)
        const sameCmd = next.find(n => n.tool === 'Bash' && String(n.input.command ?? '') === command)
        // "Same target": a later Bash call with the same head that names one of
        // the original's path arguments VERBATIM (or is the original command
        // with a pipe appended) — the model asking again about the thing it
        // just lost the middle of, versus listing a sub-directory next.
        const targets = new Set(command.split(/\s+/).filter(t => t.includes('/') && !t.startsWith('-')))
        const sameTarget = next.find(
          n =>
            n.tool === 'Bash' &&
            n !== sameCmd &&
            commandHead(String(n.input.command ?? '')) === head &&
            (String(n.input.command ?? '').startsWith(command) ||
              String(n.input.command ?? '')
                .split(/\s+/)
                .some(t => targets.has(t))),
        )
        const sameHead = next.find(n => n.tool === 'Bash' && n !== sameCmd && n !== sameTarget && commandHead(String(n.input.command ?? '')) === head)
        const dedicated = next.find(n => n.tool === 'Glob' || n.tool === 'Grep' || n.tool === 'Read')
        if (sameCmd || sameTarget) bump(reaskHeads, head)
        bump(
          afterCap,
          sameCmd
            ? 're-sent same command'
            : sameTarget
              ? 'same head, same target'
              : sameHead
                ? 'same head, other target'
                : dedicated
                  ? `moved to ${dedicated.tool}`
                  : 'went on',
        )
      }
      if (reduction < 15) anomalies.marginal.push({ head, reduction, body: body.length })
      continue
    }
    if (REWRITTEN_TAG_RE.test(text)) {
      rewrittenOnly++
      const attrs = new Map<string, string>()
      for (const m of REWRITTEN_TAG_RE.exec(text)![1]!.matchAll(ATTR_RE)) attrs.set(m[1]!, m[2]!)
      bump(rewrites, `${attrs.get('original') ?? command} → ${attrs.get('actual') ?? '?'}`)
      continue
    }
    if (PERSISTED_RE.test(text)) {
      persisted++
      continue
    }
    raw++
    rawChars += c.chars
    const rh = rawHeads.get(head) ?? { n: 0, chars: 0, big: 0, compound: 0 }
    rh.n++
    rh.chars += c.chars
    if (c.chars >= 1024) rh.big++
    if (compound) rh.compound++
    rawHeads.set(head, rh)
    if (c.chars >= 1024) bigRaw.push({ head, chars: c.chars, compound })
  }

  return {
    calls: bash.length,
    unanswered,
    blocked,
    blockedBy: sortedEntries(blockedBy),
    unparsedLeads: sortedEntries(unparsedLeads),
    errors,
    ran: ran.length,
    filtered,
    rewrittenOnly,
    persisted,
    raw,
    rawChars,
    rawBig: bigRaw.length,
    rawBigChars: bigRaw.reduce((s, b) => s + b.chars, 0),
    rawBigCompound: bigRaw.filter(b => b.compound).length,
    filteredWrapped,
    filteredBody,
    filteredEstOriginal,
    reductionMedian: median(reductions),
    reductionBuckets: sortedEntries(reductionBuckets),
    filteredHeads: [...filteredHeads.entries()].sort((a, b) => b[1].saved - a[1].saved),
    rawHeads: [...rawHeads.entries()].sort((a, b) => b[1].chars - a[1].chars),
    rewrites: sortedEntries(rewrites),
    anomalies,
    cappedHeads: [...cappedHeads.entries()].sort((a, b) => b[1].n - a[1].n),
    afterCap: sortedEntries(afterCap),
    reaskHeads: sortedEntries(reaskHeads),
    bigRaw: bigRaw.sort((a, b) => b.chars - a.chars).slice(0, 12),
  }
}

// ---------------------------------------------------------------------------
// Grep
// ---------------------------------------------------------------------------

const GREP_AUTO_PIVOT = 'Search matched broadly; returned the symbol map instead of matching lines'
const GREP_NO_MATCH_RE = /^No matches found/
const GREP_INCOMPLETE_RE = /INCOMPLETE/
const GREP_IGNORED_FALLBACK_RE = /excluded by \.gitignore|--no-ignore/
const GREP_PAGINATION_RE = /\[Showing results with pagination/

function grepMode(input: Block): string {
  return String(input.output_mode ?? 'files_with_matches')
}

export function grepReport(calls: Call[]) {
  const grep = calls.filter(c => c.tool === 'Grep' && c.answered)
  const byMode = new Map<string, { n: number; chars: number; sizes: number[]; noMatch: number; errors: number }>()
  const byModeSub = new Map<string, number>()
  const byModeMain = new Map<string, number>()
  let withHeadLimit = 0
  let withHeadLimitZero = 0
  let withHeadLimitZeroChars = 0
  const headLimitZeroByMode = new Map<string, number>()
  let headLimitZeroContentBig = 0
  let headLimitZeroContentBigChars = 0
  let withContext = 0
  let withPath = 0
  let withGlobOrType = 0
  let withMultiline = 0
  let autoPivot = 0
  let explicitSymbols = 0
  let incomplete = 0
  let ignoredFallback = 0
  let paginated = 0
  let contentOver6k = 0
  let contentOver6kChars = 0
  let contentOver6kWithLimit = 0
  let contentOver6kWithContext = 0
  const contentOver6kLimits = new Map<string, number>()
  let contentNoScopeNoLimit = 0
  let contentNoScopeNoLimitChars = 0
  let slashGlobAtCwd = 0
  let slashGlobAtCwdEmpty = 0
  let slashGlobElsewhere = 0
  let slashGlobElsewhereEmpty = 0
  let negatedSlashGlobElsewhere = 0

  for (const c of grep) {
    const mode = grepMode(c.input)
    const m = byMode.get(mode) ?? { n: 0, chars: 0, sizes: [], noMatch: 0, errors: 0 }
    m.n++
    m.chars += c.chars
    m.sizes.push(c.chars)
    if (GREP_NO_MATCH_RE.test(c.text)) m.noMatch++
    if (c.isError) m.errors++
    byMode.set(mode, m)
    bump(c.sub ? byModeSub : byModeMain, mode)
    if (c.input.head_limit !== undefined) withHeadLimit++
    if (c.input.head_limit === 0) {
      withHeadLimitZero++
      withHeadLimitZeroChars += c.chars
      bump(headLimitZeroByMode, mode)
      if (mode === 'content' && c.chars > 6 * 1024) {
        headLimitZeroContentBig++
        headLimitZeroContentBigChars += c.chars
      }
    }
    if (c.input['-A'] !== undefined || c.input['-B'] !== undefined || c.input['-C'] !== undefined || c.input.context !== undefined) withContext++
    if (c.input.path !== undefined) withPath++
    if (c.input.glob !== undefined || c.input.type !== undefined) withGlobOrType++
    if (c.input.multiline === true) withMultiline++
    if (c.text.includes(GREP_AUTO_PIVOT)) autoPivot++
    if (mode === 'symbols') explicitSymbols++
    if (GREP_INCOMPLETE_RE.test(c.text)) incomplete++
    if (GREP_IGNORED_FALLBACK_RE.test(c.text) && !GREP_NO_MATCH_RE.test(c.text)) ignoredFallback++
    if (GREP_PAGINATION_RE.test(c.text)) paginated++
    if (mode === 'content' && c.chars > 6 * 1024) {
      contentOver6k++
      contentOver6kChars += c.chars
      if (c.input.head_limit !== undefined) contentOver6kWithLimit++
      bump(contentOver6kLimits, String(c.input.head_limit ?? 'unset'))
      if (c.input['-A'] !== undefined || c.input['-B'] !== undefined || c.input['-C'] !== undefined || c.input.context !== undefined) contentOver6kWithContext++
    }
    if (mode === 'content' && c.input.path === undefined && c.input.head_limit === undefined) {
      contentNoScopeNoLimit++
      contentNoScopeNoLimitChars += c.chars
    }
    const anchored = typeof c.input.glob === 'string' && c.cwd ? splitGlobInput(c.input.glob).filter(isDirAnchoredGlob) : []
    if (anchored.length > 0) {
      const elsewhere = resolve(c.cwd, String(c.input.path ?? '.')) !== c.cwd
      const empty = GREP_NO_MATCH_RE.test(c.text)
      if (anchored.some(p => !p.startsWith('!'))) {
        if (elsewhere) {
          slashGlobElsewhere++
          if (empty) slashGlobElsewhereEmpty++
        } else {
          slashGlobAtCwd++
          if (empty) slashGlobAtCwdEmpty++
        }
      }
      if (elsewhere && anchored.some(p => p.startsWith('!'))) negatedSlashGlobElsewhere++
    }
  }

  // Follow-ups: the next Grep in the same transcript with the same pattern.
  const transitions = new Map<string, number>()
  const contentRerunKinds = new Map<string, number>()
  let pivotThenHint = 0
  let pivotThenNothing = 0
  let pivotThenSame = 0
  const byFile = new Map<string, Call[]>()
  for (const c of grep) {
    const list = byFile.get(c.file) ?? []
    list.push(c)
    byFile.set(c.file, list)
  }
  for (const list of byFile.values()) {
    for (let i = 0; i < list.length; i++) {
      const a = list[i]!
      const pat = String(a.input.pattern ?? '')
      let next: Call | null = null
      for (let j = i + 1; j < list.length; j++) {
        if (String(list[j]!.input.pattern ?? '') === pat) {
          next = list[j]!
          break
        }
      }
      if (next) bump(transitions, `${grepMode(a.input)} → ${grepMode(next.input)}`)
      if (next && grepMode(a.input) === 'content' && grepMode(next.input) === 'content') {
        const ai = a.input
        const ni = next.input
        const kind =
          JSON.stringify(ai) === JSON.stringify(ni)
            ? 'identical'
            : ni.offset !== undefined && ni.offset !== ai.offset
              ? 'paged (offset)'
              : ni.path !== ai.path
                ? 'path changed'
                : ni.head_limit !== ai.head_limit
                  ? 'head_limit changed'
                  : ni.glob !== ai.glob || ni.type !== ai.type
                    ? 'glob/type changed'
                    : 'context/flags changed'
        bump(contentRerunKinds, kind)
      }
      if (a.text.includes(GREP_AUTO_PIVOT)) {
        if (!next) pivotThenNothing++
        else if (
          next.input.head_limit !== undefined ||
          (next.input.path !== undefined && next.input.path !== a.input.path) ||
          (next.input.glob !== undefined && next.input.glob !== a.input.glob)
        ) {
          pivotThenHint++
        } else pivotThenSame++
      }
    }
  }

  return {
    calls: grep.length,
    byMode: [...byMode.entries()].map(([mode, m]) => ({
      mode,
      n: m.n,
      chars: m.chars,
      median: median(m.sizes),
      noMatch: m.noMatch,
      errors: m.errors,
    })),
    byModeMain: sortedEntries(byModeMain),
    byModeSub: sortedEntries(byModeSub),
    withHeadLimit,
    withHeadLimitZero,
    withHeadLimitZeroChars,
    headLimitZeroByMode: sortedEntries(headLimitZeroByMode),
    headLimitZeroContentBig,
    headLimitZeroContentBigChars,
    withContext,
    withPath,
    withGlobOrType,
    withMultiline,
    autoPivot,
    explicitSymbols,
    incomplete,
    ignoredFallback,
    paginated,
    contentOver6k,
    contentOver6kChars,
    contentOver6kWithLimit,
    contentOver6kWithContext,
    contentOver6kLimits: sortedEntries(contentOver6kLimits),
    contentNoScopeNoLimit,
    contentNoScopeNoLimitChars,
    slashGlobAtCwd,
    slashGlobAtCwdEmpty,
    slashGlobElsewhere,
    slashGlobElsewhereEmpty,
    negatedSlashGlobElsewhere,
    transitions: sortedEntries(transitions),
    contentRerunKinds: sortedEntries(contentRerunKinds),
    pivotThenHint,
    pivotThenSame,
    pivotThenNothing,
  }
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

// Three leads render an outline: an explicit `view='outline'`, the size pivot
// ("is large — showing a structural outline") and the read-cap overflow
// ("exceeds the read cap — showing a structural outline").
const READ_OUTLINE_RE =
  /^<system-reminder>\n(?:Structural outline of '|File '[^']*' \(\d+ lines\) (?:is large|exceeds the read cap))/
const READ_OVERCAP_RE = /^<system-reminder>\nFile '[^']*' \(\d+ lines\) exceeds the read cap/
const READ_AUTO_PIVOT = 'File is large; returned outline instead of full body'
const READ_OUTLINE_LINES_RE = /^<system-reminder>\n[^\n]*?\((\d+) lines\)/
// A batch Read's result: one `==> path <==` line ahead of each file's section.
const BATCH_SECTION_RE = /^==> .+? <==$/m
const SECTION_EDGE_RE = /^\n+|\n+$/g
// `apply_patch` is the patch tool's wire name before 2026-09-24.
const EDIT_TOOLS = new Set(['Edit', 'Write', 'apply_patch', 'Patch'])

function readShape(input: Block): string {
  if (input.symbol !== undefined) return 'symbol'
  if (input.view === 'outline') return 'outline'
  if (input.offset !== undefined || input.limit !== undefined) return 'range'
  if (input.view === 'full') return 'full(explicit)'
  if (input.pages !== undefined) return 'pdf-pages'
  return 'full(default)'
}

/**
 * A Read as the files it read. A batch (`file_paths`) carries no `file_path`,
 * so until 2026-11-16 every batch of a transcript counted as one read of the
 * same empty path: a blank basename at the top of the re-read table (61 reads,
 * 572K chars in that census) and "(none)" among the extensions. Each file of
 * a batch is a read of its own here, with its section of the result as its
 * text. A result that does not split into one section per file (an error, a
 * clipped result) shares its size evenly and keeps no text.
 */
function fileReads(c: Call): Call[] {
  const paths = Array.isArray(c.input.file_paths)
    ? c.input.file_paths.filter((p): p is string => typeof p === 'string')
    : []
  if (paths.length === 0) return [c]
  const { file_paths: _batch, ...rest } = c.input
  const sections = c.text.split(BATCH_SECTION_RE).slice(1)
  const split = sections.length === paths.length
  return paths.map((path, i) => {
    const text = split ? sections[i]!.replace(SECTION_EDGE_RE, '') : ''
    return {
      ...c,
      input: { ...rest, file_path: path },
      text,
      chars: split ? text.length : Math.round(c.chars / paths.length),
    }
  })
}

export function readReport(calls: Call[]) {
  const readCalls = calls.filter(c => c.tool === 'Read' && c.answered)
  const reads = readCalls.flatMap(fileReads)
  const batches = readCalls.filter(c => Array.isArray(c.input.file_paths))
  const byShape = new Map<string, { n: number; chars: number; sizes: number[]; errors: number }>()
  const byShapeMain = new Map<string, number>()
  const byShapeSub = new Map<string, number>()
  let outlineResults = 0
  let overcap = 0
  let autoPivots = 0
  let autoPivotChars = 0
  let autoPivotSourceLines = 0
  let defaultOver10k = 0
  let defaultOver10kChars = 0
  const defaultOver10kExt = new Map<string, number>()
  const followAfterAuto = new Map<string, number>()
  const followAfterExplicit = new Map<string, number>()
  let outlineThenFullSameFile = 0
  let outlineThenFullChars = 0

  const byFile = new Map<string, Call[]>()
  for (const c of reads) {
    const shape = readShape(c.input)
    const s = byShape.get(shape) ?? { n: 0, chars: 0, sizes: [], errors: 0 }
    s.n++
    s.chars += c.chars
    s.sizes.push(c.chars)
    if (c.isError) s.errors++
    byShape.set(shape, s)
    bump(c.sub ? byShapeSub : byShapeMain, shape)
    if (READ_OUTLINE_RE.test(c.text)) outlineResults++
    if (READ_OVERCAP_RE.test(c.text)) overcap++
    if (c.text.includes(READ_AUTO_PIVOT)) {
      autoPivots++
      autoPivotChars += c.chars
      const m = READ_OUTLINE_LINES_RE.exec(c.text)
      if (m) autoPivotSourceLines += Number(m[1])
    }
    if (shape === 'full(default)' && c.chars > 10 * 1024 && !READ_OUTLINE_RE.test(c.text)) {
      defaultOver10k++
      defaultOver10kChars += c.chars
      const path = String(c.input.file_path ?? '')
      const ext = path.includes('.') ? path.slice(path.lastIndexOf('.')) : '(none)'
      bump(defaultOver10kExt, ext)
    }
    const list = byFile.get(c.file) ?? []
    list.push(c)
    byFile.set(c.file, list)
  }

  // Follow-up after an outline result, on the same path in the same transcript.
  let rereadPaths = 0
  let rereadExtraCalls = 0
  let rereadExtraChars = 0
  let distinctPaths = 0
  const rereadBasenames = new Map<string, { n: number; chars: number; shapes: Map<string, number> }>()
  // A slice-walk: 3+ range reads of one path with no outline/symbol read of it
  // before them. "Contiguous" is the subset where each next offset picks up
  // where the previous slice ended (±20 lines) — the re-read loop the
  // auto-outline exists to prevent, as opposed to Grep-driven jumps.
  let sliceWalks = 0
  let sliceWalkCalls = 0
  let sliceWalkChars = 0
  let contiguousWalks = 0
  let contiguousWalkCalls = 0
  let contiguousWalkChars = 0
  // An edit followed by a read of the same path later in the same transcript.
  let readAfterEdit = 0
  let readAfterEditChars = 0
  const editedAt = new Map<string, number[]>() // `${file}\u0000${path}` → seq of each write
  for (const c of calls) {
    if (!EDIT_TOOLS.has(c.tool)) continue
    const paths: string[] = []
    if (typeof c.input.file_path === 'string') paths.push(c.input.file_path)
    if (typeof c.input.patchText === 'string') {
      for (const m of c.input.patchText.matchAll(/^\*\*\* (?:Update|Add) File: (.+)$/gm)) paths.push(m[1]!.trim())
    }
    for (const p of paths) {
      const k = `${c.file}\u0000${absoluteIn(c.cwd, p)}`
      const l = editedAt.get(k) ?? []
      l.push(c.seq)
      editedAt.set(k, l)
    }
  }
  for (const list of byFile.values()) {
    const perPath = new Map<string, Call[]>()
    for (const c of list) {
      const p = String(c.input.file_path ?? '')
      const l = perPath.get(p) ?? []
      l.push(c)
      perPath.set(p, l)
    }
    distinctPaths += perPath.size
    for (const [p, l] of perPath.entries()) {
      if (l.length >= 3) {
        rereadPaths++
        rereadExtraCalls += l.length - 1
        rereadExtraChars += l.slice(1).reduce((s, c) => s + c.chars, 0)
        const base = basename(p)
        const rb = rereadBasenames.get(base) ?? { n: 0, chars: 0, shapes: new Map() }
        rb.n += l.length
        rb.chars += l.reduce((s, c) => s + c.chars, 0)
        for (const c of l) bump(rb.shapes, readShape(c.input))
        rereadBasenames.set(base, rb)
      }
      // Slice-walk: count range reads before any outline/symbol read of the path.
      let ranges = 0
      let rangeChars = 0
      let chain = 0
      let chainChars = 0
      let bestChain = 0
      let bestChainChars = 0
      let prevEnd: number | null = null
      for (const c of l) {
        const s = readShape(c.input)
        if (s === 'outline' || s === 'symbol') break
        if (s === 'range') {
          ranges++
          rangeChars += c.chars
          const off = Number(c.input.offset ?? 1)
          const lim = Number(c.input.limit ?? 2000)
          if (prevEnd !== null && Math.abs(off - prevEnd) <= 20) {
            chain++
            chainChars += c.chars
          } else {
            chain = 1
            chainChars = c.chars
          }
          if (chain > bestChain) {
            bestChain = chain
            bestChainChars = chainChars
          }
          prevEnd = off + lim
        }
      }
      if (ranges >= 3) {
        sliceWalks++
        sliceWalkCalls += ranges
        sliceWalkChars += rangeChars
      }
      if (bestChain >= 3) {
        contiguousWalks++
        contiguousWalkCalls += bestChain
        contiguousWalkChars += bestChainChars
      }
      const edits = editedAt.get(`${l[0]!.file}\u0000${absoluteIn(l[0]!.cwd, p)}`)
      if (edits) {
        for (const c of l) {
          if (edits.some(e => e < c.seq && !l.some(o => o.seq > e && o.seq < c.seq))) {
            readAfterEdit++
            readAfterEditChars += c.chars
          }
        }
      }
      for (let i = 0; i < l.length; i++) {
        const a = l[i]!
        if (!READ_OUTLINE_RE.test(a.text)) continue
        const auto = a.text.includes(READ_AUTO_PIVOT)
        const next = l[i + 1]
        const target = auto ? followAfterAuto : followAfterExplicit
        if (!next) {
          bump(target, 'none')
          continue
        }
        const shape = readShape(next.input)
        bump(target, shape)
        if (shape === 'full(explicit)' || shape === 'full(default)') {
          outlineThenFullSameFile++
          outlineThenFullChars += next.chars
        }
      }
    }
  }

  return {
    calls: readCalls.length,
    fileReads: reads.length,
    batchCalls: batches.length,
    batchFiles: batches.reduce((n, c) => n + fileReads(c).length, 0),
    byShape: [...byShape.entries()].map(([shape, s]) => ({
      shape,
      n: s.n,
      chars: s.chars,
      median: median(s.sizes),
      errors: s.errors,
    })),
    byShapeMain: sortedEntries(byShapeMain),
    byShapeSub: sortedEntries(byShapeSub),
    outlineResults,
    overcap,
    autoPivots,
    autoPivotChars,
    autoPivotSourceLines,
    defaultOver10k,
    defaultOver10kChars,
    defaultOver10kExt: sortedEntries(defaultOver10kExt),
    followAfterAuto: sortedEntries(followAfterAuto),
    followAfterExplicit: sortedEntries(followAfterExplicit),
    outlineThenFullSameFile,
    outlineThenFullChars,
    distinctPaths,
    rereadPaths,
    rereadExtraCalls,
    rereadExtraChars,
    rereadBasenames: [...rereadBasenames.entries()]
      .sort((a, b) => b[1].chars - a[1].chars)
      .slice(0, 10)
      .map(([base, r]) => ({ base, n: r.n, chars: r.chars, shapes: sortedEntries(r.shapes) })),
    sliceWalks,
    sliceWalkCalls,
    sliceWalkChars,
    contiguousWalks,
    contiguousWalkCalls,
    contiguousWalkChars,
    readAfterEdit,
    readAfterEditChars,
  }
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

const WAITFOR_STATUS_RE = /\[WaitFor: (match|settled|timeout|aborted|notified|failing) after ([\d.]+)s/
const CI_POLL_RE = /\bgh\s+(?:pr|run)\b/

/**
 * WaitFor calls in transcript order. A run is back-to-back WaitFor calls on
 * the same `command` and `until`, with no other tool between them: every call
 * past the first is one more request spent waiting on the same thing. A new
 * command or condition is another wait (the 11-26 census counted a pane
 * waited on in two stages as re-polls).
 */
export function waitReport(calls: readonly Call[]) {
  const reasons = new Map<string, number>()
  const timeoutAsked = new Map<string, number>()
  let waits = 0
  let runs = 0
  let multiCallRuns = 0
  let repolls = 0
  let repollsAfterTimeout = 0
  let ciPolls = 0
  let ciTimeouts = 0
  let waitedS = 0
  let file = ''
  let runLength = 0
  let waitingFor = ''
  let lastReason = ''
  for (const c of calls) {
    if (c.file !== file) {
      file = c.file
      runLength = 0
    }
    if (c.tool !== 'WaitFor') {
      runLength = 0
      continue
    }
    waits++
    const status = WAITFOR_STATUS_RE.exec(c.text)
    const reason = c.isError ? 'error' : (status?.[1] ?? 'unparsed')
    bump(reasons, reason)
    waitedS += Number(status?.[2] ?? 0)
    bump(timeoutAsked, c.input.timeout_s === undefined ? 'default' : String(c.input.timeout_s))
    if (CI_POLL_RE.test(String(c.input.command ?? ''))) {
      ciPolls++
      if (reason === 'timeout') ciTimeouts++
    }
    const target = JSON.stringify([c.input.command ?? null, c.input.until ?? null])
    if (target !== waitingFor) runLength = 0
    waitingFor = target
    if (runLength === 0) runs++
    else {
      repolls++
      if (lastReason === 'timeout') repollsAfterTimeout++
      if (runLength === 1) multiCallRuns++
    }
    runLength++
    lastReason = reason
  }
  return {
    waits,
    runs,
    multiCallRuns,
    repolls,
    repollsAfterTimeout,
    ciPolls,
    ciTimeouts,
    waitedMin: waitedS / 60,
    reasons: sortedEntries(reasons),
    timeoutAsked: sortedEntries(timeoutAsked),
  }
}

export function overview(calls: Call[]) {
  const byTool = new Map<string, { n: number; chars: number; errors: number; sub: number }>()
  for (const c of calls) {
    const t = byTool.get(c.tool) ?? { n: 0, chars: 0, errors: 0, sub: 0 }
    t.n++
    t.chars += c.chars
    if (c.isError) t.errors++
    if (c.sub) t.sub++
    byTool.set(c.tool, t)
  }
  const totalChars = calls.reduce((s, c) => s + c.chars, 0)
  return {
    calls: calls.length,
    totalChars,
    sessions: new Set(calls.map(c => c.session)).size,
    transcripts: new Set(calls.map(c => c.file)).size,
    subCalls: calls.filter(c => c.sub).length,
    byTool: [...byTool.entries()].sort((a, b) => b[1].chars - a[1].chars),
    symbolTools: {
      // `Rename` until 2026-12-12, `Refactor` after: count both.
      Refactor: (byTool.get('Refactor')?.n ?? 0) + (byTool.get('Rename')?.n ?? 0),
      LSP: byTool.get('LSP')?.n ?? 0,
    },
  }
}

// ---------------------------------------------------------------------------
// Chained commands
// ---------------------------------------------------------------------------

/** The tools that take `then`, by wire name (`apply_patch` before 2026-09-24). */
const THEN_TOOLS = ['Edit', 'Patch', 'apply_patch', 'Write', 'Refactor', 'WaitFor'] as const
const THEN_DROPPED_RE = /`then` did not run: (.*?)\. Run the commands as their own Bash call\./
const NOT_RUN_RE = /^Not run, (.+?): \$ /gm
const REWRITTEN_RE = /^\$ .+ {2}\(a PreToolUse hook rewrote `/gm
const GIT_COMMIT_RE = /\bgit\s+commit\b/
const CHECKS_STOP_RE = /Stopped because (the check `[^`]*` failed|a hook blocked the check|a hook stopped the turn)/

/** Why a `then` was dropped, by the note its result carries. */
export function thenDropReason(note: string): string {
  if (note.includes('would need a permission prompt')) return 'prompt'
  if (note.includes('is denied by a permission rule')) return 'denied'
  if (note.startsWith('a PostToolUse hook runs after')) return 'own-tool PostToolUse hook'
  if (note.includes('hook is configured')) return 'any hook (before 12-20)'
  if (note.startsWith('then skipped:')) return 'patch applied in part'
  return 'other'
}

/** A not-run line's reason, with what varies (a hook's message, a wait's end) folded. */
function notRunReason(reason: string): string {
  if (reason.startsWith('a PreToolUse hook denied it')) return 'hook denied'
  if (reason.startsWith('a PreToolUse hook rewrote it')) return 'rewrite not allowed'
  if (reason.startsWith('the wait ended on')) return 'wait did not succeed, writes'
  if (reason.startsWith('`then` runs only its first')) return 'past the limit'
  return reason
}

function listOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((c): c is string => typeof c === 'string' && c.trim() !== '') : []
}

export function chainReport(calls: readonly Call[]) {
  const byTool = new Map<string, { calls: number; carried: number; commands: number }>()
  const dropped = new Map<string, number>()
  const notRun = new Map<string, number>()
  let rewritten = 0
  let commitsInThen = 0
  const waitEnds = new Map<string, number>()
  let gitCalls = 0
  let withChecks = 0
  let checksRefused = 0
  const checksStops = new Map<string, number>()
  for (const c of calls) {
    if (c.tool === 'Git') {
      gitCalls++
      if (listOf(c.input.checks).length === 0) continue
      withChecks++
      if (c.isError && c.text.startsWith('`checks`')) checksRefused++
      const stop = CHECKS_STOP_RE.exec(c.text)?.[1]
      if (stop) bump(checksStops, stop.startsWith('the check') ? 'a check failed' : stop)
      for (const [, reason] of c.text.matchAll(NOT_RUN_RE)) bump(notRun, notRunReason(reason!))
      continue
    }
    if (!(THEN_TOOLS as readonly string[]).includes(c.tool)) continue
    const name = c.tool === 'apply_patch' ? 'Patch' : c.tool
    const commands = listOf(c.input.then)
    const t = byTool.get(name) ?? { calls: 0, carried: 0, commands: 0 }
    t.calls++
    if (commands.length > 0) {
      t.carried++
      t.commands += commands.length
      if (commands.some(command => GIT_COMMIT_RE.test(command))) commitsInThen++
      if (c.tool === 'WaitFor') bump(waitEnds, WAITFOR_STATUS_RE.exec(c.text)?.[1] ?? (c.isError ? 'error' : 'unparsed'))
      const note = THEN_DROPPED_RE.exec(c.text)?.[1]
      if (note) bump(dropped, thenDropReason(note))
      for (const [, reason] of c.text.matchAll(NOT_RUN_RE)) bump(notRun, notRunReason(reason!))
      rewritten += [...c.text.matchAll(REWRITTEN_RE)].length
    }
    byTool.set(name, t)
  }
  return {
    byTool: [...byTool.entries()].sort((a, b) => b[1].calls - a[1].calls),
    dropped: sortedEntries(dropped),
    notRun: sortedEntries(notRun),
    rewritten,
    commitsInThen,
    waitEnds: sortedEntries(waitEnds),
    git: { calls: gitCalls, withChecks, refused: checksRefused, stops: sortedEntries(checksStops) },
  }
}

// ---------------------------------------------------------------------------
// Follow-ups
// ---------------------------------------------------------------------------

const OVERCAP_PAGE_RE = /Read with offset=\d+ limit=\d+ for the next page\./
const TEXT_PREVIEW_RE = /returned a preview: lines 1-\d+ and \d+-\d+\./
const SED_RANGE_RE = /^sed\s+-n\s+['"]?\d+(?:,\d+)?p['"]?\s+(\S+)/
const SHELL_READ_RE = /^(?:cat|head|tail|sed\s+-n|less|nl)\b/
const SHELL_GREP_RE = /^(?:grep|rg)\b/
const IDENTIFIER_RE = /^\\?b?[A-Za-z_$][\w$]*(?:\\b)?$/
const QUOTED_ARG_RE = /'([^']+)'|"([^"]+)"|(\S+)/g
const RESULT_PATH_RE = /^([^\s:]+\.[A-Za-z0-9]{1,8})(?::\d+)?[:\s-]/gm
/** Calls after a limit that still count as its follow-up. */
const FOLLOW_WINDOW = 3
/**
 * The size a whole Read body is watched from. The 12-19 rule never returned a
 * body this big whole unless the model asked (`view='full'`); since 12-20 one
 * comes back whole up to 1% of the free window. A ranged re-read of the same
 * file right after, with no edit between, is the slice-walk the old 10k floor
 * was set against.
 */
const WHOLE_BODY_WATCH_CHARS = 20_000
const PATCH_FILE_RE = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm

/** The path a call reads, for the shapes a follow-up takes: a Read, or a shell read of one file. */
function readPath(c: Call): string | null {
  if (c.tool === 'Read') return typeof c.input.file_path === 'string' ? c.input.file_path : null
  if (c.tool !== 'Bash') return null
  const command = stripLeadingCd(String(c.input.command ?? '')).trim()
  if (!SHELL_READ_RE.test(command)) return null
  const sed = SED_RANGE_RE.exec(command)
  if (sed) return sed[1]!
  const last = command.split(/\s+/).filter(word => !word.startsWith('-')).at(-1)
  return last ?? null
}

/** A ranged read: a Read with a range or a symbol, or `sed -n A,Bp`. */
function isRangedRead(c: Call): boolean {
  if (c.tool === 'Read') return c.input.offset !== undefined || c.input.limit !== undefined || c.input.symbol !== undefined
  return c.tool === 'Bash' && SED_RANGE_RE.test(stripLeadingCd(String(c.input.command ?? '')).trim())
}

/** The one identifier a search is for, or null: a Grep pattern, or the pattern word of a shell grep. */
function identifierSearched(c: Call): string | null {
  if (c.tool === 'Grep') {
    const pattern = String(c.input.pattern ?? '')
    return c.input.output_mode === 'content' && IDENTIFIER_RE.test(pattern) ? pattern : null
  }
  if (c.tool !== 'Bash') return null
  const command = stripLeadingCd(String(c.input.command ?? '')).trim()
  if (!SHELL_GREP_RE.test(command) || /[|;&]/.test(command)) return null
  const words = [...command.matchAll(QUOTED_ARG_RE)].map(m => m[1] ?? m[2] ?? m[3]!).slice(1)
  const pattern = words.find(word => !word.startsWith('-'))
  return pattern !== undefined && IDENTIFIER_RE.test(pattern) ? pattern : null
}

const sameFile = (a: string, b: string): boolean => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`)

/** Whether `c` writes `path`: an Edit or Write of it, or a Patch that names it. */
function editsFile(c: Call, path: string): boolean {
  if (!EDIT_TOOLS.has(c.tool)) return false
  if (typeof c.input.file_path === 'string') return sameFile(c.input.file_path, path)
  return [...String(c.input.patchText ?? '').matchAll(PATCH_FILE_RE)].some(m => sameFile(m[1]!.trim(), path))
}

/** A Read of one file that returned its whole body: no range, symbol or outline asked, and none returned. */
function isWholeBody(c: Call): boolean {
  const shape = readShape(c.input)
  if (shape !== 'full(default)' && shape !== 'full(explicit)') return false
  return !c.isError && !READ_OUTLINE_RE.test(c.text) && !OVERCAP_PAGE_RE.test(c.text) && !TEXT_PREVIEW_RE.test(c.text)
}

export function followUpReport(calls: readonly Call[]) {
  const limits = new Map<string, { events: number; followed: number }>()
  let bigBodies = 0
  let bigBodiesReRead = 0
  let waits = 0
  let waitsReadNext = 0
  let waitsWithThen = 0
  let waitsWithThenReadNext = 0
  let identifierGreps = 0
  let hops = 0
  const byFile = new Map<string, Call[]>()
  for (const c of calls) {
    const list = byFile.get(c.file) ?? []
    list.push(c)
    byFile.set(c.file, list)
  }
  for (const list of byFile.values()) {
    list.forEach((c, i) => {
      const next = list[i + 1]
      if (c.tool === 'Read') {
        for (const read of fileReads(c)) {
          const path = read.input.file_path
          if (typeof path !== 'string' || read.chars < WHOLE_BODY_WATCH_CHARS || !isWholeBody(read)) continue
          bigBodies++
          for (const f of list.slice(i + 1, i + 1 + FOLLOW_WINDOW)) {
            if (editsFile(f, path)) break
            if (isRangedRead(f) && sameFile(readPath(f) ?? '', path)) {
              bigBodiesReRead++
              break
            }
          }
        }
      }
      if (c.tool === 'Read' && typeof c.input.file_path === 'string') {
        const kind = c.text.includes(READ_AUTO_PIVOT)
          ? 'auto outline'
          : OVERCAP_PAGE_RE.test(c.text)
            ? 'over-cap page'
            : TEXT_PREVIEW_RE.test(c.text)
              ? 'text preview'
              : null
        if (kind) {
          const l = limits.get(kind) ?? { events: 0, followed: 0 }
          l.events++
          const path = c.input.file_path
          if (list.slice(i + 1, i + 1 + FOLLOW_WINDOW).some(f => sameFile(readPath(f) ?? '', path))) l.followed++
          limits.set(kind, l)
        }
      }
      if (c.tool === 'WaitFor') {
        const readNext = next !== undefined && readPath(next) !== null
        waits++
        if (readNext) waitsReadNext++
        if (listOf(c.input.then).length > 0) {
          waitsWithThen++
          if (readNext) waitsWithThenReadNext++
        }
      }
      if (identifierSearched(c) !== null) {
        identifierGreps++
        const path = next && isRangedRead(next) ? readPath(next) : null
        const named = [...c.text.matchAll(RESULT_PATH_RE)].map(m => m[1]!)
        if (path !== null && named.some(n => sameFile(n, path))) hops++
      }
    })
  }
  return {
    limits: [...limits.entries()].sort((a, b) => b[1].events - a[1].events),
    bigBodies,
    bigBodiesReRead,
    waits,
    waitsReadNext,
    waitsWithThen,
    waitsWithThenReadNext,
    identifierGreps,
    hops,
  }
}

// ---------------------------------------------------------------------------
// Bash share per session
// ---------------------------------------------------------------------------

/** A session gets its own row from this many main-thread calls; the totals count every one. */
const SHARE_MIN_CALLS = 100
const GREP_HEAD_RE = /^(?:grep|rg)\b/
const READ_HEAD_RE = /^(?:sed\s+-n|cat|head|tail)\b/
const SEGMENT_SPLIT_RE = /\|\|?|&&|;|\n/
const XARGS_PREFIX_RE = /^xargs(?:\s+-\S+)*\s+/
/**
 * `sed -i`, `sed -E -i.bak`, `sed --in-place`, `perl -pi`, `perl -0pi`, at the
 * head of a segment; not `perl -Ilib`, whose `-I` names an include dir.
 */
const IN_PLACE_EDIT_RE = /^(?:sed|perl)\s(?:.*\s)?(?:-[a-zA-HJ-Z0-9]*i\S*|--in-place\S*)(?:\s|$)/
const TEE_HEAD_RE = /^tee\s/
/** `<<EOF`, `<<-'EOF'`, `<< "EOF"`; not a `<<<` here-string. */
const HEREDOC_START_RE = /(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z_][\w-]*)\1/
const QUOTED_RE = /'[^']*'|"(?:[^"\\]|\\.)*"/g
const SHELL_META_RE = /[;|&<>\n]/g
/** `> path`, `>> path`; not `2>` or `&>`, which carry a stream elsewhere. */
const WRITE_REDIRECT_RE = /(?<![\d&<>])>>?\s*(['"]?)([^\s'";|&<>()]+)\1/g
const PYTHON_RE = /\bpython3?\b/
/** `open('a/b.py', 'w')` or `open(p, 'a', encoding=…)`: the path literal, or the name holding it. */
const PY_OPEN_WRITE_RE = /open\(\s*(?:(['"])([^'"]+)\1|(\w+))\s*,\s*(['"])[wax]b?\+?\4/g
/** `Path('a/b.md').write_text(…)` or `p.write_text(…)`. */
const PY_WRITE_PATH_RE = /(?:Path\(\s*(['"])([^'"]+)\1\s*\)|\b(\w+))\.write_(?:text|bytes)\(/g
/** `p = 'a/b.py'`, `p = Path('a/b.py')`: what a name the script writes through holds. */
const PY_ASSIGN_RE = /\b(\w+)\s*=\s*(?:Path\(\s*)?(['"])([^'"]+)\2/g
const ARG_SPLIT_RE = /[\s'"=(),;]+/
/** A path with a directory and an extension: `src/a.ts`, `/tmp/x.json` — not a sed script, not `json.dumps`. */
const PATH_TOKEN_RE = /^(?:~?\/|\.{1,2}\/)?[\w.-]+(?:\/[\w.-]+)+\.[A-Za-z0-9]{1,8}$/

/**
 * The temp dirs a scratch write lands in: Linux's /tmp, and macOS's, where
 * /tmp is a link to /private/tmp and TMPDIR is under /var/folders. A Mac
 * census counted its scratch writes as edits until 12-19: its main threads'
 * Bash edit share read 15.5%, and is 9.2%.
 */
const SCRATCH_PREFIXES = ['/tmp/', '/private/tmp/', '/var/folders/', '/private/var/folders/']

export function isScratchPath(path: string): boolean {
  return SCRATCH_PREFIXES.some(prefix => path.startsWith(prefix))
}

/** A path as the session that wrote it resolved it: Patch names files relative to the cwd, Read absolute. */
export function absoluteIn(cwd: string, path: string): string {
  return cwd && !isAbsolute(path) ? resolve(cwd, path) : path
}

type Job = 'grep' | 'read' | 'edit'
type JobCounts = { bash: number; tool: number }
type ShareRow = { session: string; calls: number } & Record<Job, JobCounts>

const TOOL_JOB: Record<string, Job> = { Grep: 'grep', Read: 'read' }
for (const tool of EDIT_TOOLS) TOOL_JOB[tool] = 'edit'

/**
 * The dedicated tool's job a Bash command did, or null. An edit is a write to
 * a path with a directory outside the temp dirs — the Write tool's job: an in-place
 * `sed`/`perl` or a `tee` at the head of a segment, a `>`/`>>` redirect (a log
 * written into the repo included), or a python `open(…, 'w')` /
 * `.write_text`. Scratch output is no edit. The count is an approximation:
 * a target held in a shell variable, computed by a script, globbed, named
 * without a directory or under `~/` is not seen, and neither are
 * `find -exec sed -i`, `cp`, `mv`, `git apply` or `patch`.
 */
export function bashJob(command: string): Job | null {
  if (writtenPaths(command).some(path => PATH_TOKEN_RE.test(path) && !isScratchPath(path))) return 'edit'
  const head = stripLeadingCd(command.trim()).replace(ENV_PREFIX_RE, '')
  if (GREP_HEAD_RE.test(head)) return 'grep'
  if (READ_HEAD_RE.test(head)) return 'read'
  return null
}

/**
 * What the command writes to: the arguments of an in-place edit or a `tee`,
 * redirect targets, python write targets. Segments and redirects are read
 * with the shell metacharacters inside quotes turned to spaces and the heredoc
 * bodies dropped, so a `;` inside a sed script splits nothing and a `->` in a
 * commit message redirects nothing, while a quoted path stays a path; the
 * python targets are read from the whole text, heredoc included.
 */
function writtenPaths(command: string): string[] {
  const targets: string[] = []
  const shell = unquotedShell(command)
  for (const raw of shell.split(SEGMENT_SPLIT_RE)) {
    const segment = stripLeadingCd(raw.trim()).replace(ENV_PREFIX_RE, '').replace(XARGS_PREFIX_RE, '')
    if (IN_PLACE_EDIT_RE.test(segment) || TEE_HEAD_RE.test(segment)) targets.push(...segment.split(ARG_SPLIT_RE))
  }
  for (const m of shell.matchAll(WRITE_REDIRECT_RE)) targets.push(m[2]!)
  if (PYTHON_RE.test(command)) {
    const held = new Map([...command.matchAll(PY_ASSIGN_RE)].map(m => [m[1]!, m[3]!] as const))
    for (const m of command.matchAll(PY_OPEN_WRITE_RE)) targets.push(m[2] ?? held.get(m[3]!) ?? '')
    for (const m of command.matchAll(PY_WRITE_PATH_RE)) targets.push(m[2] ?? held.get(m[3]!) ?? '')
  }
  return targets
}

/** The command with every heredoc body dropped and the metacharacters inside quotes turned to spaces. */
function unquotedShell(command: string): string {
  const kept: string[] = []
  let heredocEnd: string | null = null
  for (const line of command.split('\n')) {
    if (heredocEnd !== null) {
      if (line.trim() === heredocEnd) heredocEnd = null
      continue
    }
    kept.push(line)
    heredocEnd = HEREDOC_START_RE.exec(line)?.[2] ?? null
  }
  return kept.join('\n').replace(QUOTED_RE, quoted => quoted.replace(SHELL_META_RE, ' '))
}

export function bashShareReport(calls: readonly Call[]) {
  const noJobs = (): Record<Job, JobCounts> => ({
    grep: { bash: 0, tool: 0 },
    read: { bash: 0, tool: 0 },
    edit: { bash: 0, tool: 0 },
  })
  const bySession = new Map<string, ShareRow>()
  for (const c of calls) {
    if (c.sub) continue
    const row = bySession.get(c.session) ?? { session: c.session, calls: 0, ...noJobs() }
    bySession.set(c.session, row)
    row.calls++
    const job = c.tool === 'Bash' ? bashJob(String(c.input.command ?? '')) : TOOL_JOB[c.tool]
    if (job) row[job][c.tool === 'Bash' ? 'bash' : 'tool']++
  }
  const totals = { sessions: bySession.size, calls: 0, ...noJobs() }
  for (const row of bySession.values()) {
    totals.calls += row.calls
    for (const job of ['grep', 'read', 'edit'] as const) {
      totals[job].bash += row[job].bash
      totals[job].tool += row[job].tool
    }
  }
  return {
    sessions: [...bySession.values()].filter(row => row.calls >= SHARE_MIN_CALLS).sort((a, b) => b.calls - a.calls),
    totals,
  }
}

// ---------------------------------------------------------------------------
// Print
// ---------------------------------------------------------------------------

export function printBash(b: BashReport): void {
  console.log('\n== Bash output filter ==')
  console.log(
    `calls=${b.calls} blocked=${b.blocked} errors=${b.errors} ran=${b.ran} unanswered=${b.unanswered}`,
  )
  if (b.blockedBy.length) {
    console.log(`  blocked → ${b.blockedBy.map(([t, n]) => `${t}:${n}`).join('  ')}`)
  }
  for (const [lead, n] of b.unparsedLeads.slice(0, 6)) console.log(`    unparsed ×${n}: ${lead}`)
  console.log(
    `  ran: filtered=${b.filtered} (${pct(b.filtered, b.ran)}) rewritten-only=${b.rewrittenOnly} persisted=${b.persisted} raw=${b.raw} (${pct(b.raw, b.ran)})`,
  )
  console.log(
    `  filtered chars: sent=${kb(b.filteredWrapped)} body=${kb(b.filteredBody)} est.original=${kb(b.filteredEstOriginal)} saved≈${kb(b.filteredEstOriginal - b.filteredWrapped)} wrapper-overhead=${kb(b.filteredWrapped - b.filteredBody)}`,
  )
  console.log(
    `  raw chars: ${kb(b.rawChars)} over ${b.raw} results; ≥1K: ${b.rawBig} results / ${kb(b.rawBigChars)} (${b.rawBigCompound} compound)`,
  )
  console.log(`  reduction median=${b.reductionMedian}%  ${b.reductionBuckets.map(([k, n]) => `${k}:${n}`).join('  ')}`)
  console.log('  filtered by head (saved desc):')
  for (const [head, h] of b.filteredHeads.slice(0, 12)) {
    console.log(`    ${pad(head, 26)} n=${padLeft(String(h.n), 3)} body=${padLeft(kb(h.body), 7)} saved≈${padLeft(kb(h.saved), 7)}`)
  }
  console.log('  raw by head (chars desc):')
  for (const [head, h] of b.rawHeads.slice(0, 14)) {
    console.log(
      `    ${pad(head, 26)} n=${padLeft(String(h.n), 3)} chars=${padLeft(kb(h.chars), 7)} ≥1K=${padLeft(String(h.big), 3)} compound=${h.compound}`,
    )
  }
  if (b.rewrites.length) {
    console.log('  rewrites:')
    for (const [r, n] of b.rewrites.slice(0, 10)) console.log(`    ${padLeft(String(n), 3)}  ${r.slice(0, 110)}`)
  }
  const a = b.anomalies
  console.log(
    `  anomalies: body>original lines=${a.moreLinesThanOriginal.length}  listing-with-omitted-lines=${a.listingOmitted.length}  reduction<15%=${a.marginal.length}`,
  )
  for (const x of a.moreLinesThanOriginal.slice(0, 6)) console.log(`    lines↑  ${pad(x.head, 20)} lines=${x.lines}`)
  for (const x of a.listingOmitted.slice(0, 8)) console.log(`    omitted ${pad(x.head, 20)} lines=${x.lines} omitted=${x.omitted}`)
  console.log('  head/tail cap by head:')
  for (const [head, h] of b.cappedHeads.slice(0, 10)) {
    console.log(`    ${pad(head, 26)} n=${padLeft(String(h.n), 3)} original lines=${padLeft(fmt(h.orig), 6)} omitted=${padLeft(fmt(h.omitted), 6)}`)
  }
  console.log(`  after a capped result (next 3 calls): ${b.afterCap.map(([k, n]) => `${k}:${n}`).join('  ') || '(none)'}`)
  console.log(`    re-asked about the same target, by head: ${b.reaskHeads.map(([k, n]) => `${k}:${n}`).join('  ') || '(none)'}`)
  console.log('  largest raw results:')
  for (const x of b.bigRaw) console.log(`    ${padLeft(kb(x.chars), 7)}  ${pad(x.head, 24)} ${x.compound ? 'compound' : 'atomic'}`)
}

export function printGrep(g: ReturnType<typeof grepReport>): void {
  console.log('\n== Grep output modes ==')
  console.log(`calls=${g.calls}`)
  for (const m of g.byMode) {
    console.log(
      `  ${pad(m.mode, 20)} n=${padLeft(String(m.n), 4)} (${padLeft(pct(m.n, g.calls), 6)}) chars=${padLeft(kb(m.chars), 8)} median=${padLeft(kb(m.median), 6)} no-match=${m.noMatch} errors=${m.errors}`,
    )
  }
  console.log(`  main: ${g.byModeMain.map(([m, n]) => `${m}:${n}`).join('  ')}`)
  console.log(`  sub-agents: ${g.byModeSub.map(([m, n]) => `${m}:${n}`).join('  ')}`)
  console.log(
    `  inputs: head_limit=${g.withHeadLimit} (of which 0=unlimited: ${g.withHeadLimitZero} / ${kb(g.withHeadLimitZeroChars)}) context(-A/-B/-C)=${g.withContext} path=${g.withPath} glob/type=${g.withGlobOrType} multiline=${g.withMultiline}`,
  )
  console.log(
    `    head_limit=0 by mode: ${g.headLimitZeroByMode.map(([m, n]) => `${m}:${n}`).join('  ')};  content & >6K: ${g.headLimitZeroContentBig} / ${kb(g.headLimitZeroContentBigChars)}`,
  )
  console.log(
    `  results: auto-pivot→symbols=${g.autoPivot} explicit symbols=${g.explicitSymbols} incomplete=${g.incomplete} ignored-fallback=${g.ignoredFallback} paginated=${g.paginated}`,
  )
  console.log(
    `  content >6K (regrouped): ${g.contentOver6k} / ${kb(g.contentOver6kChars)} (with head_limit: ${g.contentOver6kWithLimit}, with -A/-B/-C: ${g.contentOver6kWithContext});  content with no path AND no head_limit: ${g.contentNoScopeNoLimit} / ${kb(g.contentNoScopeNoLimitChars)}`,
  )
  console.log(`  same-pattern re-runs: ${g.transitions.map(([t, n]) => `${t}:${n}`).join('  ') || '(none)'}`)
  console.log(`    head_limit on the >6K content results: ${g.contentOver6kLimits.map(([k, n]) => `${k}:${n}`).join('  ')}`)
  console.log(`    content → content by what changed: ${g.contentRerunKinds.map(([k, n]) => `${k}:${n}`).join('  ') || '(none)'}`)
  console.log(`  after auto-pivot: took hint (head_limit/narrower)=${g.pivotThenHint} re-ran same=${g.pivotThenSame} no re-run=${g.pivotThenNothing}`)
  console.log(
    `  glob with a "/": path is the cwd ${g.slashGlobAtCwd} (empty ${g.slashGlobAtCwdEmpty}), path elsewhere ${g.slashGlobElsewhere} (empty ${g.slashGlobElsewhereEmpty}); negated with path elsewhere ${g.negatedSlashGlobElsewhere}`,
  )
}

export function printWait(w: ReturnType<typeof waitReport>): void {
  console.log('\n== WaitFor ==')
  console.log(
    `calls=${w.waits} runs=${w.runs} (with >1 call: ${w.multiCallRuns}) re-polls=${w.repolls} (after a timeout: ${w.repollsAfterTimeout}) waited=${fmt(w.waitedMin)}min`,
  )
  console.log(`  ended by: ${w.reasons.map(([k, n]) => `${k}:${n}`).join('  ') || '(none)'}`)
  console.log(`  CI polls (gh pr|run): ${w.ciPolls} timed out=${w.ciTimeouts}`)
  console.log(`  timeout_s asked: ${w.timeoutAsked.map(([k, n]) => `${k}:${n}`).join('  ') || '(none)'}`)
}

export function printRead(r: ReturnType<typeof readReport>): void {
  console.log('\n== Read shape ==')
  console.log(
    `calls=${r.calls} file reads=${r.fileReads} (${r.batchCalls} batch calls carried ${r.batchFiles}) distinct paths (per transcript)=${r.distinctPaths}`,
  )
  for (const s of r.byShape.sort((a, b) => b.n - a.n)) {
    console.log(
      `  ${pad(s.shape, 16)} n=${padLeft(String(s.n), 4)} (${padLeft(pct(s.n, r.fileReads), 6)}) chars=${padLeft(kb(s.chars), 8)} median=${padLeft(kb(s.median), 6)} errors=${s.errors}`,
    )
  }
  console.log(`  main: ${r.byShapeMain.map(([m, n]) => `${m}:${n}`).join('  ')}`)
  console.log(`  sub-agents: ${r.byShapeSub.map(([m, n]) => `${m}:${n}`).join('  ')}`)
  console.log(
    `  outline results=${r.outlineResults} of which auto-pivot=${r.autoPivots} (${kb(r.autoPivotChars)} sent for ${fmt(r.autoPivotSourceLines)} source lines) overcap=${r.overcap}`,
  )
  console.log(`  follow-up after AUTO outline (same path): ${r.followAfterAuto.map(([m, n]) => `${m}:${n}`).join('  ') || '(none)'}`)
  console.log(`  follow-up after EXPLICIT outline (same path): ${r.followAfterExplicit.map(([m, n]) => `${m}:${n}`).join('  ') || '(none)'}`)
  console.log(`  outline → full body of the same file: ${r.outlineThenFullSameFile} (${kb(r.outlineThenFullChars)} — the outline bought nothing there)`)
  console.log(
    `  full(default) bodies >10K that did NOT pivot: ${r.defaultOver10k} / ${kb(r.defaultOver10kChars)}  by ext: ${r.defaultOver10kExt.map(([e, n]) => `${e}:${n}`).join(' ')}`,
  )
  console.log(`  paths read ≥3× in one transcript: ${r.rereadPaths} paths, ${r.rereadExtraCalls} extra reads, ${kb(r.rereadExtraChars)}`)
  console.log(`  slice-walks (3+ range reads of a path with no outline/symbol first): ${r.sliceWalks} paths, ${r.sliceWalkCalls} calls, ${kb(r.sliceWalkChars)}`)
  console.log(`    of which contiguous (each offset resumes where the last slice ended): ${r.contiguousWalks} paths, ${r.contiguousWalkCalls} calls, ${kb(r.contiguousWalkChars)}`)
  console.log(`  read of a path right after editing it: ${r.readAfterEdit} calls, ${kb(r.readAfterEditChars)}`)
  console.log('  most re-read basenames (per transcript, chars desc):')
  for (const x of r.rereadBasenames) {
    console.log(`    ${pad(x.base, 34)} n=${padLeft(String(x.n), 3)} chars=${padLeft(kb(x.chars), 7)}  ${x.shapes.map(([s, n]) => `${s}:${n}`).join(' ')}`)
  }
}

export function printOverview(o: ReturnType<typeof overview>): void {
  console.log('== Overview ==')
  console.log(
    `sessions=${o.sessions} transcripts=${o.transcripts} tool calls=${o.calls} (sub-agent ${o.subCalls}) result chars=${kb(o.totalChars)}`,
  )
  for (const [tool, t] of o.byTool.slice(0, 16)) {
    console.log(
      `  ${pad(tool, 18)} n=${padLeft(String(t.n), 5)} chars=${padLeft(kb(t.chars), 9)} (${padLeft(pct(t.chars, o.totalChars), 6)}) errors=${padLeft(String(t.errors), 3)} sub=${t.sub}`,
    )
  }
}

export function printSymbols(o: ReturnType<typeof overview>, g: ReturnType<typeof grepReport>, r: ReturnType<typeof readReport>): void {
  console.log('\n== Symbols surface ==')
  const readSymbol = r.byShape.find(s => s.shape === 'symbol')?.n ?? 0
  const readOutline = r.byShape.find(s => s.shape === 'outline')?.n ?? 0
  console.log(
    `  Read outline (explicit)=${readOutline}  Read auto-outline=${r.autoPivots}  Read symbol=${readSymbol}  Grep symbols (explicit)=${g.explicitSymbols}  Grep auto-pivot=${g.autoPivot}  Refactor=${o.symbolTools.Refactor}  LSP=${o.symbolTools.LSP}`,
  )
}

export function printBashShare(s: ReturnType<typeof bashShareReport>): void {
  console.log('\n== Bash share per session ==')
  console.log(
    `  main-thread sessions with ≥${SHARE_MIN_CALLS} calls; approximate: an edit is a write to a path with a directory outside /tmp (sed/perl -i, tee, >, a python write); globbed, bare or ~/ targets, shell variables, find -exec, cp, mv and git apply are not seen`,
  )
  const share = ({ bash, tool }: JobCounts): string =>
    pad(`${bash + tool === 0 ? 0 : Math.round((100 * bash) / (bash + tool))}% of ${bash + tool}`, 12)
  const line = (label: string, calls: number, row: Record<Job, JobCounts>): string =>
    `  ${pad(label, 10)} ${padLeft(String(calls), 6)}   grep ${share(row.grep)} read ${share(row.read)} edit ${share(row.edit)}`.trimEnd()
  for (const row of s.sessions) console.log(line(row.session.slice(0, 8), row.calls, row))
  console.log(line('all main', s.totals.calls, s.totals))
}

export function printChains(ch: ReturnType<typeof chainReport>): void {
  console.log('\n== Chained commands ==')
  for (const [tool, t] of ch.byTool) {
    console.log(`  ${pad(tool, 10)} calls=${padLeft(String(t.calls), 5)} with then=${padLeft(String(t.carried), 4)} (${padLeft(pct(t.carried, t.calls), 6)}) commands=${t.commands}`)
  }
  console.log(`  dropped: ${ch.dropped.map(([k, n]) => `${k}:${n}`).join('  ') || '(none)'}`)
  console.log(`  not run: ${ch.notRun.map(([k, n]) => `${k}:${n}`).join('  ') || '(none)'}`)
  console.log(`  rewritten by a hook=${ch.rewritten} carried a git commit=${ch.commitsInThen}`)
  console.log(`  WaitFor with then, ended by: ${ch.waitEnds.map(([k, n]) => `${k}:${n}`).join('  ') || '(none)'}`)
  console.log(
    `  Git calls=${ch.git.calls} with checks=${ch.git.withChecks} (${pct(ch.git.withChecks, ch.git.calls)}) refused=${ch.git.refused} stopped: ${ch.git.stops.map(([k, n]) => `${k}:${n}`).join('  ') || '(none)'}`,
  )
}

export function printFollowUps(f: ReturnType<typeof followUpReport>): void {
  console.log('\n== Follow-ups ==')
  for (const [kind, l] of f.limits) {
    console.log(`  Read ${pad(kind, 14)} events=${padLeft(String(l.events), 4)} same file read within ${FOLLOW_WINDOW} calls=${l.followed} (${pct(l.followed, l.events)})`)
  }
  console.log(
    `  whole Read bodies of ${fmt(WHOLE_BODY_WATCH_CHARS)}+ chars=${f.bigBodies} → ranged re-read of the same file within ${FOLLOW_WINDOW} calls, no edit between=${f.bigBodiesReRead} (${pct(f.bigBodiesReRead, f.bigBodies)})`,
  )
  console.log(`  WaitFor=${f.waits} read next=${f.waitsReadNext} (${pct(f.waitsReadNext, f.waits)}); with then=${f.waitsWithThen} read next=${f.waitsWithThenReadNext}`)
  console.log(`  grep for one identifier=${f.identifierGreps} → ranged read of a file it named next=${f.hops} (${pct(f.hops, f.identifierGreps)})`)
}

// ---------------------------------------------------------------------------
// Dump
// ---------------------------------------------------------------------------

/** One JSON line per call; `project` is the directory of `dirs` its transcript sits in. */
export function dumpRows(calls: readonly Call[], dirs: readonly string[]): string {
  const rows = calls.map(c => {
    const project = dirs.find(d => c.file.startsWith(d + sep))
    return JSON.stringify({
      project: project === undefined ? '' : basename(project),
      session: c.session,
      sub: c.sub,
      file: c.file,
      seq: c.seq,
      ts: new Date(c.ts).toISOString(),
      tool: c.tool,
      input: c.input,
      text: c.text,
      chars: c.chars,
      isError: c.isError,
      cwd: c.cwd,
    })
  })
  return `${rows.join('\n')}\n`
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const bad = badDate('--since', args.since) ?? badDate('--until', args.until)
  if (bad) {
    console.error(`${bad}\n${USAGE}`)
    process.exit(2)
  }
  let dirs = args.projects.length > 0 ? args.projects.flatMap(p => projectDirs(p)) : projectDirs()
  if (args.projects.length === 0) {
    const own = dirs.filter(d => basename(d) === cwdSlug())
    if (own.length > 0) dirs = own
  }
  const sinceMs = Date.parse(`${args.since}T00:00:00`)
  const files = transcriptFiles(dirs)
    .filter(t => t.mtimeMs >= sinceMs)
    .map(t => t.path)
  const all = walk(files)
  const calls = all.filter(c => {
    if (Number.isNaN(c.ts)) return false
    const d = localDate(c.ts)
    if (d < args.since || d > args.until) return false
    return !args.exclude.has(c.session)
  })
  if (calls.length === 0) {
    console.error(`no tool calls between ${args.since} and ${args.until} under ${dirs.join(', ')}`)
    return
  }
  if (args.dump) {
    writeFileSync(args.dump, dumpRows(calls, dirs))
    console.log(`${calls.length} calls → ${args.dump}`)
    return
  }
  const o = overview(calls)
  const b = bashReport(calls)
  const g = grepReport(calls)
  const r = readReport(calls)
  const w = waitReport(calls)
  const s = bashShareReport(calls)
  const ch = chainReport(calls)
  const f = followUpReport(calls)
  if (args.json) {
    console.log(JSON.stringify({ overview: o, bash: b, grep: g, read: r, wait: w, bashShare: s, chains: ch, followUps: f }, null, 2))
    return
  }
  console.log(`window=${args.since}..${args.until} files scanned=${files.length} excluded sessions=${[...args.exclude].join(',') || '(none)'}`)
  printOverview(o)
  printBash(b)
  printGrep(g)
  printRead(r)
  printWait(w)
  printSymbols(o, g, r)
  printBashShare(s)
  printChains(ch)
  printFollowUps(f)
}

if (import.meta.main) main()
