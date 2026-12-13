// Refactor's `rename`: input validation, permission resolution (over the file
// set discovery resolves) and the plan of edits, which plan.ts stages and
// commits like every other operation. Free of any `ink`/UI import so it stays
// unit-testable under `bun test`; the thin Tool definition lives in
// RefactorTool.ts.

import type { UUID } from 'crypto'
import { createHash } from 'crypto'

import type { StructuredPatchHunk } from 'diff'

import type { ToolUseContext, ValidationResult } from 'src/tools/Tool.js'
import { refactorRoot } from 'src/tools/RefactorTool/move/files.js'
import { checkBatchWritePermission } from 'src/permissions/filePermissions.js'
import type { PermissionDecision } from 'src/permissions/PermissionResult.js'
import {
  BATCH_CONFIRM_THRESHOLD,
  type DiagnosticAttachment,
} from 'src/tools/shared/stagedWrite/stagedWrite.js'
import {
  type FindSitesResult,
  findSites,
  isValidIdentifier,
  MAX_FILES,
  MAX_SITES,
  type RenameSite,
} from 'src/tools/RefactorTool/rename/findSites.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import { renderPreview } from 'src/tools/RefactorTool/rename/renderPreview.js'
import {
  approvalKey as planApprovalKey,
  commitStaged,
  type PlannedFile,
  recordApproval,
  recordedEncoding,
  stagePlan,
  unapprovedFiles,
} from 'src/tools/RefactorTool/plan.js'

export type RenamePair = { symbol: string; replacement: string }

export type RenameInput = {
  symbol: string
  replacement: string
  /**
   * Every pair of a batch (`renames`), renamed in one write; `symbol` and
   * `replacement` are its first. Absent for a single rename.
   */
  pairs?: RenamePair[]
  scope?: string
  mode?: 'apply' | 'preview'
  exclude?: string[]
  sitesToken?: string
}

/** A single rename is a batch of one. */
function pairsOf(input: RenameInput): RenamePair[] {
  return input.pairs ?? [{ symbol: input.symbol, replacement: input.replacement }]
}

export type RenameFileResult = {
  relPath: string
  sites: number
  absPath: string
  /**
   * The same hunks the Edit tool renders, so a rename shows the changed lines
   * instead of only a count. Carried on the output object, which is UI-only —
   * what the model receives is `summarizeRename`, so this costs no tokens.
   */
  structuredPatch: StructuredPatchHunk[]
  additions: number
  deletions: number
}

export type RenameOutput =
  | {
      type: 'preview'
      text: string
      siteCount: number
      fileCount: number
    }
  | {
      type: 'apply'
      symbol: string
      replacement: string
      /** Every pair, when the call renamed several. */
      pairs?: RenamePair[]
      files: RenameFileResult[]
      siteCount: number
      excluded: number
      skippedMasked: number
      /**
       * Files renamed without a string/comment mask — an unsupported language,
       * or one too large to analyze. Every occurrence in them was rewritten,
       * including the ones in strings and comments, so the apply summary has
       * to say so: unlike a preview, there is no `~` column to notice.
       */
      unparsedFiles: string[]
      /** Candidates ripgrep matched that could not be read. */
      unreadable: string[]
      /** Candidates that are not UTF-8 and were not Read with `encoding`: skipped. */
      nonUtf8: string[]
    }

/** The approval record (plan.ts) a rename's permission pass and call share. */
function approvalKey(input: RenameInput, cwd: string): string {
  return planApprovalKey(['rename', ...pairsOf(input).flatMap(pair => [pair.symbol, pair.replacement]), input.scope ?? ''], cwd)
}

function fail(message: string, errorCode = 1): ValidationResult {
  return { result: false, message, errorCode }
}

export function validateRenameInput(input: RenameInput): ValidationResult {
  const pairs = pairsOf(input)
  for (const pair of pairs) {
    if (!isValidIdentifier(pair.symbol)) {
      return fail(
        `${REFACTOR_TOOL_NAME}: "${pair.symbol}" is not an identifier. This tool renames a single whole-word identifier — use Grep + Patch for anything pattern-shaped.`,
      )
    }
    if (!isValidIdentifier(pair.replacement)) {
      return fail(
        `${REFACTOR_TOOL_NAME}: "${pair.replacement}" is not a valid identifier.`,
      )
    }
    if (pair.symbol === pair.replacement) {
      return fail(`${REFACTOR_TOOL_NAME}: symbol and replacement are identical.`)
    }
  }
  // The pairs of a batch are renamed at once, so none may lead into another.
  const symbols = new Set<string>()
  const targets = new Map<string, string>()
  for (const pair of pairs) {
    if (symbols.has(pair.symbol)) return fail(`${REFACTOR_TOOL_NAME}: "${pair.symbol}" is named twice in \`renames\`.`)
    symbols.add(pair.symbol)
    const other = targets.get(pair.replacement)
    if (other !== undefined) {
      return fail(`${REFACTOR_TOOL_NAME}: "${other}" and "${pair.symbol}" both become "${pair.replacement}" (the same name).`)
    }
    targets.set(pair.replacement, pair.symbol)
  }
  const chained = pairs.find(pair => symbols.has(pair.replacement))
  if (chained) {
    return fail(
      `${REFACTOR_TOOL_NAME}: "${chained.symbol}" becomes "${chained.replacement}", which another entry renames — a chain or a swap. Rename them in two calls.`,
    )
  }
  if (input.exclude?.length && !input.sitesToken) {
    return fail(
      `${REFACTOR_TOOL_NAME}: \`exclude\` needs the \`sitesToken\` from the preview that produced those ids — site ids are only stable within one preview.`,
      2,
    )
  }
  return { result: true }
}

/** Each pair's sites, in one list numbered across the batch, and the pair each site renames. */
type Discovery = { found: FindSitesResult; pairOf: Map<RenameSite, RenamePair> }

async function discover(input: RenameInput, context: ToolUseContext, cwd: string): Promise<Discovery> {
  const pairs = pairsOf(input)
  const founds: FindSitesResult[] = []
  for (const pair of pairs) {
    founds.push(
      await findSites({
        symbol: pair.symbol,
        scope: input.scope,
        cwd,
        abortSignal: context.abortController.signal,
        encodingOf: recordedEncoding(context),
      }),
    )
  }
  if (founds.length === 1) return { found: founds[0]!, pairOf: new Map(founds[0]!.sites.map(site => [site, pairs[0]!])) }

  const pairOf = new Map<RenameSite, RenamePair>()
  const sites: RenameSite[] = []
  founds.forEach((found, i) => {
    for (const site of found.sites) {
      const numbered = { ...site, id: '' }
      sites.push(numbered)
      pairOf.set(numbered, pairs[i]!)
    }
  })
  const files = [...new Set(founds.flatMap(found => found.files))].sort()
  if (files.length > MAX_FILES || sites.length > MAX_SITES) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: these renames touch ${sites.length} sites in ${files.length} files, over the limit of ${MAX_SITES} in ${MAX_FILES}. Split them into smaller calls, or narrow them with \`scope\`.`,
    )
  }
  const width = Math.max(2, String(sites.length).length)
  sites.forEach((site, i) => {
    site.id = `s${String(i + 1).padStart(width, '0')}`
  })
  const token = createHash('sha256')
  for (const found of founds) token.update(`${found.sitesToken}\u0000`)
  return {
    found: {
      sites,
      files,
      skippedMasked: founds.reduce((n, found) => n + found.skippedMasked, 0),
      unreadable: [...new Set(founds.flatMap(found => found.unreadable))],
      nonUtf8: [...new Set(founds.flatMap(found => found.nonUtf8))],
      sitesToken: token.digest('hex').slice(0, 12),
    },
    pairOf,
  }
}

/** A batch's preview: one section per pair, the ids and token the whole batch's. */
function renderBatchPreview(discovery: Discovery, pairs: readonly RenamePair[]): string {
  const { found, pairOf } = discovery
  if (pairs.length === 1) return renderPreview(found, pairs[0]!)
  const sections = pairs.map(pair =>
    renderPreview({ ...found, sites: found.sites.filter(site => pairOf.get(site) === pair) }, pair, { sitesTokenLine: false }),
  )
  return [
    `Rename preview — ${pairs.length} identifiers, ${found.sites.length} site(s) across ${found.files.length} file(s), renamed in one write.`,
    '',
    ...sections,
    `sitesToken: ${found.sitesToken} — pass it with \`exclude\` to drop specific sites; it is only valid while the tree is unchanged.`,
  ].join('\n')
}

/**
 * Resolves the write permission over the files discovery says will change.
 * Preview writes nothing, so it never prompts.
 */
export async function checkRenamePermissions(
  input: RenameInput,
  context: ToolUseContext,
): Promise<PermissionDecision> {
  if (input.mode === 'preview') {
    return { behavior: 'allow', updatedInput: input }
  }

  // The whole project, not the directory a Bash `cd` left the shell in.
  const cwd = refactorRoot()
  const { found } = await discover(input, context, cwd)
  const paths = filterExcluded(found.sites, input).map(s => s.absPath)
  const unique = [...new Set(paths)]

  const decision = checkBatchWritePermission(
    REFACTOR_TOOL_NAME,
    unique,
    context.getAppState().toolPermissionContext,
    { confirmThreshold: BATCH_CONFIRM_THRESHOLD },
  )

  // Recorded for an ask too: a yes at the prompt reaches call() with this very
  // set, and a no never does (the TTL reaps it).
  if (decision.behavior !== 'deny') recordApproval(approvalKey(input, cwd), unique)
  if (decision.behavior === 'allow') {
    // checkBatchWritePermission validates a synthetic per-path input, so its
    // `allow` carries `updatedInput: {}` — the harness applies that verbatim and
    // would wipe the real input before call(). Echo ours back.
    return { ...decision, updatedInput: input }
  }
  return decision
}

function filterExcluded(sites: RenameSite[], input: RenameInput): RenameSite[] {
  if (!input.exclude?.length) return sites
  const drop = new Set(input.exclude)
  return sites.filter(s => !drop.has(s.id))
}

export async function runRename(
  input: RenameInput,
  context: ToolUseContext,
  messageId: UUID,
): Promise<{ output: RenameOutput; newMessages: DiagnosticAttachment[] }> {
  const cwd = refactorRoot()
  const pairs = pairsOf(input)
  const discovery = await discover(input, context, cwd)
  const { found, pairOf } = discovery

  if (input.mode === 'preview') {
    return {
      output: {
        type: 'preview',
        text: renderBatchPreview(discovery, pairs),
        siteCount: found.sites.length,
        fileCount: found.files.length,
      },
      newMessages: [],
    }
  }

  if (input.exclude?.length) {
    if (input.sitesToken !== found.sitesToken) {
      throw new Error(
        `${REFACTOR_TOOL_NAME}: the tree changed since that preview (sitesToken ${input.sitesToken} is now ${found.sitesToken}), so those site ids no longer point at the same places. Re-run mode:"preview" and pick again.`,
      )
    }
    const known = new Set(found.sites.map(s => s.id))
    const unknown = input.exclude.filter(id => !known.has(id))
    if (unknown.length > 0) {
      throw new Error(
        `${REFACTOR_TOOL_NAME}: no such site id: ${unknown.join(', ')}.`,
      )
    }
  }

  const sites = filterExcluded(found.sites, input)
  const excluded = found.sites.length - sites.length

  if (sites.length === 0) {
    return {
      output: {
        type: 'apply',
        symbol: input.symbol,
        replacement: input.replacement,
        ...(input.pairs && { pairs: input.pairs }),
        files: [],
        siteCount: 0,
        excluded,
        skippedMasked: found.skippedMasked,
        unparsedFiles: [],
        unreadable: found.unreadable,
        nonUtf8: found.nonUtf8,
      },
      newMessages: [],
    }
  }

  const byFile = new Map<string, RenameSite[]>()
  for (const site of sites) {
    const list = byFile.get(site.absPath)
    if (list) list.push(site)
    else byFile.set(site.absPath, [site])
  }

  // Fail closed. A missing entry means the permission pass did not complete
  // normally — it threw (the harness catches and falls back to passthrough),
  // or the TTL lapsed while the prompt sat open — so there is no approved file
  // set to compare against and nothing here is safe to write.
  const unapproved = unapprovedFiles(approvalKey(input, cwd), byFile.keys())
  if (unapproved === null) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: the approved file set for this call is no longer on record, so the write cannot be checked against it. Nothing was written — run the tool again.`,
    )
  }
  if (unapproved.length > 0) {
    throw new Error(
      `${REFACTOR_TOOL_NAME}: ${unapproved.length} file(s) started matching ${pairs.map(pair => `"${pair.symbol}"`).join(', ')} after this call was approved (${unapproved.join(
        ', ',
      )}). Nothing was written — run the tool again.`,
    )
  }

  // Discovery and staging read through the same LF-normalizing reader, so the
  // offsets stay valid; plan.ts stages every file before writing any.
  const plan: PlannedFile[] = [...byFile].map(([absPath, fileSites]) => ({
    kind: 'update',
    absPath,
    edits: fileSites.map(site => {
      const pair = pairOf.get(site)!
      return { offset: site.offset, before: pair.symbol, after: pair.replacement }
    }),
  }))
  const staged = stagePlan(plan, recordedEncoding(context))
  const fileResults: RenameFileResult[] = staged.map((change, i) => {
    const fileSites = byFile.get(plan[i]!.absPath)!
    return {
      relPath: fileSites[0]!.relPath,
      sites: fileSites.length,
      absPath: change.absPath,
      structuredPatch: change.structuredPatch,
      additions: change.additions,
      deletions: change.deletions,
    }
  })
  const { newMessages } = await commitStaged(staged, context, messageId)

  return {
    output: {
      type: 'apply',
      symbol: input.symbol,
      replacement: input.replacement,
      ...(input.pairs && { pairs: input.pairs }),
      files: fileResults,
      siteCount: sites.length,
      excluded,
      skippedMasked: found.skippedMasked,
      unparsedFiles: [
        ...new Set(sites.filter(s => s.unparsed).map(s => s.relPath)),
      ],
      unreadable: found.unreadable,
      nonUtf8: found.nonUtf8,
    },
    newMessages,
  }
}

export function summarizeRename(output: RenameOutput): string {
  if (output.type === 'preview') return output.text

  if (output.siteCount === 0) {
    return `No site was renamed${output.excluded > 0 ? ` (${output.excluded} excluded)` : ''}.`
  }

  const lines = [
    output.pairs && output.pairs.length > 1
      ? `Renamed ${output.pairs.length} identifiers at ${output.siteCount} site(s) in ${output.files.length} file(s): ${output.pairs
          .map(pair => `${pair.symbol} → ${pair.replacement}`)
          .join(', ')}.`
      : `Renamed "${output.symbol}" → "${output.replacement}" at ${output.siteCount} site(s) in ${output.files.length} file(s):`,
  ]
  for (const file of output.files) {
    lines.push(`  ${file.relPath}  ${file.sites} site(s)`)
  }
  if (output.excluded > 0) lines.push(`Excluded ${output.excluded} site(s).`)
  if (output.skippedMasked > 0) {
    lines.push(
      `Left ${output.skippedMasked} occurrence(s) inside strings/comments untouched.`,
    )
  }
  if (output.unparsedFiles.length > 0) {
    lines.push(
      `No string/comment analysis for ${output.unparsedFiles.join(', ')} — occurrences in strings and comments there WERE renamed.`,
    )
  }
  if (output.unreadable.length > 0) {
    lines.push(
      `Could not read ${output.unreadable.length} matching file(s), left untouched: ${output.unreadable.join(', ')}.`,
    )
  }
  if (output.nonUtf8.length > 0) {
    lines.push(
      `Skipped ${output.nonUtf8.length} matching file(s) that are not UTF-8, left untouched: ${output.nonUtf8.join(', ')}. Read each with \`encoding\` (e.g. windows-1252, shift_jis) to include it in a rename.`,
    )
  }
  return lines.join('\n')
}
