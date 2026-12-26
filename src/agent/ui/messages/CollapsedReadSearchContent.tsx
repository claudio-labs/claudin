import React, { useRef } from 'react';
import { useMinDisplayTime } from 'src/terminal/hooks/useMinDisplayTime.js';
import { Box, Text } from 'src/terminal/ink.js';
import type { Tools } from 'src/tools/Tool.js';
import type { CollapsedReadSearchGroup, WriteFileStat, WriteKind } from 'src/shared/types/message.js';
import { toolUsesOf } from 'src/agent/tools/collapseReadSearch/messageGuards.js';
import { getDisplayPath } from 'src/shared/fs/file.js';
import { formatSecondsShort } from 'src/shared/text/format.js';
import type { buildMessageLookups } from 'src/agent/messages/messages.js';
import { CtrlOToExpand } from 'src/terminal/CtrlOToExpand.js';
import { useSelectedMessageBg } from 'src/agent/ui/messageActions.js';
import { PrBadge } from 'src/platform/status/PrBadge.js';
import { McpGroupElapsedTime, mcpBatchSpan, type McpCallTiming } from 'src/tools/MCPTool/McpElapsedTime.js';
import { ToolUseLoader } from 'src/agent/ui/ToolUseLoader.js';
import { ToolStatusGlyph, type ToolIconStatus } from 'src/agent/ui/ToolStatusIcon.js';
import { formatMemoryRecallCounts } from 'src/agent/ui/messages/memoryRecallLine.js';
import { HintRow, LiveCallBlock } from 'src/agent/ui/messages/LiveCallBlock.js';
import { liveCall } from 'src/agent/ui/messages/liveCall.js';
import { type CollapsedPart, collapsedParts, type PartText } from 'src/agent/ui/messages/collapsedParts.js';
import { type CollapsedPartKind, getCollapsedPartIcons } from 'src/agent/ui/messages/toolRowIcons.js';
import { useNerdFontGlyphs } from 'src/terminal/terminalFont.js';
import { capitalize } from 'src/shared/text/stringUtils.js';

// Hold each ⤿ hint for a minimum duration so fast-completing tool calls
// (bash commands, file reads, search patterns) are actually readable instead
// of flickering past in a single frame.
const MIN_HINT_DISPLAY_MS = 700;
// Marks the throttled ⎿ line as a written file rather than hint text. A NUL
// cannot occur in a path, a pattern or a command, so the two never collide.
const WRITE_LINE_KEY = '\0write:';
// The letter the ⎿ write row carries. A symbol renamed in place ('S') is a plain
// modification on disk, so it takes git's letter for that — the header above is
// where it reads as a rename.
const ROW_LETTER: Record<WriteKind, string> = {
  A: 'A',
  M: 'M',
  D: 'D',
  R: 'R',
  S: 'M'
};
type Props = {
  message: CollapsedReadSearchGroup;
  inProgressToolUseIDs: Set<string>;
  tools: Tools;
  lookups: ReturnType<typeof buildMessageLookups>;
  /** True while a call of the group is unfinished, and between calls of a turn still going. */
  isActiveGroup?: boolean;
};

/**
 * The widest counts seen while the group runs: the debounce timer causes extra
 * re-renders at arbitrary times, and during a brief "invisible window" in the
 * streaming executor a count can dip, which causes jitter. A finished group is
 * stable, so its own counts are the truth — a call that failed has left it for
 * good, and the widest ones would keep counting it.
 */
function useSteadyCounts<K extends string>(counts: Record<K, number>, isRunning: boolean): Record<K, number> {
  const widest = useRef(counts);
  if (!isRunning) return counts;
  for (const key in counts) {
    widest.current[key] = Math.max(widest.current[key], counts[key]);
  }
  return widest.current;
}

function PartBody({
  text
}: {
  text: PartText;
}): React.ReactNode {
  if (typeof text === 'string') return text;
  return 'pr' in text ? <PrBadge number={text.pr} url={text.url} bold /> : <Text bold>{text.bold}</Text>;
}
export function CollapsedReadSearchContent({
  message,
  inProgressToolUseIDs,
  tools,
  lookups,
  isActiveGroup
}: Props): React.ReactNode {
  const bg = useSelectedMessageBg();
  const nerdFont = useNerdFontGlyphs();
  const uses = message.messages.flatMap(toolUsesOf);
  // The call the group is showing: the oldest with no result yet, whether it
  // runs, waits its turn or is still streaming in. It stays up for a moment
  // once it ends, so a fast one can be read.
  const pending = isActiveGroup ? uses.find(use => !lookups.resolvedToolUseIDs.has(use.id)) : undefined;
  const shownId = useMinDisplayTime(pending?.id, MIN_HINT_DISPLAY_MS);
  const shown = isActiveGroup ? uses.find(use => use.id === shownId) : undefined;
  // Memories recalled into context leave the badge for their own "Loaded …"
  // line below — the shape the rules batch and the MEMORY.md index line
  // already use for anything that entered context on its own.
  const recalledCounts = formatMemoryRecallCounts(message.memoryOps);

  const counts = useSteadyCounts({
    searchCount: message.searchCount,
    readCount: message.readCount,
    listCount: message.listCount,
    mcpCallCount: message.mcpCallCount ?? 0,
    bashCount: message.bashCount ?? 0
  }, isActiveGroup === true);
  // Same reason as the counters above: the group is rebuilt from scratch on
  // every render and can briefly lose entries during streaming. Keep the widest
  // list seen, so a row never disappears mid-write — but ONLY to cover a frame
  // that lost the writes entirely, and only while the group runs. A shorter
  // non-empty list is trusted, because a write can also leave a group FOR GOOD:
  // one whose result errors is pulled out to render its own failed block, and a
  // ref that never shrinks would keep counting it as edited for the rest of the
  // group's life. A finished group is stable, so its own list is the truth.
  const writeStatsRef = useRef<WriteFileStat[]>([]);
  const incomingWriteStats = message.writeFileStats ?? [];
  if (incomingWriteStats.length > 0) {
    writeStatsRef.current = incomingWriteStats;
  }
  const writeStats = isActiveGroup && incomingWriteStats.length === 0 ? writeStatsRef.current : incomingWriteStats;
  let writeAdditions = 0;
  let writeDeletions = 0;
  for (const stat of writeStats) {
    writeAdditions += stat.additions;
    writeDeletions += stat.deletions;
  }

  // While a write is the group's latest operation, the ⎿ line is that file's
  // row instead of a hint — one line replaced in place, never a growing list.
  // Both go through one throttle so a read→write→read can't flicker; the row's
  // +/− is looked up live, so it fills in when the result lands.
  const incomingLine = message.latestWriteFile !== undefined ? WRITE_LINE_KEY + message.latestWriteFile : message.latestDisplayHint;
  const displayedLine = useMinDisplayTime(incomingLine, MIN_HINT_DISPLAY_MS);
  const isWriteLine = displayedLine?.startsWith(WRITE_LINE_KEY) === true;
  const displayedHint = isWriteLine ? undefined : displayedLine;
  const displayedWrite = isWriteLine ? writeStats.find(stat => stat.path === displayedLine!.slice(WRITE_LINE_KEY.length)) : undefined;

  // While a call runs, the group says what it is doing. Between calls and once
  // it is finished, it says what has been done.
  if (shown !== undefined) {
    // One still streaming in is in no lookup yet, and is not waiting its turn.
    const isQueued = lookups.toolUseByToolUseID.has(shown.id) && !inProgressToolUseIDs.has(shown.id) && !lookups.resolvedToolUseIDs.has(shown.id);
    return <Box flexDirection="column" marginTop={1} backgroundColor={bg}>
        <LiveCallBlock call={liveCall(shown, tools, lookups.progressMessagesByToolUseID.get(shown.id), Date.now())} isQueued={isQueued} />
      </Box>;
  }

  // The MCP calls keep their own clock. Each call's last mcp_progress tick
  // carries when it started and, once it is done, how long it took — the
  // ticks replace each other, so only the last one is guaranteed to be there.
  const mcpCalls: McpCallTiming[] = [];
  if (counts.mcpCallCount > 0) {
    for (const use of uses) {
      const tick = lookups.progressMessagesByToolUseID.get(use.id)?.findLast(p => p.data.type === 'mcp_progress')?.data;
      if (tick?.type !== 'mcp_progress') continue;
      mcpCalls.push({
        tick,
        running: isActiveGroup === true && inProgressToolUseIDs.has(use.id)
      });
    }
  }
  const mcpSpan = mcpBatchSpan(mcpCalls);

  const parts = collapsedParts({
    ...message,
    ...counts,
    writeFileStats: writeStats
  }, mcpSpan);
  // Defensive: a group that counted nothing has nothing to show.
  if (parts.length === 0 && recalledCounts === undefined) {
    return null;
  }

  // On a Nerd Font every part leads with its action's icon and the line drops
  // its leading dot column. The icons carry the dot's status: they fade while
  // the group runs, like a running tool row's.
  const partIcons = getCollapsedPartIcons(nerdFont);
  const partStatus: ToolIconStatus = isActiveGroup ? 'running' : 'done';
  function partIcon(kind: CollapsedPartKind): React.ReactNode {
    return partIcons && <><ToolStatusGlyph icon={partIcons[kind]} status={partStatus} />{' '}</>;
  }

  function partText(part: CollapsedPart, index: number): React.ReactNode {
    return <Text key={part.key}>
        {index > 0 && ', '}{partIcon(part.icon)}{index === 0 ? capitalize(part.verb) : part.verb}{' '}
        {part.body.map((text, i) => <PartBody key={i} text={text} />)}
        {part.span && <McpGroupElapsedTime startedAt={part.span.startedAt} endedAt={part.span.endedAt} />}
      </Text>;
  }
  const hasWriteTotals = writeAdditions > 0 || writeDeletions > 0;
  // Every memory read is subtracted out of readCount (collapseReadSearch.ts),
  // so a group of nothing but recalls has no badge left to render. The
  // "Loaded …" line stands on its own then, exactly as a rules line does, and
  // takes over the expand hint the badge would have carried — and drops the
  // badge's top margin, so it sits flush under an attachment's Loaded line.
  const hasBadgeParts = parts.length > 0;
  return <Box flexDirection="column" marginTop={hasBadgeParts ? 1 : 0} backgroundColor={bg}>
      {hasBadgeParts && <Box flexDirection="row">
        {partIcons ? null : isActiveGroup ? <ToolUseLoader shouldAnimate isUnresolved isError={false} /> : <Box minWidth={2} />}
        <Text dimColor={!isActiveGroup}>
          {parts.map(partText)}
          {isActiveGroup && <Text key="ellipsis">…</Text>}
          {/* Kept inside this Text, not as a sibling: a row Box gives each Text
              its own column, which wraps the badge into two mangled halves. The
              parent's dim rides on top of these colors instead of replacing
              them, so a finished group reads as dim green/red. */}
          {hasWriteTotals && <Text key="write-totals">
              {'  '}
              {/* A zero side is dropped: "+146" alone reads better than
                  "+146 −0", and a delete-only group shows just "−12". */}
              {writeAdditions > 0 && <Text color="diffAddedWord">+{writeAdditions}</Text>}
              {writeAdditions > 0 && writeDeletions > 0 && ' '}
              {writeDeletions > 0 && <Text color="diffRemovedWord">−{writeDeletions}</Text>}
            </Text>} <CtrlOToExpand />
        </Text>
      </Box>}
      {recalledCounts !== undefined && <Text dimColor>
          {'  ⎿ '}Loaded <Text bold>{recalledCounts}</Text>
          {!hasBadgeParts && <>
              {' '}
              <CtrlOToExpand />
            </>}
        </Text>}
      {isActiveGroup && displayedHint !== undefined && <HintRow>
          <Text dimColor>{displayedHint}</Text>
        </HintRow>}
      {/* The latest written file, only while the group runs — a finished group is one line. */}
      {isActiveGroup && displayedWrite !== undefined && <HintRow>
          {/* One Text, not two: siblings here are columns that wrap
              independently, which splits a long row in half — the same trap
              the badge above hit (rules/ink-tui.md §10). */}
          <Text dimColor>
            {ROW_LETTER[displayedWrite.kind]} {getDisplayPath(displayedWrite.path)}
            {(displayedWrite.additions > 0 || displayedWrite.deletions > 0) && <Text>
                {'  '}
                {displayedWrite.additions > 0 && <Text color="diffAddedWord">+{displayedWrite.additions}</Text>}
                {displayedWrite.additions > 0 && displayedWrite.deletions > 0 && ' '}
                {displayedWrite.deletions > 0 && <Text color="diffRemovedWord">−{displayedWrite.deletions}</Text>}
              </Text>}
          </Text>
        </HintRow>}
      {message.hookTotalMs !== undefined && message.hookTotalMs > 0 && <Text dimColor>
          {'  ⎿ '}Ran {message.hookCount} PreToolUse{' '}
          {message.hookCount === 1 ? 'hook' : 'hooks'} (
          {formatSecondsShort(message.hookTotalMs)})
        </Text>}
    </Box>;
}
