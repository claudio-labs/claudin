// executeQueuedInput, which hands dequeued commands to handlePromptSubmit, moved out of REPL.tsx and called where it stood.
import { useCallback } from 'react';
import { handlePromptSubmit, type HandlePromptSubmitParams } from 'src/agent/handlePromptSubmit.js';
import { getQuerySourceForREPL } from 'src/agent/promptCategory.js';
import type { QueuedCommand } from 'src/shared/types/textInputTypes.js';

type ExecuteQueuedInputDeps = Pick<HandlePromptSubmitParams, 'queryGuard' | 'commands' | 'setToolJSX' | 'getToolUseContext' | 'messages' | 'mainLoopModel' | 'ideSelection' | 'setUserInputOnProcessing' | 'setAbortController' | 'onQuery' | 'setAppState' | 'onBeforeQuery' | 'canUseTool' | 'addNotification' | 'setMessages'> & {
  /** useDeferredHookMessages' wait for the SessionStart hook messages. */
  awaitPendingHooks: () => Promise<void>;
};

export function useExecuteQueuedInput({
  queryGuard,
  commands,
  setToolJSX,
  getToolUseContext,
  messages,
  mainLoopModel,
  ideSelection,
  setUserInputOnProcessing,
  setAbortController,
  onQuery,
  setAppState,
  onBeforeQuery,
  canUseTool,
  addNotification,
  setMessages,
  awaitPendingHooks
}: ExecuteQueuedInputDeps) {
  const executeQueuedInput = useCallback(async (queuedCommands: QueuedCommand[]) => {
    // The hook messages land at the head of the array when they resolve: a
    // request sent before them is followed by one with a new message 0, as
    // onSubmit and the initial message already wait to avoid. A missed cron
    // fire is queued at startup, inside that window.
    await awaitPendingHooks();
    await handlePromptSubmit({
      helpers: {
        setCursorOffset: () => { },
        clearBuffer: () => { },
        resetHistory: () => { }
      },
      queryGuard,
      commands,
      onInputChange: () => { },
      setPastedContents: () => { },
      setToolJSX,
      getToolUseContext,
      messages,
      mainLoopModel,
      ideSelection,
      setUserInputOnProcessing,
      setAbortController,
      onQuery,
      setAppState,
      querySource: getQuerySourceForREPL(),
      onBeforeQuery,
      canUseTool,
      addNotification,
      setMessages,
      queuedCommands
    });
  }, [queryGuard, commands, setToolJSX, getToolUseContext, messages, mainLoopModel, ideSelection, setUserInputOnProcessing, canUseTool, setAbortController, onQuery, addNotification, setAppState, onBeforeQuery, awaitPendingHooks]);
  return executeQueuedInput;
}
