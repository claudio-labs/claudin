// How AgentTool.call() runs a spawn (inline or in the background) and what it runs it with: runAgent's params, the worktree and its cleanup, the cwd wrapper (moved from AgentTool.tsx).
import { feature } from 'bun:bundle';
import type { CanUseToolFn } from 'src/permissions/useCanUseTool.js';
import type { ToolUseContext } from 'src/tools/Tool.js';
import type { AppState } from 'src/terminal/state/AppState.js';
import { getQuerySourceForAgent } from 'src/agent/promptCategory.js';
import { getAgentPlanSlug } from 'src/agent/planDossier.js';
import { getPlan, getPlanSlug, getPlansDirectory } from 'src/agent/plans/plans.js';
import { getIsNonInteractiveSession } from 'src/platform/bootstrap/state.js';
import { getGlobalConfig } from 'src/platform/config/config.js';
import { assembleToolPool } from 'src/tools/tools.js';
import { asAgentId } from 'src/shared/types/ids.js';
import { getCwd, runWithCwdOverride } from 'src/shared/fs/cwd.js';
import { logForDebugging } from 'src/shared/debug.js';
import { isEnvTruthy } from 'src/shared/envUtils.js';
import { createUserMessage } from 'src/agent/messages/messages.js';
import { writeAgentMetadata } from 'src/sessions/sessionStorage.js';
import { asSystemPrompt } from 'src/agent/systemPromptType.js';
import { isInProcessTeammate } from 'src/agent/coordinator/teammateContext.js';
import { createAgentId } from 'src/shared/data/uuid.js';
import { createAgentWorktree, hasWorktreeChanges, removeAgentWorktree } from 'src/vcs/git/worktree.js';
import { allowsImplicitAutoBackground, ownsBackgroundAgents } from 'src/tools/AgentTool/autoBackground.js';
import { buildAgentWorktreeNotice, buildWorktreeNotice } from 'src/tools/AgentTool/forkSubagent.js';
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js';
import { isBuiltInAgent } from 'src/tools/AgentTool/loadAgentsDir.js';
import type { runAgent } from 'src/tools/AgentTool/runAgent.js';
import type { AgentToolInput } from 'src/tools/AgentTool/agentInputSchema.js';
import type { buildAgentCallPrompt } from 'src/tools/AgentTool/agentCallPrompt.js';

// Check if background tasks are disabled at module load time
export const isBackgroundTasksDisabled =
// eslint-disable-next-line custom-rules/no-process-env-top-level -- Intentional: schema must be defined at module load
isEnvTruthy(process.env.CLAUDIN_DISABLE_BACKGROUND_TASKS);

// When on, every spawned agent launches directly in the background instead of
// running inline. Read per-invocation so the /config toggle takes effect
// immediately. Opt-in: unset → off (a backgrounded report only reaches the
// parent in a later turn, so the parent has to be written for it); env var
// forces on.
function isAutoBackgroundAgentsEnabled(): boolean {
  // In-process teammates can't own background agents — their lifecycle is tied
  // to the leader's process (see the guard near line 289). Auto-background must
  // not route their subagents async, or they'd orphan the agent.
  if (isInProcessTeammate()) return false;
  if (isEnvTruthy(process.env.CLAUDIN_AUTO_BACKGROUND_TASKS)) return true;
  return getGlobalConfig().autoBackgroundAgentsEnabled === true;
}

type AgentRunModeDeps = {
  prompt: string;
  resolvedAgentModel: string;
  selectedAgent: AgentDefinition;
  startTime: number;
  run_in_background: AgentToolInput['run_in_background'];
  toolUseContext: ToolUseContext;
};

export function resolveAgentRunMode({
  prompt,
  resolvedAgentModel,
  selectedAgent,
  startTime,
  run_in_background,
  toolUseContext
}: AgentRunModeDeps) {
  const metadata = {
    prompt,
    resolvedAgentModel,
    isBuiltInAgent: isBuiltInAgent(selectedAgent),
    startTime,
    agentType: selectedAgent.agentType,
    // Provisional; overwritten with the authoritative shouldRunAsync below
    // (which also covers coordinator/fork/auto-background) so telemetry can't
    // diverge from how the agent actually ran.
    isAsync: (run_in_background === true || selectedAgent.background === true) && !isBackgroundTasksDisabled
  };

  // Use inline env check instead of coordinatorModule to avoid circular
  // dependency issues during test module loading.
  const isCoordinator = feature('COORDINATOR_MODE') ? isEnvTruthy(process.env.CLAUDIN_COORDINATOR_MODE) : false;

  // Fork subagents inherit the parent's context/cache but are NOT forced
  // async — execution mode (inline vs background) is governed independently by
  // run_in_background / the auto-background toggle below.
  //
  // Headless (-p) has no TUI loop to drain <task-notification> re-entry, so
  // *implicit* auto-background would orphan the agent (and a forked agent that
  // never drains also loses its shared-cache payoff). Suppress only the
  // implicit toggle in non-interactive sessions → forks run inline there,
  // matching the "inherit context+cache, drain in-process" contract. Explicit
  // opt-ins (run_in_background, agent.background) and coordinator/proactive
  // re-entry stay honored — those have their own drain paths.
  //
  // allowsImplicitAutoBackground keeps two spawns inline regardless of the
  // toggle: an explicit `run_in_background: false`, and the one-shot
  // built-ins whose whole contract is handing a report back mid-turn.
  //
  // Inside a sub-agent every spawn runs inline (ownsBackgroundAgents): no
  // term below may make it async, the 120s timer included.
  const ownsBackground = ownsBackgroundAgents(toolUseContext.agentId);
  const implicitBackgroundAllowed = ownsBackground && allowsImplicitAutoBackground(run_in_background, selectedAgent.agentType);
  const autoBackgroundImplicit =
    implicitBackgroundAllowed &&
    isAutoBackgroundAgentsEnabled() &&
    !getIsNonInteractiveSession();
  const shouldRunAsync = ownsBackground && (run_in_background === true || selectedAgent.background === true || isCoordinator || autoBackgroundImplicit) && !isBackgroundTasksDisabled;
  // Keep telemetry's isAsync truthful to how the agent actually ran.
  metadata.isAsync = shouldRunAsync;
  return {
    metadata,
    isCoordinator,
    implicitBackgroundAllowed,
    shouldRunAsync
  };
}

type AgentCallPrompt = Awaited<ReturnType<typeof buildAgentCallPrompt>>;

type AgentRunDeps = {
  appState: AppState;
  selectedAgent: AgentDefinition;
  effectiveIsolation: AgentDefinition['isolation'];
  isolation: AgentToolInput['isolation'];
  promptMessages: AgentCallPrompt['promptMessages'];
  isForkPath: boolean;
  toolUseContext: ToolUseContext;
  canUseTool: CanUseToolFn;
  shouldRunAsync: boolean;
  model: AgentToolInput['model'];
  forkParentSystemPrompt: AgentCallPrompt['forkParentSystemPrompt'];
  enhancedSystemPrompt: AgentCallPrompt['enhancedSystemPrompt'];
  cwd: AgentToolInput['cwd'];
  description: string;
  readOnly: AgentToolInput['readOnly'];
  requestedEffort: AgentToolInput['effort'];
  name: AgentToolInput['name'];
};

export async function prepareAgentRun({
  appState,
  selectedAgent,
  effectiveIsolation,
  isolation,
  promptMessages,
  isForkPath,
  toolUseContext,
  canUseTool,
  shouldRunAsync,
  model,
  forkParentSystemPrompt,
  enhancedSystemPrompt,
  cwd,
  description,
  readOnly,
  requestedEffort,
  name
}: AgentRunDeps) {
  // Assemble the worker's tool pool independently of the parent's.
  // Workers always get their tools from assembleToolPool with their own
  // permission mode, so they aren't affected by the parent's tool
  // restrictions. This is computed here so that runAgent doesn't need to
  // import from tools.ts (which would create a circular dependency).
  const workerPermissionContext = {
    ...appState.toolPermissionContext,
    mode: selectedAgent.permissionMode ?? 'acceptEdits'
  };
  const workerTools = assembleToolPool(workerPermissionContext, appState.mcp.tools);

  // Create a stable agent ID early so it can be used for worktree slug
  const earlyAgentId = createAgentId();

  // Set up worktree isolation if requested
  let worktreeInfo: {
    worktreePath: string;
    worktreeBranch?: string;
    headCommit?: string;
    gitRoot?: string;
    hookBased?: boolean;
  } | null = null;
  if (effectiveIsolation === 'worktree') {
    const slug = `agent-${earlyAgentId.slice(0, 8)}`;
    try {
      worktreeInfo = await createAgentWorktree(slug);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('Cannot create agent worktree: not in a git repository')) {
        if (isolation === 'worktree') {
          throw error;
        }
        logForDebugging('Agent worktree isolation unavailable outside a git repository; falling back to the current working directory.');
      } else {
        throw error;
      }
    }
  }

  // Fork + worktree: inject a notice telling the child to translate paths
  // and re-read potentially stale files. Appended after the fork directive
  // so it appears as the most recent guidance the child sees. A NAMED agent
  // in a worktree gets the shorter notice — it has no inherited context to
  // translate, but it does need the isolation scope and the shared-stash
  // warning, which no other part of its prompt carries.
  if (worktreeInfo) {
    promptMessages.push(createUserMessage({
      content: isForkPath
        ? buildWorktreeNotice(getCwd(), worktreeInfo.worktreePath)
        : buildAgentWorktreeNotice(worktreeInfo.worktreePath)
    }));
  }
  // Propagate the parent's plan slug so nested AgentTool calls (A → B → C)
  // can inject the original dossier without each level re-resolving via
  // getPlan()/getPlanSlug() against its own session id. When this caller
  // is itself running inside a sub-agent, the slug was registered by
  // runAgent on toolUseContext.agentId; otherwise we read the main thread's
  // active plan directly.
  const parentPlanSlug = toolUseContext.agentId
    ? getAgentPlanSlug(toolUseContext.agentId)
    : getPlan() !== null
      ? getPlanSlug()
      : undefined;
  const runAgentParams: Parameters<typeof runAgent>[0] = {
    agentDefinition: selectedAgent,
    promptMessages,
    toolUseContext,
    canUseTool,
    isAsync: shouldRunAsync,
    querySource: toolUseContext.options.querySource ?? getQuerySourceForAgent(selectedAgent.agentType, isBuiltInAgent(selectedAgent)),
    model: isForkPath ? undefined : model,
    inheritedPlanSlug: parentPlanSlug,
    // Fork path: pass parent's system prompt AND parent's exact tool
    // array (cache-identical prefix). workerTools is rebuilt under
    // permissionMode 'bubble' which differs from the parent's mode, so
    // its tool-def serialization diverges and breaks cache at the first
    // differing tool. useExactTools also inherits the parent's
    // thinkingConfig and isNonInteractiveSession (see runAgent.ts).
    //
    // Normal path: when a cwd override is in effect (worktree isolation
    // or explicit cwd), skip the pre-built system prompt so runAgent's
    // buildAgentSystemPrompt() runs inside wrapWithCwd where getCwd()
    // returns the override path.
    override: isForkPath ? {
      systemPrompt: forkParentSystemPrompt
    } : enhancedSystemPrompt && !worktreeInfo && !cwd ? {
      systemPrompt: asSystemPrompt(enhancedSystemPrompt)
    } : undefined,
    availableTools: isForkPath ? toolUseContext.options.tools : workerTools,
    // Pass parent conversation when the fork-subagent path needs full
    // context. useExactTools inherits thinkingConfig (runAgent.ts:624).
    forkContextMessages: isForkPath ? toolUseContext.messages : undefined,
    ...(isForkPath && {
      useExactTools: true
    }),
    worktreePath: worktreeInfo?.worktreePath,
    description,
    // A fork ignores readOnly, so there is nothing to re-apply on its resume.
    readOnly: readOnly === true && !isForkPath,
    // Nor effort: a fork runs at the parent's.
    effort: isForkPath ? undefined : requestedEffort,
    agentName: name,
  };

  // Helper to wrap execution with a cwd override: explicit cwd arg (KAIROS)
  // takes precedence over worktree isolation path.
  const cwdOverridePath = cwd ?? worktreeInfo?.worktreePath;
  const wrapWithCwd = <T,>(fn: () => T): T => cwdOverridePath ? runWithCwdOverride(cwdOverridePath, fn) : fn();

  // Helper to clean up worktree after agent completes
  const cleanupWorktreeIfNeeded = async (): Promise<{
    worktreePath?: string;
    worktreeBranch?: string;
  }> => {
    if (!worktreeInfo) return {};
    const {
      worktreePath,
      worktreeBranch,
      headCommit,
      gitRoot,
      hookBased
    } = worktreeInfo;
    // Null out to make idempotent — guards against double-call if code
    // between cleanup and end of try throws into catch
    worktreeInfo = null;
    if (hookBased) {
      // Hook-based worktrees are always kept since we can't detect VCS changes
      logForDebugging(`Hook-based agent worktree kept at: ${worktreePath}`);
      return {
        worktreePath
      };
    }
    if (headCommit) {
      const changed = await hasWorktreeChanges(worktreePath, headCommit);
      if (!changed) {
        await removeAgentWorktree(worktreePath, worktreeBranch, gitRoot);
        // Drop any getPlansDirectory() cache entry keyed on this worktree's
        // path — it's now deleted, so a later subagent run that reuses the
        // same deterministic worktree path (same slug) must not be served
        // a stale plans-dir path for a directory that no longer exists.
        getPlansDirectory.cache.clear?.();
        // Clear worktreePath from metadata so resume doesn't try to use
        // a deleted directory. Fire-and-forget to match runAgent's
        // writeAgentMetadata handling.
        void writeAgentMetadata(asAgentId(earlyAgentId), {
          agentType: selectedAgent.agentType,
          description
        }).catch(_err => logForDebugging(`Failed to clear worktree metadata: ${_err}`));
        return {};
      }
    }
    logForDebugging(`Agent worktree has changes, keeping: ${worktreePath}`);
    return {
      worktreePath,
      worktreeBranch
    };
  };
  return {
    earlyAgentId,
    runAgentParams,
    wrapWithCwd,
    cleanupWorktreeIfNeeded
  };
}
