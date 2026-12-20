import { feature } from 'bun:bundle'
import { basename, extname } from 'path'
import type { ToolUseContext } from 'src/tools/Tool.js'
import {
  renderOutline,
  renderOutlineBody,
  type OutlineReason,
} from 'src/tools/shared/codeOutline/renderOutline.js'
import {
  SCAN_MAX_BYTES,
  scanSymbols,
  type OutlineLang,
  type SymbolEntry,
} from 'src/tools/shared/codeOutline/scanSymbols.js'
import { isAbortError } from 'src/shared/errors.js'
import { isEnvDefinedFalsy, isEnvTruthy } from 'src/shared/envUtils.js'
import { addLineNumbers } from 'src/shared/fs/file.js'
import { getFsImplementation } from 'src/shared/fs/fsOperations.js'
import { readFileInRange } from 'src/shared/fs/readFileInRange.js'
import { encodingOverride } from 'src/shared/fs/textEncoding.js'
import { logError } from 'src/shared/log.js'
import type { Output } from 'src/tools/FileReadTool/schemas.js'

/**
 * Footer appended to outline tool_results produced by AUTO_OUTLINE_ON_ELISION
 * — kept as a single declarative line so it survives any downstream text
 * normalisation and shows up identically in transcripts. Exported for tests
 * and for the optional UI badge that mirrors the same wording.
 *
 * It advertises `view='full'` because that is the one-round-trip way back to
 * the body, and measurement said the model never found it: across eight
 * headless A/B runs (~200 Reads) `view='full'` was used once. What it did
 * instead was rebuild the file in slices — ~19 repeat Reads per run, walking
 * contiguous ranges with almost no overlap. The tool description already
 * mentions `view='full'` (see prompt.ts), but this footer arrives at the
 * moment of the decision and the local instruction is the one that wins.
 *
 * The dropped `view='outline'` suggestion was dead advice: renderOutline's
 * pivot path and an explicit `view='outline'` both go through the same
 * renderBody() under the same OUTLINE_MAX_TOKENS cap, so "map further" handed
 * back a byte-identical table to the one just served.
 *
 * Only the pivot is allowed to say this. The over-cap outline is reached from
 * a catch that also requires `view === undefined`, so there `view='full'`
 * rethrows the FileTooLargeError instead of returning a body — see the
 * over-cap branch below and its regression test.
 */
export const AUTO_OUTLINE_PIVOT_FOOTER =
  "\n\n<system-reminder>File is large; returned outline instead of full body. Pass view='full' to load the whole body in one call, or offset/limit/symbol for a specific range.</system-reminder>"

/**
 * Body size at which a vanilla full-file Read pivots to an outline. ~10 KB is
 * the empirical floor where Opus starts narrating about needing "the middle"
 * of a large literal tool_result and re-Reads in slices; below it the full
 * body fits in working context without inducing the slice-walk loop.
 */
export const READ_AUTO_OUTLINE_THRESHOLD_CHARS = 10_000

/**
 * Line-count companion to the char threshold: a long code file with many
 * short lines can stay under 10 KB while still being tiring to read whole
 * ("more than 2 functions and more than 250 lines → bring only what
 * matters"). Only pivots when the scan also finds at least
 * READ_AUTO_OUTLINE_MIN_SYMBOLS symbols, so a long single-function file still
 * returns its body.
 */
export const READ_AUTO_OUTLINE_THRESHOLD_LINES = 250
export const READ_AUTO_OUTLINE_MIN_SYMBOLS = 3

/** The share of the free window one body may take before it pivots (1%, in chars at 4 a token). */
const FREE_WINDOW_SHARE_CHARS_PER_TOKEN = 0.01 * 4

/** Chars per line behind the line trigger: 10,000 / 250. */
const CHARS_PER_TRIGGER_LINE = READ_AUTO_OUTLINE_THRESHOLD_CHARS / READ_AUTO_OUTLINE_THRESHOLD_LINES

/**
 * How big a body may be and still come back whole, for one Read: 1% of the
 * free tokens, at 4 chars a token, never under READ_AUTO_OUTLINE_THRESHOLD_CHARS.
 * No ceiling of its own: the token cap is checked first, and a body over it is
 * paged or outlined whatever this says. Every place that asks "does the body
 * fit?" reads it: the file pivot, the symbol pivot (through its line count),
 * the plain-text preview and the refusal of a structure request a file cannot
 * answer.
 *
 * In the 12-13..18 census 63 (Linux) and 46 (Mac) auto outlines drew 66 | 53
 * more Reads, and 25 | 25 of them ended up loading most of the file; the
 * window was ~90% free when they fired (p50 865k–975k tokens on 1M models).
 * The slice-walk the 10k floor guards against did not show for whole bodies
 * of 10–30k: 0 of 121 were followed by a ranged re-read. The 12-19 rule
 * (0.75%, up to 20k) caught 70 of the 103 round trips the limits caused over
 * 12-13..19; 1% with no 20k ceiling catches 91, for 209k more tokens a week,
 * 62% of which the model loaded anyway. A 200k window, or a full one, keeps
 * the 10k floor.
 *
 * `CLAUDIN_AUTO_OUTLINE_DYNAMIC=0` keeps the 10k floor everywhere. Undefined
 * `freeTokens` (no count available) does too.
 */
export function autoOutlineThresholdChars(freeTokens: number | undefined): number {
  if (freeTokens === undefined || isEnvDefinedFalsy(process.env.CLAUDIN_AUTO_OUTLINE_DYNAMIC)) {
    return READ_AUTO_OUTLINE_THRESHOLD_CHARS
  }
  return Math.max(READ_AUTO_OUTLINE_THRESHOLD_CHARS, Math.floor(freeTokens * FREE_WINDOW_SHARE_CHARS_PER_TOKEN))
}

/** The line trigger that goes with a char trigger: 250 lines at 10k, 1,000 at 40k. */
export function autoOutlineThresholdLines(thresholdChars: number): number {
  return Math.round(thresholdChars / CHARS_PER_TRIGGER_LINE)
}

/**
 * The most chars a short markdown or diff file may hold and still come back
 * whole under `CLAUDIN_OUTLINE_PROSE_BY_LINES` — well inside the Read token
 * limit (25k tokens, `limits.ts`), so dropping the outline never turns into a
 * refusal.
 */
const READ_PROSE_BODY_MAX_CHARS = 25_000

/** The outline languages whose symbols are headings or file sections, not code. */
const PROSE_OUTLINE_LANGS: ReadonlySet<OutlineLang> = new Set<OutlineLang>(['markdown', 'diff'])

/**
 * `CLAUDIN_OUTLINE_PROSE_BY_LINES=1`: a markdown or diff file under
 * READ_AUTO_OUTLINE_THRESHOLD_LINES lines and READ_PROSE_BODY_MAX_CHARS chars
 * comes back whole instead of pivoting on the char trigger. Off until the A/B;
 * read per call so a test can set it.
 *
 * In 10-25..30, 40 of 44 outlines were followed by a Read of the same file,
 * and several were memory notes or scratchpad diffs of 185–260 lines that
 * crossed 10k chars only by having long lines. Their headings rarely answer
 * what the file was opened for, so the outline cost a request and the body
 * was read anyway. Code keeps the pivot: a symbol table is an index there.
 */
export function proseReadsWhole(lang: OutlineLang, chars: number, totalLines: number): boolean {
  if (!isEnvTruthy(process.env.CLAUDIN_OUTLINE_PROSE_BY_LINES)) return false
  return (
    PROSE_OUTLINE_LANGS.has(lang) &&
    totalLines < READ_AUTO_OUTLINE_THRESHOLD_LINES &&
    chars <= READ_PROSE_BODY_MAX_CHARS
  )
}

/**
 * The plain-text sibling of the auto-outline pivot: a vanilla Read of a file
 * with NO outline language (`.txt`, `.log`, a `/tmp` dump with no extension)
 * at or above READ_AUTO_OUTLINE_THRESHOLD_CHARS returns its head and tail
 * with the line count, instead of the whole body.
 *
 * The 2026-09-10 census found 57 such Reads over two days — 25% of every
 * Read char that period, the largest a 47k-char `/tmp/fm.txt` — none of
 * which the code pivot could touch because the language gate said null. The
 * head is sized to hold a report's header and its first table; the tail, a
 * log's last error. `view='full'` and `offset/limit` bypass it exactly as
 * they bypass the code pivot.
 */
export const READ_TEXT_PREVIEW_HEAD_LINES = 60
export const READ_TEXT_PREVIEW_TAIL_LINES = 20

/**
 * Lines per symbol the line-triggered pivot demands before it will withhold a
 * body it could afford to send.
 *
 * `READ_AUTO_OUTLINE_MIN_SYMBOLS` alone is a flat floor, so a 697-line file
 * with three symbols was answered with three lines — technically an outline,
 * useless as a view of the file, and the body was under the char threshold
 * anyway. Above `READ_AUTO_OUTLINE_THRESHOLD_CHARS` this does NOT apply: a
 * thin outline of a genuinely large file still beats the body, and the header's
 * coverage line says how thin it is.
 */
const PIVOT_MAX_LINES_PER_SYMBOL = 100

/**
 * Whether a line-triggered pivot (the file is long but its body is small
 * enough to send) has an outline worth substituting for that body.
 */
export function outlineIsWorthThePivot(
  symbolCount: number,
  totalLines: number,
): boolean {
  if (symbolCount < READ_AUTO_OUTLINE_MIN_SYMBOLS) return false
  return symbolCount >= Math.ceil(totalLines / PIVOT_MAX_LINES_PER_SYMBOL)
}

/**
 * Refuses a structure request the file cannot answer — but only when the body
 * is big enough that answering it with the body would be worse.
 *
 * `scanFile` returns null for a file whose symbol table is empty, and both the
 * `view: 'outline'` and the `symbol=` arm then fell through to a plain read
 * with nothing said. Measured over 33 sessions: three explicit
 * `view: 'outline'` calls came back as ~52 KB of line-numbered body, one of
 * them a 780-line test file. The caller asked for a skeleton and could not
 * tell it had not got one.
 *
 * Below `thresholdChars` (autoOutlineThresholdChars) the body IS the cheaper
 * answer — an error there would spend a round trip to deliver less than the
 * file — so the silent degrade stays for files that fit. `size` is bytes
 * against a char threshold; the two only diverge on non-ASCII, and never near
 * enough to the boundary to matter for a "is this file big" question.
 */
export async function refuseStructureOnLargeFile(
  resolvedFilePath: string,
  filePath: string,
  asked: string,
  thresholdChars: number = READ_AUTO_OUTLINE_THRESHOLD_CHARS,
): Promise<void> {
  const stats = await getFsImplementation().stat(resolvedFilePath)
  if (stats.size < thresholdChars) return
  throw new Error(
    `No symbol table could be built for ${filePath}, so ${asked} cannot be ` +
      `answered. The file declares nothing at the top level — a file made of ` +
      `calls reads this way, a \`describe\`/\`test\` suite being the common ` +
      `case. Read it with offset/limit for a range, or view='full' for the ` +
      `whole body.`,
  )
}

/**
 * Single source of truth for the AUTO_OUTLINE_ON_ELISION gate. Tests can
 * force-enable via `CLAUDIN_FORCE_AUTO_OUTLINE_ON_ELISION=1` because the
 * test-preload (src/stubs/test-preload.ts) stubs every `feature()` call to
 * `false` and a local `mock.module('bun:bundle', …)` runs too late to win
 * against it. Production behavior is unchanged: the build-time preprocessor
 * folds `feature('AUTO_OUTLINE_ON_ELISION')` to its flag value.
 */
export function autoOutlineOnElisionEnabled(): boolean {
  if (process.env.CLAUDIN_FORCE_AUTO_OUTLINE_ON_ELISION === '1') return true
  if (process.env.CLAUDIN_DISABLE_AUTO_OUTLINE_ON_ELISION === '1') return false
  if (feature('AUTO_OUTLINE_ON_ELISION')) return true
  return false
}

export type ScannedFile = {
  /** Full file content split into lines — the basis scanSymbols computed on. */
  lines: string[]
  /** Raw file content (capped at SCAN_MAX_BYTES). */
  source: string
  entries: SymbolEntry[]
  mtimeMs: number
  /** true when the read was byte-capped — the scan only saw the head. */
  truncated: boolean
  /** The non-UTF-8 label it was decoded with, recorded in readFileState. */
  encoding?: string
}

/**
 * Options for {@link scanFile}. `preloaded` reuses source already in memory
 * (the line-count auto-pivot path) to avoid a redundant disk read; `maxBytes`
 * lets a test inject a tiny scan cap to exercise the truncation flag without a
 * real multi-megabyte fixture.
 */
type ScanFileOptions = {
  preloaded?: { source: string; mtimeMs: number; truncated?: boolean }
  maxBytes?: number
  /** Encoding Standard label to decode with, when the file is not UTF-8.
   *  Without it the scan reads mojibake and finds no symbols at all. */
  encoding?: string
}

/**
 * Reads a file in full and scans its symbol table. Returns null when the scan
 * yields nothing (unsupported shape, parse failure) so callers degrade to a
 * normal Read. Abort errors propagate; other read errors fail open as null.
 *
 * Exported for the truncation unit test, which injects a tiny `maxBytes` to
 * exercise the byte-cap `truncated` flag without a real multi-MB fixture.
 */
export async function scanFile(
  resolvedFilePath: string,
  lang: OutlineLang,
  signal: AbortSignal,
  options: ScanFileOptions = {},
): Promise<ScannedFile | null> {
  let source: string
  let mtimeMs: number
  let truncated: boolean
  if (options.preloaded) {
    source = options.preloaded.source
    mtimeMs = options.preloaded.mtimeMs
    truncated = options.preloaded.truncated ?? false
  } else {
    try {
      const res = await readFileInRange(
        resolvedFilePath,
        0,
        undefined,
        options.maxBytes ?? SCAN_MAX_BYTES,
        signal,
        { truncateOnByteLimit: true, encoding: options.encoding },
      )
      source = res.content
      mtimeMs = res.mtimeMs
      truncated = res.truncatedByBytes ?? false
    } catch (e) {
      if (isAbortError(e)) throw e
      logError(e)
      return null
    }
  }
  const entries = scanSymbols(source, lang)
  if (entries.length === 0) return null
  const lines = source.split('\n')
  // Drop the phantom empty element a trailing newline produces, so outline
  // totalLines matches the text-read line count (cat -n semantics). Symbol
  // line ranges are unaffected — they only ever point at real lines.
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  const encoding = encodingOverride(options.encoding)
  return { lines, source, entries, mtimeMs, truncated, ...(encoding !== null && { encoding }) }
}

// A markdown backslash escape: `\`` for a backtick, `\*` for an asterisk.
const MARKDOWN_ESCAPE_RE = /\\([\\`*_{}[\]()#+\-.!|<>~])/g

/**
 * Exact symbol lookup. On a name collision prefers the shallowest (top-level);
 * on a depth tie prefers the widest line span — for overloaded TS functions
 * this picks the implementation (which has a body) over the bare signatures.
 *
 * With no exact match, the name is tried again with its markdown escapes
 * undone: a heading such as "6. Some committed `.tsx` are…" was asked for as
 * "6. Some committed \`.tsx\` are…" and reported not found beside its own
 * listing (2b5c3f37, 2026-11-08).
 */
export function findSymbolEntry(
  entries: SymbolEntry[],
  name: string,
): SymbolEntry | null {
  const exact = findExactSymbolEntry(entries, name)
  if (exact) return exact
  const unescaped = name.replace(MARKDOWN_ESCAPE_RE, '$1')
  return unescaped === name ? null : findExactSymbolEntry(entries, unescaped)
}

function findExactSymbolEntry(
  entries: SymbolEntry[],
  name: string,
): SymbolEntry | null {
  let best: SymbolEntry | null = null
  for (const e of entries) {
    if (e.name !== name) continue
    if (best === null || e.depth < best.depth) {
      best = e
    } else if (
      e.depth === best.depth &&
      e.endLine - e.startLine > best.endLine - best.startLine
    ) {
      best = e
    }
  }
  return best
}

export function formatSymbolList(names: string[]): string {
  const shown = names.slice(0, 15)
  const suffix =
    names.length > shown.length ? `, … (${names.length} total)` : ''
  return shown.join(', ') + suffix
}

/**
 * Builds the 'outline' result. The model has NOT seen real file content — only
 * the skeleton — so the cache entry is marked partial (Edit/Write will require
 * a fresh Read). Per FileState convention, `content` holds raw disk bytes.
 */
export function makeOutlineData(
  scanned: ScannedFile,
  file_path: string,
  fullFilePath: string,
  readFileState: ToolUseContext['readFileState'],
  reason: OutlineReason,
): { data: Output } {
  const content = renderOutline(
    scanned.entries,
    file_path,
    scanned.lines.length,
    { reason, truncated: scanned.truncated },
  )
  readFileState.set(fullFilePath, {
    content: scanned.source,
    timestamp: Math.floor(scanned.mtimeMs),
    offset: undefined,
    limit: undefined,
    isPartialView: true,
    ...(scanned.encoding !== undefined && { encoding: scanned.encoding }),
  })
  return {
    data: {
      type: 'outline' as const,
      file: {
        filePath: file_path,
        content,
        totalLines: scanned.lines.length,
        symbolCount: scanned.entries.length,
        ...(reason === 'pivot' ? { autoPivot: true } : {}),
      },
    },
  }
}

/**
 * The symbols strictly inside `entry`'s range — its own index.
 *
 * `entry` itself is excluded; anything sharing its exact bounds is too, since a
 * symbol and a wrapper spanning the same lines index nothing.
 */
export function symbolsInside(
  entries: SymbolEntry[],
  entry: SymbolEntry,
): SymbolEntry[] {
  return entries.filter(
    e =>
      e !== entry &&
      e.startLine >= entry.startLine &&
      e.endLine <= entry.endLine &&
      !(e.startLine === entry.startLine && e.endLine === entry.endLine),
  )
}

/**
 * Whether a plain-text body is big enough, and long enough, for the preview
 * to beat it: below `thresholdChars` (autoOutlineThresholdChars) the body is
 * the cheaper answer, and a file the head and tail would cover between them
 * has nothing to omit.
 */
export function textPreviewApplies(
  chars: number,
  totalLines: number,
  thresholdChars: number = READ_AUTO_OUTLINE_THRESHOLD_CHARS,
): boolean {
  if (chars < thresholdChars) return false
  return (
    totalLines > READ_TEXT_PREVIEW_HEAD_LINES + READ_TEXT_PREVIEW_TAIL_LINES
  )
}

/**
 * Builds the head+tail preview result for a large plain-text file. Rides the
 * `outline` output type — pre-rendered, no cat -n pass downstream — with
 * `preview` set so the UI names it and `symbolCount` 0 since nothing was
 * scanned. The line prefixes are real line numbers, so an `offset` copied
 * from the tail lands where the model expects.
 *
 * Marked partial in readFileState for the same reason an outline is: the
 * model has not seen the middle, so Write must re-Read first.
 *
 * `asked: 'outline'` is a `view='outline'` of a file no outline language
 * covers, which has no skeleton to give: the preview is its answer too, and
 * the reminder names the request rather than calling it a vanilla Read.
 */
export function makeTextPreviewData(
  content: string,
  lines: string[],
  totalBytes: number,
  mtimeMs: number,
  file_path: string,
  fullFilePath: string,
  readFileState: ToolUseContext['readFileState'],
  options: { truncated?: boolean; asked?: 'outline'; encoding?: string } = {},
): { data: Output } {
  const totalLines = lines.length
  const head = lines.slice(0, READ_TEXT_PREVIEW_HEAD_LINES)
  const tailStart = totalLines - READ_TEXT_PREVIEW_TAIL_LINES
  const tail = lines.slice(tailStart)
  const omitted = tailStart - head.length
  const kb = (totalBytes / 1024).toFixed(totalBytes >= 10_240 ? 0 : 1)
  // A byte-capped read saw only the head of the file: the count and the
  // "tail" describe the part that was read, and the reminder says so rather
  // than letting a partial tail pass as the end of the file.
  const scope = options.truncated
    ? `the first ${totalLines.toLocaleString('en-US')} lines of ${kb} KB (the read stopped at the byte cap)`
    : `${totalLines.toLocaleString('en-US')} lines / ${kb} KB`
  const request = options.asked === 'outline' ? "view='outline'" : 'this vanilla Read'
  const rendered =
    `<system-reminder>${file_path} is ${scope} of plain text with no outline language, so ${request} returned a preview: lines 1-${head.length} and ${tailStart + 1}-${totalLines}. Pass offset/limit for a range, Grep for a pattern, or view='full' for the whole body.</system-reminder>\n\n` +
    addLineNumbers({ content: head.join('\n'), startLine: 1 }) +
    `\n\n… ${omitted.toLocaleString('en-US')} lines omitted …\n\n` +
    addLineNumbers({ content: tail.join('\n'), startLine: tailStart + 1 })
  const encoding = encodingOverride(options.encoding)
  readFileState.set(fullFilePath, {
    content,
    timestamp: Math.floor(mtimeMs),
    offset: undefined,
    limit: undefined,
    isPartialView: true,
    ...(encoding !== null && { encoding }),
  })
  return {
    data: {
      type: 'outline' as const,
      file: {
        filePath: file_path,
        content: rendered,
        totalLines,
        symbolCount: 0,
        preview: true,
      },
    },
  }
}

/** The note a whole body carries when `view='outline'` asked a file with no outline language. */
export function noOutlineLanguageNote(filePath: string): string {
  const ext = extname(filePath)
  const subject = ext ? `${ext} files have` : `${basename(filePath)} has`
  return `${subject} no outline language, so view='outline' returned the whole file.`
}

/**
 * Builds the nested-outline result for `symbol=` on a symbol too large to hand
 * back whole: the symbols INSIDE it, rendered as an outline.
 *
 * `makeUnfoldData` slices the entry's full range with no ceiling, so
 * `Read(REPL.tsx, symbol='REPL')` returned 2,785 lines — the same wall of text
 * the auto-pivot exists to avoid, reached through a different door. The
 * `view: 'full'` escape hatch is honoured by the caller.
 *
 * Marked `isPartialView` for the same reason `makeOutlineData` is: the model has
 * seen a skeleton, not the lines, so Edit/Write must require a fresh Read.
 * Getting that wrong would silently unblock a write against unseen content.
 */
export function makeSymbolOutlineData(
  scanned: ScannedFile,
  entry: SymbolEntry,
  inner: SymbolEntry[],
  file_path: string,
  fullFilePath: string,
  readFileState: ToolUseContext['readFileState'],
): { data: Output } {
  const span = entry.endLine - entry.startLine + 1
  const content =
    `<system-reminder>\n` +
    `Symbol '${entry.name}' in '${file_path}' spans lines ` +
    `${entry.startLine}-${entry.endLine} (${span} lines) — showing its ` +
    `structure instead of its body. Call ` +
    `Read(file_path, symbol='${entry.name}', view='full') for the whole body, ` +
    `or offset/limit for one part of it.\n` +
    `</system-reminder>\n\n` +
    renderOutlineBody(inner) +
    '\n'
  readFileState.set(fullFilePath, {
    content: scanned.source,
    timestamp: Math.floor(scanned.mtimeMs),
    offset: undefined,
    limit: undefined,
    isPartialView: true,
    ...(scanned.encoding !== undefined && { encoding: scanned.encoding }),
  })
  return {
    data: {
      type: 'outline' as const,
      file: {
        filePath: file_path,
        content,
        totalLines: scanned.lines.length,
        symbolCount: inner.length,
      },
    },
  }
}

/**
 * Builds the 'unfold' result: one symbol's body as a normal partial Read. The
 * model has seen these exact lines, so the cache entry is NOT partial —
 * Edit/Write stay unblocked. Line numbering is applied downstream from
 * `startLine`, so the model sees the symbol's real line numbers.
 */
export function makeUnfoldData(
  scanned: ScannedFile,
  entry: SymbolEntry,
  file_path: string,
  fullFilePath: string,
  readFileState: ToolUseContext['readFileState'],
  toolUseId: string | undefined,
): { data: Output } {
  const slice = scanned.lines
    .slice(entry.startLine - 1, entry.endLine)
    .join('\n')
  const numLines = entry.endLine - entry.startLine + 1
  readFileState.set(fullFilePath, {
    content: slice,
    timestamp: Math.floor(scanned.mtimeMs),
    offset: entry.startLine,
    limit: numLines,
    toolUseId,
    ...(scanned.encoding !== undefined && { encoding: scanned.encoding }),
  })
  return {
    data: {
      type: 'text' as const,
      file: {
        filePath: file_path,
        content: slice,
        numLines,
        startLine: entry.startLine,
        totalLines: scanned.lines.length,
      },
    },
  }
}
