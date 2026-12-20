import { join } from 'path'
import { z } from 'zod/v4'
import type { ToolPermissionContext, ToolUseContext, ValidationResult } from 'src/tools/Tool.js'
import type { HookUnitResult } from 'src/tools/toolResult.js'
import { buildTool, type ToolDef } from 'src/tools/Tool.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { isENOENT } from 'src/shared/errors.js'
import { FILE_NOT_FOUND_CWD_NOTE } from 'src/shared/fs/file.js'
import { getFsImplementation } from 'src/shared/fs/fsOperations.js'
import { lazySchema } from 'src/shared/data/lazySchema.js'
import { expandPath, toRelativePath } from 'src/shared/fs/path.js'
import { relativizeRgLine, RG_LINE_RE } from 'src/tools/GrepTool/relativize.js'
import {
  checkReadPermissionForTool,
  getFileReadIgnorePatterns,
  normalizePatternsToPath,
} from 'src/permissions/filePermissions.js'
import {
  envFileReadAllowRule,
  globCouldMatchEnvFile,
  sensitiveEnvFileReason,
} from 'src/permissions/filePermissions/dangerousPaths.js'
import { createReadFileRuleSuggestion } from 'src/permissions/PermissionUpdate.js'
import type { PermissionDecision } from 'src/permissions/PermissionResult.js'
import { matchWildcardPattern } from 'src/permissions/shellRuleMatching.js'
import { getGlobExclusionsForPluginCache } from 'src/plugins/orphanedPluginFilter.js'
import { ripGrepWithStatus } from 'src/shared/fs/ripgrep.js'
import { semanticBoolean } from 'src/tools/shared/semanticBoolean.js'
import { semanticNumber } from 'src/tools/shared/semanticNumber.js'
import { plural } from 'src/shared/text/stringUtils.js'
import { buildSymbolsOutput } from 'src/tools/GrepTool/symbolsOutput.js'
import { globsForSearchPath, splitGlobInput } from 'src/tools/GrepTool/globAnchor.js'
import { expandOmittedLongMatches, LONG_LINE_BYTES, OMITTED_LONG_MATCH } from 'src/tools/GrepTool/longLines.js'
import {
  type GrepQuery,
  grepHookUnits,
  grepQueriesEnabledAtLoad,
  MAX_GREP_QUERIES,
  MIN_GREP_QUERIES,
  NO_PATTERN_MESSAGE,
  notShownNote,
  patternsOf,
  queriesShapeRefusal,
  queryHeader,
  queryInput,
  queryLabel,
} from 'src/tools/GrepTool/grepQueries.js'
import { resolveSearchTargets } from 'src/tools/GrepTool/searchTargets.js'
import { missingPathHint, withSourceSibling } from 'src/tools/shared/missingPath.js'
import {
  BODIES_HEADER_SUFFIX,
  bodiesSchemaFields,
  isGrepBodiesEnabled,
} from 'src/tools/GrepTool/grepBodies.js'
import {
  GREP_TOOL_NAME,
  getCompactDescription,
  getDescription,
} from 'src/tools/GrepTool/prompt.js'
import { isCompactToolPromptsEnabled } from 'src/agent/prompts/toolPromptTier.js'
import {
  GREP_AUTO_PIVOT_FOOTER,
  grepAutoPivotEnabled,
  measureGrepShape,
  pivotWins,
  shouldAutoPivot,
} from 'src/tools/GrepTool/autoPivot.js'
import {
  getToolUseSummary,
  renderToolResultMessage,
  renderToolUseErrorMessage,
  renderToolUseMessage,
} from 'src/tools/GrepTool/UI.js'

// What the texts below say of a flag only "content" mode reads.
const CONTENT_ONLY = 'Ignored outside "content" mode.'

// A `\n` escape that is not itself escaped (`\\n` is a backslash and an n).
// ripgrep refuses it outside multiline mode, and the pattern means the newline.
const UNESCAPED_NEWLINE_RE = /(?:^|[^\\])(?:\\\\)*\\n/

// What ripgrep's default engine says about a pattern it cannot parse but
// PCRE2 can: look-around and backreferences. Both errors name the flag.
const NEEDS_PCRE2_RE = /look-around|backreferences|--pcre2 flag/

// A search leaves dotenv files out, as the Read gate asks before one: ripgrep
// prints content, so a match would hand over the secret. A template
// (`.env.example`) goes with them, since ripgrep cannot re-include a file
// without turning every glob into a whitelist; named as the path it is still
// searched, because ripgrep applies no glob to a file on its command line.
const ENV_FILE_EXCLUSION_GLOBS = ['!.env', '!.env.*', '!*.env'] as const

// An `exclude` entry written as a negation (`!*.test.ts`) means the same thing.
const LEADING_BANG_RE = /^!/

/** relativizeRgLine against whichever search root the line's path is under. */
function relativizeAcross(line: string, roots: readonly string[]): string {
  for (const root of roots) {
    const relative = relativizeRgLine(line, root)
    if (relative !== line) return relative
  }
  return line
}

/**
 * The absolute paths a `path` input searches: the cwd when there is none, the
 * pieces of a space-separated list whose pieces all exist (searchTargets.ts),
 * and the path itself otherwise.
 */
function searchRootsOf(path: string | undefined): string[] {
  if (!path) return [getCwd()]
  const fs = getFsImplementation()
  const targets = resolveSearchTargets(path, piece => fs.existsSync(expandPath(piece)))
  return targets.kind === 'many' ? targets.paths.map(piece => expandPath(piece)) : [expandPath(path)]
}

/**
 * Whether one pattern of the Grep `glob` input could pick out a dotenv file.
 * In ripgrep a `!` glob only excludes, so it selects nothing; picomatch reads
 * the `!` as "everything but", which matches `.env` for any `!*.test.*`.
 */
function namesEnvFile(pattern: string): boolean {
  return !pattern.startsWith('!') && globCouldMatchEnvFile(pattern, { dot: true })
}

/** Whether a glob of the Grep `glob` input could pick out a dotenv file. */
function globNamesEnvFile(glob: string | undefined): boolean {
  return !!glob && splitGlobInput(glob).some(namesEnvFile)
}

/**
 * The .env ask for a glob that picks out a dotenv file under a search root,
 * or null. The opt-out is a path's: an allow rule that names it.
 */
function envFileGlobAsk(
  glob: string | undefined,
  roots: readonly string[],
  context: ToolPermissionContext,
): PermissionDecision | null {
  if (!glob) return null
  for (const pattern of splitGlobInput(glob)) {
    if (!namesEnvFile(pattern)) continue
    for (const root of roots) {
      const target = join(root, pattern)
      if (envFileReadAllowRule(target, context)) continue
      const reason = sensitiveEnvFileReason(target)
      return {
        behavior: 'ask',
        message: reason.reason,
        decisionReason: reason,
        suggestions: [createReadFileRuleSuggestion(target)],
      }
    }
  }
  return null
}

// Every parameter's default, limit, rg flag and alias is stated here, the only
// place that says it; what the description already says (the retry past
// .gitignore, what binary files do without `binary`, head_limit per mode) is
// not repeated (lean3 A/B, team memory `claude-code-2.1.284-wire-diff`).
function searchFields() {
  return {
    path: z
      .string()
      .optional()
      .describe(
        'File or directory to search (rg PATH). Defaults to the working directory.',
      ),
    glob: z
      .string()
      .optional()
      .describe(
        'Glob that filters files, e.g. "*.js", "*.{ts,tsx}" (rg --glob)',
      ),
    // A string is split like `glob`: the model copies Glob's list, or writes one string.
    exclude: z
      .preprocess(
        value => (typeof value === 'string' ? splitGlobInput(value) : value),
        z.array(z.string()).optional(),
      )
      .describe('Globs to leave out, e.g. ["**/*.test.ts"] (rg --glob !…)'),
    output_mode: z
      .enum(['content', 'files_with_matches', 'files_without_match', 'count', 'symbols'])
      .optional()
      .describe(
        '"content": matching lines, with -A/-B/-C and -n. "files_with_matches" (default): file paths. "files_without_match": paths of the files with no match (rg --files-without-match). "count": match counts. "symbols": the function/class signature enclosing each match (TS/JS, Python, Go, Java, Kotlin, C#, Rust, C/C++, PHP, Swift, Scala, Ruby, Lua, Bash, SQL, CSS/SCSS, HTML, Markdown, YAML, XML, .properties, .env, TOML, Dockerfile, Makefile, GraphQL, Terraform).',
      ),
    '-B': semanticNumber(z.number().optional()).describe(
      `Lines before each match (rg -B). ${CONTENT_ONLY}`,
    ),
    '-A': semanticNumber(z.number().optional()).describe(
      `Lines after each match (rg -A). ${CONTENT_ONLY}`,
    ),
    '-C': semanticNumber(z.number().optional()).describe(
      `Alias for context; context wins when both are given. ${CONTENT_ONLY}`,
    ),
    context: semanticNumber(z.number().optional()).describe(
      `Lines before and after each match (rg -C). ${CONTENT_ONLY}`,
    ),
    '-n': semanticBoolean(z.boolean().optional()).describe(
      `Line numbers (rg -n), default true. ${CONTENT_ONLY}`,
    ),
    '-o': semanticBoolean(z.boolean().optional()).describe(
      `Only the matched part of each line (rg -o). ${CONTENT_ONLY}`,
    ),
    '-i': semanticBoolean(z.boolean().optional()).describe(
      'true forces case-insensitive matching, false case-sensitive; omitted, ripgrep smart-case applies.',
    ),
    no_ignore: semanticBoolean(z.boolean().optional()).describe(
      'Also search files excluded by .gitignore/.ignore (rg --no-ignore). Default false.',
    ),
    binary: semanticBoolean(z.boolean().optional()).describe(
      'Search binary files as text (rg -a). Default false.',
    ),
    encoding: z
      .string()
      .optional()
      .describe(
        'Text encoding to force (rg --encoding), e.g. "utf-16le", "shift_jis", "windows-1252". Default: UTF-8 with BOM sniffing, so UTF-16 without a BOM is skipped as binary.',
      ),
    type: z
      .string()
      .optional()
      .describe(
        'File type to search (rg --type), e.g. js, py, rust, go, java. More efficient than glob for standard types.',
      ),
    head_limit: semanticNumber(z.number().optional()).describe(
      'First N lines/entries ("| head -N"), in every output mode. Default 250; 0 for unlimited (use sparingly — large result sets waste context).',
    ),
    offset: semanticNumber(z.number().optional()).describe(
      'Skip the first N lines/entries before head_limit ("| tail -n +N | head -N"), in every output mode. Default 0.',
    ),
    multiline: semanticBoolean(z.boolean().optional()).describe(
      'Lets . match newlines and patterns span lines (rg -U --multiline-dotall). Default false.',
    ),
    // CLAUDIN_GREP_BODIES (grepBodies.ts): absent with the flag off.
    ...bodiesSchemaFields(),
  }
}

/** The schema under CLAUDIN_GREP_QUERIES=0: one pattern, as before queries. */
function singleSearchSchema() {
  return z.strictObject({
    pattern: z
      .string()
      .describe('Regex to search file contents for'),
    ...searchFields(),
  })
}

/**
 * The default (grepQueries.ts). "Exactly one of pattern and queries" needs a
 * combinator at the root, which strict transports reject, so both are
 * optional here and validateInput says it — as Read does for file_paths.
 */
function queriesCapableSchema() {
  return z.strictObject({
    pattern: z
      .string()
      .optional()
      .describe('Regex to search file contents for. Give this or queries, not both.'),
    queries: z
      .array(
        z.strictObject({
          pattern: z.string().describe('Regex to search for'),
          path: z.string().optional().describe('File or directory to search; the call\'s path when absent'),
          glob: z.string().optional().describe('Glob that filters files; the call\'s glob when absent'),
        }),
      )
      .min(MIN_GREP_QUERIES)
      .max(MAX_GREP_QUERIES)
      .optional()
      .describe(
        `${MIN_GREP_QUERIES}-${MAX_GREP_QUERIES} searches in one call, each a pattern with its own path and glob; every other parameter applies to each, and each comes back under its own header.`,
      ),
    ...searchFields(),
  })
}

const GREP_QUERIES = grepQueriesEnabledAtLoad()

/**
 * A Grep's input, whichever schema the flag picked: the queries-capable shape
 * accepts everything the one-pattern shape does, so code written against it
 * handles both.
 */
type Input = z.infer<ReturnType<typeof queriesCapableSchema>>

const inputSchema = lazySchema(
  (): z.ZodType<Input> => (GREP_QUERIES ? queriesCapableSchema() : singleSearchSchema()),
)
type InputSchema = ReturnType<typeof inputSchema>

// Version control system directories to exclude from searches
// These are excluded automatically because they create noise in search results
const VCS_DIRECTORIES_TO_EXCLUDE = [
  '.git',
  '.svn',
  '.hg',
  '.bzr',
  '.jj',
  '.sl',
] as const

// Default cap on grep results when head_limit is unspecified. Unbounded content-mode
// greps can fill up to the 20KB persist threshold (~6-24K tokens/grep-heavy session).
// 250 is generous enough for exploratory searches while preventing context bloat.
// Pass head_limit=0 explicitly for unlimited.
const DEFAULT_HEAD_LIMIT = 250

/**
 * The retry that searches .gitignore'd files after a search comes back empty.
 * On by default; `CLAUDIN_DISABLE_GREP_IGNORED_FALLBACK=1` turns it off for a
 * session, at the cost of putting "found nothing" and "did not look there"
 * back under the same answer.
 */
function grepIgnoredFallbackEnabled(): boolean {
  return process.env.CLAUDIN_DISABLE_GREP_IGNORED_FALLBACK !== '1'
}

/**
 * Header for a result that only exists outside version control. Names the count
 * it actually measured rather than raising the possibility of one — a hint the
 * tool cannot back with a number is the kind that measured zero adoption.
 */
function formatIgnoredOnlyNote(count: number, unit: string): string {
  return `No matches in tracked files. The ${count} ${plural(count, unit)} below ${count === 1 ? 'is' : 'are'} in files excluded by .gitignore, searched only because the first pass found nothing. Pass no_ignore: true to include them from the start.`
}

function formatIncompleteNote(reason: 'timeout' | 'buffer'): string {
  return reason === 'timeout'
    ? 'INCOMPLETE: ripgrep was stopped before it finished walking the tree. The matches above are real but they are not all of them — narrow the search with path, glob or type.'
    : 'INCOMPLETE: the search produced more output than could be buffered. The matches above are real but they are not all of them — narrow the search with path, glob or type, or use head_limit.'
}

function applyHeadLimit<T>(
  items: T[],
  limit: number | undefined,
  offset: number = 0,
): { items: T[]; appliedLimit: number | undefined } {
  // Explicit 0 = unlimited escape hatch
  if (limit === 0) {
    return { items: items.slice(offset), appliedLimit: undefined }
  }
  const effectiveLimit = limit ?? DEFAULT_HEAD_LIMIT
  const sliced = items.slice(offset, offset + effectiveLimit)
  // Only report appliedLimit when truncation actually occurred, so the model
  // knows there may be more results and can paginate with offset.
  const wasTruncated = items.length - offset > effectiveLimit
  return {
    items: sliced,
    appliedLimit: wasTruncated ? effectiveLimit : undefined,
  }
}

// Format limit/offset information for display in tool results.
// appliedLimit is only set when truncation actually occurred (see applyHeadLimit),
// so it may be undefined even when appliedOffset is set — build parts conditionally
// to avoid "limit: undefined" appearing in user-visible output. A cut page also
// names the offset of the next one, as Glob's footer does: without it the model
// re-ran the search narrower instead of paging.
function formatLimitInfo(
  appliedLimit: number | undefined,
  appliedOffset: number | undefined,
): string {
  const parts: string[] = []
  if (appliedLimit !== undefined) parts.push(`limit: ${appliedLimit}`)
  if (appliedOffset) parts.push(`offset: ${appliedOffset}`)
  const info = parts.join(', ')
  return appliedLimit === undefined
    ? info
    : `${info} — pass offset=${(appliedOffset ?? 0) + appliedLimit} for the next page`
}

export { RG_LINE_RE, relativizeRgLine } from 'src/tools/GrepTool/relativize.js'

const outputSchema = lazySchema(() =>
  z.object({
    mode: z
      .enum(['content', 'files_with_matches', 'files_without_match', 'count', 'symbols'])
      .optional(),
    numFiles: z.number(),
    filenames: z.array(z.string()),
    content: z.string().optional(),
    numLines: z.number().optional(), // For content mode
    numMatches: z.number().optional(), // For count mode
    appliedLimit: z.number().optional(), // The limit that was applied (if any)
    appliedOffset: z.number().optional(), // The offset that was applied
    // Set when a content-mode search was broad enough that the symbol map
    // replaced its lines (see autoPivot.ts). Drives the footer and the
    // breadth clause in the header below.
    autoPivot: z.boolean().optional(),
    totalMatchLines: z.number().optional(), // Match lines the search produced
    totalMatchFiles: z.number().optional(), // Files those lines came from
    // Set when the tracked files held nothing and the matches below came from
    // the .gitignore'd retry. Without it the result reads as an ordinary hit.
    ignoredOnly: z.boolean().optional(),
    // Set when ripgrep was cut short, so the results are a prefix of the real
    // ones rather than all of them.
    incomplete: z.enum(['timeout', 'buffer']).optional(),
    // CLAUDIN_GREP_BODIES: the symbols come with their bodies.
    bodies: z.boolean().optional(),
    // Several searches (`queries`): `content` is their sections, as sent.
    queries: z.boolean().optional(),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>

type Output = z.infer<OutputSchema>

/** A search path that exists, or several that do (searchTargets.ts); no path is the working directory. */
async function validateSearchPath(
  path: string | undefined,
  context: ToolUseContext,
): Promise<ValidationResult> {
  if (!path) return { result: true }
  const fs = getFsImplementation()
  const absolutePath = expandPath(path)

  // SECURITY: Skip filesystem operations for UNC paths to prevent NTLM credential leaks.
  if (absolutePath.startsWith('\\\\') || absolutePath.startsWith('//')) {
    return { result: true }
  }

  try {
    await fs.stat(absolutePath)
  } catch (e: unknown) {
    if (isENOENT(e)) {
      const targets = resolveSearchTargets(path, piece => fs.existsSync(expandPath(piece)))
      if (targets.kind === 'many') return { result: true }
      const missing = targets.kind === 'missing' ? targets.path : path
      const hint = await missingPathHint(expandPath(missing), context.getAppState().toolPermissionContext)
      return {
        result: false,
        message: `Path does not exist: ${missing}. ${FILE_NOT_FOUND_CWD_NOTE} ${getCwd()}.${hint}`,
        errorCode: 1,
      }
    }
    throw e
  }
  return { result: true }
}

/** The permission one search needs: every path it names, and a glob that picks out a .env. */
function checkSearchPermission(input: Input, context: ToolUseContext): PermissionDecision {
  const { toolPermissionContext } = context.getAppState()
  const roots = searchRootsOf(input.path)
  // Several paths: each is judged as its own Grep would be. A deny anywhere
  // refuses the call, then the first one that asks; an allow echoes THIS
  // input, never the one-path input the check was handed.
  const decisions = roots.map(root =>
    checkReadPermissionForTool(
      GrepTool,
      roots.length === 1 ? input : { ...input, path: root },
      toolPermissionContext,
    ),
  )
  const denied = decisions.find(d => d.behavior === 'deny')
  if (denied) return denied
  // A glob that names a .env picks it out as surely as a path does.
  const envFileAsk = envFileGlobAsk(input.glob, roots, toolPermissionContext)
  if (envFileAsk) return envFileAsk
  if (roots.length === 1) return decisions[0]!
  const asks = decisions.find(d => d.behavior !== 'allow')
  if (asks) return asks
  return { ...decisions[0]!, updatedInput: input } as PermissionDecision
}

/**
 * Several searches (grepQueries.ts): each query is the Grep it stands for,
 * run by the tool's own call() and rendered by its own mapper, under a header
 * of its own. One after another, so a call costs no more ripgrep processes
 * at once than a single search does. The sections share one Grep's result
 * size: past it the rest are named, not run, and the first is always shown —
 * a Grep of it alone would return as much.
 */
async function runQueries(
  input: Input,
  queries: readonly GrepQuery[],
  toolUseContext: ToolUseContext,
): Promise<{ data: Output; unitResults: HookUnitResult[] }> {
  const budget = GrepTool.maxResultSizeChars
  const sections: string[] = []
  const unitResults: HookUnitResult[] = []
  const filenames = new Set<string>()
  let used = 0
  let numFiles = 0
  let numLines = 0
  let numMatches = 0
  let next = 0
  for (; next < queries.length; next++) {
    const one = queryInput(input, queries[next]!)
    const { data } = (await GrepTool.call(one, toolUseContext)) as { data: Output }
    const { content } = GrepTool.mapToolResultToToolResultBlockParam(data, 'query')
    const section = `${queryHeader(one)}\n${typeof content === 'string' ? content : ''}`
    if (sections.length > 0 && used + section.length + 2 > budget) break
    sections.push(section)
    used += section.length + 2
    unitResults.push({ input: one, output: data })
    numFiles += data.numFiles
    numLines += data.numLines ?? 0
    numMatches += data.numMatches ?? 0
    for (const name of data.filenames) filenames.add(name)
  }
  if (next < queries.length) {
    sections.push(notShownNote(budget, queries.slice(next).map(query => queryInput(input, query))))
  }
  return {
    data: {
      mode: input.output_mode ?? 'files_with_matches',
      // A file two queries found is one file; count mode names none, so it adds up.
      numFiles: filenames.size > 0 ? filenames.size : numFiles,
      filenames: [...filenames],
      content: sections.join('\n\n'),
      numLines,
      numMatches,
      queries: true,
    },
    unitResults,
  }
}

export const GrepTool = buildTool({
  name: GREP_TOOL_NAME,
  searchHint: 'search file contents with regex (ripgrep)',
  clearableResult: true,
  // 20K chars - tool result persistence threshold
  maxResultSizeChars: 20_000,
  async description() {
    return getDescription()
  },
  userFacingName() {
    return 'Search'
  },
  getToolUseSummary,
  getActivityDescription(input) {
    const summary = getToolUseSummary(input)
    return summary ? `Searching for ${summary}` : 'Searching'
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  isConcurrencySafe() {
    return true
  },
  isReadOnly() {
    return true
  },
  toAutoClassifierInput(input) {
    if (input.queries !== undefined) {
      return input.queries
        .map(query => queryInput(input, query))
        .map(one => (one.path ? `${one.pattern} in ${one.path}` : one.pattern))
        .join('\n')
    }
    return input.path ? `${input.pattern} in ${input.path}` : (input.pattern ?? '')
  },
  isSearchOrReadCommand() {
    return { isSearch: true, isRead: false }
  },
  getPath({ path, queries }): string {
    // Several searches: the permission dialog titles itself with the first.
    return queries?.[0]?.path || path || getCwd()
  },
  hookUnits(input) {
    // Several searches are, to every hook, the Greps they stand for: a hook
    // that answers by path or pattern sees each one, never the list.
    return GREP_QUERIES ? grepHookUnits(input) : undefined
  },
  async preparePermissionMatcher(input) {
    // A rule condition is judged on every pattern of the call, and fires on
    // any of them — never on none.
    const patterns = patternsOf(input)
    return rulePattern => patterns.some(pattern => matchWildcardPattern(rulePattern, pattern))
  },
  // A missing X.tsx `path` with one X.ts beside it is searched as that file,
  // the result saying so (missingPath.ts), before validateInput, the hooks
  // and the permission check see the input. Queries keep their paths.
  async resolveInput(input, context) {
    if (input.queries !== undefined) return { ok: true, input }
    return withSourceSibling(input, 'path', 'searched', context.getAppState().toolPermissionContext)
  },
  async validateInput(input, context): Promise<ValidationResult> {
    if (GREP_QUERIES) {
      const refusal = queriesShapeRefusal(input)
      if (refusal) return { result: false, message: refusal, errorCode: 2 }
      if (input.queries !== undefined) {
        // Each query's path gets the check a Grep of it would.
        for (const query of input.queries) {
          const one = queryInput(input, query)
          const result = await validateSearchPath(one.path, context)
          if (result.result === false) {
            return { ...result, message: `${queryLabel(one)}: ${result.message}` }
          }
        }
        return { result: true }
      }
    }
    return validateSearchPath(input.path, context)
  },
  async checkPermissions(input, context): Promise<PermissionDecision> {
    if (input.queries === undefined) return checkSearchPermission(input, context)
    // Each query is judged as its own Grep would be: a deny anywhere refuses
    // the call, then the first that asks; an allow echoes THIS input.
    const decisions = input.queries.map(query => checkSearchPermission(queryInput(input, query), context))
    const denied = decisions.find(d => d.behavior === 'deny')
    if (denied) return denied
    const asks = decisions.find(d => d.behavior !== 'allow')
    if (asks) return asks
    return { ...decisions[0]!, updatedInput: input } as PermissionDecision
  },
  async prompt() {
    return isCompactToolPromptsEnabled() ? getCompactDescription() : getDescription()
  },
  renderToolUseMessage,
  renderToolUseErrorMessage,
  renderToolResultMessage,
  // SearchResultSummary shows content (mode=content) or filenames.join.
  // numFiles/numLines/numMatches are chrome ("Found 3 files") — fine to
  // skip (under-count, not phantom). Glob reuses this via UI.tsx:65.
  extractSearchText({ mode, content, filenames }) {
    if (mode === 'content' && content) return content
    return filenames.join('\n')
  },
  mapToolResultToToolResultBlockParam(
    {
      mode = 'files_with_matches',
      numFiles,
      filenames,
      content,
      numLines: _numLines,
      numMatches,
      appliedLimit,
      appliedOffset,
      autoPivot,
      totalMatchLines,
      totalMatchFiles,
      ignoredOnly,
      incomplete,
      bodies,
      queries,
    },
    toolUseID,
  ) {
    // Several searches: each section is already what its Grep sends.
    if (queries && content !== undefined) {
      return { tool_use_id: toolUseID, type: 'tool_result', content }
    }

    // The two search-level notes bracket whatever the mode renders: why these
    // results exist at all, and whether they are all of them.
    const withNotes = (body: string, ignoredCount: number, unit: string) => {
      const parts: string[] = []
      if (ignoredOnly) parts.push(formatIgnoredOnlyNote(ignoredCount, unit))
      parts.push(body)
      if (incomplete) parts.push(formatIncompleteNote(incomplete))
      return parts.join('\n\n')
    }

    if (mode === 'content') {
      const limitInfo = formatLimitInfo(appliedLimit, appliedOffset)
      const resultContent = content || 'No matches found'
      const finalContent = limitInfo
        ? `${resultContent}\n\n[Showing results with pagination = ${limitInfo}]`
        : resultContent
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: withNotes(finalContent, _numLines ?? 0, 'match'),
      }
    }

    if (mode === 'count') {
      const limitInfo = formatLimitInfo(appliedLimit, appliedOffset)
      const rawContent = content || 'No matches found'
      const matches = numMatches ?? 0
      const files = numFiles ?? 0
      const summary = `\n\nFound ${matches} total ${matches === 1 ? 'occurrence' : 'occurrences'} across ${files} ${files === 1 ? 'file' : 'files'}.${limitInfo ? ` with pagination = ${limitInfo}` : ''}`
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: withNotes(rawContent + summary, matches, 'occurrence'),
      }
    }

    if (mode === 'symbols') {
      const limitInfo = formatLimitInfo(appliedLimit, appliedOffset)
      if (!content) {
        return {
          tool_use_id: toolUseID,
          type: 'tool_result',
          content: 'No matches found',
        }
      }
      const matches = numMatches ?? 0
      const files = numFiles ?? 0
      let header = `Found ${matches} matched ${matches === 1 ? 'symbol' : 'symbols'} across ${files} ${files === 1 ? 'file' : 'files'}${bodies ? BODIES_HEADER_SUFFIX : ''}${limitInfo ? ` (pagination = ${limitInfo})` : ''}`
      // An auto-pivoted result maps only the lines that would have been sent,
      // so state how much wider the search actually was — that is the number
      // the model needs to decide between narrowing and paginating.
      if (autoPivot && totalMatchLines !== undefined && appliedLimit) {
        header += `\nThe search matched ${totalMatchLines} lines in ${totalMatchFiles} files; the first ${appliedLimit} are mapped below.`
      }
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: withNotes(
          autoPivot
            ? `${header}\n\n${content}${GREP_AUTO_PIVOT_FOOTER}`
            : `${header}\n\n${content}`,
          matches,
          'symbol',
        ),
      }
    }

    // files_with_matches and files_without_match modes
    const limitInfo = formatLimitInfo(appliedLimit, appliedOffset)
    const lacking = mode === 'files_without_match'
    if (numFiles === 0) {
      // "Every file has one" holds for a whole search, never for a page past
      // its end or a search cut short.
      const empty = lacking
        ? `No files without a match${!appliedOffset && !incomplete ? ': every file searched has one' : ''}`
        : 'No files found'
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: withNotes(limitInfo ? `${empty} (${limitInfo})` : empty, 0, 'file'),
      }
    }
    // head_limit has already been applied in call() method, so just show all filenames
    const result = `Found ${numFiles} ${plural(numFiles, 'file')}${lacking ? ' without a match' : ''}${limitInfo ? ` ${limitInfo}` : ''}\n${filenames.join('\n')}`
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: withNotes(result, numFiles, 'file'),
    }
  },
  async call(input, toolUseContext) {
    if (input.queries !== undefined) return runQueries(input, input.queries, toolUseContext)
    const {
      pattern,
      path,
      glob,
      exclude,
      type,
      output_mode = 'files_with_matches',
      '-B': context_before,
      '-A': context_after,
      '-C': context_c,
      context,
      '-n': show_line_numbers = true,
      '-o': only_matching = false,
      '-i': case_insensitive,
      no_ignore = false,
      binary = false,
      encoding,
      head_limit,
      offset = 0,
      multiline = false,
      bodies = false,
    } = input
    if (pattern === undefined) throw new Error(NO_PATTERN_MESSAGE)
    const { abortController, getAppState, readFileState } = toolUseContext
    const searchRoots = searchRootsOf(path)
    const absolutePath = searchRoots[0]!
    const target = searchRoots.length === 1 ? absolutePath : searchRoots
    const args = ['--hidden']

    // Off by default: including .gitignore'd files means walking node_modules
    // and build output on every search. The zero-result fallback below is what
    // keeps that from turning into a silent miss.
    if (no_ignore) {
      args.push('--no-ignore')
    }

    // Exclude VCS directories to avoid noise from version control metadata
    for (const dir of VCS_DIRECTORIES_TO_EXCLUDE) {
      args.push('--glob', `!${dir}`)
    }

    // Limit line length to prevent base64/minified content from cluttering
    // output. A matching line over it comes back as the text around its
    // matches (longLines.ts), not as rg's bare placeholder.
    args.push('--max-columns', String(LONG_LINE_BYTES))

    // Only apply multiline flags when explicitly requested — or when the
    // pattern spells a newline, which ripgrep otherwise rejects outright: two
    // searches refused in the 2026-11-04..09 census (2b5c3f37). `-U` alone
    // lets `\n` match; `.` keeps stopping at the end of a line.
    if (multiline) {
      args.push('-U', '--multiline-dotall')
    } else if (UNESCAPED_NEWLINE_RE.test(pattern)) {
      args.push('-U')
    }

    // Add optional flags
    // Smart-case unless the caller decided: a lowercase pattern matches any
    // case, a pattern carrying an uppercase letter stays sensitive. Plain
    // case-sensitive matching (ripgrep's own default) makes a search for
    // `zqprobe` miss `ZQPROBE`, which reads as "not there".
    if (case_insensitive === true) {
      args.push('-i')
    } else if (case_insensitive === false) {
      args.push('--case-sensitive')
    } else {
      args.push('--smart-case')
    }

    if (binary) {
      args.push('--text')
    }

    // Passed through unvalidated on purpose: ripgrep accepts every label in the
    // Encoding Standard and owns that list. A bad one comes back as a usage
    // error rather than as zero matches (see ripGrepWithStatus).
    if (encoding) {
      args.push('--encoding', encoding)
    }

    // Add output mode flags
    if (output_mode === 'files_with_matches') {
      args.push('-l')
    } else if (output_mode === 'files_without_match') {
      // Spelled long: ripgrep's `-L` is --follow, not grep's -L.
      args.push('--files-without-match')
    } else if (output_mode === 'count') {
      args.push('-c')
    }

    // Add line numbers if requested. 'symbols' mode always needs them — the
    // line number is what maps each match to its enclosing symbol.
    if (
      (show_line_numbers && output_mode === 'content') ||
      output_mode === 'symbols'
    ) {
      args.push('-n')
    }

    if (only_matching && output_mode === 'content') {
      args.push('-o')
    }

    // 'symbols' mode parses `path:line:text`, so the filename must always be
    // present. rg omits it when the search target is a single file — force it
    // with -H so single-file greps don't parse as `line:text` and drop matches.
    if (output_mode === 'symbols') {
      args.push('-H')
    }

    // Add context flags (-C/context takes precedence over context_before/context_after)
    if (output_mode === 'content') {
      if (context !== undefined) {
        args.push('-C', context.toString())
      } else if (context_c !== undefined) {
        args.push('-C', context_c.toString())
      } else {
        if (context_before !== undefined) {
          args.push('-B', context_before.toString())
        }
        if (context_after !== undefined) {
          args.push('-A', context_after.toString())
        }
      }
    }

    // If pattern starts with dash, use -e flag to specify it as a pattern
    // This prevents ripgrep from interpreting it as a command-line option
    if (pattern.startsWith('-')) {
      args.push('-e', pattern)
    } else {
      args.push(pattern)
    }

    // Add type filter if specified
    if (type) {
      args.push('--type', type)
    }

    // ripgrep anchors a `/`-anchored glob at the directory it RUNS in, and the
    // deny patterns below are normalized to the session cwd. That is not
    // process.cwd(): a Bash `cd` only moves the cwd state, and a worktree
    // sub-agent runs under a cwd override. Left to process.cwd(), a Read deny
    // rule stopped hiding files from Grep in exactly those sessions. A session
    // cwd that no longer exists falls back to process.cwd(), since ripgrep
    // cannot start in it.
    const sessionCwd = getCwd()
    const rgCwd = getFsImplementation().existsSync(sessionCwd) ? sessionCwd : undefined

    if (glob) {
      // A glob with a `/` is also read from the search path, not only from
      // where ripgrep runs (globAnchor.ts). ripgrep applies no glob to a file
      // named on its command line, so a file path needs no special case.
      const globs = new Set<string>()
      for (const pattern of splitGlobInput(glob)) {
        for (const root of searchRoots) {
          for (const g of globsForSearchPath(pattern, root, rgCwd ?? process.cwd())) globs.add(g)
        }
      }
      for (const g of globs) args.push('--glob', g)
    }

    // Anchored the same way as `glob`. Leaving files out cannot pick a .env,
    // so an exclude naming one asks nothing in checkPermissions.
    if (exclude?.length) {
      const excluded = new Set<string>()
      for (const pattern of exclude) {
        // An empty entry would be `--glob !`, which ripgrep reads as "skip every file".
        const body = pattern.trim().replace(LEADING_BANG_RE, '')
        if (!body) continue
        for (const root of searchRoots) {
          for (const g of globsForSearchPath(`!${body}`, root, rgCwd ?? process.cwd())) excluded.add(g)
        }
      }
      for (const g of excluded) args.push('--glob', g)
    }

    // A glob that names a .env was asked about in checkPermissions; every other
    // search leaves .env files out, the --no-ignore retry included.
    if (!globNamesEnvFile(glob)) {
      for (const g of ENV_FILE_EXCLUSION_GLOBS) args.push('--glob', g)
    }

    // Add ignore patterns
    const appState = getAppState()
    const ignorePatterns = normalizePatternsToPath(
      getFileReadIgnorePatterns(appState.toolPermissionContext),
      sessionCwd,
    )
    for (const ignorePattern of ignorePatterns) {
      // Note: ripgrep only applies gitignore patterns relative to the working directory
      // So for non-absolute paths, we need to prefix them with '**'
      // See: https://github.com/BurntSushi/ripgrep/discussions/2156#discussioncomment-2316335
      //
      // We also need to negate the pattern with `!` to exclude it
      const rgIgnorePattern = ignorePattern.startsWith('/')
        ? `!${ignorePattern}`
        : `!**/${ignorePattern}`
      args.push('--glob', rgIgnorePattern)
    }

    // Exclude orphaned plugin version directories
    const exclusions = new Set<string>()
    for (const root of searchRoots) {
      for (const exclusion of await getGlobExclusionsForPluginCache(root)) exclusions.add(exclusion)
    }
    for (const exclusion of exclusions) args.push('--glob', exclusion)

    // WSL has severe performance penalty for file reads (3-5x slower on WSL2)
    // The timeout is handled by ripgrep itself via execFile timeout option
    // We don't use AbortController for timeout to avoid interrupting the agent loop
    // If ripgrep times out, it throws RipgrepTimeoutError which propagates up
    // so Claude knows the search didn't complete (rather than thinking there were no matches)
    let search = await ripGrepWithStatus(
      args,
      target,
      abortController.signal,
      { cwd: rgCwd },
    )

    // A pattern the default engine refuses for look-around or a backreference
    // is searched once more with PCRE2, rather than sent back to be rewritten.
    // Only then: every other search keeps the default engine's dialect and
    // speed. The flag stays in `args`, so the --no-ignore retry below searches
    // the same way; a ripgrep built without PCRE2 says so in the error thrown.
    if (search.usageError && NEEDS_PCRE2_RE.test(search.usageError)) {
      args.push('--pcre2')
      search = await ripGrepWithStatus(
        args,
        target,
        abortController.signal,
        { cwd: rgCwd },
      )
    }

    // ripgrep refused the invocation — a bad regex, an unknown --encoding
    // label, an unrecognized flag. It searched nothing, so an empty result here
    // would read as "no matches" and send the caller looking in the wrong place.
    if (search.usageError) {
      throw new Error(
        `ripgrep rejected this search, so nothing was searched:\n${search.usageError}`,
      )
    }

    let results = search.lines
    let incomplete = search.incomplete

    // Nothing in the tracked files. Before reporting that, look in the files
    // .gitignore hides — build output, generated code, vendored trees — because
    // "no matches" and "I did not look there" are not the same answer.
    // Not for files_without_match: there an empty answer means every file
    // searched matched, and the ignored files are not what was asked about.
    let ignoredOnly = false
    if (
      results.length === 0 &&
      !no_ignore &&
      output_mode !== 'files_without_match' &&
      incomplete === null &&
      grepIgnoredFallbackEnabled()
    ) {
      const fallback = await ripGrepWithStatus(
        [...args, '--no-ignore'],
        target,
        abortController.signal,
        { cwd: rgCwd },
      )
      if (fallback.lines.length > 0) {
        results = fallback.lines
        incomplete = fallback.incomplete
        ignoredOnly = true
      }
    }

    // Both describe the search rather than the output mode, so every return
    // path below carries them. An aborted search is the caller's own doing and
    // its result is discarded, so it is not reported as incompleteness.
    const searchNotes = {
      ...(ignoredOnly && { ignoredOnly: true }),
      ...((incomplete === 'timeout' || incomplete === 'buffer') && {
        incomplete,
      }),
    }

    if (output_mode === 'content') {
      // For content mode, results are the actual content lines
      // Convert absolute paths to relative paths to save tokens

      // Apply head_limit first — relativize is per-line work, so
      // avoid processing lines that will be discarded (broad patterns can
      // return 10k+ lines with head_limit keeping only ~30-100).
      const { items: limitedResults, appliedLimit } = applyHeadLimit(
        results,
        head_limit,
        offset,
      )

      const shownLines = limitedResults.some(line => line.endsWith(OMITTED_LONG_MATCH))
        ? await expandOmittedLongMatches(results, {
            shown: [offset, offset + limitedResults.length],
            onlyMatching: only_matching,
            lineNumbers: show_line_numbers,
            args,
            pattern,
            target,
            signal: abortController.signal,
            cwd: rgCwd,
          })
        : limitedResults
      const finalLines = shownLines.map(line => relativizeAcross(line, searchRoots))
      const contentText = finalLines.join('\n')

      // A search wide enough that its first N lines are an arbitrary slice
      // answers better as a symbol map. Measured on the raw rg lines (so the
      // file count is the map's file count) but sized on the relativized text
      // that would actually be sent. See autoPivot.ts for the thresholds.
      if (grepAutoPivotEnabled()) {
        const shape = measureGrepShape(limitedResults, contentText.length)
        if (
          shouldAutoPivot({
            shape,
            headLimitGiven: head_limit !== undefined,
            offset,
            lineNumbers: show_line_numbers,
          })
        ) {
          const symbols = await buildSymbolsOutput(limitedResults, encoding)
          if (pivotWins(symbols.content.length, contentText.length)) {
            const total = measureGrepShape(results, 0)
            return {
              data: {
                mode: 'symbols' as const,
                autoPivot: true,
                numFiles: symbols.numFiles,
                filenames: symbols.filenames,
                content: symbols.content,
                numMatches: symbols.numMatches,
                totalMatchLines: total.matchLines,
                totalMatchFiles: total.files,
                ...(appliedLimit !== undefined && { appliedLimit }),
                ...searchNotes,
              },
            }
          }
        }
      }

      const output = {
        mode: 'content' as const,
        numFiles: 0, // Not applicable for content mode
        filenames: [],
        content: contentText,
        numLines: finalLines.length,
        ...(appliedLimit !== undefined && { appliedLimit }),
        ...(offset > 0 && { appliedOffset: offset }),
        ...searchNotes,
      }
      return { data: output }
    }

    if (output_mode === 'symbols') {
      // rg ran in content mode with -n (abs:line:text). Map each match to
      // its enclosing function/class; head_limit bounds the rg lines fed in.
      const { items: limitedResults, appliedLimit } = applyHeadLimit(
        results,
        head_limit,
        offset,
      )
      const withBodies = bodies && isGrepBodiesEnabled()
      const symbols = await buildSymbolsOutput(
        limitedResults,
        encoding,
        withBodies ? { readFileState } : undefined,
      )
      const output = {
        mode: 'symbols' as const,
        numFiles: symbols.numFiles,
        filenames: symbols.filenames,
        content: symbols.content,
        numMatches: symbols.numMatches,
        ...(appliedLimit !== undefined && { appliedLimit }),
        ...(offset > 0 && { appliedOffset: offset }),
        ...(withBodies && { bodies: true }),
        ...searchNotes,
      }
      return { data: output }
    }

    if (output_mode === 'count') {
      // rg -c emits `path:count` lines in walk order. Sort by count desc (path
      // asc tiebreak) so the biggest matches lead and pagination pages the
      // sorted list — the same ranking idiom files_with_matches uses below.
      const parsed = results.map(line => {
        const colonIndex = line.lastIndexOf(':')
        const count =
          colonIndex > 0
            ? parseInt(line.substring(colonIndex + 1), 10)
            : NaN
        return { line, count }
      })
      parsed.sort((a, b) => {
        const ca = Number.isNaN(a.count) ? 0 : a.count
        const cb = Number.isNaN(b.count) ? 0 : b.count
        if (cb !== ca) return cb - ca
        return a.line.localeCompare(b.line)
      })

      // Totals describe the WHOLE search, not the page shown: summing the
      // post-head_limit slice made a census over a wide tree report "Found N
      // occurrences across M files" counting only the first page (silently
      // undercounted past the 250-line default).
      let totalMatches = 0
      let fileCount = 0
      for (const { count } of parsed) {
        if (!Number.isNaN(count)) {
          totalMatches += count
          fileCount += 1
        }
      }

      // Apply head_limit after sorting to avoid relativizing entries that will
      // be discarded.
      const { items: limitedResults, appliedLimit } = applyHeadLimit(
        parsed.map(p => p.line),
        head_limit,
        offset,
      )

      // Convert absolute paths to relative paths to save tokens
      const finalCountLines = limitedResults.map(line => {
        // Lines have format: /absolute/path:count
        const colonIndex = line.lastIndexOf(':')
        if (colonIndex > 0) {
          const filePath = line.substring(0, colonIndex)
          const count = line.substring(colonIndex)
          return toRelativePath(filePath) + count
        }
        return line
      })

      const output = {
        mode: 'count' as const,
        numFiles: fileCount,
        filenames: [],
        content: finalCountLines.join('\n'),
        numMatches: totalMatches,
        ...(appliedLimit !== undefined && { appliedLimit }),
        ...(offset > 0 && { appliedOffset: offset }),
        ...searchNotes,
      }
      return { data: output }
    }

    // For files_with_matches mode (default) and files_without_match: both are a list of paths
    // Use allSettled so a single ENOENT (file deleted between ripgrep's scan
    // and this stat) does not reject the whole batch. Failed stats sort as mtime 0.
    const stats = await Promise.allSettled(
      results.map(_ => getFsImplementation().stat(_)),
    )
    const sortedMatches = results
      // Sort by modification time
      .map((_, i) => {
        const r = stats[i]!
        return [
          _,
          r.status === 'fulfilled' ? (r.value.mtimeMs ?? 0) : 0,
        ] as const
      })
      .sort((a, b) => {
        const timeComparison = b[1] - a[1]
        if (timeComparison === 0) {
          // Filename tiebreaker — this is what keeps the order deterministic
          // for files written in the same millisecond (tests included).
          return a[0].localeCompare(b[0])
        }
        return timeComparison
      })
      .map(_ => _[0])

    // Apply head_limit to sorted file list (like "| head -N")
    const { items: finalMatches, appliedLimit } = applyHeadLimit(
      sortedMatches,
      head_limit,
      offset,
    )

    // Convert absolute paths to relative paths to save tokens
    const relativeMatches = finalMatches.map(toRelativePath)

    const output = {
      mode: output_mode,
      filenames: relativeMatches,
      numFiles: relativeMatches.length,
      ...(appliedLimit !== undefined && { appliedLimit }),
      ...(offset > 0 && { appliedOffset: offset }),
      ...searchNotes,
    }

    return {
      data: output,
    }
  },
} satisfies ToolDef<InputSchema, Output>)
