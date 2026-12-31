import { c as _c } from "react-compiler-runtime";
import * as React from 'react';
import type { Command } from 'src/commands/commands.js';
import { Box } from 'src/terminal/ink.js';
import type { Screen } from 'src/agent/repl/REPL.js';
import type { Tools } from 'src/tools/Tool.js';
import type { BetaContentBlock } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs';
import type { NormalizedAssistantMessage, ProgressMessage, RenderableMessage } from 'src/shared/types/message.js';
import { getDisplayMessageFromCollapsed, getToolUseIdsFromCollapsedGroup, hasAnyToolInProgress } from 'src/agent/tools/collapseReadSearch.js';
import { hasUnfinishedCall, isMidTurnPrompt, toolUsesOf } from 'src/agent/tools/collapseReadSearch/messageGuards.js';
import { type buildMessageLookups, getProgressMessagesFromLookup, getToolUseID, hasUnresolvedHooksFromLookup } from 'src/agent/messages/messages.js';
import { hasThinkingContent, Message } from 'src/agent/ui/Message.js';
import { MessageModel } from 'src/agent/ui/MessageModel.js';
import { MessageTimestamp } from 'src/agent/ui/MessageTimestamp.js';
import { OffscreenFreeze } from 'src/terminal/render/OffscreenFreeze.js';
export type Props = {
  // Messages.tsx filters progress messages out of renderableMessages before
  // ever constructing a MessageRow, so this is narrower than RenderableMessage.
  message: Exclude<RenderableMessage, ProgressMessage>;
  /** Whether the previous message in renderableMessages is also a user message. */
  isUserContinuation: boolean;
  /**
   * Whether there is non-skippable content after this message in renderableMessages.
   * Only needs to be accurate for `collapsed_read_search` messages — used to decide
   * if the collapsed group spinner should stay active. Pass `false` otherwise.
   */
  hasContentAfter: boolean;
  tools: Tools;
  commands: Command[];
  verbose: boolean;
  inProgressToolUseIDs: Set<string>;
  screen: Screen;
  canAnimate: boolean;
  lastThinkingBlockId: string | null;
  latestBashOutputUUID: string | null;
  columns: number;
  isLoading: boolean;
  lookups: ReturnType<typeof buildMessageLookups>;
};

/**
 * Scans forward from `index+1` to check if any "real" content follows. Used to
 * decide whether a collapsed group stays open (its "…" and ⎿ line) between
 * calls, while the query is still loading.
 *
 * `messages` has already been through the collapse, so a tool use standing alone
 * after the group is one that keeps its own row — a failed call included.
 *
 * Exported so Messages.tsx can compute this once per message and pass the
 * result as a boolean prop — avoids passing the full `renderableMessages` array
 * to each MessageRow (which React Compiler would pin in the fiber's memoCache,
 * accumulating every historical version of the array ≈ 1-2MB over a 7-turn session).
 */
export function hasContentAfterIndex(messages: RenderableMessage[], index: number, streamingToolUseIDs: Set<string>): boolean {
  for (let i = index + 1; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.type === 'assistant') {
      const content = msg.message.content[0];
      if (content?.type === 'thinking' || content?.type === 'redacted_thinking') {
        continue;
      }
      // Non-collapsible tool uses appear in syntheticStreamingToolUseMessages
      // before their ID is added to inProgressToolUseIDs. Skip while streaming
      // to avoid briefly finalizing the read group.
      if (content?.type === 'tool_use' && streamingToolUseIDs.has(content.id)) {
        continue;
      }
      return true;
    }
    if (msg?.type === 'system' || msg?.type === 'attachment' && !isMidTurnPrompt(msg)) {
      continue;
    }
    // Tool results arrive while the collapsed group is still being built
    if (msg?.type === 'user') {
      const content = msg.message.content[0];
      if (content?.type === 'tool_result') {
        continue;
      }
    }
    return true;
  }
  return false;
}
function MessageRowImpl(t0: Props) {
  const $ = _c(64);
  const {
    message: msg,
    isUserContinuation,
    hasContentAfter,
    tools,
    commands,
    verbose,
    inProgressToolUseIDs,
    screen,
    canAnimate,
    lastThinkingBlockId,
    latestBashOutputUUID,
    columns,
    isLoading,
    lookups
  } = t0;
  const isTranscriptMode = screen === "transcript";
  const isGrouped = msg.type === "grouped_tool_use";
  const isCollapsed = msg.type === "collapsed_read_search";
  let t1;
  if ($[0] !== hasContentAfter || $[1] !== lookups || $[2] !== isCollapsed || $[3] !== isLoading || $[4] !== msg) {
    t1 = isActiveGroup(t0);
    $[0] = hasContentAfter;
    $[1] = lookups;
    $[2] = isCollapsed;
    $[3] = isLoading;
    $[4] = msg;
    $[5] = t1;
  } else {
    t1 = $[5];
  }
  const isActiveCollapsedGroup = t1;
  let t2;
  if ($[6] !== isCollapsed || $[7] !== isGrouped || $[8] !== msg) {
    t2 = isGrouped ? msg.displayMessage : isCollapsed ? getDisplayMessageFromCollapsed(msg) : msg;
    $[6] = isCollapsed;
    $[7] = isGrouped;
    $[8] = msg;
    $[9] = t2;
  } else {
    t2 = $[9];
  }
  const displayMsg = t2;
  let t3;
  if ($[10] !== isCollapsed || $[11] !== isGrouped || $[12] !== lookups || $[13] !== msg) {
    t3 = isGrouped || isCollapsed ? [] : getProgressMessagesFromLookup(msg, lookups);
    $[10] = isCollapsed;
    $[11] = isGrouped;
    $[12] = lookups;
    $[13] = msg;
    $[14] = t3;
  } else {
    t3 = $[14];
  }
  const progressMessagesForMessage = t3;
  let shouldAnimate = false;
  if (canAnimate) {
    if (isGrouped) {
      let t5;
      if ($[23] !== inProgressToolUseIDs || $[24] !== msg.messages) {
        let t6;
        if ($[26] !== inProgressToolUseIDs) {
          t6 = (m: NormalizedAssistantMessage) => {
            const content = m.message.content[0];
            return content?.type === "tool_use" && inProgressToolUseIDs.has(content.id);
          };
          $[26] = inProgressToolUseIDs;
          $[27] = t6;
        } else {
          t6 = $[27];
        }
        t5 = msg.messages.some(t6);
        $[23] = inProgressToolUseIDs;
        $[24] = msg.messages;
        $[25] = t5;
      } else {
        t5 = $[25];
      }
      shouldAnimate = t5;
    } else {
      if (isCollapsed) {
        let t5;
        if ($[28] !== inProgressToolUseIDs || $[29] !== msg) {
          t5 = hasAnyToolInProgress(msg, inProgressToolUseIDs);
          $[28] = inProgressToolUseIDs;
          $[29] = msg;
          $[30] = t5;
        } else {
          t5 = $[30];
        }
        shouldAnimate = t5;
      } else {
        let t5;
        if ($[31] !== inProgressToolUseIDs || $[32] !== msg) {
          const toolUseID = getToolUseID(msg);
          t5 = !toolUseID || inProgressToolUseIDs.has(toolUseID);
          $[31] = inProgressToolUseIDs;
          $[32] = msg;
          $[33] = t5;
        } else {
          t5 = $[33];
        }
        shouldAnimate = t5;
      }
    }
  }
  let t5;
  if ($[34] !== displayMsg || $[35] !== isTranscriptMode) {
    t5 = isTranscriptMode && displayMsg.type === "assistant" && displayMsg.message.content.some(_temp) && (displayMsg.timestamp || displayMsg.message.model);
    $[34] = displayMsg;
    $[35] = isTranscriptMode;
    $[36] = t5;
  } else {
    t5 = $[36];
  }
  const hasMetadata = t5;
  const t6 = !hasMetadata;
  const t7 = hasMetadata ? undefined : columns;
  let t8;
  // NOTE: $[15] to $[22], $[40] and $[47] stay allocated but unused — React
  // Compiler output, so the slot numbering is load-bearing and must not shift.
  if ($[37] !== commands || $[38] !== inProgressToolUseIDs || $[39] !== isActiveCollapsedGroup || $[41] !== isTranscriptMode || $[42] !== isUserContinuation || $[43] !== lastThinkingBlockId || $[44] !== latestBashOutputUUID || $[45] !== lookups || $[46] !== msg || $[48] !== progressMessagesForMessage || $[49] !== shouldAnimate || $[50] !== t6 || $[51] !== t7 || $[52] !== tools || $[53] !== verbose) {
    t8 = <Message message={msg} lookups={lookups} addMargin={t6} containerWidth={t7} tools={tools} commands={commands} verbose={verbose} inProgressToolUseIDs={inProgressToolUseIDs} progressMessagesForMessage={progressMessagesForMessage} shouldAnimate={shouldAnimate} shouldShowDot={true} isTranscriptMode={isTranscriptMode} isActiveCollapsedGroup={isActiveCollapsedGroup} isUserContinuation={isUserContinuation} lastThinkingBlockId={lastThinkingBlockId} latestBashOutputUUID={latestBashOutputUUID} />;
    $[37] = commands;
    $[38] = inProgressToolUseIDs;
    $[39] = isActiveCollapsedGroup;
    $[41] = isTranscriptMode;
    $[42] = isUserContinuation;
    $[43] = lastThinkingBlockId;
    $[44] = latestBashOutputUUID;
    $[45] = lookups;
    $[46] = msg;
    $[48] = progressMessagesForMessage;
    $[49] = shouldAnimate;
    $[50] = t6;
    $[51] = t7;
    $[52] = tools;
    $[53] = verbose;
    $[54] = t8;
  } else {
    t8 = $[54];
  }
  const messageEl = t8;
  if (!hasMetadata) {
    let t9;
    if ($[55] !== messageEl) {
      t9 = <OffscreenFreeze>{messageEl}</OffscreenFreeze>;
      $[55] = messageEl;
      $[56] = t9;
    } else {
      t9 = $[56];
    }
    return t9;
  }
  let t9;
  if ($[57] !== displayMsg || $[58] !== isTranscriptMode) {
    t9 = <Box flexDirection="row" justifyContent="flex-end" gap={1} marginTop={1}><MessageTimestamp message={displayMsg} isTranscriptMode={isTranscriptMode} /><MessageModel message={displayMsg} isTranscriptMode={isTranscriptMode} /></Box>;
    $[57] = displayMsg;
    $[58] = isTranscriptMode;
    $[59] = t9;
  } else {
    t9 = $[59];
  }
  let t10;
  if ($[60] !== columns || $[61] !== messageEl || $[62] !== t9) {
    t10 = <OffscreenFreeze><Box width={columns} flexDirection="column">{t9}{messageEl}</Box></OffscreenFreeze>;
    $[60] = columns;
    $[61] = messageEl;
    $[62] = t9;
    $[63] = t10;
  } else {
    t10 = $[63];
  }
  return t10;
}

function _temp(c: BetaContentBlock) {
  return c.type === "text";
}

/** Whether two tool lists draw the same: what a row looks up in them is a name. */
export function sameTools(a: Tools, b: Tools): boolean {
  return a === b || a.length === b.length && a.every((tool, i) => tool.name === b[i]?.name);
}

/** Whether a group waits for a call to end, or for the next one: its "…" and ⎿ line are up. */
function isActiveGroup({ message, lookups, isLoading, hasContentAfter }: Props): boolean {
  return message.type === 'collapsed_read_search' && (hasUnfinishedCall(message, lookups.resolvedToolUseIDs) || isLoading && !hasContentAfter);
}

/** The calls a row stands for: its own, the one it answers, or those of its group. */
function callIdsOf(message: Props['message']): string[] {
  if (message.type === 'collapsed_read_search') return getToolUseIdsFromCollapsedGroup(message);
  if (message.type === 'grouped_tool_use') return toolUsesOf(message).map(use => use.id);
  const block = message.type === 'assistant' ? message.message.content[0] : undefined;
  const id = block?.type === 'server_tool_use' ? block.id : getToolUseID(message);
  return id ? [id] : [];
}

/**
 * Whether nothing that can still arrive changes the row: its calls are
 * answered, no hook runs after one, no agent one started is alive and, for a
 * group, no call can join it.
 */
function isSettled(props: Props): boolean {
  const { message, lookups, inProgressToolUseIDs } = props;
  return !isActiveGroup(props) && callIdsOf(message).every(id => lookups.resolvedToolUseIDs.has(id) && !inProgressToolUseIDs.has(id) && !hasUnresolvedHooksFromLookup(id, 'PostToolUse', lookups));
}

/**
 * Whether the row stays as it was drawn. What it draws from is compared here,
 * or is what isSettled says cannot change it any more. A message arriving asks
 * this of every row on screen.
 */
function areMessageRowPropsEqual(prev: Props, next: Props): boolean {
  if (prev.message !== next.message) return false;
  if (prev.screen !== next.screen) return false;

  // Verbose toggle changes thinking block visibility
  if (prev.verbose !== next.verbose) return false;

  // Width change affects Box layout
  if (prev.columns !== next.columns) return false;

  // An image keeps its margin unless the row above is the user's too
  if (prev.isUserContinuation !== next.isUserContinuation) return false;

  // The calls of a tool that comes late (an MCP server still connecting after
  // /resume) draw nothing until it does
  if (!sameTools(prev.tools, next.tools) || prev.commands !== next.commands) return false;

  // latestBashOutputUUID affects rendering (full vs truncated output)
  const prevIsLatestBash = prev.latestBashOutputUUID === prev.message.uuid;
  const nextIsLatestBash = next.latestBashOutputUUID === next.message.uuid;
  if (prevIsLatestBash !== nextIsLatestBash) return false;

  // lastThinkingBlockId affects thinking block visibility — but only for
  // messages that HAVE thinking content. Checking unconditionally busts the
  // memo for every scrollback message whenever thinking starts/stops (CC-941).
  if (prev.lastThinkingBlockId !== next.lastThinkingBlockId && hasThinkingContent(next.message)) {
    return false;
  }
  return isSettled(prev) && isSettled(next);
}
export const MessageRow = React.memo(MessageRowImpl, areMessageRowPropsEqual);
