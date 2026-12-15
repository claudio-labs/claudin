// onAgentSubmit, the prompt typed while viewing a teammate's or agent's transcript, moved out of REPL.tsx and called where it stood.
import { useCallback } from 'react';
import type { PromptInputHelpers } from 'src/agent/handlePromptSubmit.js';
import { createUserMessage } from 'src/agent/messages/messages.js';
import type { useToolUseContext } from 'src/agent/repl/controllers/useToolUseContext.js';
import { injectUserMessageToTeammate } from 'src/agent/tasks/InProcessTeammateTask/InProcessTeammateTask.js';
import type { InProcessTeammateTaskState } from 'src/agent/tasks/InProcessTeammateTask/types.js';
import { isLocalAgentTask, queuePendingMessage, appendMessageToLocalAgent, type LocalAgentTaskState } from 'src/agent/tasks/LocalAgentTask/LocalAgentTask.js';
import { logForDebugging } from 'src/shared/debug.js';
import { errorMessage } from 'src/shared/errors.js';
import type { Message as MessageType } from 'src/shared/types/message.js';
import type { useNotifications } from 'src/terminal/contexts/notifications.js';
import { Text } from 'src/terminal/ink.js';
import type { useSetAppState } from 'src/terminal/state/AppState.js';
import { resumeAgentBackground } from 'src/tools/AgentTool/resumeAgent.js';

type OnAgentSubmitDeps = {
  setAppState: ReturnType<typeof useSetAppState>;
  setInputValue: (value: string) => void;
  getToolUseContext: ReturnType<typeof useToolUseContext>['getToolUseContext'];
  canUseTool: ReturnType<typeof useToolUseContext>['canUseTool'];
  mainLoopModel: string;
  addNotification: ReturnType<typeof useNotifications>['addNotification'];
  messagesRef: React.RefObject<MessageType[]>;
};

export function useOnAgentSubmit({
  setAppState,
  setInputValue,
  getToolUseContext,
  canUseTool,
  mainLoopModel,
  addNotification,
  messagesRef
}: OnAgentSubmitDeps) {
  // Callback for when user submits input while viewing a teammate's transcript
  const onAgentSubmit = useCallback(async (input: string, task: InProcessTeammateTaskState | LocalAgentTaskState, helpers: PromptInputHelpers) => {
    if (isLocalAgentTask(task)) {
      appendMessageToLocalAgent(task.id, createUserMessage({
        content: input
      }), setAppState);
      if (task.status === 'running') {
        queuePendingMessage(task.id, input, setAppState);
      } else {
        void resumeAgentBackground({
          agentId: task.id,
          prompt: input,
          toolUseContext: getToolUseContext(messagesRef.current, [], new AbortController(), mainLoopModel),
          canUseTool
        }).catch(err => {
          logForDebugging(`resumeAgentBackground failed: ${errorMessage(err)}`);
          addNotification({
            key: `resume-agent-failed-${task.id}`,
            jsx: <Text color="error">
              Failed to resume agent: {errorMessage(err)}
            </Text>,
            priority: 'low'
          });
        });
      }
    } else {
      injectUserMessageToTeammate(task.id, input, setAppState);
    }
    setInputValue('');
    helpers.setCursorOffset(0);
    helpers.clearBuffer();
  }, [setAppState, setInputValue, getToolUseContext, canUseTool, mainLoopModel, addNotification]);
  return onAgentSubmit;
}
