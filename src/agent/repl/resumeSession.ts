// Extracted from `src/agent/repl/REPL.tsx` as part of ROADMAP item 11e (split of
// the monolithic REPL component). This module owns the resume-from-log flow
// previously expressed as an inline `useCallback` inside REPL.tsx. The shape
// of the inline callback is preserved verbatim — only deps that used to live
// in the enclosing closure are now passed via the `deps` parameter so the
// function stays pure-ish and testable.
//
// The caller (REPL.tsx) still wraps the call in `useCallback` so the
// resulting function identity matches the previous behavior — the export
// from `useToolUseContext`/store contracts that referenced `resume` keep
// the same dependency footprint.

import { feature } from 'bun:bundle'
import { dirname } from 'path'
import type { UUID } from 'crypto'
import type { MutableRefObject } from 'react'

import { asSessionId } from 'src/shared/types/ids.js'
import { type ResumeEntrypoint } from 'src/commands/commands.js'
import type { LogOption } from 'src/shared/types/logs.js'
import type { AgentDefinition, AgentDefinitionsResult } from 'src/tools/AgentTool/loadAgentsDir.js'
import type { AppStateStore } from 'src/terminal/state/AppStateStore.js'
import type { SetAppState } from 'src/agent/messageQueueManager.js'
import type { Message as MessageType } from 'src/shared/types/message.js'

import { deserializeMessages } from 'src/sessions/conversationRecovery.js'
import { createSystemMessage } from 'src/agent/messages/messages.js'
import { processSessionStartHooks } from 'src/sessions/sessionStart.js'
import { executeSessionEndHooks, getSessionEndHookTimeoutMs } from 'src/platform/lifecycleHooks/hooks.js'
import { copyPlanForFork, copyPlanForResume } from 'src/agent/plans/plans.js'
import {
  computeStandaloneAgentContext,
  exitRestoredWorktree,
  restoreAgentFromSession,
  restoreSessionStateFromLog,
  restoreWorktreeForResume,
} from 'src/sessions/sessionRestore.js'
import { updateSessionName } from 'src/sessions/concurrentSessions.js'
import { copyFileHistoryForResume } from 'src/shared/fs/fileHistory.js'
import {
  adoptResumedSessionFile,
  clearSessionMetadata,
  resetSessionFilePointer,
  restoreSessionMetadata,
  saveWorktreeState,
  stampSessionMetadata,
} from 'src/sessions/sessionStorage.js'
import { restoreRemoteAgentTasks } from 'src/agent/tasks/RemoteAgentTask/RemoteAgentTask.js'
import { relinkRunningAgentOutputs } from 'src/agent/tasks/LocalAgentTask/LocalAgentTask.js'
import { getCurrentWorktreeSession } from 'src/vcs/git/worktree.js'
import { restoreClippedState, snapshotClippedState } from 'src/agent/compact/stableStubState.js'
import {
  getOriginalCwd,
  getSessionId,
  switchSession,
} from 'src/platform/bootstrap/state.js'
import {
  getStoredSessionCosts,
  resetCostState,
  restoreCostStateForResume,
  restoreStoredSessionCosts,
  saveCurrentSessionCosts,
} from 'src/agent/cost-tracker.js'

/**
 * Dependencies required by `resumeSession`. The REPL component closes over
 * these in its own scope; the extraction surfaces them as an explicit object
 * so callers must hand each one in. Treat this interface as the contract
 * between REPL.tsx and the resume flow.
 */
export interface ResumeSessionDeps {
  // App state / store
  setAppState: SetAppState
  store: AppStateStore

  // Agent state
  mainThreadAgentDefinition: AgentDefinition | undefined
  initialMainThreadAgentDefinition: AgentDefinition | undefined
  agentDefinitions: AgentDefinitionsResult
  setMainThreadAgentDefinition: (def: AgentDefinition | undefined) => void

  // Model selection at resume time (recorded with hook event)
  mainLoopModel: string

  // Read-file state restore (closure over the readFileState ref in REPL)
  restoreReadFileState: (messages: MessageType[], cwd: string) => void

  // Query/loading lifecycle
  resetLoadingState: () => void
  setAbortController: (controller: AbortController | null) => void
  setConversationId: (id: UUID) => void

  // Title state — silenced on resume
  haikuTitleAttemptedRef: MutableRefObject<boolean>
  setHaikuTitle: (title: string | undefined) => void

  // Conversation IO
  setMessages: (action: (prev: MessageType[]) => MessageType[]) => void
  setToolJSX: (args: null) => void
  setInputValue: (value: string) => void

  // Stops the session being left: its turn, background agents and queued
  // prompts would otherwise run on into the session switched to
  // (`keepRunning` spares the agents — see ResumeSessionOptions)
  stopForegroundWork: (keepRunning?: boolean) => void
}

export interface ResumeSessionOptions {
  // The work of the session being left carries on instead of being stopped;
  // the caller has already handed its turn to a background task
  keepRunning?: boolean
}

/**
 * Resume a previous session (or fork it) into the current REPL.
 *
 * Behaviorally identical to the inline `useCallback` that lived in
 * `src/agent/repl/REPL.tsx` before Etapa 3 of the split — the order of side
 * effects (hooks, plan copy, agent restore, cost swap, session switch,
 * worktree, message hydrate) is preserved
 * verbatim. Do not reorder without revalidating against the resume baseline
 * snapshot.
 */
export async function resumeSession(
  sessionId: UUID,
  log: LogOption,
  entrypoint: ResumeEntrypoint,
  deps: ResumeSessionDeps,
  options: ResumeSessionOptions = {},
): Promise<void> {
  const {
    setAppState,
    store,
    mainThreadAgentDefinition,
    initialMainThreadAgentDefinition,
    agentDefinitions,
    setMainThreadAgentDefinition,
    mainLoopModel,
    restoreReadFileState,
    resetLoadingState,
    setAbortController,
    setConversationId,
    haikuTitleAttemptedRef,
    setHaikuTitle,
    setMessages,
    setToolJSX,
    setInputValue,
    stopForegroundWork,
  } = deps

  const resumeStart = performance.now()
  try {
    // A branch continues this same conversation, so what it has running
    // carries over; any other switch leaves it behind.
    if (entrypoint !== 'fork') stopForegroundWork(options.keepRunning)

    // Deserialize messages to properly clean up the conversation
    // This filters unresolved tool uses and adds a synthetic assistant message if needed
    const messages = deserializeMessages(log.messages)

    // Match coordinator/normal mode to the resumed session
    if (feature('COORDINATOR_MODE')) {
      /* eslint-disable @typescript-eslint/no-require-imports */
      const coordinatorModule = require('src/agent/coordinator/coordinatorMode.js') as typeof import('src/agent/coordinator/coordinatorMode.js')
      /* eslint-enable @typescript-eslint/no-require-imports */
      const warning = coordinatorModule.matchSessionMode(log.mode)
      if (warning) {
        // Re-derive agent definitions after mode switch so built-in agents
        // reflect the new coordinator/normal mode
        /* eslint-disable @typescript-eslint/no-require-imports */
        const {
          getAgentDefinitionsWithOverrides,
          getActiveAgentsFromList,
        } = require('src/tools/AgentTool/loadAgentsDir.js') as typeof import('src/tools/AgentTool/loadAgentsDir.js')
        /* eslint-enable @typescript-eslint/no-require-imports */
        getAgentDefinitionsWithOverrides.cache.clear?.()
        const freshAgentDefs = await getAgentDefinitionsWithOverrides(getOriginalCwd())
        setAppState(prev => ({
          ...prev,
          agentDefinitions: {
            ...freshAgentDefs,
            allAgents: freshAgentDefs.allAgents,
            activeAgents: getActiveAgentsFromList(freshAgentDefs.allAgents),
          },
        }))
        messages.push(createSystemMessage(warning, 'warning'))
      }
    }

    // Fire SessionEnd hooks for the current session before starting the
    // resumed one, mirroring the /clear flow in conversation.ts.
    const sessionEndTimeoutMs = getSessionEndHookTimeoutMs()
    await executeSessionEndHooks('resume', {
      getAppState: () => store.getState(),
      setAppState,
      signal: AbortSignal.timeout(sessionEndTimeoutMs),
      timeoutMs: sessionEndTimeoutMs,
    })

    // Process session start hooks for resume
    const hookMessages = await processSessionStartHooks('resume', {
      sessionId,
      agentType: mainThreadAgentDefinition?.agentType,
      model: mainLoopModel,
    })

    // Append hook messages to the conversation
    messages.push(...hookMessages)
    // For forks, generate a new plan slug and copy the plan content so the
    // original and forked sessions don't clobber each other's plan files.
    // For regular resumes, reuse the original session's plan slug.
    if (entrypoint === 'fork') {
      void copyPlanForFork(log, asSessionId(sessionId))
    } else {
      void copyPlanForResume(log, asSessionId(sessionId))
    }

    // Restore file history and attribution state from the resumed conversation
    restoreSessionStateFromLog(log, setAppState)
    if (log.fileHistorySnapshots) {
      void copyFileHistoryForResume(log)
    }

    // Restore agent setting from the resumed conversation
    // Always reset to the new session's values (or clear if none),
    // matching the standaloneAgentContext pattern below
    const {
      agentDefinition: restoredAgent,
    } = restoreAgentFromSession(log.agentSetting, initialMainThreadAgentDefinition, agentDefinitions)
    setMainThreadAgentDefinition(restoredAgent)
    setAppState(prev => ({
      ...prev,
      agent: restoredAgent?.agentType,
    }))

    // Restore standalone agent context from the resumed conversation
    // Always reset to the new session's values (or clear if none)
    setAppState(prev => ({
      ...prev,
      standaloneAgentContext: computeStandaloneAgentContext(log.agentName, log.agentColor),
    }))
    void updateSessionName(log.agentName)

    // Restore read file state from the message history
    restoreReadFileState(messages, log.projectPath ?? getOriginalCwd())

    // Clear any active loading state (no queryId since we're not in a query)
    resetLoadingState()
    setAbortController(null)
    setConversationId(sessionId)

    // Get target session's costs BEFORE saving current session
    // (saveCurrentSessionCosts overwrites the config, so we need to read first)
    const targetSessionCosts = getStoredSessionCosts(sessionId)

    // Stamp the session being left the way its exit would, title and tag then
    // costs, before switching away from it
    await stampSessionMetadata()
    saveCurrentSessionCosts()

    // Reset cost state for clean slate before restoring target session
    resetCostState()

    // A branch sends the history it was cut from, so it keeps that session's
    // stubs; taken before the switch, which drops the session being left.
    const branchClips = entrypoint === 'fork' ? snapshotClippedState(getSessionId()) : undefined

    // Switch session (id + project dir atomically). fullPath may point to
    // a different project (cross-worktree, /branch); null derives from
    // current originalCwd.
    switchSession(asSessionId(sessionId), log.fullPath ? dirname(log.fullPath) : null)
    // Rename asciicast recording to match the resumed session ID
    const {
      renameRecordingForSession,
    } = await import('src/terminal/image/asciicast.js')
    await renameRecordingForSession()
    await resetSessionFilePointer()
    // Background agents still running write under the session switched to
    // from here on; their output links follow.
    void relinkRunningAgentOutputs(store.getState().tasks)

    // Clear then restore session metadata so it's re-appended on exit via
    // reAppendSessionMetadata. clearSessionMetadata must be called first:
    // restoreSessionMetadata only sets-if-truthy, so without the clear,
    // a session without an agent name would inherit the previous session's
    // cached name and write it to the wrong transcript on first message.
    clearSessionMetadata()
    restoreSessionMetadata(log)
    // Resumed sessions shouldn't re-title from mid-conversation context
    // (same reasoning as the useRef seed), and the previous session's
    // Haiku title shouldn't carry over.
    haikuTitleAttemptedRef.current = true
    setHaikuTitle(undefined)

    // Exit any worktree a prior /resume entered, then cd into the one
    // this session was in. Without the exit, resuming from worktree B
    // to non-worktree C leaves cwd/currentWorktreeSession stale;
    // resuming B→C where C is also a worktree fails entirely
    // (getCurrentWorktreeSession guard blocks the switch).
    //
    // Skipped for /branch: forkLog doesn't carry worktreeSession, so
    // this would kick the user out of a worktree they're still working
    // in. Same fork skip as processResumedConversation for the adopt —
    // fork materializes its own file via recordTranscript on REPL mount.
    if (entrypoint !== 'fork') {
      exitRestoredWorktree()
      const worktreeWarning = restoreWorktreeForResume(log.worktreeSession)
      if (worktreeWarning) messages.push(createSystemMessage(worktreeWarning, 'warning'))
      adoptResumedSessionFile()
      void restoreRemoteAgentTasks({
        abortController: new AbortController(),
        getAppState: () => store.getState(),
        setAppState,
      })
    } else {
      // Fork: same re-persist as /clear (conversation.ts). The clear
      // above wiped currentSessionWorktree, forkLog doesn't carry it,
      // and the process is still in the same worktree.
      const ws = getCurrentWorktreeSession()
      if (ws) saveWorktreeState(ws)
    }

    // Persist the current mode so future resumes know what mode this session was in
    if (feature('COORDINATOR_MODE')) {
      /* eslint-disable @typescript-eslint/no-require-imports */
      const {
        saveMode,
      } = require('src/sessions/sessionStorage.js')
      const {
        isCoordinatorMode,
      } = require('src/agent/coordinator/coordinatorMode.js') as typeof import('src/agent/coordinator/coordinatorMode.js')
      /* eslint-enable @typescript-eslint/no-require-imports */
      saveMode(isCoordinatorMode() ? 'coordinator' : 'normal')
    }

    // Restore the target session's costs from the best source it has: its
    // cost-state entry, else the project-config slot as read above (the save
    // has since put the session being left into it), else a replay of its
    // messages. The counters are then the session's whole cost, so its exit
    // may stamp them. A branch restores nothing, as in Claude Code — the
    // messages it copied were paid for by its source — and the reset after
    // its switch makes that zero the branch's own.
    if (entrypoint === 'fork') {
      resetCostState()
    } else {
      restoreCostStateForResume(
        sessionId,
        { costState: log.costState, messages },
        {
          restoreFromProjectConfig: () => {
            if (!targetSessionCosts) return false
            restoreStoredSessionCosts(targetSessionCosts)
            return true
          },
        },
      )
    }

    // The clipped set the session's last process sent — or, for a branch,
    // the one it was cut with — so the next request re-sends the same stubs.
    restoreClippedState(branchClips ?? log.clipState, sessionId)

    // Reset messages to the provided initial messages
    // Use a callback to ensure we're not dependent on stale state
    setMessages(() => messages)

    // Clear any active tool JSX
    setToolJSX(null)

    // Clear input to ensure no residual state
    setInputValue('')
  } catch (error) {
    throw error
  }
}
