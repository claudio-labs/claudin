// Scroll re-pinning and the user-scroll handler, moved out of REPL.tsx and called where they stood.
import { useCallback, useEffect } from 'react';
import { isHumanTurn } from 'src/agent/messages/messagePredicates.js';
import type { MessageActionsState } from 'src/agent/ui/messageActions.js';
import type { Message as MessageType } from 'src/shared/types/message.js';
import type { useUnseenDivider } from 'src/terminal/FullscreenLayout.js';
import { isBuddyEnabled } from 'src/terminal/buddy/feature.js';
import type { ScrollBoxHandle } from 'src/terminal/ink/components/ScrollBox.js';
import type { useSetAppState } from 'src/terminal/state/AppState.js';

// Window after a user-initiated scroll during which type-into-empty does NOT
// repin to bottom. Josh Rosen's workflow: Claude emits long output → scroll
// up to read the start → start typing → before this fix, snapped to bottom.
// https://anthropic.slack.com/archives/C07VBSHV7EV/p1773545449871739
export const RECENT_SCROLL_REPIN_WINDOW_MS = 3000;

type ReplScrollDeps = {
  scrollRef: React.RefObject<ScrollBoxHandle | null>;
  lastUserScrollTsRef: React.RefObject<number>;
  onRepin: ReturnType<typeof useUnseenDivider>['onRepin'];
  onScrollAway: ReturnType<typeof useUnseenDivider>['onScrollAway'];
  setCursor: React.Dispatch<React.SetStateAction<MessageActionsState | null>>;
  setAppState: ReturnType<typeof useSetAppState>;
  messages: MessageType[];
};

export function useReplScroll({
  scrollRef,
  lastUserScrollTsRef,
  onRepin,
  onScrollAway,
  setCursor,
  setAppState,
  messages
}: ReplScrollDeps) {
  // Re-pin scroll to bottom and clear the unseen-messages baseline. Called
  // on any user-driven return-to-live action (submit, type-into-empty,
  // overlay appear/dismiss).
  const repinScroll = useCallback(() => {
    scrollRef.current?.scrollToBottom();
    onRepin();
    setCursor(null);
  }, [onRepin, setCursor]);
  // Backstop for the submit-handler repin at onSubmit. If a buffered stdin
  // event (wheel/drag) races between handler-fire and state-commit, the
  // handler's scrollToBottom can be undone. This effect fires on the render
  // where the user's message actually lands — tied to React's commit cycle,
  // so it can't race with stdin. Keyed on lastMsg identity (not messages.length)
  // so a prepend doesn't spuriously repin.
  const lastMsg = messages.at(-1);
  const lastMsgIsHuman = lastMsg != null && isHumanTurn(lastMsg);
  useEffect(() => {
    if (lastMsgIsHuman) {
      repinScroll();
    }
  }, [lastMsgIsHuman, lastMsg, repinScroll]);
  // Compose useUnseenDivider's callbacks with the scroll-away handling.
  const composedOnScroll = useCallback((sticky: boolean, handle: ScrollBoxHandle) => {
    lastUserScrollTsRef.current = Date.now();
    if (sticky) {
      onRepin();
    } else {
      onScrollAway(handle);
      // Dismiss the companion bubble on scroll — it's absolute-positioned
      // at bottom-right and covers transcript content. Scrolling = user is
      // trying to read something under it.
      if (isBuddyEnabled()) {
        setAppState(prev => prev.companionReaction === undefined ? prev : {
          ...prev,
          companionReaction: undefined
        });
      }
    }
  }, [onRepin, onScrollAway, setAppState]);
  return {
    repinScroll,
    composedOnScroll
  };
}
