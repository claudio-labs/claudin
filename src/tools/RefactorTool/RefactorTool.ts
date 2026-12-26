import { z } from 'zod/v4'

import { buildTool, type ToolDef } from 'src/tools/Tool.js'
import type { ToolPermissionContext } from 'src/tools/Tool.js'
import { lazySchema } from 'src/shared/data/lazySchema.js'
import { logForDebugging } from 'src/shared/debug.js'
import { AbortError, errorMessage, isAbortError } from 'src/shared/errors.js'
import { expandPath } from 'src/shared/fs/path.js'
import { getFsImplementation } from 'src/shared/fs/fsOperations.js'
import type { PermissionDecision } from 'src/permissions/PermissionResult.js'
import type { PermissionBehavior } from 'src/permissions/PermissionRule.js'
import { permissionRuleValueToString } from 'src/permissions/permissionRuleParser.js'
import {
  getRuleByContentsForToolName,
  permissionRuleSourceDisplayString,
} from 'src/permissions/permissions/ruleLookup.js'
import {
  foldThenPermission,
  formatThen,
  resolveThen,
  runThen,
  takeThenSkipNote,
  thenClassifierInput,
} from 'src/tools/shared/editThen/editThen.js'
import { type ThenRun, thenCommands, thenLabel, thenSchemaFields } from 'src/tools/shared/editThen/editThenShape.js'
import { DESCRIPTION, LEGACY_RENAME_TOOL_NAME, REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import { type RefactorOutput, renderToolResultMessage } from 'src/tools/RefactorTool/UI.js'
import {
  classifyRefactorInput,
  type RefactorInput,
  type RefactorRequest,
} from 'src/tools/RefactorTool/input.js'
import {
  checkRenamePermissions,
  runRename,
  summarizeRename,
  validateRenameInput,
} from 'src/tools/RefactorTool/rename/rename.js'
import { pathBase, refactorRoot, resolveMoves } from 'src/tools/RefactorTool/move/files.js'
import { checkMoveFilesPermissions, runMoveFiles } from 'src/tools/RefactorTool/move/moveFiles.js'
import { checkMoveDeclarationsPermissions, runMoveDeclarations } from 'src/tools/RefactorTool/move/moveDeclarations.js'
import { DECLARATION_ADAPTERS } from 'src/tools/RefactorTool/declarations/registry.js'
import { DEFAULT_RESOLVERS } from 'src/tools/RefactorTool/references/registry.js'

const inputSchema = lazySchema(() =>
  z.strictObject({
    operation: z
      .enum(['rename', 'move'])
      .describe(
        'rename: an identifier, everywhere it is used. move: a file or directory (from → to), or declarations (symbol, from → to).',
      ),
    symbol: z
      .string()
      .optional()
      .describe(
        'rename: the identifier. move: the top-level declarations to move (functions, classes, types), comma-separated; leave it out to move a file.',
      ),
    from: z
      .string()
      .optional()
      .describe('move: the file or directory to move, or the file that declares `symbol` (with `moves`: the source of entries that name none).'),
    to: z
      .string()
      .optional()
      .describe('rename: the new identifier. move: where it goes — a path, or a directory ending in "/". Each entry of `moves`/`renames` carries its own.'),
    moves: z
      .array(
        z.strictObject({
          from: z.string().optional(),
          symbol: z.string().optional(),
          to: z.string(),
        }),
      )
      .optional()
      .describe(
        'move: several moves in one atomic call, each with a single move\'s fields — {"from", "to"} for files and directories, {"symbol", "from", "to"} for declarations (a split: one source, several destinations).',
      ),
    renames: z
      .array(z.strictObject({ symbol: z.string(), to: z.string() }))
      .optional()
      .describe('rename: several identifiers in one atomic call, each {"symbol", "to"}.'),
    reexport: z
      .boolean()
      .optional()
      .describe(
        'move: keep the old path working, so its importers need no change — with `symbol`, the old file re-exports what left (a barrel split); for a file, a stub (or a Rust `pub use`) stays at its old path.',
      ),
    scope: z
      .string()
      .optional()
      .describe('ripgrep glob(s) limiting where references are searched, e.g. "src/**/*.ts". Defaults to the whole project.'),
    mode: z
      .enum(['apply', 'preview'])
      .optional()
      .describe('apply (default) writes everything in one atomic batch; preview writes nothing and lists each site with an id.'),
    exclude: z
      .array(z.string())
      .optional()
      .describe('Site ids from a preview to leave untouched, e.g. ["s03"].'),
    sitesToken: z
      .string()
      .optional()
      .describe('The token from the preview those ids came from. Required with `exclude`.'),
    // CLAUDIN_EDIT_THEN (editThenShape.ts): absent with the flag off.
    ...thenSchemaFields(),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

type RefactorToolOutput = RefactorOutput & { then?: ThenRun[]; thenNote?: string }

function pathExists(path: string): boolean {
  return getFsImplementation().existsSync(expandPath(path, pathBase(path)))
}

function requestOf(input: RefactorInput): RefactorRequest {
  const request = classifyRefactorInput(input, pathExists)
  // validateInput refused this input already; reaching here means it did not run.
  if ('error' in request) throw new Error(request.error)
  return request
}

/** `replacement`: the old Rename's word for `to`, in transcripts written before 2026-12-12. */
function legacyTo(input: object): string | undefined {
  const replacement = (input as { replacement?: unknown }).replacement
  return typeof replacement === 'string' ? replacement : undefined
}

function summarize(output: RefactorToolOutput): string {
  switch (output.type) {
    case 'preview':
    case 'apply':
      return summarizeRename(output)
    case 'movePreview':
    case 'move':
    case 'declarationsPreview':
    case 'declarations':
      return output.text
  }
}

/**
 * A rule for one operation, `Refactor(rename)` or `Refactor(move)`, over the
 * engine's decision: a deny or an ask rule wins, and an allow rule answers the
 * prompt the engine would raise, as a rule for the whole tool does. An allow
 * rule written for the old Rename reads as `Refactor(rename)`
 * (permissionRuleValueForBehavior).
 */
function withOperationRules(
  operation: string,
  decision: PermissionDecision,
  permissionContext: ToolPermissionContext,
): PermissionDecision {
  const ruleFor = (behavior: PermissionBehavior) =>
    getRuleByContentsForToolName(permissionContext, REFACTOR_TOOL_NAME, behavior).get(operation)
  const deny = ruleFor('deny')
  if (deny) {
    return {
      behavior: 'deny',
      message: `Permission to use ${REFACTOR_TOOL_NAME} to ${operation} has been denied.`,
      decisionReason: { type: 'rule', rule: deny },
    }
  }
  if (decision.behavior === 'deny') return decision
  const ask = ruleFor('ask')
  if (ask) {
    return {
      behavior: 'ask',
      message: `Permission rule '${permissionRuleValueToString(ask.ruleValue)}' from ${permissionRuleSourceDisplayString(ask.source)} requires approval for this ${REFACTOR_TOOL_NAME} call`,
      decisionReason: { type: 'rule', rule: ask },
    }
  }
  const allow = ruleFor('allow')
  return allow && decision.behavior === 'ask' ? { behavior: 'allow', decisionReason: { type: 'rule', rule: allow } } : decision
}

export const RefactorTool = buildTool({
  name: REFACTOR_TOOL_NAME,
  aliases: [LEGACY_RENAME_TOOL_NAME],
  searchHint: 'refactor move rename file directory symbol function class imports references codemod',
  maxResultSizeChars: 60_000,
  // Rare: under 0.2% of calls move or rename across files (census
  // 2026-12-12), so its schema is cheaper behind a ToolSearch than in every
  // request. The call forms below let a model call it without that load.
  shouldDefer: true,
  callForm: [
    // "file or directory": fine-comb round 4 moved 80 migration files one call
    // each, where one directory move (into its own subdirectory) does it.
    `${REFACTOR_TOOL_NAME}({"operation": "move", "from": "<file, directory or glob>", "to": "<path>"})`,
    // Batches: a model told to use Refactor sent the #216 split as eight calls
    // in a row and the #425 reorganisation as five rounds of moves (cross-CLI
    // A/B, 2026-12-13); each form below is a list, and a list of one is a
    // single call. `reexport` is in the files form only, where a
    // reorganisation asks to keep old paths working.
    `${REFACTOR_TOOL_NAME}({"operation": "move", "moves": [{"from": "<path>", "to": "<path>"}, {"from": "<path>", "to": "<path>"}], "reexport": <true to keep the old paths importable>})`,
    // A split into barrel + siblings never reached Refactor on Sonnet 5.5
    // (fine-comb round 1): the forms above say nothing of declarations.
    // `reexport` is in it because a call made from the form never sees the
    // description: 6 of 6 fixture splits (cross-CLI A/B, 2026-12-13) left it
    // out, rewrote the importer the prompt said to keep, then put it back by hand.
    // The single form stays beside the batch one: with the batch form alone a
    // split into one new file, unasked, reached Refactor in 1 of 3 sessions,
    // against 6 of 6 with this one (batch round, 2026-12-13).
    `${REFACTOR_TOOL_NAME}({"operation": "move", "symbol": "<names, comma-separated>", "from": "<file>", "to": "<file>", "reexport": <true to keep the old file exporting them>})`,
    `${REFACTOR_TOOL_NAME}({"operation": "move", "from": "<file>", "moves": [{"symbol": "<names, comma-separated>", "to": "<file>"}, {"symbol": "<names>", "to": "<file>"}], "reexport": <true to keep the old file exporting them>})`,
    `${REFACTOR_TOOL_NAME}({"operation": "rename", "renames": [{"symbol": "<name>", "to": "<new name>"}]})`,
  ],
  async description() {
    return 'Move files, directories or declarations, or rename an identifier, rewriting every import and reference in one atomic call.'
  },
  getActivityDescription(input) {
    return input?.operation ? `Refactoring ${describeRefactor(input)}` : 'Refactoring'
  },
  async prompt() {
    return DESCRIPTION
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  isEnabled: () => true,
  isReadOnly: () => false,
  isConcurrencySafe: () => false,
  toAutoClassifierInput(input) {
    // Every path and name of a batch: the classifier judges the whole call. A
    // call with no operation is the old Rename's, from a resumed transcript.
    const base =
      input.operation !== 'move'
        ? (input.renames ?? [{ symbol: input.symbol ?? '?', to: input.to ?? legacyTo(input) ?? '?' }])
            .map(pair => `${pair.symbol} -> ${pair.to}`)
            .join('; ')
        : (input.moves ?? [input])
            .map(entry => `move ${entry.symbol ? `${entry.symbol} from ` : ''}${entry.from ?? input.from ?? '?'} -> ${entry.to ?? '?'}`)
            .join('; ')
    return thenClassifierInput(base, thenCommands(input.then))
  },
  async resolveInput(input, context) {
    return { ok: true, input: await resolveThen(input, context, REFACTOR_TOOL_NAME) }
  },
  async validateInput(input) {
    const request = classifyRefactorInput(input, pathExists)
    if ('error' in request) return { result: false, message: request.error, errorCode: 1 }
    switch (request.kind) {
      case 'rename':
        return validateRenameInput(request.rename)
      case 'moveFiles': {
        const moves = 'moves' in request ? request.moves : [{ from: request.from, to: request.to }]
        const resolved = resolveMoves(moves, refactorRoot())
        return 'error' in resolved ? { result: false, message: resolved.error, errorCode: 1 } : { result: true }
      }
      case 'moveDeclarations': {
        // A batch's sources exist before it runs; one an earlier entry creates is not a source.
        const entries = 'entries' in request ? request.entries : [request]
        const missing = entries.find(entry => entry.from !== undefined && !pathExists(entry.from))
        return missing === undefined
          ? { result: true }
          : { result: false, message: `${REFACTOR_TOOL_NAME}: ${missing.from} does not exist.`, errorCode: 1 }
      }
    }
  },
  async checkPermissions(input, context) {
    const request = requestOf(input)
    let decision: PermissionDecision
    try {
      if (request.kind === 'rename') {
        decision = await checkRenamePermissions(request.rename, context)
      } else if (request.kind === 'moveFiles') {
        decision = await checkMoveFilesPermissions(
          { ...request, ...pickOptions(input) },
          context,
          DEFAULT_RESOLVERS,
        )
      } else {
        decision = await checkMoveDeclarationsPermissions(
          { ...request, ...pickOptions(input) },
          context,
          DECLARATION_ADAPTERS,
        )
      }
    } catch (e) {
      // An interrupt is no decision: the harness rethrows an AbortError and stops.
      if (isAbortError(e) || context.abortController.signal.aborted) throw e instanceof AbortError ? e : new AbortError()
      // A refusal only the plan can see (a default export, a member, a cap):
      // thrown from here, the harness read it as passthrough and asked the
      // user for a call that then failed. call() plans first and throws the
      // same refusal, and with no approved set on record it writes nothing.
      logForDebugging(`${REFACTOR_TOOL_NAME}: no plan for the permission check, so call() refuses it: ${errorMessage(e)}`)
      decision = { behavior: 'allow' }
    }
    decision = withOperationRules(input.operation, decision, context.getAppState().toolPermissionContext)
    // Each engine's verdict carries ITS input (the rename's, or none); the
    // harness applies `updatedInput` verbatim, so the tool's own goes back.
    const echoed: PermissionDecision = decision.behavior === 'allow' ? { ...decision, updatedInput: input } : decision
    return foldThenPermission(input, thenCommands(input.then), echoed, context)
  },
  async call(input, context, _canUseTool, parentMessage) {
    const request = requestOf(input)
    const { output, newMessages } =
      request.kind === 'rename'
        ? await runRename(request.rename, context, parentMessage.uuid)
        : request.kind === 'moveFiles'
          ? await runMoveFiles({ ...request, ...pickOptions(input) }, context, parentMessage.uuid, DEFAULT_RESOLVERS)
          : await runMoveDeclarations({ ...request, ...pickOptions(input) }, context, parentMessage.uuid, DECLARATION_ADAPTERS)
    const applied = output.type === 'apply' || output.type === 'move' || output.type === 'declarations'
    const commands = applied ? thenCommands(input.then) : []
    const chained = commands.length > 0 ? await runThen(commands, context) : undefined
    const thenNote = takeThenSkipNote(context)
    const data: RefactorToolOutput = { ...output, ...(chained && { then: chained.runs }), ...(thenNote && { thenNote }) }
    const messages = [...newMessages, ...(chained?.messages ?? [])]
    return {
      data,
      ...(messages.length > 0 && { newMessages: messages }),
    }
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: summarize(output) + formatThen(output.then, output.thenNote),
    }
  },
  renderToolUseMessage: describeRefactor,
  renderToolResultMessage,
} satisfies ToolDef<InputSchema, RefactorToolOutput>)

/** `a.ts → b.ts`, `oldName → newName (+2 more)`: the call on one line. */
function describeRefactor(input: Partial<RefactorInput>): string {
  const mode = input.mode === 'preview' ? ' (preview)' : ''
  const then = thenLabel(input.then)
  const more = (n: number): string => (n > 1 ? ` (+${n - 1} more)` : '')
  if (input.operation === 'move') {
    if (input.moves?.length) {
      const first = input.moves[0]
      const what = first?.symbol ? `${first.symbol}: ` : ''
      return `${what}${first?.from ?? input.from ?? '?'} → ${first?.to ?? '?'}${more(input.moves.length)}${mode}${then}`
    }
    const what = input.symbol ? `${input.symbol}: ` : ''
    return `${what}${input.from ?? '?'} → ${input.to ?? '?'}${mode}${then}`
  }
  const scope = input.scope ? ` in ${input.scope}` : ''
  if (input.renames?.length) {
    const first = input.renames[0]
    return `${first?.symbol ?? '?'} → ${first?.to ?? '?'}${more(input.renames.length)}${scope}${mode}${then}`
  }
  return `${input.symbol ?? '?'} → ${input.to ?? legacyTo(input) ?? '?'}${scope}${mode}${then}`
}

function pickOptions(input: RefactorInput): {
  scope?: string
  mode?: 'apply' | 'preview'
  exclude?: string[]
  sitesToken?: string
} {
  return {
    ...(input.scope !== undefined && { scope: input.scope }),
    ...(input.mode !== undefined && { mode: input.mode }),
    ...(input.exclude !== undefined && { exclude: input.exclude }),
    ...(input.sitesToken !== undefined && { sitesToken: input.sitesToken }),
  }
}
