import { z } from 'zod/v4';
import { SandboxManager } from 'src/platform/sandbox/sandbox-adapter.js';
import { lazySchema } from 'src/shared/data/lazySchema.js';
import { semanticBoolean } from 'src/tools/shared/semanticBoolean.js';
import { semanticNumber } from 'src/tools/shared/semanticNumber.js';
import { isEnvTruthy } from 'src/shared/envUtils.js';
import { getMaxTimeoutMs } from 'src/tools/BashTool/prompt.js';

// Check if background tasks are disabled at module load time
export const isBackgroundTasksDisabled =
// eslint-disable-next-line custom-rules/no-process-env-top-level -- Intentional: env vars are immutable after process start
isEnvTruthy(process.env.CLAUDIN_DISABLE_BACKGROUND_TASKS);
// Captured at module load so the filter decision is consistent for the entire
// process lifetime — a child cannot silently re-enable filtering after the
// operator sets the kill switch before starting the agent.
// eslint-disable-next-line custom-rules/no-process-env-top-level -- Intentional: env vars are immutable after process start
export const isBashOutputFilterDisabled = isEnvTruthy(process.env.CLAUDIN_DISABLE_BASH_OUTPUT_FILTER);


// `timeout` and `run_in_background` say only what the tool description
// (prompt.ts) does not — the unit, the maximum, and how a background run's
// output arrives — and `description` keeps its rule with two
// examples: the default, the limit and what a background run does are already
// there (lean3 A/B, team memory `claude-code-2.1.284-wire-diff`). It asks for
// the -ing form because the TUI shows it as is while the command runs:
// "Running the test suite · 12s".
const fullInputSchema = lazySchema(() => z.strictObject({
  command: z.string().describe('The command to execute'),
  timeout: semanticNumber(z.number().optional()).describe(`Timeout in ms (max ${getMaxTimeoutMs()})`),
  description: z.string().optional().describe(`Clear, concise description of what this command is doing, starting with an -ing verb. Never use words like "complex" or "risk" in the description - just describe what it does, without repeating the command, its flags or its paths: the user often sees this line instead of the command. Keep a simple command's to 5-10 words (git status → "Showing working tree status"); give a piped command or obscure flags enough context (curl -s url | jq '.data[]' → "Fetching JSON from URL and extracting data array elements").`),
  run_in_background: semanticBoolean(z.boolean().optional()).describe('Run it in the background: the notice of its end brings a short output, or names the file to Read. No need to redirect it to a log.'),
  dangerouslyDisableSandbox: semanticBoolean(z.boolean().optional()).describe('Set this to true to dangerously override sandbox mode and run commands without sandboxing.'),
  _dangerouslyDisableSandboxApproved: z.boolean().optional().describe('Internal: user-approved sandbox override'),
  _simulatedSedEdit: z.object({
    filePath: z.string(),
    newContent: z.string()
  }).optional().describe('Internal: pre-computed sed edit result from preview')
}));

// Always omit internal-only fields from the model-facing schema.
// _simulatedSedEdit is set by SedEditPermissionRequest after the user approves a
// sed edit preview; exposing it would let the model bypass permission checks and
// the sandbox by pairing an innocuous command with an arbitrary file write.
// dangerouslyDisableSandbox is also omitted because sandbox escape must be tied
// to trusted user/internal provenance, not model-controlled tool input.
// Also conditionally remove run_in_background when background tasks are disabled.
export const inputSchema = lazySchema(() => isBackgroundTasksDisabled ? fullInputSchema().omit({
  run_in_background: true,
  dangerouslyDisableSandbox: true,
  _dangerouslyDisableSandboxApproved: true,
  _simulatedSedEdit: true
}) : fullInputSchema().omit({
  dangerouslyDisableSandbox: true,
  _dangerouslyDisableSandboxApproved: true,
  _simulatedSedEdit: true
}));
export type InputSchema = ReturnType<typeof inputSchema>;

// Use fullInputSchema for the type to always include run_in_background
// (even when it's omitted from the schema, the code needs to handle it)
export type BashToolInput = z.infer<ReturnType<typeof fullInputSchema>>;

/**
 * Wrap SandboxManager.annotateStderrWithSandboxFailures so a non-string return
 * value (notably the `() => null` no-op from the open build's sandbox stub)
 * falls back to the raw output. Without this, exit≠0 commands lose all stdout/
 * stderr in the resulting ShellError: only "Exit code N" reaches the model.
 *
 * Exported for unit testing — keep the body in sync with the call site below.
 */
export function safeAnnotateStderrWithSandboxFailures(
  command: string,
  rawOutput: string,
): string {
  const annotated = SandboxManager.annotateStderrWithSandboxFailures(command, rawOutput);
  return typeof annotated === 'string' ? annotated : rawOutput;
}
export const outputSchema = lazySchema(() => z.object({
  stdout: z.string().describe('The standard output of the command'),
  stderr: z.string().describe('The standard error output of the command'),
  rawOutputPath: z.string().optional().describe('Path to raw output file for large MCP tool outputs'),
  interrupted: z.boolean().describe('Whether the command was interrupted'),
  isImage: z.boolean().optional().describe('Flag to indicate if stdout contains image data'),
  backgroundTaskId: z.string().optional().describe('ID of the background task if command is running in background'),
  backgroundedByUser: z.boolean().optional().describe('True if the user manually backgrounded the command with Ctrl+B'),
  assistantAutoBackgrounded: z.boolean().optional().describe('True if assistant-mode auto-backgrounded a long-running blocking command'),
  dangerouslyDisableSandbox: z.boolean().optional().describe('Flag to indicate if sandbox mode was overridden'),
  returnCodeInterpretation: z.string().optional().describe('Semantic interpretation for non-error exit codes with special meaning'),
  noOutputExpected: z.boolean().optional().describe('Whether the command is expected to produce no output on success'),
  structuredContent: z.array(z.any()).optional().describe('Structured content blocks'),
  persistedOutputPath: z.string().optional().describe('Path to the persisted full output in tool-results dir (set when output is too large for inline)'),
  persistedOutputSize: z.number().optional().describe('Total size of the output in bytes (set when output is too large for inline)'),
  persistedOutputSavedBytes: z.number().optional().describe('Bytes of the output kept on disk, fewer than its size past 64 MB'),
  persistedOutputLines: z.number().optional().describe('Line count of the persisted output, for its page'),
  readNote: z.string().optional().describe('Model-facing note after stdout on a file read: the files it did not show, and the ones that count as read'),
  leftoverNote: z.string().optional().describe('Model-facing note: processes the command left running, adopted as a task (CLAUDIN_ADOPT_LEFTOVERS)'),
  creditedFiles: z.array(z.string()).optional().describe('Absolute paths the read credit counted as read (CLAUDIN_BASH_READ_CREDIT); /resume rebuilds them from disk'),
  creditedRanges: z.array(z.object({
    path: z.string(),
    offset: z.number(),
    limit: z.number()
  })).optional().describe('Line ranges of a sed -n slice the read credit counted as read; /resume rebuilds them from disk'),
  hiddenExit: z.object({
    code: z.number().describe('The non-zero exit code of the command that ran'),
    answer: z.boolean().describe('True when that exit is a query\'s answer (grep no match, test false, printenv unset), false when it may be a step left undone (find, `bun test | tail`)'),
    command: z.string().optional().describe('The command of the pipeline that failed with it, when a later one\'s status stood for the line')
  }).optional().describe('The command\'s non-zero exit when the verdict did not report it as an error: a command-semantics rule read it as an answer, or an earlier command of the last pipeline failed behind the last one\'s status (`bun test | grep fail`). Read by `then` checks and the response-chain guard, which judge the real exit, and said to the model when a pipe hid a failure')
}));
export type OutputSchema = ReturnType<typeof outputSchema>;
export type Out = z.infer<OutputSchema>;
