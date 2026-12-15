// onCancel, the Esc path that stops a running turn, moved out of REPL.tsx and called where it was declared.
import { feature } from 'bun:bundle';
import { streamingTextStore } from 'src/agent/hooks/useStreamingTextStore.js';
import { createAssistantMessage } from 'src/agent/messages/messages.js';
import type { QueryGuard } from 'src/agent/QueryGuard.js';
import type { getFocusedInputDialog } from 'src/agent/repl/getFocusedInputDialog.js';
import type { ToolUseConfirm } from 'src/permissions/ui/PermissionRequest.js';
import { markTurnEnd, snapshotOutputTokensForTurn } from 'src/platform/bootstrap/state.js';
import { logForDebugging } from 'src/shared/debug.js';
import type { PromptRequest, PromptResponse } from 'src/shared/types/hooks.js';
import type { Message as MessageType } from 'src/shared/types/message.js';
import type { useMoreRight } from 'src/terminal/moreright/useMoreRight.js';
import type { SpinnerMode } from 'src/terminal/spinner/Spinner.js';

type PromptQueueItem = {
  request: PromptRequest;
  title: string;
  toolInputSummary?: string | null;
  resolve: (response: PromptResponse) => void;
  reject: (error: Error) => void;
};

type OnCancelDeps = {
  focusedInputDialog: ReturnType<typeof getFocusedInputDialog>;
  streamMode: SpinnerMode;
  queryGuard: QueryGuard;
  setMessages: (action: React.SetStateAction<MessageType[]>) => void;
  resetLoadingState: () => void;
  toolUseConfirmQueue: ToolUseConfirm[];
  setToolUseConfirmQueue: React.Dispatch<React.SetStateAction<ToolUseConfirm[]>>;
  promptQueue: PromptQueueItem[];
  setPromptQueue: React.Dispatch<React.SetStateAction<PromptQueueItem[]>>;
  abortController: AbortController | null;
  setAbortController: React.Dispatch<React.SetStateAction<AbortController | null>>;
  mrOnTurnComplete: ReturnType<typeof useMoreRight>['onTurnComplete'];
  messagesRef: React.RefObject<MessageType[]>;
};

export function useOnCancel({
  focusedInputDialog,
  streamMode,
  queryGuard,
  setMessages,
  resetLoadingState,
  toolUseConfirmQueue,
  setToolUseConfirmQueue,
  promptQueue,
  setPromptQueue,
  abortController,
  setAbortController,
  mrOnTurnComplete,
  messagesRef
}: OnCancelDeps): () => void {
  function onCancel() {
    if (focusedInputDialog === 'elicitation') {
      // Elicitation dialog handles its own Escape, and closing it shouldn't affect any loading state.
      return;
    }
    logForDebugging(`[onCancel] focusedInputDialog=${focusedInputDialog} streamMode=${streamMode}`);
    queryGuard.forceEnd();
    // Cancel path: forceEnd() bumps the generation so the stale finally's
    // end() returns false and won't accumulate — fold the partial active time
    // in here instead (idempotent if the turn already ended).
    markTurnEnd();

    // Preserve partially-streamed text so the user can read what was
    // generated before pressing Esc. Pushed before resetLoadingState clears
    // the store, and before query.ts yields the async interrupt marker,
    // giving final order [user, partial-assistant, [Request interrupted by user]].
    // store.read() is synchronous, so this captures every delta received up
    // to the keypress (the old state read lagged by up to one render frame).
    const partialStreamingText = streamingTextStore.read();
    if (partialStreamingText?.trim()) {
      setMessages(prev => [...prev, createAssistantMessage({
        content: partialStreamingText
      })]);
    }
    resetLoadingState();

    // Clear any active token budget so the backstop doesn't fire on
    // a stale budget if the query generator hasn't exited yet.
    if (feature('TOKEN_BUDGET')) {
      snapshotOutputTokensForTurn(null);
    }
    if (focusedInputDialog === 'tool-permission') {
      // Tool use confirm handles the abort signal itself
      toolUseConfirmQueue[0]?.onAbort();
      setToolUseConfirmQueue([]);
    } else if (focusedInputDialog === 'prompt') {
      // Reject all pending prompts and clear the queue
      for (const item of promptQueue) {
        item.reject(new Error('Prompt cancelled by user'));
      }
      setPromptQueue([]);
      abortController?.abort('user-cancel');
    } else {
      abortController?.abort('user-cancel');
    }

    // Clear the controller so subsequent Escape presses don't see a stale
    // aborted signal. Without this, canCancelRunningTask is false (signal
    // defined but .aborted === true), so isActive becomes false if no other
    // activating conditions hold — leaving the Escape keybinding inactive.
    setAbortController(null);

    // forceEnd() skips the finally path — fire directly (aborted=true).
    void mrOnTurnComplete(messagesRef.current, true);
  }
  return onCancel;
}
