import { feature } from 'bun:bundle';
import { stat } from 'fs/promises';
import { OUTPUT_FILE_TAG, STATUS_TAG, SUMMARY_TAG, TASK_ID_TAG, TASK_NOTIFICATION_TAG, TOOL_USE_ID_TAG } from 'src/shared/constants/xml.js';
import { abortSpeculation } from 'src/terminal/prompt-suggestion/speculation.js';
import type { AppState } from 'src/terminal/state/AppState.js';
import type { LocalShellSpawnInput, SetAppState, Task, TaskContext, TaskHandle } from 'src/agent/Task.js';
import { createTaskStateBase } from 'src/agent/Task.js';
import type { AgentId } from 'src/shared/types/ids.js';
import { registerCleanup } from 'src/shared/cleanupRegistry.js';
import { parseWholeNumberEnvVar } from 'src/shared/envValidation.js';
import { tailFile } from 'src/shared/fs/fsOperations.js';
import { isENOENT } from 'src/shared/errors.js';
import { logError } from 'src/shared/log.js';
import { enqueuePendingNotification } from 'src/agent/messageQueueManager.js';
import { createIdleTracker, sampleCadenceFor } from 'src/shared/proc/idleTracker.js';
import type { ExecResult, ShellCommand } from 'src/shared/proc/ShellCommand.js';
import { formatDuration, formatFileSize } from 'src/shared/text/format.js';
import { evictTaskOutput, getTaskOutputPath } from 'src/agent/tasks/diskOutput.js';
import { registerTask, updateTaskState } from 'src/agent/tasks/framework.js';
import { escapeXml } from 'src/shared/data/xml.js';
import { backgroundAgentTask, isLocalAgentTask } from 'src/agent/tasks/LocalAgentTask/LocalAgentTask.js';
import { isMainSessionTask } from 'src/agent/tasks/LocalMainSessionTask.js';
import { type BashTaskKind, isLocalShellTask, type LocalShellTaskState } from 'src/agent/tasks/LocalShellTask/guards.js';
import { killTask } from 'src/agent/tasks/LocalShellTask/killShellTasks.js';
import { adoptLeftoversNote } from 'src/agent/tasks/LocalShellTask/leftovers.js';
import { type MonitorStreamDeps, startMonitorStream } from 'src/agent/tasks/LocalShellTask/monitorStream.js';
import { readOutputBytes } from 'src/agent/tasks/LocalShellTask/readOutputBytes.js';
import { hiddenPipeExit } from 'src/tools/BashTool/commandSemantics.js';
import { filterBashTaskOutput } from 'src/tools/TaskOutputTool/filterBashTaskOutput.js';

/** Prefix that identifies a LocalShellTask summary to the UI collapse transform. */
export const BACKGROUND_BASH_SUMMARY_PREFIX = 'Background command ';
const STALL_CHECK_INTERVAL_MS = 5_000;
const STALL_THRESHOLD_MS = 45_000;
const STALL_TAIL_BYTES = 1024;
/**
 * Up to here a run's output comes with the notice of its end: 82% of the
 * outputs the model went for after a notice, in 12-07..01-01, were no longer.
 */
const NOTICE_OUTPUT_CHARS = 2_000;
/** What is read to tell: noise leaves before the output is measured. */
const NOTICE_READ_BYTES = 64 * 1024;

/**
 * `CLAUDIN_BASH_IDLE_NOTIFY_MS` (default 180000, `0` turns it off, read when
 * the watchdog starts): how long a command that went to the background WITHOUT
 * being asked — Bash's timeout backgrounds instead of killing, and ctrl+b —
 * may sit with no new output and no CPU used in its process tree before the
 * model gets one notice that it looks stuck (a lock, the network, a service).
 * Nothing is killed. Build's idle rule (shared/proc/idleTracker.ts), as a
 * notice. `run_in_background` is not watched: servers and watchers are quiet by
 * nature. Where the tree cannot be sampled (Windows, `ps` failing) there is no
 * notice — silence alone is not enough to call a command stuck.
 */
const IDLE_NOTIFY_ENV = 'CLAUDIN_BASH_IDLE_NOTIFY_MS';
const DEFAULT_IDLE_NOTIFY_MS = 180_000;

// Last-line patterns that suggest a command is blocked waiting for keyboard
// input. Used to gate the stall notification — we stay silent on commands that
// are merely slow (git log -S, long builds) and only notify when the tail
// looks like an interactive prompt the model can act on. See CC-1175.
const PROMPT_PATTERNS = [/\(y\/n\)/i,
// (Y/n), (y/N)
/\[y\/n\]/i,
// [Y/n], [y/N]
/\(yes\/no\)/i, /\b(?:Do you|Would you|Shall I|Are you sure|Ready to)\b.*\? *$/i,
// directed questions
/Press (any key|Enter)/i, /Continue\?/i, /Overwrite\?/i];
export function looksLikePrompt(tail: string): boolean {
  const lastLine = tail.trimEnd().split('\n').pop() ?? '';
  return PROMPT_PATTERNS.some(p => p.test(lastLine));
}

/**
 * A notice about a task that is still running. No <status> tag — print.ts
 * treats <status> as a terminal signal and an unknown value falls through to
 * 'completed', falsely closing the task for SDK consumers. Statusless
 * notifications are skipped by the SDK emitter (progress ping).
 */
function enqueueRunningNotice(taskId: string, outputPath: string, summary: string, body: string, toolUseId?: string, agentId?: AgentId): void {
  const toolUseIdLine = toolUseId ? `\n<${TOOL_USE_ID_TAG}>${toolUseId}</${TOOL_USE_ID_TAG}>` : '';
  const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${taskId}</${TASK_ID_TAG}>${toolUseIdLine}
<${OUTPUT_FILE_TAG}>${outputPath}</${OUTPUT_FILE_TAG}>
<${SUMMARY_TAG}>${escapeXml(summary)}</${SUMMARY_TAG}>
</${TASK_NOTIFICATION_TAG}>
${body}`;
  enqueuePendingNotification({
    value: message,
    mode: 'task-notification',
    priority: 'next',
    agentId
  });
}

/**
 * The idle notice (`CLAUDIN_BASH_IDLE_NOTIFY_MS`): once, when the output and
 * the shell's process tree have both been quiet for the threshold and the last
 * line is not a prompt, which has its own notice. Ticks at the tree's sampling
 * cadence and samples on every silent tick (half the cadence as the sampler's
 * floor, so a tick that comes a millisecond early still samples).
 */
function startIdleNotice(taskId: string, description: string, outputPath: string, shellPid: number | undefined, toolUseId?: string, agentId?: AgentId): () => void {
  const idleMs = parseWholeNumberEnvVar(IDLE_NOTIFY_ENV, process.env[IDLE_NOTIFY_ENV], DEFAULT_IDLE_NOTIFY_MS);
  if (idleMs === 0 || shellPid === undefined) return () => {};
  const everyMs = sampleCadenceFor(idleMs);
  const idle = createIdleTracker({
    idleMs,
    sampleEveryMs: everyMs / 2
  });
  let done = false;
  const timer = setInterval(() => {
    void stat(outputPath).then(s => {
      if (done) return;
      const stall = idle.tick(s.size, shellPid).stall;
      if (stall?.cpuIdleMs === undefined) return;
      const quietFor = formatDuration(stall.cpuIdleMs, {
        mostSignificantOnly: true
      });
      void tailFile(outputPath, STALL_TAIL_BYTES).then(({
        content
      }) => {
        if (done || looksLikePrompt(content)) return;
        done = true;
        clearInterval(timer);
        enqueueRunningNotice(taskId, outputPath, `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" has had no output and no CPU use for ${quietFor}`, `Last output:
${content.trimEnd() || '(none)'}

It may be waiting on a lock, the network or a service. Stop it with TaskStop if it is stuck, or keep waiting.`, toolUseId, agentId);
      }, () => {});
    }, () => {} // File may not exist yet
    );
  }, everyMs);
  timer.unref();
  return () => {
    done = true;
    clearInterval(timer);
  };
}

// Output-side analog of peekForStdinData (utils/process.ts): fire a one-shot
// notification if output stops growing and the tail looks like a prompt.
// `watchIdleTree` is set only for a command that went to the background
// without being asked (timeout, ctrl+b): its shell's tree is also watched for
// the idle notice above.
function startStallWatchdog(taskId: string, description: string, kind: BashTaskKind | undefined, toolUseId?: string, agentId?: AgentId, watchIdleTree?: {
  shellPid: number | undefined;
}): () => void {
  if (kind === 'monitor') return () => {};
  const outputPath = getTaskOutputPath(taskId);
  let lastSize = 0;
  let lastGrowth = Date.now();
  let cancelled = false;
  const stopIdleNotice = watchIdleTree ? startIdleNotice(taskId, description, outputPath, watchIdleTree.shellPid, toolUseId, agentId) : () => {};
  const timer = setInterval(() => {
    void stat(outputPath).then(s => {
      if (s.size > lastSize) {
        lastSize = s.size;
        lastGrowth = Date.now();
        return;
      }
      if (Date.now() - lastGrowth < STALL_THRESHOLD_MS) return;
      void tailFile(outputPath, STALL_TAIL_BYTES).then(({
        content
      }) => {
        if (cancelled) return;
        if (!looksLikePrompt(content)) {
          // Not a prompt — keep watching. Reset so the next check is
          // 45s out instead of re-reading the tail on every tick.
          lastGrowth = Date.now();
          return;
        }
        // Latch before the async-boundary-visible side effects so an
        // overlapping tick's callback sees cancelled=true and bails.
        cancelled = true;
        clearInterval(timer);
        stopIdleNotice();
        enqueueRunningNotice(taskId, outputPath, `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" appears to be waiting for interactive input`, `Last output:
${content.trimEnd()}

The command is likely blocked on an interactive prompt. Kill this task and re-run with piped input (e.g., \`echo y | command\`) or a non-interactive flag if one exists.`, toolUseId, agentId);
      }, () => {});
    }, () => {} // File may not exist yet
    );
  }, STALL_CHECK_INTERVAL_MS);
  timer.unref();
  return () => {
    cancelled = true;
    clearInterval(timer);
    stopIdleNotice();
  };
}
/** The exit a run is told to have ended with: its own, or that of the failure a pipe hid behind a 0. */
function exitCodeOf(command: string, result: ExecResult): number {
  const hidden = result.code === 0 ? hiddenPipeExit(command, result.pipeStatus, result.stdout) : undefined;
  return hidden?.command === undefined ? result.code : hidden.code;
}
type BackgroundRun = Omit<LocalShellSpawnInput, 'monitorStream'>;

/**
 * What a run printed, as the notice of its end tells it: whole when short, else
 * its size, for the file above it to be read or searched. Escaped like a
 * monitor's lines: the notice reaches the model inside a system reminder, and
 * nothing a program prints may close that or pass for a field of the notice.
 */
async function describeOutput(taskId: string, command: string, code: number): Promise<string> {
  try {
    const {
      content,
      bytesRead,
      bytesTotal
    } = await tailFile(getTaskOutputPath(taskId), NOTICE_READ_BYTES);
    const output = filterBashTaskOutput(content, command, code).trimEnd();
    if (bytesRead < bytesTotal || output.length > NOTICE_OUTPUT_CHARS) return `Output: ${formatFileSize(bytesTotal)}, in the file above.`;
    return output === '' ? 'No output.' : `Output:\n${escapeXml(output)}`;
  } catch (error) {
    if (!isENOENT(error)) logError(error);
    return '';
  }
}
function enqueueShellNotification(taskId: string, {
  description,
  toolUseId,
  kind,
  agentId
}: BackgroundRun, status: 'completed' | 'failed' | 'killed', exitCode: number | undefined, setAppState: SetAppState, note: string | undefined, output: string): void {
  // Atomically check and set notified flag to prevent duplicate notifications.
  // If the task was already marked as notified (e.g., by TaskStopTool), skip
  // enqueueing to avoid sending redundant messages to the model.
  let shouldEnqueue = false;
  updateTaskState<LocalShellTaskState>(taskId, setAppState, task => {
    if (task.notified) {
      return task;
    }
    shouldEnqueue = true;
    return {
      ...task,
      notified: true
    };
  });
  if (!shouldEnqueue) {
    return;
  }

  // Abort any active speculation — background task state changed, so speculated
  // results may reference stale task output. The prompt suggestion text is
  // preserved; only the pre-computed response is discarded.
  abortSpeculation(setAppState);
  let summary: string;
  if (feature('MONITOR_TOOL') && kind === 'monitor') {
    // Monitor is streaming-only (post-#22764) — the script exiting means
    // the stream ended, not "condition met". Distinct from the bash prefix
    // so Monitor completions don't fold into the "N background commands
    // completed" collapse.
    switch (status) {
      case 'completed':
        summary = `Monitor "${description}" stream ended`;
        break;
      case 'failed':
        // "source": a monitor runs a command or opens a socket.
        summary = `Monitor "${description}" source failed${exitCode !== undefined ? ` (exit ${exitCode})` : ''}`;
        break;
      case 'killed':
        summary = `Monitor "${description}" stopped`;
        break;
    }
  } else {
    switch (status) {
      case 'completed':
        summary = `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" completed${exitCode !== undefined ? ` (exit code ${exitCode})` : ''}`;
        break;
      case 'failed':
        summary = `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" failed${exitCode !== undefined ? ` with exit code ${exitCode}` : ''}`;
        break;
      case 'killed':
        summary = `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" was stopped`;
        break;
    }
  }
  const outputPath = getTaskOutputPath(taskId);
  if (note) summary = `${summary}. ${note}`;
  const toolUseIdLine = toolUseId ? `\n<${TOOL_USE_ID_TAG}>${toolUseId}</${TOOL_USE_ID_TAG}>` : '';
  const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${taskId}</${TASK_ID_TAG}>${toolUseIdLine}
<${OUTPUT_FILE_TAG}>${outputPath}</${OUTPUT_FILE_TAG}>
<${STATUS_TAG}>${status}</${STATUS_TAG}>
<${SUMMARY_TAG}>${escapeXml(summary)}</${SUMMARY_TAG}>
</${TASK_NOTIFICATION_TAG}>`;
  enqueuePendingNotification({
    value: output ? `${message}\n${output}` : message,
    mode: 'task-notification',
    priority: feature('MONITOR_TOOL') ? 'next' : 'later',
    agentId
  });
}

/**
 * Follows a run in the background to its end, whichever way it went there: its
 * task takes the verdict and the model is told once. `beforeNotice` is for what
 * has to come before the notice, and may add a line to it.
 */
function tellWhenEnded(taskId: string, shellCommand: ShellCommand, run: BackgroundRun, stopWatching: () => void, setAppState: SetAppState, beforeNotice?: (result: ExecResult, wasKilled: boolean) => Promise<string | undefined>): void {
  void shellCommand.result.then(async result => {
    stopWatching();
    await flushAndCleanup(shellCommand);
    const code = exitCodeOf(run.command, result);
    // Read while the task still counts as running: `-p` leaves once nothing
    // runs and no notice is queued. A monitor's lines went out while it ran,
    // or belong in its file.
    const output = run.kind === 'monitor' ? '' : await describeOutput(taskId, run.command, code);
    let wasKilled = false;
    let cleanupFn: (() => void) | undefined;
    updateTaskState<LocalShellTaskState>(taskId, setAppState, task => {
      if (task.status === 'killed') {
        wasKilled = true;
        return task;
      }

      // Capture cleanup function to call outside of updater
      cleanupFn = task.unregisterCleanup;
      return {
        ...task,
        status: code === 0 ? 'completed' : 'failed',
        result: {
          code,
          interrupted: result.interrupted
        },
        shellCommand: null,
        unregisterCleanup: undefined,
        endTime: Date.now()
      };
    });

    // Call cleanup outside of the state updater (avoid side effects in updater)
    cleanupFn?.();
    const note = await beforeNotice?.(result, wasKilled);
    enqueueShellNotification(taskId, run, wasKilled ? 'killed' : code === 0 ? 'completed' : 'failed', code, setAppState, note, output);
    void evictTaskOutput(taskId);
  });
}
export const LocalShellTask: Task = {
  name: 'LocalShellTask',
  type: 'local_bash',
  async kill(taskId, setAppState) {
    killTask(taskId, setAppState);
  }
};
function monitorStreamDeps(taskId: string, agentId: AgentId | undefined, setAppState: SetAppState): MonitorStreamDeps {
  return {
    read: (fromOffset, maxBytes) => readOutputBytes(getTaskOutputPath(taskId), fromOffset, maxBytes),
    enqueue: value => enqueuePendingNotification({
      value,
      mode: 'task-notification',
      priority: 'next',
      agentId
    }),
    kill: () => {
      let running = false;
      updateTaskState<LocalShellTaskState>(taskId, setAppState, task => {
        running = task.status === 'running';
        return task;
      });
      if (running) killTask(taskId, setAppState);
      return running;
    },
    now: () => Date.now(),
    every: (ms, fn) => {
      const timer = setInterval(fn, ms);
      timer.unref();
      return () => clearInterval(timer);
    },
    after: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      timer.unref();
      return () => clearTimeout(timer);
    }
  };
}
export async function spawnShellTask(input: LocalShellSpawnInput & {
  shellCommand: ShellCommand;
}, context: TaskContext): Promise<TaskHandle> {
  const {
    command,
    description,
    shellCommand,
    toolUseId,
    agentId,
    kind,
    monitorStream
  } = input;
  const {
    setAppState
  } = context;

  // TaskOutput owns the data — use its taskId so disk writes are consistent
  const {
    taskOutput
  } = shellCommand;
  const taskId = taskOutput.taskId;
  const unregisterCleanup = registerCleanup(async () => {
    killTask(taskId, setAppState);
  });
  const taskState: LocalShellTaskState = {
    ...createTaskStateBase(taskId, 'local_bash', description, toolUseId),
    type: 'local_bash',
    status: 'running',
    command,
    completionStatusSentInAttachment: false,
    shellCommand,
    unregisterCleanup,
    lastReportedTotalLines: 0,
    isBackgrounded: true,
    agentId,
    kind
  };
  registerTask(taskState, setAppState);

  // Data flows through TaskOutput automatically — no stream listeners needed.
  // Just transition to backgrounded state so the process keeps running.
  shellCommand.background(taskId);
  const cancelStallWatchdog = startStallWatchdog(taskId, description, kind, toolUseId, agentId);
  const stream = monitorStream ? startMonitorStream({
    taskId,
    description,
    toolUseId,
    outputPath: getTaskOutputPath(taskId),
    timeoutMs: monitorStream.timeoutMs
  }, monitorStreamDeps(taskId, agentId, setAppState)) : null;
  const run = {
    command,
    description,
    toolUseId,
    agentId,
    kind
  };
  tellWhenEnded(taskId, shellCommand, run, cancelStallWatchdog, setAppState, async (result, wasKilled) => {
    // The last lines go out before the exit notice; a stopped task gets none.
    await stream?.stop({
      flush: !wasKilled
    });
    // What the command left running when it ended becomes a task of its own
    // (`CLAUDIN_ADOPT_LEFTOVERS`, leftovers.ts), named in the notification.
    return !wasKilled && result.leftovers ? adoptLeftoversNote(result.leftovers, run, setAppState) : undefined;
  });
  return {
    taskId,
    cleanup: () => {
      unregisterCleanup();
    }
  };
}

/**
 * Register a foreground task that could be backgrounded later.
 * Called when a bash command has been running long enough to show the BackgroundHint.
 * @returns taskId for the registered task
 */
export function registerForeground(input: LocalShellSpawnInput & {
  shellCommand: ShellCommand;
}, setAppState: SetAppState, toolUseId?: string): string {
  const {
    command,
    description,
    shellCommand,
    agentId
  } = input;
  const taskId = shellCommand.taskOutput.taskId;
  const unregisterCleanup = registerCleanup(async () => {
    killTask(taskId, setAppState);
  });
  const taskState: LocalShellTaskState = {
    ...createTaskStateBase(taskId, 'local_bash', description, toolUseId),
    type: 'local_bash',
    status: 'running',
    command,
    completionStatusSentInAttachment: false,
    shellCommand,
    unregisterCleanup,
    lastReportedTotalLines: 0,
    isBackgrounded: false,
    // Not yet backgrounded - running in foreground
    agentId
  };
  registerTask(taskState, setAppState);
  return taskId;
}

/**
 * Background a specific foreground task.
 * @returns true if backgrounded successfully, false otherwise
 */
function backgroundTask(taskId: string, getAppState: () => AppState, setAppState: SetAppState): boolean {
  // Step 1: Get the task and shell command from current state
  const state = getAppState();
  const task = state.tasks[taskId];
  if (!isLocalShellTask(task) || task.isBackgrounded || !task.shellCommand) {
    return false;
  }
  const shellCommand = task.shellCommand;
  const {
    command,
    description,
    toolUseId,
    kind,
    agentId
  } = task;

  // Transition to backgrounded — TaskOutput continues receiving data automatically
  if (!shellCommand.background(taskId)) {
    return false;
  }
  setAppState(prev => {
    const prevTask = prev.tasks[taskId];
    if (!isLocalShellTask(prevTask) || prevTask.isBackgrounded) {
      return prev;
    }
    return {
      ...prev,
      tasks: {
        ...prev.tasks,
        [taskId]: {
          ...prevTask,
          isBackgrounded: true
        }
      }
    };
  });
  const cancelStallWatchdog = startStallWatchdog(taskId, description, kind, toolUseId, agentId, {
    shellPid: shellCommand.pid
  });
  tellWhenEnded(taskId, shellCommand, {
    command,
    description,
    toolUseId,
    agentId,
    kind
  }, cancelStallWatchdog, setAppState);
  return true;
}

/**
 * Background ALL foreground tasks (bash commands and agents).
 * Called when user presses Ctrl+B to background all running tasks.
 */
/**
 * Check if there are any foreground tasks (bash or agent) that can be backgrounded.
 * Used to determine whether Ctrl+B should background existing tasks vs. background the session.
 */
export function hasForegroundTasks(state: AppState): boolean {
  return Object.values(state.tasks).some(task => {
    if (isLocalShellTask(task) && !task.isBackgrounded && task.shellCommand) {
      return true;
    }
    // Exclude main session tasks - they display in the main view, not as foreground tasks
    if (isLocalAgentTask(task) && !task.isBackgrounded && !isMainSessionTask(task)) {
      return true;
    }
    return false;
  });
}
export function backgroundAll(getAppState: () => AppState, setAppState: SetAppState): void {
  const state = getAppState();

  // Background all foreground bash tasks
  const foregroundBashTaskIds = Object.keys(state.tasks).filter(id => {
    const task = state.tasks[id];
    return isLocalShellTask(task) && !task.isBackgrounded && task.shellCommand;
  });
  for (const taskId of foregroundBashTaskIds) {
    backgroundTask(taskId, getAppState, setAppState);
  }

  // Background all foreground agent tasks
  const foregroundAgentTaskIds = Object.keys(state.tasks).filter(id => {
    const task = state.tasks[id];
    return isLocalAgentTask(task) && !task.isBackgrounded;
  });
  for (const taskId of foregroundAgentTaskIds) {
    backgroundAgentTask(taskId, getAppState, setAppState);
  }
}

/**
 * Background an already-registered foreground task in-place.
 * Unlike spawn(), this does NOT re-register the task — it flips isBackgrounded
 * on the existing registration and sets up a completion handler.
 * Used when the auto-background timer fires after registerForeground() has
 * already registered the task (avoiding duplicate task_started SDK events
 * and leaked cleanup callbacks).
 */
export function backgroundExistingForegroundTask(taskId: string, shellCommand: ShellCommand, description: string, setAppState: SetAppState, toolUseId?: string): boolean {
  if (!shellCommand.background(taskId)) {
    return false;
  }
  let agentId: AgentId | undefined;
  let command = '';
  setAppState(prev => {
    const prevTask = prev.tasks[taskId];
    if (!isLocalShellTask(prevTask) || prevTask.isBackgrounded) {
      return prev;
    }
    agentId = prevTask.agentId;
    command = prevTask.command;
    return {
      ...prev,
      tasks: {
        ...prev.tasks,
        [taskId]: {
          ...prevTask,
          isBackgrounded: true
        }
      }
    };
  });
  const cancelStallWatchdog = startStallWatchdog(taskId, description, undefined, toolUseId, agentId, {
    shellPid: shellCommand.pid
  });
  tellWhenEnded(taskId, shellCommand, {
    command,
    description,
    toolUseId,
    agentId
  }, cancelStallWatchdog, setAppState);
  return true;
}

/**
 * Mark a task as notified to suppress a pending enqueueShellNotification.
 * Used when backgrounding raced with completion — the tool result already
 * carries the full output, so the <task_notification> would be redundant.
 */
export function markTaskNotified(taskId: string, setAppState: SetAppState): void {
  updateTaskState<LocalShellTaskState>(taskId, setAppState, t => t.notified ? t : {
    ...t,
    notified: true
  });
}

/**
 * Unregister a foreground task when the command completes without being backgrounded.
 */
export function unregisterForeground(taskId: string, setAppState: SetAppState): void {
  let cleanupFn: (() => void) | undefined;
  setAppState(prev => {
    const task = prev.tasks[taskId];
    // Only remove if it's a foreground task (not backgrounded)
    if (!isLocalShellTask(task) || task.isBackgrounded) {
      return prev;
    }

    // Capture cleanup function to call outside of updater
    cleanupFn = task.unregisterCleanup;
    const {
      [taskId]: removed,
      ...rest
    } = prev.tasks;
    return {
      ...prev,
      tasks: rest
    };
  });

  // Call cleanup outside of the state updater (avoid side effects in updater)
  cleanupFn?.();
}
async function flushAndCleanup(shellCommand: ShellCommand): Promise<void> {
  try {
    await shellCommand.taskOutput.flush();
    shellCommand.cleanup();
  } catch (error) {
    logError(error);
  }
}
