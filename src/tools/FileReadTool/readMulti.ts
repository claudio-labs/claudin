/**
 * The batch Read — several files, or several symbols of one file, in one call.
 * On by default since the session-cache A/B (arm `readmulti`, 2026-09-24);
 * CLAUDIN_READ_MULTI=0 is the killswitch, and restores the single-file schema,
 * description and dispatch byte for byte. Hooks see a batch as the single
 * Reads it makes, one per file and symbol (batchRead.ts, Tool.hookUnits).
 *
 * This module is the flag and the pure reading of a batch input. The loop that
 * runs a batch is batchRead.ts.
 */
import { isEnvDefinedFalsy, isEnvTruthy } from 'src/shared/envUtils.js'
import { getFsImplementation } from 'src/shared/fs/fsOperations.js'
import { expandPath } from 'src/shared/fs/path.js'
import type { Input, SingleInput } from 'src/tools/FileReadTool/schemas.js'

/**
 * Every module whose surface the flag changes (schemas.ts, prompt.ts,
 * FileReadTool.ts) reads it once, at its own load, and keeps the answer: the
 * input schema, the description and the call dispatch must agree for the
 * whole session, and a schema that changed mid-session would rewrite the
 * cached tools array. Unset means on; only an explicit falsy value
 * (`0`, `false`, `no`, `off`) turns it off.
 */
export function readMultiEnabledAtLoad(): boolean {
  return !isEnvDefinedFalsy(process.env.CLAUDIN_READ_MULTI)
}

/**
 * Read once, at load, by every module whose surface the flag changes
 * (schemas.ts, prompt.ts, FileReadTool.ts) — the schema, the description and
 * the expansion must agree for the whole session, as with the batch Read
 * (readMultiEnabledAtLoad). Defined here rather than in readGlobs.ts, which
 * re-exports it, because recordedReadTargets needs it and readGlobs imports
 * this module.
 */
export function readGlobsEnabledAtLoad(): boolean {
  return isEnvTruthy(process.env.CLAUDIN_READ_GLOBS)
}

/**
 * A `file_paths` entry may end in its own line range — `src/a.ts:120-180`,
 * or `src/a.ts:120` from that line on — so one call reads a slice of each of
 * several files, or several slices of one. In the 12-13..18 census 389 | 389
 * Reads ran in parallel groups and 163 | 83 Bash commands took per-file
 * ranges (`sed -n` across files) that a batch, with one offset/limit for
 * every file, could not. Read once at load with the batch it rides on, and
 * off under the parked glob field, whose text does not offer it;
 * CLAUDIN_READ_RANGES=0 restores the batch without it.
 */
export function readRangesEnabledAtLoad(): boolean {
  return (
    readMultiEnabledAtLoad() &&
    !readGlobsEnabledAtLoad() &&
    !isEnvDefinedFalsy(process.env.CLAUDIN_READ_RANGES)
  )
}

const READ_RANGES = readRangesEnabledAtLoad()

export const MIN_BATCH_FILES = 2
export const MAX_BATCH_FILES = 20
export const MAX_BATCH_SYMBOLS = 10

/** The lines a `file_paths` entry names: from `offset`, `limit` of them — to the default when absent. */
export type EntryRange = { offset: number; limit?: number }

type ReadEntry = { path: string; range?: EntryRange; badRange?: string }

const ENTRY_RANGE_RE = /^(.+):(\d+)(?:-(\d+))?$/

/** An entry that is the name of a file as it stands — `stamp-11:45` — is that file, not a range of another. */
function isLiteralFile(entry: string): boolean {
  try {
    return getFsImplementation().existsSync(expandPath(entry))
  } catch {
    return false
  }
}

/**
 * A `file_paths` entry as the file it names and the line range after its
 * last colon. A range that is no range (`:0-5`, `:40-10`) is kept beside the
 * path for validateInput to refuse. An existing file whose own name ends in
 * `:N` wins over the range: only an entry that reads like a range is looked
 * up, so the disk is touched for those alone.
 */
export function parseReadEntry(entry: string): ReadEntry {
  if (!READ_RANGES) return { path: entry }
  const match = ENTRY_RANGE_RE.exec(entry)
  if (!match || isLiteralFile(entry)) return { path: entry }
  const path = match[1]!
  const start = Number(match[2])
  const end = match[3] === undefined ? undefined : Number(match[3])
  if (start < 1 || (end !== undefined && end < start)) {
    return { path, badRange: entry.slice(path.length + 1) }
  }
  return {
    path,
    range: { offset: start, ...(end !== undefined && { limit: end - start + 1 }) },
  }
}

/** Whether any `file_paths` entry of an input — as recorded, or as parsed — names its own range. */
export function hasEntryRanges(input: { file_paths?: unknown } | undefined): boolean {
  const entries = input?.file_paths
  return (
    Array.isArray(entries) &&
    entries.some(entry => typeof entry === 'string' && parseReadEntry(entry).range !== undefined)
  )
}

/**
 * A `file_paths` naming one file is that file's Read. The batch takes two or
 * more, and a list of one was refused as "Too small: expected array to have
 * >=2 items" — four times in the 2026-10-08..15 census, each answered by the
 * same Read with `file_path`. Under CLAUDIN_READ_GLOBS (`globs`) one entry is
 * a legitimate glob and stays a batch. A `file_path` beside it, unless a
 * placeholder or the same path (a Haiku Read on 2026-11-27 sent both and got
 * zod's "Too small"), leaves the input as it is: that is the shape error
 * batchShapeRefusal names. An entry with its own range is that range's Read.
 */
export function singleEntryAsFilePath(value: unknown, globs: boolean): unknown {
  if (globs || !value || typeof value !== 'object' || Array.isArray(value)) {
    return value
  }
  const { file_paths, ...rest } = value as Record<string, unknown>
  if (
    !Array.isArray(file_paths) ||
    file_paths.length !== 1 ||
    typeof file_paths[0] !== 'string' ||
    !(isPlaceholder(rest.file_path) || rest.file_path === file_paths[0])
  ) {
    return value
  }
  const { path, range } = parseReadEntry(file_paths[0])
  if (range) {
    const { offset: _offset, limit: _limit, ...others } = rest
    return {
      ...others,
      file_path: path,
      offset: range.offset,
      ...(range.limit !== undefined && { limit: range.limit }),
    }
  }
  return { ...rest, file_path: file_paths[0] }
}

/** What Codex strict mode sends for an argument it means to leave out. */
function isPlaceholder(value: unknown): boolean {
  return value === undefined || value === null || value === ''
}

/** The fields that make a Read a batch, as the flag-on schema parses them. */
type ReadTargets = {
  file_path?: string
  file_paths?: string[]
  symbol?: string | string[] | null
}

/**
 * A Read's targets as a transcript records them, for the code that walks one
 * (resume, compaction, the plan dossier, the collapsed-group counts). A
 * tool_use block keeps the model's own arguments: the placeholder strip and
 * the schema run when the call executes (toolExecution.ts), not on what is
 * stored. So Codex strict mode stores a single Read under the batch-capable
 * schema with `file_paths: null` — or `""`, or `[]` — beside its
 * `file_path`, and a call the schema refused is stored all the same. Read
 * here as the flag-on schema reads them: a placeholder, or a value of a type
 * the schema refuses, is absent, and a one-entry `file_paths` is the single
 * Read the tool made of it (singleEntryAsFilePath).
 */
export function recordedReadTargets(input: unknown): ReadTargets {
  if (typeof input !== 'object' || input === null) return {}
  const { file_path, file_paths, symbol } = singleEntryAsFilePath(
    input,
    readGlobsEnabledAtLoad(),
  ) as Record<string, unknown>
  const paths = stringList(file_paths)
  const symbols = stringList(symbol)
  return {
    ...(isNonEmptyString(file_path) && { file_path }),
    ...(paths && { file_paths: paths }),
    ...(isNonEmptyString(symbol) ? { symbol } : symbols && { symbol: symbols }),
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

/** A list the schema would take: at least one entry, every one a string. */
function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const list: unknown[] = value
  return list.every((entry): entry is string => typeof entry === 'string')
    ? list
    : undefined
}

/**
 * Whether `input` is answered by the batch loop: a `file_paths` list, or a
 * `symbol` list naming more than one symbol. A one-name list is an ordinary
 * symbol Read, and goes down the single-file path unchanged.
 */
export function isBatchReadInput(input: ReadTargets): boolean {
  return (
    input.file_paths !== undefined ||
    (Array.isArray(input.symbol) && input.symbol.length > 1)
  )
}

/** Every path a Read input names, in the order it names them — a `file_paths` entry without its range. */
export function readPathsOf(input: ReadTargets): string[] {
  if (input.file_paths !== undefined) {
    return input.file_paths.map(entry => parseReadEntry(entry).path)
  }
  return input.file_path !== undefined ? [input.file_path] : []
}

/** Every symbol a Read input names, one or a list; empty for none. */
export function symbolsOf(input: Pick<ReadTargets, 'symbol'>): string[] {
  const { symbol } = input
  if (symbol === undefined || symbol === null) return []
  return Array.isArray(symbol) ? symbol : [symbol]
}

const NO_PATH_MESSAGE = 'Read needs file_path, or file_paths to read several files.'

/**
 * The single-file view of an input that is not a batch. validateInput refuses
 * a Read that names no path, so past it `file_path` is always there; a
 * one-name symbol list is that name.
 */
export function toSingleInput(input: Input): SingleInput {
  const { file_path, file_paths: _batchOnly, symbol, ...rest } = input
  if (file_path === undefined) throw new Error(NO_PATH_MESSAGE)
  const [name] = symbolsOf({ symbol })
  return name === undefined ? { ...rest, file_path } : { ...rest, file_path, symbol: name }
}

// The single-file validateInput codes run 1-9.
const SHAPE_ERROR_CODE = 10
const SINGLE_FILE_OPTION_ERROR_CODE = 11
const ENTRY_RANGE_ERROR_CODE = 12

// `offset` and `limit` apply to every file of a batch, as `head -n N a b` does:
// the 11-22..26 census saw `limit: 5` and `limit: 45` over several files
// refused, both meaning the first N lines of each.
const SINGLE_FILE_OPTIONS = ['pages', 'encoding'] as const

/**
 * What a batch-capable input asks for that the schema cannot refuse on its
 * own: both paths or neither (the schema leaves both optional — see
 * schemas.ts), or a single-file option alongside `file_paths`. Null when the
 * shape is fine. Pure; validateInput runs it before anything else.
 */
export function batchShapeRefusal(
  input: Input,
): { message: string; errorCode: number } | null {
  if (input.file_path !== undefined && input.file_paths !== undefined) {
    return {
      message: 'Give file_path or file_paths, not both.',
      errorCode: SHAPE_ERROR_CODE,
    }
  }
  if (input.file_path === undefined && input.file_paths === undefined) {
    return { message: NO_PATH_MESSAGE, errorCode: SHAPE_ERROR_CODE }
  }
  if (input.file_paths === undefined) return null
  const bad = input.file_paths.flatMap(entry => {
    const { badRange } = parseReadEntry(entry)
    return badRange === undefined ? [] : [entry]
  })
  if (bad.length > 0) {
    return {
      message: `Not a line range: ${bad.join(', ')} — write start-end, lines counted from 1, start at most end.`,
      errorCode: ENTRY_RANGE_ERROR_CODE,
    }
  }
  const given = SINGLE_FILE_OPTIONS.filter(key => input[key] !== undefined)
  if (given.length === 0) return null
  const [them, apply] = given.length === 1 ? ['it', 'applies'] : ['them', 'apply']
  return {
    message: `${given.join(', ')} ${apply} to one file — drop ${them} from a file_paths Read, or Read that file on its own.`,
    errorCode: SINGLE_FILE_OPTION_ERROR_CODE,
  }
}
