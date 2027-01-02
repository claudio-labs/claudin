// The inline branch of AgentTool.call(): runs the agent in the foreground, hands it to the background when asked, and returns its result (moved from AgentTool.tsx).
import { feature } from 'bun:bundle';
import { toolMatchesName } from 'src/tools/Tool.js';
import type { ToolCallProgress, ToolUseContext } from 'src/tools/Tool.js';
import type { Message as MessageType, NormalizedUserMessage, AssistantMessage } from 'src/shared/types/message.js';
import { clearInvokedSkillsForAgent, getSdkAgentProgressSummariesEnabled } from 'src/platform/bootstrap/state.js';
import { startAgentSummarization, summarizeAgentResult } from 'src/agent/summary/agentSummary.js';
import { getGlobalConfig } from 'src/platform/config/config.js';
import { clearDumpState } from 'src/providers/transport/dumpPrompts.js';
import { completeAgentTask as completeAsyncAgent, createActivityDescriptionResolver, createProgressTracker, enqueueAgentNotification, failAgentTask as failAsyncAgent, getProgressUpdate, getTokenCountFromTracker, isLocalAgentTask, killAsyncAgent, registerAgentForeground, unregisterAgentForeground, updateAgentProgress as updateAsyncAgentProgress, updateProgressFromMessage } from 'src/agent/tasks/LocalAgentTask/LocalAgentTask.js';
import { asAgentId } from 'src/shared/types/ids.js';
import { runWithAgentContext } from 'src/agent/coordinator/agentContext.js';
import { logForDebugging } from 'src/shared/debug.js';
import { isEnvTruthy } from 'src/shared/envUtils.js';
import { AbortError, errorMessage, toError } from 'src/shared/errors.js';
import type { CacheSafeParams } from 'src/agent/coordinator/forkedAgent.js';
import { extractTextContent, isSyntheticMessage, normalizeMessages } from 'src/agent/messages/messages.js';
import { enqueueSdkEvent } from 'src/agent/sdkEventQueue.js';
import { sleep } from 'src/shared/sleep.js';
import { getTaskOutputPath } from 'src/agent/tasks/diskOutput.js';
import { getParentSessionId } from 'src/agent/coordinator/teammate.js';
import { getAssistantMessageContentLength } from 'src/agent/context/tokens.js';
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js';
import { BackgroundHint } from 'src/tools/BashTool/UI.js';
import { FILE_READ_TOOL_NAME } from 'src/tools/FileReadTool/prompt.js';
import { classifyHandoffIfNeeded, emitTaskProgress, extractPartialResult, finalizeAgentTool, getLastToolUseName } from 'src/tools/AgentTool/agentToolUtils.js';
import { ONE_SHOT_BUILTIN_AGENT_TYPES } from 'src/tools/AgentTool/constants.js';
import { registerAgentName } from 'src/tools/AgentTool/agentName.js';
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js';
import { isBuiltInAgent } from 'src/tools/AgentTool/loadAgentsDir.js';
import { runAgent } from 'src/tools/AgentTool/runAgent.js';
import type { AgentToolInput } from 'src/tools/AgentTool/agentInputSchema.js';
import type { buildAgentCallPrompt } from 'src/tools/AgentTool/agentCallPrompt.js';
import { isBackgroundTasksDisabled } from 'src/tools/AgentTool/agentRunPrep.js';
import type { prepareAgentRun, resolveAgentRunMode } from 'src/tools/AgentTool/agentRunPrep.js';
import type { Progress } from 'src/tools/AgentTool/AgentTool.js';

// Progress display constants (for showing background hint)
const PROGRESS_THRESHOLD_MS = 2000; // Show background hint after 2 seconds

// Auto-background agent tasks after this many ms (0 = disabled)
// Enabled by env var
function getAutoBackgroundMs(): number {
  if (isEnvTruthy(process.env.CLAUDIN_AUTO_BACKGROUND_TASKS)) {
    return 120_000;
  }
  return 0;
}

type AgentRunMode = ReturnType<typeof resolveAgentRunMode>;
type AgentRun = Awaited<ReturnType<typeof prepareAgentRun>>;

type SyncAgentCallDeps = {
  earlyAgentId: AgentRun['earlyAgentId'];
  assistantMessage: AssistantMessage;
  selectedAgent: AgentDefinition;
  onProgress: ToolCallProgress<Progress> | undefined;
  promptMessages: Awaited<ReturnType<typeof buildAgentCallPrompt>>['promptMessages'];
  prompt: string;
  toolUseContext: ToolUseContext;
  description: string;
  rootSetAppState: ToolUseContext['setAppState'];
  implicitBackgroundAllowed: boolean;
  name: AgentToolInput['name'];
  runAgentParams: AgentRun['runAgentParams'];
  metadata: AgentRunMode['metadata'];
  startTime: number;
  cleanupWorktreeIfNeeded: AgentRun['cleanupWorktreeIfNeeded'];
  wrapWithCwd: AgentRun['wrapWithCwd'];
};

export function runSyncAgentCall({
  earlyAgentId,
  assistantMessage,
  selectedAgent,
  onProgress,
  promptMessages,
  prompt,
  toolUseContext,
  description,
  rootSetAppState,
  implicitBackgroundAllowed,
  name,
  runAgentParams,
  metadata,
  startTime,
  cleanupWorktreeIfNeeded,
  wrapWithCwd
}: SyncAgentCallDeps) {
  // Create an explicit agentId for sync agents
  const syncAgentId = asAgentId(earlyAgentId);
  // Progress is keyed by the parent's turn. A programmatic caller may omit
  // it (see the fork gate in agentSelection.ts), so then it is keyed by the agent.
  const progressToolUseID = `agent_${assistantMessage?.message.id ?? syncAgentId}`;

  // Set up agent context for sync execution (for analytics attribution)
  const syncAgentContext = {
    agentId: syncAgentId,
    // For subagents from teammates: use team lead's session
    // For subagents from main REPL: undefined (no parent session)
    parentSessionId: getParentSessionId(),
    agentType: 'subagent' as const,
    subagentName: selectedAgent.agentType,
    isBuiltIn: isBuiltInAgent(selectedAgent)
  };

  // Wrap entire sync agent execution in context for analytics attribution
  // and optionally in a worktree cwd override for filesystem isolation
  return runWithAgentContext(syncAgentContext, () => wrapWithCwd(async () => {
    const agentMessages: MessageType[] = [];
    const agentStartTime = Date.now();
    const syncTracker = createProgressTracker();
    const syncResolveActivity = createActivityDescriptionResolver(toolUseContext.options.tools);

    // Yield initial progress message to carry metadata (prompt)
    if (promptMessages.length > 0) {
      const normalizedPromptMessages = normalizeMessages(promptMessages);
      const normalizedFirstMessage = normalizedPromptMessages.find((m): m is NormalizedUserMessage => m.type === 'user');
      if (normalizedFirstMessage && normalizedFirstMessage.type === 'user' && onProgress) {
        onProgress({
          toolUseID: progressToolUseID,
          data: {
            message: normalizedFirstMessage,
            type: 'agent_progress',
            prompt,
            agentId: syncAgentId
          }
        });
      }
    }

    // Register as foreground task immediately so it can be backgrounded at any time
    // Skip registration if background tasks are disabled
    let foregroundTaskId: string | undefined;
    // Create the background race promise once outside the loop — otherwise
    // each iteration adds a new .then() reaction to the same pending
    // promise, accumulating callbacks for the lifetime of the agent.
    let backgroundPromise: Promise<{
      type: 'background';
    }> | undefined;
    let cancelAutoBackground: (() => void) | undefined;
    if (!isBackgroundTasksDisabled) {
      const registration = registerAgentForeground({
        agentId: syncAgentId,
        description,
        prompt,
        selectedAgent,
        setAppState: rootSetAppState,
        toolUseId: toolUseContext.toolUseId,
        // Footer-panel nesting: undefined on the main thread, the spawning
        // agent's id when an agent spawns another agent.
        parentAgentId: toolUseContext.agentId,
        // Same carve-out as autoBackgroundImplicit: getAutoBackgroundMs()
        // is an independent gate (env), so without this an
        // inline-only spawn still flipped to async once the 120s timer
        // fired — see LocalAgentTask's registerAgentForeground.
        autoBackgroundMs: implicitBackgroundAllowed ? getAutoBackgroundMs() || undefined : undefined
      });
      foregroundTaskId = registration.taskId;
      // An inline agent is reachable too — not from the parent, which is
      // blocked on it, but from a background sibling.
      if (name) registerAgentName(rootSetAppState, name, syncAgentId);
      backgroundPromise = registration.backgroundSignal.then(() => ({
        type: 'background' as const
      }));
      cancelAutoBackground = registration.cancelAutoBackground;
    }

    // Track if we've shown the background hint UI
    let backgroundHintShown = false;
    // Track if the agent was backgrounded (cleanup handled by backgrounded finally)
    let wasBackgrounded = false;
    // Per-scope stop function — NOT shared with the backgrounded closure.
    // idempotent: startAgentSummarization's stop() checks `stopped` flag.
    let stopForegroundSummarization: (() => void) | undefined;
    // const capture for sound type narrowing inside the callback below
    const summaryTaskId = foregroundTaskId;
    // Opt-in: summarize this foreground subagent's final result before
    // returning it to the parent, to shrink the tokens it occupies in the
    // parent's context. Skip one-shot built-ins (Plan, WebResearcher) — their
    // output is already condensed prose by design. Lossy; fallback to raw.
    const wantsResultSummary = getGlobalConfig().summarizeSubagentResult === true && !ONE_SHOT_BUILTIN_AGENT_TYPES.has(selectedAgent.agentType);
    // Cache-safe params captured for the result-summary fork (shares the
    // subagent's prompt cache). Set on the first onCacheSafeParams call.
    let resultSummaryCacheSafeParams: CacheSafeParams | undefined;
    const wantsProgressSummary = Boolean(summaryTaskId && getSdkAgentProgressSummariesEnabled());
    // What the agent started from, for the check of its work at the end. A
    // copy: runAgent empties its own list when the agent ends.
    let startMessages: readonly MessageType[] = [];

    // Get async iterator for the agent
    const agentIterator = runAgent({
      ...runAgentParams,
      override: {
        ...runAgentParams.override,
        agentId: syncAgentId
      },
      onCacheSafeParams: (params: CacheSafeParams) => {
        startMessages = [...params.forkContextMessages];
        if (wantsResultSummary && !resultSummaryCacheSafeParams) {
          resultSummaryCacheSafeParams = params;
        }
        if (summaryTaskId && wantsProgressSummary) {
          const {
            stop
          } = startAgentSummarization(summaryTaskId, syncAgentId, params, rootSetAppState);
          stopForegroundSummarization = stop;
        }
      }
    })[Symbol.asyncIterator]();

    // Track if an error occurred during iteration
    let syncAgentError: Error | undefined;
    let wasAborted = false;
    let worktreeResult: {
      worktreePath?: string;
      worktreeBranch?: string;
    } = {};
    try {
      while (true) {
        const elapsed = Date.now() - agentStartTime;

        // Show background hint after threshold (but task is already registered)
        // Skip if background tasks are disabled
        if (!isBackgroundTasksDisabled && !backgroundHintShown && elapsed >= PROGRESS_THRESHOLD_MS && toolUseContext.setToolJSX) {
          backgroundHintShown = true;
          toolUseContext.setToolJSX({
            jsx: <BackgroundHint />,
            shouldHidePromptInput: false,
            shouldContinueAnimation: true,
            showSpinner: true
          });
        }

        // Race between next message and background signal
        // If background tasks are disabled, just await the next message directly
        const nextMessagePromise = agentIterator.next();
        let raceResult = backgroundPromise ? await Promise.race([nextMessagePromise.then(r => ({
          type: 'message' as const,
          result: r
        })), backgroundPromise]) : {
          type: 'message' as const,
          result: await nextMessagePromise
        };

        // Check if we were backgrounded via backgroundAll()
        // foregroundTaskId is guaranteed to be defined if raceResult.type is 'background'
        // because backgroundPromise is only defined when foregroundTaskId is defined
        if (raceResult.type === 'background' && foregroundTaskId) {
          const appState = toolUseContext.getAppState();
          const task = appState.tasks[foregroundTaskId];
          if (isLocalAgentTask(task) && task.isBackgrounded) {
            // Capture the taskId for use in the async callback
            const backgroundedTaskId = foregroundTaskId;
            wasBackgrounded = true;
            // Stop foreground summarization; the backgrounded closure
            // below owns its own independent stop function.
            stopForegroundSummarization?.();

            // Continue agent in background and return async result
            void runWithAgentContext(syncAgentContext, async () => {
              let stopBackgroundedSummarization: (() => void) | undefined;
              try {
                // Clean up the foreground iterator so its finally block runs
                // (releases MCP connections, session hooks, prompt cache tracking, etc.)
                // Timeout prevents blocking if MCP server cleanup hangs.
                // .catch() prevents unhandled rejection if timeout wins the race.
                await Promise.race([agentIterator.return(undefined).catch(() => {}), sleep(1000)]);
                // Initialize progress tracking from existing messages
                const tracker = createProgressTracker();
                const resolveActivity2 = createActivityDescriptionResolver(toolUseContext.options.tools);
                for (const existingMsg of agentMessages) {
                  updateProgressFromMessage(tracker, existingMsg, resolveActivity2, toolUseContext.options.tools);
                }
                for await (const msg of runAgent({
                  ...runAgentParams,
                  isAsync: true,
                  // Agent is now running in background
                  toolFilter: 'sync', // …with the tools it started with (toolFilter.ts)
                  override: {
                    ...runAgentParams.override,
                    agentId: asAgentId(backgroundedTaskId),
                    abortController: task.abortController
                  },
                  onCacheSafeParams: getSdkAgentProgressSummariesEnabled() ? (params: CacheSafeParams) => {
                    const {
                      stop
                    } = startAgentSummarization(backgroundedTaskId, asAgentId(backgroundedTaskId), params, rootSetAppState);
                    stopBackgroundedSummarization = stop;
                  } : undefined
                })) {
                  if (msg.type !== 'progress') agentMessages.push(msg);

                  // Track progress for backgrounded agents
                  updateProgressFromMessage(tracker, msg, resolveActivity2, toolUseContext.options.tools);
                  updateAsyncAgentProgress(backgroundedTaskId, getProgressUpdate(tracker), rootSetAppState);
                  const lastToolName = getLastToolUseName(msg);
                  if (lastToolName) {
                    emitTaskProgress(tracker, backgroundedTaskId, toolUseContext.toolUseId, description, startTime, lastToolName);
                  }
                }
                const agentResult = finalizeAgentTool(agentMessages, backgroundedTaskId, metadata);

                // Mark task completed FIRST so TaskOutput(block=true)
                // unblocks immediately. classifyHandoffIfNeeded and
                // cleanupWorktreeIfNeeded can hang — they must not gate
                // the status transition (gh-20236).
                completeAsyncAgent(agentResult, rootSetAppState);

                // Extract text from agent result content for the notification
                let finalMessage = extractTextContent(agentResult.content, '\n');
                if (feature('TRANSCRIPT_CLASSIFIER')) {
                  const backgroundedAppState = toolUseContext.getAppState();
                  const handoffWarning = await classifyHandoffIfNeeded({
                    startMessages,
                    agentMessages,
                    tools: toolUseContext.options.tools,
                    toolPermissionContext: backgroundedAppState.toolPermissionContext,
                    abortSignal: task.abortController!.signal,
                    subagentType: selectedAgent.agentType,
                    totalToolUseCount: agentResult.totalToolUseCount
                  });
                  if (handoffWarning) {
                    finalMessage = `${handoffWarning}\n\n${finalMessage}`;
                  }
                }

                // Clean up worktree before notification so we can include it
                const worktreeResult = await cleanupWorktreeIfNeeded();
                enqueueAgentNotification({
                  taskId: backgroundedTaskId,
                  description,
                  status: 'completed',
                  setAppState: rootSetAppState,
                  finalMessage,
                  usage: {
                    totalTokens: getTokenCountFromTracker(tracker),
                    toolUses: agentResult.totalToolUseCount,
                    durationMs: agentResult.totalDurationMs
                  },
                  toolUseId: toolUseContext.toolUseId,
                  ...worktreeResult
                });
              } catch (error) {
                if (error instanceof AbortError) {
                  // Transition status BEFORE worktree cleanup so
                  // TaskOutput unblocks even if git hangs (gh-20236).
                  killAsyncAgent(backgroundedTaskId, rootSetAppState);
                  const worktreeResult = await cleanupWorktreeIfNeeded();
                  const partialResult = extractPartialResult(agentMessages);
                  enqueueAgentNotification({
                    taskId: backgroundedTaskId,
                    description,
                    status: 'killed',
                    setAppState: rootSetAppState,
                    toolUseId: toolUseContext.toolUseId,
                    finalMessage: partialResult,
                    ...worktreeResult
                  });
                  return;
                }
                const errMsg = errorMessage(error);
                failAsyncAgent(backgroundedTaskId, errMsg, rootSetAppState);
                const worktreeResult = await cleanupWorktreeIfNeeded();
                enqueueAgentNotification({
                  taskId: backgroundedTaskId,
                  description,
                  status: 'failed',
                  error: errMsg,
                  setAppState: rootSetAppState,
                  toolUseId: toolUseContext.toolUseId,
                  ...worktreeResult
                });
              } finally {
                stopBackgroundedSummarization?.();
                // Defensive cleanup: wrap each call so one failure doesn't
                // prevent the other from running. Without this, if
                // clearInvokedSkillsForAgent throws, clearDumpState is
                // skipped and dump state leaks.
                try { clearInvokedSkillsForAgent(syncAgentId); } catch { /* cleanup best-effort */ }
                try { clearDumpState(syncAgentId); } catch { /* cleanup best-effort */ }
              }
            });

            // Return async_launched result immediately
            const canReadOutputFile = toolUseContext.options.tools.some(t => toolMatchesName(t, FILE_READ_TOOL_NAME) || toolMatchesName(t, BASH_TOOL_NAME));
            return {
              data: {
                isAsync: true as const,
                status: 'async_launched' as const,
                agentId: backgroundedTaskId,
                description: description,
                prompt: prompt,
                outputFile: getTaskOutputPath(backgroundedTaskId),
                canReadOutputFile
              }
            };
          }
        }

        // Process the message from the race result
        if (raceResult.type !== 'message') {
          // The signal fired for a task the parent does not hold as
          // backgrounded: the auto-background timer resolves it even for
          // a task killed and evicted meanwhile. Resolved, it wins every
          // race from now on, so take the message already asked for
          // rather than asking again — `continue` spun this loop on
          // microtasks and dropped that message.
          raceResult = {
            type: 'message' as const,
            result: await nextMessagePromise
          };
        }
        const {
          result
        } = raceResult;
        if (result.done) break;
        const message = result.value;
        if (message.type !== 'progress') agentMessages.push(message);

        // Emit task_progress for the VS Code subagent panel
        updateProgressFromMessage(syncTracker, message, syncResolveActivity, toolUseContext.options.tools);
        if (foregroundTaskId) {
          // Keep AppState task.progress in sync on every message so the
          // footer "Agents (N)" panel renders live token counts and live
          // activity (not "Starting…") from the very first assistant
          // message — not just on tool_use messages. Mirrors the
          // unconditional write in agentToolUtils.ts:registerAsyncAgent.
          updateAsyncAgentProgress(foregroundTaskId, getProgressUpdate(syncTracker), rootSetAppState);
          const lastToolName = getLastToolUseName(message);
          if (lastToolName) {
            emitTaskProgress(syncTracker, foregroundTaskId, toolUseContext.toolUseId, description, agentStartTime, lastToolName);
          }
        }

        // Forward bash_progress events from sub-agent to parent so the SDK
        // receives tool_progress events just as it does for the main agent.
        if (message.type === 'progress' && (message.data.type === 'bash_progress' || message.data.type === 'powershell_progress') && onProgress) {
          onProgress({
            toolUseID: message.toolUseID,
            data: message.data
          });
        }
        if (message.type !== 'assistant' && message.type !== 'user') {
          continue;
        }

        // Increment token count in spinner for assistant messages
        // Subagent streaming events are filtered out in runAgent.ts, so we
        // need to count tokens from completed messages here
        if (message.type === 'assistant') {
          const contentLength = getAssistantMessageContentLength(message);
          if (contentLength > 0) {
            toolUseContext.setResponseLength(len => len + contentLength);
          }
        }
        const normalizedNew = normalizeMessages([message]);
        for (const m of normalizedNew) {
          for (const content of m.message.content) {
            if (content.type !== 'tool_use' && content.type !== 'tool_result') {
              continue;
            }

            // Forward progress updates
            if (onProgress) {
              onProgress({
                toolUseID: progressToolUseID,
                data: {
                  message: m,
                  type: 'agent_progress',
                  // prompt only needed on first progress message (UI.tsx:624
                  // reads progressMessages[0]). Omit here to avoid duplication.
                  prompt: '',
                  agentId: syncAgentId
                }
              });
            }
          }
        }
      }
    } catch (error) {
      // Handle errors from the sync agent loop
      // AbortError should be re-thrown for proper interruption handling
      if (error instanceof AbortError) {
        wasAborted = true;
        throw error;
      }

      // Log the error for debugging
      logForDebugging(`Sync agent error: ${errorMessage(error)}`, {
        level: 'error'
      });

      // Store the error to handle after cleanup
      syncAgentError = toError(error);
    } finally {
      // Clear the background hint UI
      if (toolUseContext.setToolJSX) {
        toolUseContext.setToolJSX(null);
      }

      // Stop foreground summarization. Idempotent — if already stopped at
      // the backgrounding transition, this is a no-op. The backgrounded
      // closure owns a separate stop function (stopBackgroundedSummarization).
      stopForegroundSummarization?.();

      // Unregister foreground task if agent completed without being backgrounded
      if (foregroundTaskId) {
        unregisterAgentForeground(foregroundTaskId, rootSetAppState);
        // Notify SDK consumers (e.g. VS Code subagent panel) that this
        // foreground agent is done. Goes through drainSdkEvents() — does
        // NOT trigger the print.ts XML task_notification parser or the LLM loop.
        if (!wasBackgrounded) {
          const progress = getProgressUpdate(syncTracker);
          enqueueSdkEvent({
            type: 'system',
            subtype: 'task_notification',
            task_id: foregroundTaskId,
            tool_use_id: toolUseContext.toolUseId,
            status: syncAgentError ? 'failed' : wasAborted ? 'stopped' : 'completed',
            output_file: '',
            summary: description,
            usage: {
              total_tokens: progress.tokenCount,
              tool_uses: progress.toolUseCount,
              duration_ms: Date.now() - agentStartTime
            }
          });
        }
      }

      // Clean up scoped skills so they don't accumulate in the global map
      clearInvokedSkillsForAgent(syncAgentId);

      // Clean up dumpState entry for this agent to prevent unbounded growth
      // Skip if backgrounded — the backgrounded agent's finally handles cleanup
      if (!wasBackgrounded) {
        clearDumpState(syncAgentId);
      }

      // Cancel auto-background timer if agent completed before it fired
      cancelAutoBackground?.();

      // Clean up worktree if applicable (in finally to handle abort/error paths)
      // Skip if backgrounded — the background continuation is still running in it
      if (!wasBackgrounded) {
        worktreeResult = await cleanupWorktreeIfNeeded();
      }
    }

    // A synthetic last message is an interruption marker only under an
    // abort. Otherwise (e.g. "No response requested." after a silently
    // handled rate limit) the run completed with nothing to report, as
    // the SDK task_notification above already said.
    const lastMessage = agentMessages.findLast(_ => _.type !== 'system' && _.type !== 'progress');
    const endedOnMarker = lastMessage !== undefined && isSyntheticMessage(lastMessage);
    if (endedOnMarker && toolUseContext.abortController.signal.aborted) {
      throw new AbortError();
    }

    // If an error occurred during iteration, try to return a result with
    // whatever messages we have. If we have no assistant messages,
    // re-throw the error so it's properly handled by the tool framework.
    if (syncAgentError) {
      // Check if we have any assistant messages to return
      const hasAssistantMessages = agentMessages.some(msg => msg.type === 'assistant');
      if (!hasAssistantMessages) {
        // No messages collected, re-throw the error
        throw syncAgentError;
      }

      // We have some messages, try to finalize and return them
      // This allows the parent agent to see partial progress even after an error
      logForDebugging(`Sync agent recovering from error with ${agentMessages.length} messages`);
    }
    const agentResult = finalizeAgentTool(agentMessages, syncAgentId, metadata);
    // The marker is not the child's report (see above).
    if (endedOnMarker && lastMessage?.type === 'assistant') {
      agentResult.content = [];
    }
    // Opt-in result summarization (see wantsResultSummary above). Lossy —
    // any failure/abort/empty result falls back to the raw content.
    if (wantsResultSummary && resultSummaryCacheSafeParams && agentResult.content.length > 0 && !toolUseContext.abortController.signal.aborted) {
      const summary = await summarizeAgentResult(resultSummaryCacheSafeParams, agentMessages, toolUseContext.abortController.signal);
      if (summary) {
        agentResult.content = [{
          type: 'text' as const,
          text: summary
        }];
      }
    }
    if (feature('TRANSCRIPT_CLASSIFIER')) {
      const currentAppState = toolUseContext.getAppState();
      const handoffWarning = await classifyHandoffIfNeeded({
        startMessages,
        agentMessages,
        tools: toolUseContext.options.tools,
        toolPermissionContext: currentAppState.toolPermissionContext,
        abortSignal: toolUseContext.abortController.signal,
        subagentType: selectedAgent.agentType,
        totalToolUseCount: agentResult.totalToolUseCount
      });
      if (handoffWarning) {
        agentResult.content = [{
          type: 'text' as const,
          text: handoffWarning
        }, ...agentResult.content];
      }
    }
    return {
      data: {
        status: 'completed' as const,
        prompt,
        ...agentResult,
        ...worktreeResult
      }
    };
  }));
}
