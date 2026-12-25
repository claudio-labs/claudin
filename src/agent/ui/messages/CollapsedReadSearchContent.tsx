import { c as _c } from "react-compiler-runtime";
import React, { useRef } from 'react';
import { useMinDisplayTime } from 'src/terminal/hooks/useMinDisplayTime.js';
import { Box, Text, useTheme } from 'src/terminal/ink.js';
import { findToolByName, type Tools } from 'src/tools/Tool.js';
import { getReplPrimitiveTools } from 'src/agent/tools/primitiveTools.js';
import type { CollapsedReadSearchGroup, NormalizedAssistantMessage } from 'src/shared/types/message.js';
import type { WriteFileStat, WriteKind } from 'src/shared/types/message.js';
import { isSilentTool } from 'src/agent/tools/collapseReadSearch/lanes.js';
import { toolUsesOf } from 'src/agent/tools/collapseReadSearch/messageGuards.js';
import { getDisplayPath } from 'src/shared/fs/file.js';
import { formatSecondsShort } from 'src/shared/text/format.js';
import type { buildMessageLookups } from 'src/agent/messages/messages.js';
import type { ThemeName } from 'src/terminal/theme/theme.js';
import { CtrlOToExpand } from 'src/terminal/CtrlOToExpand.js';
import { useSelectedMessageBg } from 'src/agent/ui/messageActions.js';
import { PrBadge } from 'src/platform/status/PrBadge.js';
import { McpGroupElapsedTime, mcpBatchSpan, type McpCallTiming } from 'src/tools/MCPTool/McpElapsedTime.js';
import { renderMcpCallLine } from 'src/tools/MCPTool/UI.js';
import { ToolUseLoader } from 'src/agent/ui/ToolUseLoader.js';
import { ToolResultBody } from 'src/agent/ui/MessageResponse.js';
import { ToolStatusGlyph, ToolStatusIcon, toolIconStatus, type ToolIconStatus } from 'src/agent/ui/ToolStatusIcon.js';
import { formatMemoryRecallCounts } from 'src/agent/ui/messages/memoryRecallLine.js';
import { HintRow, LiveCallBlock } from 'src/agent/ui/messages/LiveCallBlock.js';
import { liveCall } from 'src/agent/ui/messages/liveCall.js';
import { type CollapsedPart, collapsedParts, type PartText } from 'src/agent/ui/messages/collapsedParts.js';
import { type CollapsedPartKind, getCollapsedPartIcons, getToolRowIcons } from 'src/agent/ui/messages/toolRowIcons.js';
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
  shouldAnimate: boolean;
  verbose: boolean;
  tools: Tools;
  lookups: ReturnType<typeof buildMessageLookups>;
  /** True if this is the currently active collapsed group (last one, still loading) */
  isActiveGroup?: boolean;
};

type VerboseToolUseProps = {
  content: Extract<NormalizedAssistantMessage['message']['content'][number], {
    type: 'tool_use';
  }>;
  tools: Tools;
  lookups: ReturnType<typeof buildMessageLookups>;
  inProgressToolUseIDs: Set<string>;
  shouldAnimate: boolean;
  theme: ThemeName;
};

/** Render a single tool use in verbose mode */
function VerboseToolUse(t0: VerboseToolUseProps) {
  // Slots 24-25 were added by hand (rules/ink-tui.md §6): the loader's dep on
  // the Nerd Font tool icon, and the row's on useNerdFontGlyphs().
  const $ = _c(26);
  const {
    content,
    tools,
    lookups,
    inProgressToolUseIDs,
    shouldAnimate,
    theme
  } = t0;
  const bg = useSelectedMessageBg();
  const nerdFont = useNerdFontGlyphs();
  let t1;
  let t2;
  if ($[0] !== bg || $[1] !== content.id || $[2] !== content.input || $[3] !== content.name || $[4] !== inProgressToolUseIDs || $[5] !== lookups || $[6] !== shouldAnimate || $[7] !== theme || $[8] !== tools || $[25] !== nerdFont) {
    t2 = Symbol.for("react.early_return_sentinel");
    bb0: {
      const tool = findToolByName(tools, content.name) ?? findToolByName(getReplPrimitiveTools(), content.name);
      if (!tool) {
        t2 = null;
        break bb0;
      }
      let t3;
      if ($[11] !== content.id || $[12] !== lookups.resolvedToolUseIDs) {
        t3 = lookups.resolvedToolUseIDs.has(content.id);
        $[11] = content.id;
        $[12] = lookups.resolvedToolUseIDs;
        $[13] = t3;
      } else {
        t3 = $[13];
      }
      const isResolved = t3;
      let t4;
      if ($[14] !== content.id || $[15] !== lookups.erroredToolUseIDs) {
        t4 = lookups.erroredToolUseIDs.has(content.id);
        $[14] = content.id;
        $[15] = lookups.erroredToolUseIDs;
        $[16] = t4;
      } else {
        t4 = $[16];
      }
      const isError = t4;
      let t5;
      if ($[17] !== content.id || $[18] !== inProgressToolUseIDs) {
        t5 = inProgressToolUseIDs.has(content.id);
        $[17] = content.id;
        $[18] = inProgressToolUseIDs;
        $[19] = t5;
      } else {
        t5 = $[19];
      }
      const isInProgress = t5;
      const resultMsg = lookups.toolResultByToolUseID.get(content.id);
      const rawToolResult = resultMsg?.type === "user" ? resultMsg.toolUseResult : undefined;
      const parsedOutput = tool.outputSchema?.safeParse(rawToolResult);
      // Mirrors UserToolSuccessMessage: a tool with no outputSchema (Patch,
      // Refactor) still renders its result — only a FAILED parse is dropped. Without
      // this, those two render nothing at all inside a collapsed group.
      const toolResult = parsedOutput ? parsedOutput.success ? parsedOutput.data : undefined : rawToolResult;
      const parsedInput = tool.inputSchema.safeParse(content.input);
      const input = parsedInput.success ? parsedInput.data : undefined;
      const userFacingName = tool.userFacingName(input);
      const toolUseMessage = input ? tool.renderToolUseMessage(input, {
        theme,
        verbose: true
      }) : null;
      // A call that draws no row on its own (TaskUpdate) draws none here either.
      if (input && toolUseMessage === null && !tool.mcpInfo) {
        t2 = null;
        break bb0;
      }
      const t6 = shouldAnimate && isInProgress;
      const t7 = !isResolved;
      // The same Nerd Font icons as a standalone tool row (AssistantToolUseMessage),
      // since most Read/Grep/Edit/Write rows are only ever seen here, under ctrl+o.
      // The tool icon takes the loader's dot and its status.
      const rowIcons = getToolRowIcons(tool, input, nerdFont);
      let t8;
      if ($[20] !== isError || $[21] !== t6 || $[22] !== t7 || $[24] !== rowIcons.toolIcon) {
        t8 = rowIcons.toolIcon ? <ToolStatusIcon icon={rowIcons.toolIcon} status={toolIconStatus({
          isError,
          isUnresolved: t7,
          shouldAnimate: t6
        })} /> : <ToolUseLoader shouldAnimate={t6} isUnresolved={t7} isError={isError} />;
        $[20] = isError;
        $[21] = t6;
        $[22] = t7;
        $[24] = rowIcons.toolIcon;
        $[23] = t8;
      } else {
        t8 = $[23];
      }
      const header = tool.mcpInfo && input ? renderMcpCallLine(tool.mcpInfo, input, isResolved) : <Text><Text bold={true}>{userFacingName}</Text>{toolUseMessage && <Text>({rowIcons.fileIcon && <Text color={rowIcons.fileIcon.color}>{rowIcons.fileIcon.glyph} </Text>}{toolUseMessage})</Text>}</Text>;
      t1 = <Box key={content.id} flexDirection="column" marginTop={1} backgroundColor={bg}><Box flexDirection="row">{t8}{header}{input && tool.renderToolUseTag?.(input)}</Box>{isResolved && !isError && toolResult !== undefined && <Box><ToolResultBody>{tool.renderToolResultMessage?.(toolResult, [], {
            verbose: true,
            tools,
            theme
          })}</ToolResultBody></Box>}</Box>;
    }
    $[0] = bg;
    $[1] = content.id;
    $[2] = content.input;
    $[3] = content.name;
    $[4] = inProgressToolUseIDs;
    $[5] = lookups;
    $[6] = shouldAnimate;
    $[7] = theme;
    $[8] = tools;
    $[25] = nerdFont;
    $[9] = t1;
    $[10] = t2;
  } else {
    t1 = $[9];
    t2 = $[10];
  }
  if (t2 !== Symbol.for("react.early_return_sentinel")) {
    return t2;
  }
  return t1;
}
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
  shouldAnimate,
  verbose,
  tools,
  lookups,
  isActiveGroup
}: Props): React.ReactNode {
  const bg = useSelectedMessageBg();
  const {
    messages: groupMessages
  } = message;
  const [theme] = useTheme();
  const nerdFont = useNerdFontGlyphs();
  const uses = groupMessages.flatMap(toolUsesOf).filter(use => !isSilentTool(use.name));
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
  const readPaths = message.readFilePaths;
  const searchArgs = message.searchArgs;
  let incomingHint = message.latestDisplayHint;
  if (incomingHint === undefined) {
    const lastSearchRaw = searchArgs?.at(-1);
    const lastSearch = lastSearchRaw !== undefined ? `"${lastSearchRaw}"` : undefined;
    const lastRead = readPaths?.at(-1);
    incomingHint = lastRead !== undefined ? getDisplayPath(lastRead) : lastSearch;
  }

  // While a write is the group's latest operation, the ⎿ line is that file's
  // row instead of a hint — one line replaced in place, never a growing list.
  // Both go through one throttle so a read→write→read can't flicker; the row's
  // +/− is looked up live, so it fills in when the result lands.
  const incomingLine = message.latestWriteFile !== undefined ? WRITE_LINE_KEY + message.latestWriteFile : incomingHint;
  const displayedLine = useMinDisplayTime(incomingLine, MIN_HINT_DISPLAY_MS);
  const isWriteLine = displayedLine?.startsWith(WRITE_LINE_KEY) === true;
  const displayedHint = isWriteLine ? undefined : displayedLine;
  const displayedWrite = isWriteLine ? writeStats.find(stat => stat.path === displayedLine!.slice(WRITE_LINE_KEY.length)) : undefined;

  // In verbose mode, render each tool use with its 1-line result summary
  if (verbose) {
    const toolUses: NormalizedAssistantMessage[] = [];
    for (const msg of groupMessages) {
      if (msg.type === 'assistant') {
        toolUses.push(msg);
      } else if (msg.type === 'grouped_tool_use') {
        toolUses.push(...msg.messages);
      }
    }
    return <Box flexDirection="column">
        {toolUses.map(msg_0 => {
        const content = msg_0.message.content[0];
        if (content?.type !== 'tool_use') return null;
        return <VerboseToolUse key={content.id} content={content} tools={tools} lookups={lookups} inProgressToolUseIDs={inProgressToolUseIDs} shouldAnimate={shouldAnimate} theme={theme} />;
      })}
        {message.hookInfos && message.hookInfos.length > 0 && <>
            <Text dimColor>
              {'  ⎿ '}Ran {message.hookCount} PreToolUse{' '}
              {message.hookCount === 1 ? 'hook' : 'hooks'} (
              {formatSecondsShort(message.hookTotalMs ?? 0)})
            </Text>
            {message.hookInfos.map((info, idx) => <Text key={`hook-${idx}`} dimColor>
                {'     ⎿ '}
                {info.command} ({formatSecondsShort(info.durationMs ?? 0)})
              </Text>)}
          </>}
      </Box>;
  }

  // While a call runs, the group says what it is doing. Between calls and once
  // it is finished, it says what has been done.
  if (shown !== undefined) {
    return <Box flexDirection="column" marginTop={1} backgroundColor={bg}>
        <LiveCallBlock call={liveCall(shown, tools, lookups.progressMessagesByToolUseID.get(shown.id), Date.now())} />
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
