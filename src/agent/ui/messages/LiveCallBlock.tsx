import * as React from 'react';
import { type LiveCall, saysHint } from 'src/agent/ui/messages/liveCall.js';
import { getToolRowIcons } from 'src/agent/ui/messages/toolRowIcons.js';
import { ToolStatusIcon } from 'src/agent/ui/ToolStatusIcon.js';
import { ToolUseLoader } from 'src/agent/ui/ToolUseLoader.js';
import { formatDuration, truncate } from 'src/shared/text/format.js';
import { plural } from 'src/shared/text/stringUtils.js';
import { useAnchoredElapsedSeconds } from 'src/terminal/hooks/useElapsedTime.js';
import { useTerminalSize } from 'src/terminal/hooks/useTerminalSize.js';
import { Box, Text } from 'src/terminal/ink.js';
import { type AppState, useAppStateMaybeOutsideOfProvider } from 'src/terminal/state/AppState.js';
import { useNerdFontGlyphs } from 'src/terminal/terminalFont.js';

/** Below this most calls have already finished, so a clock would only flicker. */
const MIN_SECONDS = 2;
const DOT_COLUMNS = 2;
const CLOCK_COLUMNS = ' · 59m 59s'.length;
/** In the clock's place, for a call that has not begun: behind another, or a teammate's that the leader has yet to allow. */
const QUEUED = ' · queued';
const NOT_ALLOWED_YET = ' · waiting for permission';

function pendingWorkerToolUseId(state: AppState): string | undefined {
  return state.pendingWorkerRequest?.toolUseId;
}

/**
 * Live ` · 1m 9s` after what the call is doing. It ticks on its own, so it
 * survives a quiet call; what the last tick reported only moves its start back.
 * Mounted by the call's first tick, never by its row: a call can sit there
 * streaming in, or behind a permission prompt, without having started. Keyed by
 * call, or it would carry one call's time over to the next.
 */
function LiveClock({
  reportedSeconds
}: {
  reportedSeconds: number;
}): React.ReactNode {
  const seconds = useAnchoredElapsedSeconds(reportedSeconds);
  return seconds < MIN_SECONDS ? null : <Text dimColor> · {formatDuration(seconds * 1000)}</Text>;
}

/** A line under the group's own: a 4-wide gutter for the ⎿, so what wraps stays indented under it. */
export function HintRow({
  children
}: {
  children: React.ReactNode;
}): React.ReactNode {
  return <Box flexDirection="row">
      <Box width={4} flexShrink={0}>
        <Text dimColor>{'  ⎿ '}</Text>
      </Box>
      <Box flexDirection="column" flexGrow={1}>{children}</Box>
    </Box>;
}

/**
 * What a group shows while one of its calls runs:
 *
 *   ● Running the test suite · 12s
 *     ⎿ $ npm test (23 lines)
 *       ✓ src/agent/tools/collapseReadSearch.test.ts
 */
export function LiveCallBlock({
  call,
  isQueued
}: {
  call: LiveCall;
  isQueued: boolean;
}): React.ReactNode {
  const {
    columns
  } = useTerminalSize();
  const nerdFont = useNerdFontGlyphs();
  const isAllowed = useAppStateMaybeOutsideOfProvider(pendingWorkerToolUseId) !== call.id;
  const notBegun = !isAllowed ? NOT_ALLOWED_YET : isQueued ? QUEUED : undefined;
  const icon = call.tool && getToolRowIcons(call.tool, call.input, nerdFont).toolIcon;
  // The phrase gives way to what follows it.
  const phrase = truncate(call.activity, columns - DOT_COLUMNS - (notBegun?.length ?? CLOCK_COLUMNS), true);
  const lines = call.totalLines ? ` (${call.totalLines} ${plural(call.totalLines, 'line')})` : '';
  const hint = call.hint !== undefined && (lines !== '' || !saysHint(phrase, call.hint)) ? call.hint : undefined;
  return <>
      <Box flexDirection="row">
        {icon ? <ToolStatusIcon icon={icon} status="running" /> : <ToolUseLoader shouldAnimate isUnresolved isError={false} />}
        <Text>
          {phrase}
          {notBegun !== undefined && <Text dimColor>{notBegun}</Text>}
          {notBegun === undefined && call.elapsedSeconds !== undefined && <LiveClock key={call.id} reportedSeconds={call.elapsedSeconds} />}
        </Text>
      </Box>
      {(hint !== undefined || call.lastLine !== undefined) && <HintRow>
          {hint !== undefined && <Text dimColor>{hint}{lines}</Text>}
          {call.lastLine !== undefined && <Text dimColor wrap="truncate-end">{call.lastLine}</Text>}
        </HintRow>}
    </>;
}
