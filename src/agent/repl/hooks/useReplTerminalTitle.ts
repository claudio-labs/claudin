// The terminal title (session, agent or Haiku title), moved out of REPL.tsx and called where it stood.
import { useRef, useState } from 'react';
import { getSessionId } from 'src/platform/bootstrap/state.js';
import { getCurrentSessionTitle } from 'src/sessions/sessionStorage.js';
import { useAppState } from 'src/terminal/state/AppState.js';
import type { Message as MessageType } from 'src/shared/types/message.js';
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js';

type ReplTerminalTitleDeps = {
  initialMessages: MessageType[] | undefined;
  mainThreadAgentDefinition: AgentDefinition | undefined;
};

export function useReplTerminalTitle({
  initialMessages,
  mainThreadAgentDefinition
}: ReplTerminalTitleDeps) {
  // -- Terminal title management
  // Session title (set via /rename or restored on resume) wins over
  // the agent name, which wins over the Haiku-extracted topic;
  // all fall back to the product name.
  const terminalTitleFromRename = useAppState(s => s.settings.terminalTitleFromRename) !== false;
  const sessionTitle = terminalTitleFromRename ? getCurrentSessionTitle(getSessionId()) : undefined;
  const [haikuTitle, setHaikuTitle] = useState<string>();
  // Gates the one-shot Haiku call that generates the tab title. Seeded true
  // on resume (initialMessages present) so we don't re-title a resumed
  // session from mid-conversation context.
  const haikuTitleAttemptedRef = useRef((initialMessages?.length ?? 0) > 0);
  const agentTitle = mainThreadAgentDefinition?.agentType;
  const terminalTitle = sessionTitle ?? agentTitle ?? haikuTitle ?? 'Claudin';
  return {
    sessionTitle,
    setHaikuTitle,
    haikuTitleAttemptedRef,
    agentTitle,
    terminalTitle
  };
}
