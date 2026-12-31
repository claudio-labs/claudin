import React, { useContext, useLayoutEffect, useReducer, useRef } from 'react';
import { useTerminalViewport } from 'src/terminal/ink/hooks/use-terminal-viewport.js';
import { Box } from 'src/terminal/ink.js';
import { InVirtualListContext } from 'src/agent/ui/messageActions.js';
type Props = {
  children: React.ReactNode;
};

/**
 * Freezes children when they scroll above the terminal viewport (into scrollback).
 *
 * Any content change above the viewport forces log-update.ts into a full terminal
 * reset (it cannot partially update rows that have scrolled out). For content that
 * updates on a timer — spinners, elapsed counters — this produces a reset per tick.
 *
 * When offscreen, returns the same ReactElement reference that was cached during
 * the last visible render. React's reconciler bails on identical element refs, so
 * the subtree never re-renders, producing zero diff.
 *
 * The cache is one slot deep. What the children turned into while away is drawn as
 * soon as a layout brings them back into view, and not at the next re-render: a
 * row of the transcript has none left once its calls are answered.
 */
export function OffscreenFreeze({
  children
}: Props): React.ReactNode {
  // React Compiler: reading cached.current in the return is the entire
  // freeze mechanism — memoizing this component would defeat it. Opt out.
  'use no memo';

  const inVirtualList = useContext(InVirtualListContext);
  const [ref, {
    isVisible
  }, , whenVisible] = useTerminalViewport();
  const cached = useRef(children);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  // Virtual list has no terminal scrollback — the ScrollBox clips inside the
  // viewport, so there's nothing to freeze. Freezing there also blocks
  // click-to-expand since useTerminalViewport's visibility calc can disagree
  // with the ScrollBox's virtual scroll position.
  if (isVisible || inVirtualList) {
    cached.current = children;
  }
  const isHeld = cached.current !== children;
  useLayoutEffect(() => isHeld ? whenVisible(redraw) : undefined, [isHeld, whenVisible]);
  return <Box ref={ref}>{cached.current}</Box>;
}
