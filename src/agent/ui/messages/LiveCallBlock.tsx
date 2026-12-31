import * as React from 'react';
import { type LiveCall, saysHint } from 'src/agent/ui/messages/liveCall.js';
import { getToolRowIcons } from 'src/agent/ui/messages/toolRowIcons.js';
import { ToolStatusIcon } from 'src/agent/ui/ToolStatusIcon.js';
import { ToolUseLoader } from 'src/agent/ui/ToolUseLoader.js';
import { getDisplayPath } from 'src/shared/fs/file.js';
import { formatDuration, truncate } from 'src/shared/text/format.js';
import { plural } from 'src/shared/text/stringUtils.js';
import type { WriteFileStat } from 'src/shared/types/message.js';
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

function Clock({
  seconds
}: {
  seconds: number;
}): React.ReactNode {
  return seconds < MIN_SECONDS ? null : <Text dimColor> · {formatDuration(seconds * 1000)}</Text>;
}

/**
 * Live ` · 1m 9s` after what the call is doing. It ticks on its own, so it
 * survives a quiet call; what the last tick reported only moves its start back.
 * Mounted by the call's first tick, never by its row: a call can sit there
 * behind a permission prompt without having started. Keyed by call, or it would
 * carry one call's time over to the next.
 */
function LiveClock({
  reportedSeconds
}: {
  reportedSeconds: number;
}): React.ReactNode {
  return <Clock seconds={useAnchoredElapsedSeconds(reportedSeconds)} />;
}

/**
 * `  +4 −1`, for the end of a line. A zero side is dropped: "+146" alone reads
 * better than "+146 −0", and a delete-only change shows just "−12".
 */
export function WriteTotals({
  additions,
  deletions
}: Pick<WriteFileStat, 'additions' | 'deletions'>): React.ReactNode {
  if (additions === 0 && deletions === 0) return null;
  return <Text>
      {'  '}
      {additions > 0 && <Text color="diffAddedWord">+{additions}</Text>}
      {additions > 0 && deletions > 0 && ' '}
      {deletions > 0 && <Text color="diffRemovedWord">−{deletions}</Text>}
    </Text>;
}

/** A line under the group's own: a 4-wide gutter for the ⎿, so what wraps stays indented under it. */
function HintRow({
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
 * What an open group shows: the call that runs, or the last one that ended
 * while the model has not started another.
 *
 *   ● Running the test suite · 12s
 *     ⎿ $ npm test (23 lines)
 *       ✓ src/agent/tools/collapseReadSearch.test.ts
 *
 *   ● Running the test suite · 45s · failed
 *     ⎿ $ npm test (118 lines)
 */
export function LiveCallBlock({
  call,
  isQueued,
  written
}: {
  call: LiveCall;
  isQueued: boolean;
  /** The file it wrote. */
  written?: WriteFileStat;
}): React.ReactNode {
  const {
    columns
  } = useTerminalSize();
  const nerdFont = useNerdFontGlyphs();
  const isAllowed = useAppStateMaybeOutsideOfProvider(pendingWorkerToolUseId) !== call.id;
  const failure = call.ended?.failure;
  const ending = call.ended && (failure ?? 'done');
  const notBegun = ending !== undefined ? undefined : !isAllowed ? NOT_ALLOWED_YET : isQueued ? QUEUED : undefined;
  const icon = call.tool && getToolRowIcons(call.tool, call.input, nerdFont).toolIcon;
  // The phrase gives way to what follows it.
  const after = notBegun?.length ?? CLOCK_COLUMNS + (ending === undefined ? 0 : ` · ${ending}`.length);
  const phrase = truncate(call.activity, columns - DOT_COLUMNS - after, true);
  const lines = call.totalLines ? ` (${call.totalLines} ${plural(call.totalLines, 'line')})` : '';
  const hint = call.hint !== undefined && (lines !== '' || !saysHint(phrase, call.hint)) ? call.hint : undefined;
  return <>
      <Box flexDirection="row">
        {icon ? <ToolStatusIcon icon={icon} status={ending === undefined ? 'running' : failure ? 'error' : 'done'} /> : <ToolUseLoader shouldAnimate={ending === undefined} isUnresolved={ending === undefined} isError={failure !== undefined} />}
        <Text dimColor={ending !== undefined}>
          {phrase}
          {notBegun !== undefined && <Text dimColor>{notBegun}</Text>}
          {notBegun === undefined && call.elapsedSeconds !== undefined && (ending === undefined ? <LiveClock key={call.id} reportedSeconds={call.elapsedSeconds} /> : <Clock seconds={call.elapsedSeconds} />)}
          {ending !== undefined && <>
              {' · '}
              <Text color={failure ? 'error' : undefined}>{ending}</Text>
            </>}
        </Text>
      </Box>
      {(hint !== undefined || call.lastLine !== undefined || written !== undefined) && <HintRow>
          {hint !== undefined && <Text dimColor>{hint}{lines}</Text>}
          {call.lastLine !== undefined && <Text dimColor wrap="truncate-end">{call.lastLine}</Text>}
          {/* A symbol renamed in place ('S') is a plain change on disk, so it takes git's letter for that. */}
          {written !== undefined && <Text dimColor>
              {written.kind === 'S' ? 'M' : written.kind} {getDisplayPath(written.path)}
              <WriteTotals additions={written.additions} deletions={written.deletions} />
            </Text>}
        </HintRow>}
    </>;
}
