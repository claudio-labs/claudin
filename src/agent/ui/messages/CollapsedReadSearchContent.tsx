import React from 'react';
import { useMinDisplayTime } from 'src/terminal/hooks/useMinDisplayTime.js';
import { Box, Text } from 'src/terminal/ink.js';
import type { Tools } from 'src/tools/Tool.js';
import type { CollapsedReadSearchGroup } from 'src/shared/types/message.js';
import { outcomeOf, type ToolUse, toolUsesOf } from 'src/agent/tools/collapseReadSearch/messageGuards.js';
import { formatSecondsShort } from 'src/shared/text/format.js';
import type { buildMessageLookups } from 'src/agent/messages/messages.js';
import { CtrlOToExpand } from 'src/terminal/CtrlOToExpand.js';
import { useSelectedMessageBg } from 'src/agent/ui/messageActions.js';
import { PrBadge } from 'src/platform/status/PrBadge.js';
import { McpGroupElapsedTime, mcpBatchSpan } from 'src/tools/MCPTool/McpElapsedTime.js';
import { formatMemoryRecallCounts } from 'src/agent/ui/messages/memoryRecallLine.js';
import { LiveCallBlock, WriteTotals } from 'src/agent/ui/messages/LiveCallBlock.js';
import { liveCall } from 'src/agent/ui/messages/liveCall.js';
import { type CollapsedPart, collapsedFailures, collapsedParts, type PartText } from 'src/agent/ui/messages/collapsedParts.js';
import { getCollapsedPartIcons } from 'src/agent/ui/messages/toolRowIcons.js';
import { useNerdFontGlyphs } from 'src/terminal/terminalFont.js';
import { capitalize } from 'src/shared/text/stringUtils.js';

// Hold each call for a minimum duration so fast-completing ones (bash commands,
// file reads, search patterns) are actually readable instead of flickering past
// in a single frame.
const MIN_CALL_DISPLAY_MS = 700;
type Props = {
  message: CollapsedReadSearchGroup;
  inProgressToolUseIDs: Set<string>;
  tools: Tools;
  lookups: ReturnType<typeof buildMessageLookups>;
  /** True while a call of the group is unfinished, and between calls of a turn still going. */
  isActiveGroup?: boolean;
};

/** A call the model is still writing has no input yet, so nothing says what it is. */
function hasInput(use: ToolUse): boolean {
  return Object.keys(use.input ?? {}).length > 0;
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
  const writeStats = message.writeFileStats ?? [];

  // An open group shows one call: the oldest with no result yet, whether it runs
  // or waits its turn, and while there is none the last that ran and ended. The
  // counts wait for the group to finish: "Ran 2 shell commands" over the last
  // command read as if that one were still running.
  const pending = isActiveGroup ? uses.filter(use => !lookups.resolvedToolUseIDs.has(use.id)) : [];
  const current = pending.find(use => inProgressToolUseIDs.has(use.id) || hasInput(use)) ?? uses.findLast(use => {
    const outcome = outcomeOf(lookups.toolResultByToolUseID.get(use.id));
    return outcome !== undefined && outcome.ending !== 'skipped';
  });
  const held = useMinDisplayTime(current?.id, MIN_CALL_DISPLAY_MS);
  const shown = isActiveGroup ? uses.find(use => use.id === held) : undefined;
  if (shown !== undefined) {
    return <Box flexDirection="column" marginTop={1} backgroundColor={bg}>
        <LiveCallBlock call={liveCall(shown, tools, lookups, Date.now())} isQueued={!inProgressToolUseIDs.has(shown.id)} />
      </Box>;
  }

  // Memories recalled into context leave the badge for their own "Loaded …"
  // line below — the shape the rules batch and the MEMORY.md index line
  // already use for anything that entered context on its own.
  const recalledCounts = formatMemoryRecallCounts(message.memoryOps);

  // Each call's last mcp_progress tick carries when it started and how long it
  // took — the ticks replace each other, so only the last one is guaranteed to
  // be there.
  const mcpTicks = uses.flatMap(use => {
    const tick = lookups.progressMessagesByToolUseID.get(use.id)?.findLast(p => p.data.type === 'mcp_progress')?.data;
    return tick?.type === 'mcp_progress' ? [tick] : [];
  });
  // A first call still being written has done nothing to count.
  const parts = pending.length > 0 ? [] : collapsedParts(message, mcpBatchSpan(mcpTicks));
  const failures = collapsedFailures(message);
  // Defensive: a group that counted nothing has nothing to show.
  if (parts.length === 0 && failures.length === 0 && recalledCounts === undefined) {
    return null;
  }

  // On a Nerd Font every part leads with its action's icon and the line drops
  // its leading dot column.
  const partIcons = getCollapsedPartIcons(nerdFont);

  function partText(part: CollapsedPart, index: number): React.ReactNode {
    return <Text key={part.key}>
        {index > 0 && ', '}{partIcons && `${partIcons[part.icon]} `}{index === 0 ? capitalize(part.verb) : part.verb}{' '}
        {part.body.map((text, i) => <PartBody key={i} text={text} />)}
        {part.span && <McpGroupElapsedTime startedAt={part.span.startedAt} endedAt={part.span.endedAt} />}
      </Text>;
  }
  // Every memory read is subtracted out of readCount (collapseReadSearch.ts),
  // so a group of nothing but recalls has no badge left to render. The
  // "Loaded …" line stands on its own then, exactly as a rules line does, and
  // takes over the expand hint the badge would have carried — and drops the
  // badge's top margin, so it sits flush under an attachment's Loaded line.
  const hasBadgeParts = parts.length > 0 || failures.length > 0;
  return <Box flexDirection="column" marginTop={hasBadgeParts ? 1 : 0} backgroundColor={bg}>
      {hasBadgeParts && <Box flexDirection="row">
        {partIcons && parts.length > 0 ? null : <Box minWidth={2} />}
        <Text dimColor>
          {parts.map(partText)}
          {/* Kept inside this Text, not as a sibling: a row Box gives each Text
              its own column, which wraps the badge into two mangled halves. The
              parent's dim rides on top of these colors instead of replacing
              them, so they read as dim green/red. */}
          <WriteTotals additions={writeStats.reduce((sum, stat) => sum + stat.additions, 0)} deletions={writeStats.reduce((sum, stat) => sum + stat.deletions, 0)} />
          {/* Last, next to the hint that says how to see the error. */}
          {failures.length > 0 && <Text>
              {parts.length > 0 && ' · '}
              {failures.map((failure, index) => <React.Fragment key={failure.key}>
                  {index > 0 && ', '}<Text color={failure.failed ? 'error' : undefined}>{failure.text}</Text>
                </React.Fragment>)}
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
      {message.hookTotalMs !== undefined && message.hookTotalMs > 0 && <Text dimColor>
          {'  ⎿ '}Ran {message.hookCount} PreToolUse{' '}
          {message.hookCount === 1 ? 'hook' : 'hooks'} (
          {formatSecondsShort(message.hookTotalMs)})
        </Text>}
    </Box>;
}
