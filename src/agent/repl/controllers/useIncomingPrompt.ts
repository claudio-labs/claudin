// handleIncomingPrompt, which starts a turn for a teammate message or a tasks-mode item, moved out of REPL.tsx and called where it stood.
import { useCallback } from 'react';
import { getCommandQueue } from 'src/agent/messageQueueManager.js';
import { createUserMessage } from 'src/agent/messages/messages.js';
import type { QueryGuard } from 'src/agent/QueryGuard.js';
import type { OnQuery } from 'src/agent/repl/controllers/useOnQuery.js';
import { createAbortController } from 'src/shared/abortController.js';
import type { useAppStateStore } from 'src/terminal/state/AppState.js';

type IncomingPromptDeps = {
  queryGuard: QueryGuard;
  setAbortController: React.Dispatch<React.SetStateAction<AbortController | null>>;
  onQuery: OnQuery;
  mainLoopModel: string;
  store: ReturnType<typeof useAppStateStore>;
};

export function useIncomingPrompt({
  queryGuard,
  setAbortController,
  onQuery,
  mainLoopModel,
  store
}: IncomingPromptDeps) {
  // Submits incoming prompts from teammate messages or tasks mode as new turns
  // Returns true if submission succeeded, false if a query is already running
  const handleIncomingPrompt = useCallback((content: string, options?: {
    isMeta?: boolean;
  }): boolean => {
    if (queryGuard.isActive) return false;

    // Defer to user-queued commands — user input always takes priority
    // over system messages (teammate messages, task list items, etc.)
    // Read from the module-level store at call time (not the render-time
    // snapshot) to avoid a stale closure — this callback's deps don't
    // include the queue.
    if (getCommandQueue().some(cmd => cmd.mode === 'prompt' || cmd.mode === 'bash')) {
      return false;
    }
    const newAbortController = createAbortController();
    setAbortController(newAbortController);

    // Create a user message with the formatted content (includes XML wrapper)
    const userMessage = createUserMessage({
      content,
      isMeta: options?.isMeta ? true : undefined
    });
    void onQuery([userMessage], newAbortController, true, [], mainLoopModel);
    return true;
  }, [onQuery, mainLoopModel, store]);
  return handleIncomingPrompt;
}
