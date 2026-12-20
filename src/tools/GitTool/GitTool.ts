import type { ToolResultBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import { z } from 'zod/v4'
import { isAbsolute } from 'path'
import { buildTool, findToolByName, type ToolCallProgress, type ToolDef } from 'src/tools/Tool.js'
import { lazySchema } from 'src/shared/data/lazySchema.js'
import { getCwd, getSessionRootCwd } from 'src/shared/fs/cwd.js'
import { getFsImplementation } from 'src/shared/fs/fsOperations.js'
import { getProjectRoot } from 'src/platform/bootstrap/state.js'
import { gitMoveAdvice } from 'src/tools/RefactorTool/advice/index.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import { parseGitCommand } from 'src/tools/GitTool/grammar.js'
import { checkGitBatchPermission } from 'src/tools/GitTool/permissions.js'
import { DESCRIPTION, GIT_TOOL_NAME } from 'src/tools/GitTool/prompt.js'
import { filterRefusal, isReadOnlyGitBatch } from 'src/tools/GitTool/readOnly.js'
import {
  batchFailed,
  DEFAULT_TIMEOUT_MS,
  formatGitBatchResult,
  runGitBatch,
  WATCH_DEFAULT_TIMEOUT_MS,
} from 'src/tools/GitTool/run.js'
import type { GitBatchResult, GitProgress } from 'src/tools/GitTool/types.js'
import {
  renderToolResultMessage,
  renderToolUseErrorMessage,
  renderToolUseMessage,
  renderToolUseProgressMessage,
  userFacingName,
} from 'src/tools/GitTool/UI.js'

/**
 * `Git` — run git and gh commands with a budgeted result instead of raw shell
 * output.
 *
 * Killswitch: `CLAUDIN_DISABLE_GIT_TOOL=1` drops the tool from the toolset
 * (applied in `src/tools/tools.ts`, where the rest of the registry lives).
 *
 * Three deliberate design points, each of which has a test:
 *
 *  - The input is a LIST. The model runs git in bursts (the commit protocol
 *    alone prescribes status + diff + log), and one call with three commands
 *    costs one `tool_use` block and one result framing instead of three.
 *  - Permissions delegate to `bashToolHasPermission`, so existing
 *    `Bash(git …)` rules apply unchanged. See `permissions.ts`.
 *  - `isReadOnly` is computed per command and fails closed, which is what lets
 *    `git diff` run inside plan mode while `git commit` does not.
 *
 * NOT added to `isCacheableTool`'s whitelist in
 * `src/agent/tools/toolResultCache.ts`: git state changes faster than that
 * cache's 30s TTL, and a replayed `git status` is a wrong answer.
 *
 * The rest of the subsystem, and the two killswitches that do not live here:
 *
 *  - `grammar.ts`  — what is accepted, and read vs mutate for the git/gh
 *                    command (fails closed).
 *  - `readOnly.ts` — the whole command's verdict: the grammar's, plus Bash's
 *                    read-only check on every filter piped after it.
 *  - `permissions.ts` — delegation to `bashToolHasPermission`.
 *  - `run.ts`      — sequential execution; its error/success branch is what
 *                    guarantees a failure is never budgeted or elided.
 *  - `budget.ts` + `parsers/` — the summarizers, ≤70% no-win guard.
 *  - `delta.ts`    — re-run elision, on by default; `CLAUDIN_DISABLE_GIT_DELTA=1`.
 *  - `redirect.ts` — the Bash refusal that points here;
 *                    `CLAUDIN_DISABLE_GIT_REDIRECT=1`.
 *  - `errors.ts`   — one-line diagnosis prepended to a failure's raw text.
 */

/**
 * Ceiling for an explicit `timeout`, matching the Build tool's. It is 30
 * minutes rather than 10 because of the watch commands: a CI run that takes
 * longer than the 10-minute default is ordinary, and the alternative is the
 * model re-running the watch three times to cover it.
 */
const MAX_TIMEOUT_MS = 1_800_000

/** Each progress message needs its own id; the renderer keeps only the last. */
let progressCounter = 0

const inputSchema = lazySchema(() =>
  z.strictObject({
    commands: z
      .array(z.string().min(1))
      .min(1)
      .describe(
        'Verbatim shell commands, each starting with "git" or "gh" — e.g. ["git status", "git diff"]. One command per element: no &&, ; or redirects; a pipe into a read-only filter (grep, sed -n, jq…) is fine.',
      ),
    timeout: z
      .number()
      .int()
      .positive()
      .max(MAX_TIMEOUT_MS)
      .optional()
      .describe(
        `Timeout in ms per command (default ${DEFAULT_TIMEOUT_MS}, or ${WATCH_DEFAULT_TIMEOUT_MS} for a watch).`,
      ),
    full: z
      .boolean()
      .optional()
      .describe(
        'Return the whole body: no summary, no rewrite, and no eliding of what an identical earlier call already delivered. Use it to get every hunk of a large diff.',
      ),
    cwd: z
      .string()
      .optional()
      .describe(
        'Absolute path of another checkout to run the commands in (a sibling repo, a worktree). Defaults to the working directory; the commands still start with git or gh.',
      ),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    outcomes: z.array(
      z.object({
        command: z.string(),
        effectiveCommand: z.string(),
        exitCode: z.number(),
        output: z.string(),
        interrupted: z.boolean(),
        stall: z
          .object({
            reason: z.enum(['ceiling', 'idle', 'pending']),
            ranMs: z.number(),
            silentMs: z.number(),
          })
          .optional(),
        answer: z.string().optional(),
      }),
    ),
    notRun: z.array(z.string()),
    runError: z.string().optional(),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>

export type Input = z.infer<InputSchema>
export type Output = GitBatchResult

export const GitTool = buildTool({
  name: GIT_TOOL_NAME,
  searchHint: 'git gh version control diff status log commit push pull request',
  clearableResult: true,
  maxResultSizeChars: 30_000,
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  isEnabled() {
    // Constant, never a per-project answer: the tool list is pinned to a shared
    // system-prompt cache config (see getAllBaseTools in src/tools/tools.ts), so
    // "is this a git repo" answered here would fragment that cache. A
    // non-repository is answered at call time by git itself.
    return true
  },
  isReadOnly(input) {
    // A `cwd` re-points git somewhere the session did not vet — the same
    // reason `git -C` is never read-only in the grammar — so it asks like a
    // write would. In plan mode that keeps another checkout's `git log`
    // behind the gate; in bypass/auto it runs.
    return input.cwd === undefined && isReadOnlyGitBatch(input.commands)
  },
  isConcurrencySafe() {
    // git serialises on .git/index anyway, and a batch may mutate.
    return false
  },
  async description() {
    return DESCRIPTION
  },
  async prompt() {
    return DESCRIPTION
  },
  userFacingName,
  toAutoClassifierInput(input) {
    return input.commands.join('\n')
  },
  resolveInput(input) {
    // The quotes the grammar writes around a plain `--grep=#298` or
    // `--format=%(refname:short)` (quoteLiteralWords) are part of what runs,
    // so the classifier, the permission check and the batch all get them; the
    // transcript keeps what the model sent. A command the grammar refuses
    // stays as sent, for validateInput to name.
    const commands = input.commands.map(command => {
      const parsed = parseGitCommand(command)
      return parsed.ok ? parsed.command : command
    })
    return { ok: true, input: { ...input, commands } }
  },
  async validateInput(input) {
    for (const command of input.commands) {
      const parsed = parseGitCommand(command)
      const reason = parsed.ok ? filterRefusal(parsed) : parsed.reason
      if (reason !== null) {
        // A refusal here is of the whole call. Said, because a model that
        // fixes the one command and re-sends only it has dropped the `git add`
        // before it (2026-11-10: "Nothing to commit").
        const message =
          input.commands.length > 1
            ? `${reason} Nothing in this call ran: re-send every command, with this one corrected.`
            : reason
        return { result: false, message, errorCode: 1 }
      }
    }
    if (input.cwd !== undefined) {
      if (!isAbsolute(input.cwd)) {
        return { result: false, message: `cwd must be an absolute path: ${input.cwd}`, errorCode: 2 }
      }
      try {
        const stats = await getFsImplementation().stat(input.cwd)
        if (!stats.isDirectory()) {
          return { result: false, message: `cwd is not a directory: ${input.cwd}`, errorCode: 2 }
        }
      } catch {
        return { result: false, message: `cwd does not exist: ${input.cwd}`, errorCode: 2 }
      }
    }
    return { result: true }
  },
  async checkPermissions(input, context) {
    return checkGitBatchPermission(input, context)
  },
  advise(input, context) {
    // A `git mv`/`git rm` of a file others import: the Refactor call that
    // fixes them. Only in the session's checkout, where Refactor works; with
    // `cwd` naming another one, the call it suggests would resolve elsewhere.
    if (input.cwd !== undefined) return null
    return gitMoveAdvice(input.commands, getCwd(), {
      root: getSessionRootCwd(),
      hasRefactor: findToolByName(context?.options?.tools ?? [], REFACTOR_TOOL_NAME) !== undefined,
      abortSignal: context?.abortController?.signal,
    })
  },
  renderToolUseMessage,
  renderToolUseErrorMessage,
  renderToolUseProgressMessage,
  renderToolResultMessage,
  async call(
    input: Input,
    context,
    _canUseTool,
    _parentMessage,
    onProgress?: ToolCallProgress<GitProgress>,
  ) {
    const result = await runGitBatch({
      commands: input.commands,
      cwd: input.cwd,
      abortSignal: context.abortController.signal,
      // Left undefined on purpose: the default depends on the command, because
      // a watch needs minutes and everything else does not.
      timeoutMs: input.timeout,
      full: input.full,
      // Rule 1 of the delta lane: without this id it cannot tell whether the
      // body it would elide is still visible to the model, and it declines.
      toolUseId: context.toolUseId,
      // Only the session's own checkout carries the map the sync heals; a
      // batch pointed elsewhere never has it set aside.
      ruleMapRoot: input.cwd === undefined ? getProjectRoot() : undefined,
      // Purely a TUI signal: every `progress` message is dropped before the
      // request is serialized (`utils/messages/normalize.ts:965`), so this
      // cannot add a token to what the model reads.
      onProgress: onProgress
        ? data => onProgress({ toolUseID: `git-progress-${progressCounter++}`, data })
        : undefined,
    })
    return { data: result }
  },
  mapToolResultToToolResultBlockParam(output: Output, toolUseID): ToolResultBlockParam {
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: formatGitBatchResult(output),
      is_error: batchFailed(output),
    }
  },
} satisfies ToolDef<InputSchema, Output, GitProgress>)
