// The initial-message effect, moved out of REPL.tsx and called where it stood; onSubmit arrives wrapped because REPL declares it after this call.
import { feature } from 'bun:bundle';
import type { UUID } from 'crypto';
import { useEffect, useRef } from 'react';
import { getPlanSlug, setPlanSlug } from 'src/agent/plans/plans.js';
import type { OnQuery } from 'src/agent/repl/controllers/useOnQuery.js';
import type { OnSubmit } from 'src/agent/repl/controllers/useOnSubmit.js';
import { applyPermissionUpdates } from 'src/permissions/PermissionUpdate.js';
import { stripDangerousPermissionsForAutoMode } from 'src/permissions/permissionSetup.js';
import { buildPermissionUpdates } from 'src/permissions/ui/ExitPlanModePermissionRequest/ExitPlanModePermissionRequest.js';
import { getSessionId } from 'src/platform/bootstrap/state.js';
import { createAbortController } from 'src/shared/abortController.js';
import { fileHistoryMakeSnapshot, type FileHistoryState, fileHistoryEnabled } from 'src/shared/fs/fileHistory.js';
import type { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js';
import type { Message as MessageType, UserMessage } from 'src/shared/types/message.js';
import type { useAppStateStore, useSetAppState } from 'src/terminal/state/AppState.js';
import type { AppState } from 'src/terminal/state/AppStateStore.js';
import type { Tools } from 'src/tools/Tool.js';

type InitialMessageDeps = {
  initialMessage: AppState['initialMessage'];
  isLoading: boolean;
  setMessages: (action: React.SetStateAction<MessageType[]>) => void;
  readFileState: React.RefObject<ReturnType<typeof createFileStateCacheWithSizeLimit>>;
  loadedNestedMemoryPathsRef: React.RefObject<Set<string>>;
  store: ReturnType<typeof useAppStateStore>;
  setAppState: ReturnType<typeof useSetAppState>;
  setConversationId: React.Dispatch<React.SetStateAction<UUID>>;
  haikuTitleAttemptedRef: React.RefObject<boolean>;
  setHaikuTitle: React.Dispatch<React.SetStateAction<string | undefined>>;
  bashTools: React.RefObject<Set<string>>;
  bashToolsProcessedIdx: React.RefObject<number>;
  awaitPendingHooks: () => Promise<void>;
  onSubmit: OnSubmit;
  setAbortController: React.Dispatch<React.SetStateAction<AbortController | null>>;
  onQuery: OnQuery;
  mainLoopModel: string;
  tools: Tools;
};

export function useInitialMessage({
  initialMessage,
  isLoading,
  setMessages,
  readFileState,
  loadedNestedMemoryPathsRef,
  store,
  setAppState,
  setConversationId,
  haikuTitleAttemptedRef,
  setHaikuTitle,
  bashTools,
  bashToolsProcessedIdx,
  awaitPendingHooks,
  onSubmit,
  setAbortController,
  onQuery,
  mainLoopModel,
  tools
}: InitialMessageDeps): void {
  // Handle initial message (from CLI args or plan mode exit with context clear)
  // This effect runs when isLoading becomes false and there's a pending message
  const initialMessageRef = useRef(false);
  useEffect(() => {
    const pending = initialMessage;
    if (!pending || isLoading || initialMessageRef.current) return;

    // Mark as processing to prevent re-entry
    initialMessageRef.current = true;
    async function processInitialMessage(initialMsg: NonNullable<typeof pending>) {
      // `initialMsg.message` is typed as plain UserMessage in AppStateStore,
      // but ExitPlanModePermissionRequest bolts on `planContent` when exiting
      // plan mode — same intersection Message.tsx uses for the same reason.
      const initialMsgMessage = initialMsg.message as UserMessage & { planContent?: string };
      // Clear context if requested (plan mode exit)
      if (initialMsg.clearContext) {
        // Preserve the plan slug before clearing context, so the new session
        // can access the same plan file after regenerateSessionId()
        const oldPlanSlug = initialMsgMessage.planContent ? getPlanSlug() : undefined;
        const {
          clearConversation
        } = await import('src/commands/clear/conversation.js');
        await clearConversation({
          setMessages,
          readFileState: readFileState.current,
          loadedNestedMemoryPaths: loadedNestedMemoryPathsRef.current,
          getAppState: () => store.getState(),
          setAppState,
          setConversationId
        });
        haikuTitleAttemptedRef.current = false;
        setHaikuTitle(undefined);
        bashTools.current.clear();
        bashToolsProcessedIdx.current = 0;

        // Restore the plan slug for the new session so getPlan() finds the file
        if (oldPlanSlug) {
          setPlanSlug(getSessionId(), oldPlanSlug);
        }
      }

      // Atomically: clear initial message and set permission mode and rules
      setAppState(prev => {
        // Build and apply permission updates (mode + allowedPrompts rules)
        let updatedToolPermissionContext = initialMsg.mode ? applyPermissionUpdates(prev.toolPermissionContext, buildPermissionUpdates(initialMsg.mode, initialMsg.allowedPrompts)) : prev.toolPermissionContext;
        // For auto, override the mode (buildPermissionUpdates maps
        // it to 'default' via toExternalPermissionMode) and strip dangerous rules
        if (feature('TRANSCRIPT_CLASSIFIER') && initialMsg.mode === 'auto') {
          updatedToolPermissionContext = stripDangerousPermissionsForAutoMode({
            ...updatedToolPermissionContext,
            mode: 'auto',
            prePlanMode: undefined
          });
        }
        return {
          ...prev,
          initialMessage: null,
          toolPermissionContext: updatedToolPermissionContext
        };
      });

      // Create file history snapshot for code rewind
      if (fileHistoryEnabled()) {
        void fileHistoryMakeSnapshot((updater: (prev: FileHistoryState) => FileHistoryState) => {
          setAppState(prev => ({
            ...prev,
            fileHistory: updater(prev.fileHistory)
          }));
        }, initialMsg.message.uuid);
      }

      // Ensure SessionStart hook context is available before the first API
      // call. onSubmit calls this internally but the onQuery path below
      // bypasses onSubmit — hoist here so both paths see hook messages.
      await awaitPendingHooks();

      // Route all initial prompts through onSubmit to ensure UserPromptSubmit hooks fire
      // TODO: Simplify by always routing through onSubmit once it supports
      // ContentBlockParam arrays (images) as input
      const content = initialMsg.message.message.content;

      // Route all string content through onSubmit to ensure hooks fire
      // For complex content (images, etc.), fall back to direct onQuery
      // Plan messages bypass onSubmit to preserve planContent metadata for rendering
      if (typeof content === 'string' && !initialMsgMessage.planContent) {
        // Route through onSubmit for proper processing including UserPromptSubmit hooks
        void onSubmit(content, {
          setCursorOffset: () => { },
          clearBuffer: () => { },
          resetHistory: () => { }
        });
      } else {
        // Plan messages or complex content (images, etc.) - send directly to model
        // Plan messages use onQuery to preserve planContent metadata for rendering
        // TODO: Once onSubmit supports ContentBlockParam arrays, remove this branch
        const newAbortController = createAbortController();
        setAbortController(newAbortController);
        void onQuery([initialMsg.message], newAbortController, true,
          // shouldQuery
          [],
          // additionalAllowedTools
          mainLoopModel);
      }

      // Reset ref after a delay to allow new initial messages
      setTimeout(ref => {
        ref.current = false;
      }, 100, initialMessageRef);
    }
    void processInitialMessage(pending);
  }, [initialMessage, isLoading, setMessages, setAppState, onQuery, mainLoopModel, tools]);
}
