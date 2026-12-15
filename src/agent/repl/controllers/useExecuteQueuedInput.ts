// executeQueuedInput, which hands dequeued commands to handlePromptSubmit, moved out of REPL.tsx and called where it stood.
import { useCallback } from 'react';
import { handlePromptSubmit, type HandlePromptSubmitParams } from 'src/agent/handlePromptSubmit.js';
import { getQuerySourceForREPL } from 'src/agent/promptCategory.js';
import type { QueuedCommand } from 'src/shared/types/textInputTypes.js';

type ExecuteQueuedInputDeps = Pick<HandlePromptSubmitParams, 'queryGuard' | 'commands' | 'setToolJSX' | 'getToolUseContext' | 'messages' | 'mainLoopModel' | 'ideSelection' | 'setUserInputOnProcessing' | 'setAbortController' | 'onQuery' | 'setAppState' | 'onBeforeQuery' | 'canUseTool' | 'addNotification' | 'setMessages'>;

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
  setMessages
}: ExecuteQueuedInputDeps) {
  const executeQueuedInput = useCallback(async (queuedCommands: QueuedCommand[]) => {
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
  }, [queryGuard, commands, setToolJSX, getToolUseContext, messages, mainLoopModel, ideSelection, setUserInputOnProcessing, canUseTool, setAbortController, onQuery, addNotification, setAppState, onBeforeQuery]);
  return executeQueuedInput;
}
