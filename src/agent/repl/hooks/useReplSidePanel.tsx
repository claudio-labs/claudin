// The side panel beside the chat (store, keyboard focus, snapshot, node), moved out of REPL.tsx and called where it stood.
import * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Message as MessageType } from 'src/shared/types/message.js';
import type { SidePanelCtx } from 'src/terminal/contexts/sidePanelContext.js';
import { useTerminalSize } from 'src/terminal/hooks/useTerminalSize.js';
import { applyMention, type TrackedMention } from 'src/terminal/promptMention.js';
import { isFullscreenEnvEnabled, subscribeFullscreenLease } from 'src/terminal/render/fullscreen.js';
import { canSplit } from 'src/terminal/sidePanelLayout.js';
import { closeSidePanel, getSidePanelSnapshot, subscribeSidePanel } from 'src/terminal/sidePanelStore.js';

type ReplSidePanelDeps = {
  insertTextRef: React.RefObject<{
    insert: (text: string) => void;
    setInputWithCursor: (value: string, cursor: number) => void;
    cursorOffset: number;
  } | null>;
  inputValueRef: React.RefObject<string>;
  messagesRef: React.RefObject<MessageType[]>;
  isLoading: boolean;
};

export function useReplSidePanel({
  insertTextRef,
  inputValueRef,
  messagesRef,
  isLoading
}: ReplSidePanelDeps) {
  // ── side panel (a long-lived reviewer beside the chat, today only /diff) ──
  // It lives in its own store, NOT in the toolJSX slot it used to share: the
  // chat keeps running beside it, so the turn needs that slot back (a `!` bash
  // render, a dialog opened over the panel). See src/terminal/sidePanelStore.ts.
  // Nothing here reserves the query guard, which is what makes the reviewer a
  // view rather than a command that freezes the loop.
  const sidePanelState = React.useSyncExternalStore(subscribeSidePanel, getSidePanelSnapshot);
  // A view holding a fullscreen lease (the /diff panel, /explorer) turns an
  // inline session into the fullscreen layout for as long as it is up. Every
  // isFullscreenEnvEnabled() read in this tree sees the lease; subscribing
  // here is what re-renders them when it flips.
  React.useSyncExternalStore(subscribeFullscreenLease, isFullscreenEnvEnabled);
  // An inline session gets here under the lease openDiffPanel takes; where no
  // lease is to be had, the reviewer is still a local-jsx dialog rendered in
  // the scrollable region and this stays false.
  const panelOpen = sidePanelState !== null && isFullscreenEnvEnabled();
  // The panel and the prompt are both on screen, so exactly one of them owns
  // the keyboard. This state is the arbiter; see sidePanelContext.tsx. It sits
  // here because REPL also owns insertTextRef (the panel's way into the prompt
  // buffer) and gates ScrollKeybindingHandler on the same flag.
  const [sidePanelFocus, setSidePanelFocus] = useState<'panel' | 'prompt'>('prompt');
  // Every open starts on the PROMPT: the reviewer is opened to look at, and the
  // next thing you do with what you see is type about it. ctrl+→ steps in when
  // you want to navigate files. (Below the split threshold there is no prompt on
  // screen, so sidePanelCtx is null there and the panel keeps the keyboard.)
  const prevPanelOpenRef = useRef(false);
  if (prevPanelOpenRef.current !== panelOpen) {
    prevPanelOpenRef.current = panelOpen;
    if (panelOpen && sidePanelFocus !== 'prompt') setSidePanelFocus('prompt');
  }
  const sidePanelColumns = useTerminalSize().columns;
  // What the panel's last mention insert left behind, so the next one can
  // correct it in place instead of stacking a second mention (applyMention
  // decides; it only rewrites while the prompt is still untouched).
  const panelMentionRef = useRef<TrackedMention | null>(null);
  // insertTextRef is wired unconditionally (it used to ride the VOICE_MODE
  // flag, which left it null in builds without voice and silently swallowed
  // every insert).
  const sidePanelInsert = useCallback((mention: string) => {
    const handle = insertTextRef.current;
    if (!handle) return;
    const edit = applyMention(inputValueRef.current, handle.cursorOffset, mention, panelMentionRef.current);
    panelMentionRef.current = edit.tracked;
    handle.setInputWithCursor(edit.input, edit.cursor);
  }, []);
  // null below the split threshold too: in takeover mode no prompt is visible,
  // so there is nothing to hand focus to and the panel keeps the keyboard.
  const sidePanelCtx = useMemo<SidePanelCtx | null>(() => panelOpen && canSplit(sidePanelColumns) ? {
    open: true,
    focus: sidePanelFocus,
    setFocus: setSidePanelFocus,
    insertText: sidePanelInsert
  } : null, [panelOpen, sidePanelColumns, sidePanelFocus, sidePanelInsert]);
  // The panel follows the conversation without re-rendering on every streamed
  // chunk: `messages` is re-snapshotted at each turn boundary, and the same
  // edge bumps `changeNonce` so the reviewer re-reads git there. Both feed a
  // MEMOIZED element, so React bails out of the subtree in between — a
  // 1.3k-line dialog re-laying out per token is what that avoids.
  const [panelSnapshot, setPanelSnapshot] = useState<{
    messages: MessageType[];
    changeNonce: number;
  }>(() => ({
    messages: [],
    changeNonce: 0
  }));
  // Seed the snapshot when the panel opens; from then on the turn edge drives it.
  useEffect(() => {
    if (!panelOpen) return;
    setPanelSnapshot(prev => ({
      messages: messagesRef.current,
      changeNonce: prev.changeNonce
    }));
  }, [panelOpen]);
  const panelWasLoadingRef = useRef(false);
  useEffect(() => {
    if (panelWasLoadingRef.current === isLoading) return;
    panelWasLoadingRef.current = isLoading;
    // Only the falling edge: a turn that just finished is when the working tree
    // has settled and that turn's own numbers are final.
    if (isLoading) return;
    setPanelSnapshot(prev => ({
      messages: messagesRef.current,
      changeNonce: prev.changeNonce + 1
    }));
  }, [isLoading]);
  const closePanel = useCallback(() => closeSidePanel(), []);
  const panelNode = useMemo(() => {
    if (!panelOpen || sidePanelState === null) return null;
    const Panel = sidePanelState.Component;
    return <Panel messages={panelSnapshot.messages} changeNonce={panelSnapshot.changeNonce} onDone={closePanel} />;
  }, [panelOpen, sidePanelState, panelSnapshot, closePanel]);
  // Under the takeover the panel owns every row, so the prompt is hidden — the
  // same shape the command path used to get from `shouldHidePromptInput`.
  const panelTakeover = panelOpen && !canSplit(sidePanelColumns);
  return {
    panelOpen,
    sidePanelFocus,
    sidePanelCtx,
    panelNode,
    panelTakeover
  };
}
