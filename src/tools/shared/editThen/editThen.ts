/**
 * `then` on Patch, Edit, Refactor, Write and WaitFor, and Git's `checks` (on
 * unless `CLAUDIN_EDIT_THEN=0`): shell commands that run inside another tool's
 * call — the check after an edit, a read after a wait, the test before a
 * commit. The flag, the schema field and the result shape live in
 * `editThenShape.ts`. Everything here but resolveThen takes the command list
 * itself, so a tool whose commands ride another field uses the same runner.
 *
 * Every step runs where the tool's own step runs, so nothing new sits between
 * the model and the permission system:
 *
 * - `resolveThen` (the tool's resolveInput, with the session's real mode)
 *   drops `then` wherever running it would skip something the user relies on:
 *   an agent with no Bash tool, or a rule on Bash as a whole (a hook's `if`
 *   resolves Bash in the agent's tool list, and bashToolHasPermission reads
 *   content rules only); a permission rule that denies one; a command that
 *   would need a prompt; or a PostToolUse hook on the call's own tool, which
 *   runs after the call and so after the commands (a formatter, whose output
 *   a test or a commit would miss). The Patch and Edit dialogs show the edit,
 *   not the commands, so a prompt is only acceptable where none opens —
 *   bypass and auto. The edit still applies, and its result says why the
 *   commands did not run.
 * - `foldThenPermission` (checkPermissions) joins each command's Bash verdict
 *   to the edit's, the way GitTool does (`GitTool/permissions.ts`): deny wins,
 *   a command that asks makes the call ask, and the tool's OWN input is echoed
 *   on every decision, never Bash's `{ command }` (team memory
 *   `checkbatchwrite-updatedinput-clobbers-input`). In auto mode the ask
 *   reaches the classifier, which reads `thenClassifierInput`.
 * - `runThen` (call) runs them through BashTool's own call — output filter,
 *   sandbox, cwd and timeout as a Bash call would have them — in order, and
 *   stops at the first that fails. Where a hook would see a Bash call, each
 *   command meets it as that call (thenHooks.ts); `CLAUDIN_THEN_HOOKS=0` puts
 *   back the rule before 2026-12-20, when any PreToolUse or PostToolUse hook
 *   dropped `then`.
 * - Before each command runs, `unjudgedReason` checks that something judged
 *   it. The fold and the classifier judge the commands only when the call's
 *   own permission reaches them; a PreToolUse hook's allow, a tool-wide allow
 *   rule, a dialog that showed only the edit or a fork's own gate allow the
 *   call without them. A command its Bash rules do not allow is then judged
 *   as a Bash call of its own — in auto mode, by the classifier — and does not
 *   run unless that allows it.
 * - After a call that failed earlier in the same response, none runs: the
 *   response guard skips such a command sent as a Bash call of its own
 *   (responseChain.ts), and the call carrying it still runs.
 *
 * Only the first MAX_THEN_COMMANDS run, so only those are judged — by the
 * skip check, the permission fold and the classifier. Any past them are kept
 * in the input and come back in the result as not run.
 */
import type { ToolResultBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import type { ToolUseContext } from 'src/tools/Tool.js'
import type { Tool } from 'src/tools/Tool.js'
import type { HookEvent } from 'src/platform/entrypoints/agentSdkTypes.js'
import type { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import type { AssistantMessage, AttachmentMessage } from 'src/shared/types/message.js'
import type { PermissionDecision, PermissionDecisionReason, PermissionResult } from 'src/shared/types/permissions.js'
import { bashToolHasPermission } from 'src/tools/BashTool/bashPermissions.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { hasHookForEvent, hasHookMatchingTool } from 'src/platform/lifecycleHooks/matching.js'
import { getAskRuleForTool, getDenyRuleForTool } from 'src/permissions/permissions/ruleLookup.js'
import { getSessionId } from 'src/platform/bootstrap/state.js'
import { isEnvDefinedFalsy } from 'src/shared/envUtils.js'
import { errorMessage, ShellError } from 'src/shared/errors.js'
import { MAX_THEN_COMMANDS, thenCommands, type ThenRun } from 'src/tools/shared/editThen/editThenShape.js'
import type { CommandOutcome } from 'src/tools/shared/editThen/thenHooks.js'

type ThenInput = { then?: readonly string[] | null }

/** The commands that run, and so the only ones judged: the first MAX_THEN_COMMANDS. */
const commandsThatRun = (commands: readonly string[]): string[] => commands.slice(0, MAX_THEN_COMMANDS)

export const THEN_HOOKS_ENV = 'CLAUDIN_THEN_HOOKS'

/** On unless `=0`: each command meets the hooks a Bash call would (thenHooks.ts). */
export function isThenHooksEnabled(): boolean {
  return !isEnvDefinedFalsy(process.env[THEN_HOOKS_ENV])
}

type ToolHookEvent = Extract<HookEvent, 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure'>

export type EditThenDeps = {
  permissionFor(command: string, context: ToolUseContext): Promise<PermissionResult>
  /** Whether a `hookEvent` hook would see a call of `toolName` — of any tool, when it is undefined. */
  hookFor(hookEvent: ToolHookEvent, toolName: string | undefined, context: ToolUseContext): boolean
  runCommand(command: string, context: ToolUseContext): Promise<CommandOutcome>
  /** The verdict on `command`, a PreToolUse hook's rewrite of `original` — the engine's own, which never opens a dialog. */
  judgeRewrite(command: string, original: string, context: ToolUseContext): Promise<PermissionDecision>
  /** The engine's verdict on `command` as a Bash call of its own, which never opens a dialog. */
  judgeCommand(command: string, context: ToolUseContext): Promise<PermissionDecision>
}

/* eslint-disable @typescript-eslint/no-require-imports */
// Lazy, like tools.ts: BashTool's import chain reaches the tool registry,
// which imports the edit tools that import this module. The hook dispatch
// and the permission engine sit on the same chain, and load only when a hook
// would see a command.
const getBashTool = () =>
  (require('src/tools/BashTool/BashTool.js') as typeof import('src/tools/BashTool/BashTool.js'))
    .BashTool
const loadThenHooks = () =>
  require('src/tools/shared/editThen/thenHooks.js') as typeof import('src/tools/shared/editThen/thenHooks.js')
const loadPermissionEngine = () =>
  require('src/permissions/permissions.js') as typeof import('src/permissions/permissions.js')
/* eslint-enable @typescript-eslint/no-require-imports */

function blockText(block: ToolResultBlockParam): string {
  if (typeof block.content === 'string') return block.content
  return (block.content ?? []).map(part => (part.type === 'text' ? part.text : '')).join('\n')
}

async function runWithBash(
  command: string,
  context: ToolUseContext,
): Promise<CommandOutcome> {
  const bash = getBashTool()
  try {
    const { data } = await bash.call({ command } as Parameters<typeof bash.call>[0], context)
    const output = blockText(bash.mapToolResultToToolResultBlockParam(data, context.toolUseId ?? 'then'))
    if (data.interrupted || data.backgroundTaskId !== undefined) return { exitCode: null, output, data }
    // A check is judged by its exit code. The verdict can hide a non-zero one
    // — a stripped `| tail -N` reports 0, and `test -f x && echo ok` or a
    // `grep` with no match is an answer, not an error — so read the real one.
    return { exitCode: data.hiddenExit?.code ?? 0, output, data }
  } catch (e) {
    if (e instanceof ShellError) {
      const output = [e.stdout, e.stderr].filter(part => part.trim() !== '').join('\n')
      return { exitCode: e.interrupted ? null : e.code, output, error: e }
    }
    return { exitCode: null, output: errorMessage(e), error: e }
  }
}

export const DEFAULT_EDIT_THEN_DEPS: EditThenDeps = {
  permissionFor: (command, context) => bashToolHasPermission({ command }, context),
  hookFor(hookEvent, toolName, context) {
    const appState = context.getAppState()
    const sessionId = context.agentId ?? getSessionId()
    return toolName === undefined
      ? hasHookForEvent(hookEvent, appState, sessionId)
      : hasHookMatchingTool(hookEvent, toolName, appState, sessionId)
  },
  runCommand: runWithBash,
  judgeRewrite(command, original, context) {
    const bash = getBashTool()
    return loadPermissionEngine().hasPermissionsToUseTool(
      bash,
      { command },
      { ...context, hookInputRewrite: { originalInput: { command: original }, hookName: `PreToolUse:${bash.name}` } },
      // The engine reads no assistant message; only the REPL's dialog layer would.
      undefined as unknown as AssistantMessage,
      context.toolUseId ?? 'then',
    )
  },
  judgeCommand(command, context) {
    return loadPermissionEngine().hasPermissionsToUseTool(
      getBashTool(),
      { command },
      context,
      undefined as unknown as AssistantMessage,
      context.toolUseId ?? 'then',
    )
  },
}

/** An ask even bypass and auto mode turn into a prompt (permissions.ts, steps 1f and 1g). */
function promptsInAnyMode(decision: PermissionResult): boolean {
  const reason = decision.decisionReason
  if (reason?.type === 'safetyCheck') return true
  return reason?.type === 'rule' && reason.rule.ruleBehavior === 'ask'
}

const NO_BASH_TOOL = 'this agent has no Bash tool'
const BASH_DENIED = 'a permission rule denies Bash'
/** Skip reasons where running the commands as a Bash call of their own fails too. */
const BASH_OFF_LIMITS: ReadonlySet<string> = new Set([NO_BASH_TOOL, BASH_DENIED])

/**
 * Whether the call's own permission judged the commands it carries: the
 * auto-mode classifier read them (thenClassifierInput), or a mode allowed the
 * call as it would allow them as Bash calls — bypass, or auto mode's
 * acceptEdits fast path, which ran the fold under acceptEdits.
 */
function callJudgedItsCommands(reason: PermissionDecisionReason | undefined): boolean {
  return (reason?.type === 'classifier' && reason.classifier === 'auto-mode') || reason?.type === 'mode'
}

/** Why `command` may not run where the call's permission did not judge it, or null when it may. */
async function unjudgedReason(command: string, context: ToolUseContext, deps: EditThenDeps): Promise<string | null> {
  if (callJudgedItsCommands(context.permissionDecisionReason)) return null
  if ((await deps.permissionFor(command, context)).behavior === 'allow') return null
  const decision = await deps.judgeCommand(command, context)
  if (decision.behavior === 'allow') return null
  const verdict =
    decision.behavior === 'deny' ? `is denied${decision.message ? ` (${decision.message})` : ''}` : 'needs a permission prompt'
  return `what allowed this call did not judge it, and as a Bash call of its own it ${verdict}`
}

/**
 * Why `then` must not run in this context, or null when it may. `ownTool` is
 * the call the commands ride, when they run after its work: a PostToolUse
 * hook on it would run after them.
 */
export async function thenSkipReason(
  commands: readonly string[],
  context: ToolUseContext,
  deps: EditThenDeps = DEFAULT_EDIT_THEN_DEPS,
  ownTool?: string,
): Promise<string | null> {
  if (!isThenHooksEnabled()) {
    if (deps.hookFor('PreToolUse', undefined, context) || deps.hookFor('PostToolUse', undefined, context)) {
      return 'a PreToolUse or PostToolUse hook is configured, and it would not see them'
    }
  } else if (ownTool !== undefined && deps.hookFor('PostToolUse', ownTool, context)) {
    return `a PostToolUse hook runs after this ${ownTool} call, and the commands would run before it`
  }
  const permission = context.getAppState().toolPermissionContext
  const tools = context.options?.tools
  if (tools !== undefined && !tools.some(tool => tool.name === BASH_TOOL_NAME)) return NO_BASH_TOOL
  if (getDenyRuleForTool(permission, { name: BASH_TOOL_NAME })) return BASH_DENIED
  if (getAskRuleForTool(permission, { name: BASH_TOOL_NAME })) return 'a permission rule asks before every Bash call'
  const unattended =
    permission.mode === 'bypassPermissions' ||
    permission.mode === 'auto' ||
    (permission.mode === 'plan' && permission.isBypassPermissionsModeAvailable === true)
  for (const command of commands) {
    const decision = await deps.permissionFor(command, context)
    if (decision.behavior === 'allow') continue
    if (decision.behavior === 'deny') return `\`${command}\` is denied by a permission rule`
    if (!unattended || promptsInAnyMode(decision)) {
      return `\`${command}\` would need a permission prompt`
    }
  }
  return null
}

/**
 * Why a call's `then` was dropped, from its resolveInput to its call: per
 * agent context, by the call's tool_use id. Two calls can sit between those
 * steps at once — two WaitFors whose `then` only reads are concurrency-safe.
 * A context with no id (the MCP server entrypoint) has one slot, which every
 * resolveInput overwrites, so a note left by a call that failed validation
 * never reaches the next one.
 */
const skipNotes = new WeakMap<FileStateCache, Map<string, string>>()
/** Notes of calls that never reached their call() stay; past this many, the oldest goes. */
const MAX_SKIP_NOTES = 32

const noteKey = (context: ToolUseContext): string => context.toolUseId ?? ''

/** The input with `then` normalized, or dropped — the note for call() kept aside. */
export async function resolveThen<T extends object>(
  input: T,
  context: ToolUseContext,
  toolName: string,
  deps: EditThenDeps = DEFAULT_EDIT_THEN_DEPS,
): Promise<T> {
  let notes = skipNotes.get(context.readFileState)
  if (notes === undefined) skipNotes.set(context.readFileState, (notes = new Map()))
  notes.delete(noteKey(context))
  if (!('then' in input)) return input
  const { then: _dropped, ...rest } = input as T & ThenInput
  const commands = thenCommands((input as T & ThenInput).then)
  if (commands.length === 0) return rest as T
  const reason = await thenSkipReason(commandsThatRun(commands), context, deps, toolName)
  if (reason === null) return { ...input, then: commands }
  if (notes.size >= MAX_SKIP_NOTES) notes.delete(notes.keys().next().value!)
  notes.set(noteKey(context), reason)
  return rest as T
}

/** The reason resolveThen dropped this call's `then`, once. */
export function takeThenSkipNote(context: ToolUseContext): string | undefined {
  const notes = skipNotes.get(context.readFileState)
  const note = notes?.get(noteKey(context))
  notes?.delete(noteKey(context))
  return note
}

/** The edit's permission decision with its commands folded in. */
export async function foldThenPermission<I extends Record<string, unknown>>(
  input: I,
  commandList: readonly string[],
  editDecision: PermissionDecision,
  context: ToolUseContext,
  deps: EditThenDeps = DEFAULT_EDIT_THEN_DEPS,
): Promise<PermissionDecision> {
  const commands = commandsThatRun(commandList)
  if (commands.length === 0 || editDecision.behavior === 'deny') return editDecision
  const decisions = await Promise.all(commands.map(command => deps.permissionFor(command, context)))
  const denied = decisions.find(decision => decision.behavior === 'deny')
  if (denied?.behavior === 'deny') return denied
  if (editDecision.behavior === 'ask') return { ...editDecision, updatedInput: input }
  const needsUser = decisions.find(decision => decision.behavior !== 'allow')
  if (needsUser) {
    // Without the command's suggestions: the dialog shows the call, and its
    // "don't ask again" would save a Bash rule for a command it never showed.
    return {
      behavior: 'ask',
      message: needsUser.message ?? 'The commands in `then` need permission.',
      ...(needsUser.decisionReason && { decisionReason: needsUser.decisionReason }),
      updatedInput: input,
    }
  }
  return { ...editDecision, updatedInput: input }
}

/** What the auto-mode classifier judges: the edit, then each command. */
export function thenClassifierInput(base: string, commandList: readonly string[]): string {
  const commands = commandsThatRun(commandList)
  if (commands.length === 0) return base
  return `${base}\n\nthen, in order:\n${commands.map(command => `$ ${command}`).join('\n')}`
}

/** What the commands did, the messages their hooks left — the call's newMessages — and whether a hook stopped the turn. */
export type ThenOutcome = { runs: ThenRun[]; messages: AttachmentMessage[]; stopsTurn: boolean }

/**
 * Runs the first MAX_THEN_COMMANDS in order; the first that fails leaves the
 * rest unrun, and so does one a hook blocks or a hook that stops the turn.
 * Any past the limit are never run, and come back `overLimit`.
 */
export async function runThen(
  commands: readonly string[],
  context: ToolUseContext,
  deps: EditThenDeps = DEFAULT_EDIT_THEN_DEPS,
): Promise<ThenOutcome> {
  const runs: ThenRun[] = []
  const messages: AttachmentMessage[] = []
  const hooked =
    isThenHooksEnabled() &&
    (['PreToolUse', 'PostToolUse', 'PostToolUseFailure'] as const).some(event =>
      deps.hookFor(event, BASH_TOOL_NAME, context),
    )
  let failed = false
  let turnStopped = false
  const held = context.responseFailure
  for (const command of commandsThatRun(commands)) {
    if (held !== undefined) {
      runs.push({ command, ran: false, exitCode: null, output: '', notRun: `${held} failed earlier in this response` })
      continue
    }
    if (failed || turnStopped) {
      runs.push({ command, ran: false, exitCode: null, output: '', ...(!failed && { notRun: 'a hook stopped the turn' }) })
      continue
    }
    if (!hooked) {
      const why = await unjudgedReason(command, context, deps)
      if (why !== null) {
        runs.push({ command, ran: false, exitCode: null, output: '', blocked: true, notRun: why })
        failed = true
        continue
      }
      const { exitCode, output } = await deps.runCommand(command, context)
      runs.push({ command, ran: true, exitCode, output })
      if (exitCode !== 0) failed = true
      continue
    }
    const step = await loadThenHooks().runWithBashHooks(
      command,
      context,
      getBashTool() as unknown as Tool,
      ran => deps.runCommand(ran, context),
      (ran, original) => deps.judgeRewrite(ran, original, context),
      original => unjudgedReason(original, context, deps),
    )
    runs.push(step.run)
    messages.push(...step.messages)
    if (step.run.exitCode !== 0) failed = true
    if (step.stopsTurn) turnStopped = true
  }
  for (const command of commands.slice(MAX_THEN_COMMANDS)) {
    runs.push({ command, ran: false, exitCode: null, output: '', overLimit: true })
  }
  return { runs, messages, stopsTurn: turnStopped }
}

/** The model-facing text the edit's own result gains, empty when there is nothing to say. */
export function formatThen(runs: readonly ThenRun[] | undefined, skipNote: string | undefined): string {
  const parts: string[] = []
  for (const run of runs ?? []) {
    if (!run.ran) {
      parts.push(
        run.overLimit
          ? `Not run, \`then\` runs only its first ${MAX_THEN_COMMANDS} commands: $ ${run.command}`
          : `Not run, ${run.notRun ?? 'an earlier command failed'}: $ ${run.command}`,
      )
      continue
    }
    const status =
      run.exitCode === 0
        ? ''
        : run.exitCode === null
          ? '\n(no exit status: interrupted, or moved to the background)'
          : `\nExit code ${run.exitCode}`
    const head =
      run.rewrittenTo === undefined
        ? `$ ${run.command}`
        : `$ ${run.rewrittenTo}  (a PreToolUse hook rewrote \`${run.command}\`)`
    parts.push(`${head}\n${run.output.trim() || '(no output)'}${status}`)
  }
  if (skipNote) {
    const advice = BASH_OFF_LIMITS.has(skipNote) ? '' : ' Run the commands as their own Bash call.'
    parts.push(`\`then\` did not run: ${skipNote}.${advice}`)
  }
  return parts.length > 0 ? `\n\n${parts.join('\n\n')}` : ''
}
