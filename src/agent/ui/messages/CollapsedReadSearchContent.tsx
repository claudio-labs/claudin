import { c as _c } from "react-compiler-runtime";
import React, { useRef } from 'react';
import { useMinDisplayTime } from 'src/terminal/hooks/useMinDisplayTime.js';
import { Box, Text, useTheme } from 'src/terminal/ink.js';
import { findToolByName, type Tools } from 'src/tools/Tool.js';
import { getReplPrimitiveTools } from 'src/agent/tools/primitiveTools.js';
import type { CollapsedReadSearchGroup, NormalizedAssistantMessage } from 'src/shared/types/message.js';
import type { WriteFileStat, WriteKind } from 'src/shared/types/message.js';
import { uniq } from 'src/shared/data/array.js';
import { getToolUseIdsFromCollapsedGroup } from 'src/agent/tools/collapseReadSearch.js';
import { getDisplayPath } from 'src/shared/fs/file.js';
import { formatSecondsShort } from 'src/shared/text/format.js';
import { isFullscreenEnvEnabled } from 'src/terminal/render/fullscreen.js';
import type { buildMessageLookups } from 'src/agent/messages/messages.js';
import type { ThemeName } from 'src/terminal/theme/theme.js';
import { CtrlOToExpand } from 'src/terminal/CtrlOToExpand.js';
import { useSelectedMessageBg } from 'src/agent/ui/messageActions.js';
import { PrBadge } from 'src/platform/status/PrBadge.js';
import { SHELL_PROGRESS_MIN_SECONDS, ShellGroupElapsedTime } from 'src/tools/BashTool/ui/ShellElapsedTime.js';
import { McpGroupElapsedTime, mcpBatchSpan, type McpCallTiming } from 'src/tools/MCPTool/McpElapsedTime.js';
import { renderMcpCallLine } from 'src/tools/MCPTool/UI.js';
import { ToolUseLoader } from 'src/agent/ui/ToolUseLoader.js';
import { ToolResultBody } from 'src/agent/ui/MessageResponse.js';
import { ToolStatusGlyph, ToolStatusIcon, toolIconStatus, type ToolIconStatus } from 'src/agent/ui/ToolStatusIcon.js';
import { formatMemoryRecallCounts } from 'src/agent/ui/messages/memoryRecallLine.js';
import { type CollapsedPartKind, getCollapsedPartIcons, getToolRowIcons } from 'src/agent/ui/messages/toolRowIcons.js';
import { useNerdFontGlyphs } from 'src/terminal/terminalFont.js';
import { MEMORY_SCOPES } from 'src/memory/memdir/memoryScopes.js';
import { plural } from 'src/shared/text/stringUtils.js';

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
    searchCount: rawSearchCount,
    readCount: rawReadCount,
    listCount: rawListCount,
    replCount,
    messages: groupMessages
  } = message;
  const [theme] = useTheme();
  const nerdFont = useNerdFontGlyphs();
  const toolUseIds = getToolUseIdsFromCollapsedGroup(message);
  const anyError = toolUseIds.some(id => lookups.erroredToolUseIDs.has(id));
  const memoryOps = message.memoryOps;
  const hasMemoryOps = MEMORY_SCOPES.some(scope => {
    const ops = memoryOps?.[scope];
    return ops !== undefined && (ops.search > 0 || ops.read > 0 || ops.write > 0);
  });
  // Memories recalled into context leave the badge for their own "Loaded …"
  // line below — the shape the rules batch and the MEMORY.md index line
  // already use for anything that entered context on its own.
  const recalledCounts = formatMemoryRecallCounts(memoryOps);

  // Track the max seen counts so they only ever increase. The debounce timer
  // causes extra re-renders at arbitrary times; during a brief "invisible window"
  // in the streaming executor the group count can dip, which causes jitter.
  const maxReadCountRef = useRef(0);
  const maxSearchCountRef = useRef(0);
  const maxListCountRef = useRef(0);
  const maxMcpCountRef = useRef(0);
  const maxBashCountRef = useRef(0);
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
  const writeCounts = {
    A: 0,
    M: 0,
    D: 0,
    R: 0,
    S: 0
  };
  let writeAdditions = 0;
  let writeDeletions = 0;
  for (const stat of writeStats) {
    writeCounts[stat.kind]++;
    writeAdditions += stat.additions;
    writeDeletions += stat.deletions;
  }
  maxReadCountRef.current = Math.max(maxReadCountRef.current, rawReadCount);
  maxSearchCountRef.current = Math.max(maxSearchCountRef.current, rawSearchCount);
  maxListCountRef.current = Math.max(maxListCountRef.current, rawListCount);
  maxMcpCountRef.current = Math.max(maxMcpCountRef.current, message.mcpCallCount ?? 0);
  maxBashCountRef.current = Math.max(maxBashCountRef.current, message.bashCount ?? 0);
  const readCount = maxReadCountRef.current;
  const searchCount = maxSearchCountRef.current;
  const listCount = maxListCountRef.current;
  const mcpCallCount = maxMcpCountRef.current;
  // Subtract commands surfaced as "Committed …" / "Created PR …" so the
  // same command isn't counted twice. gitOpBashCount is read live (no max-ref
  // needed — it's 0 until results arrive, then only grows).
  const gitOpBashCount = message.gitOpBashCount ?? 0;
  const bashCount = isFullscreenEnvEnabled() ? Math.max(0, maxBashCountRef.current - gitOpBashCount) : 0;
  const hasNonMemoryOps = searchCount > 0 || readCount > 0 || listCount > 0 || replCount > 0 || mcpCallCount > 0 || bashCount > 0 || gitOpBashCount > 0 || writeStats.length > 0;
  const readPaths = message.readFilePaths;
  const searchArgs = message.searchArgs;
  let incomingHint = message.latestDisplayHint;
  if (incomingHint === undefined) {
    const lastSearchRaw = searchArgs?.at(-1);
    const lastSearch = lastSearchRaw !== undefined ? `"${lastSearchRaw}"` : undefined;
    const lastRead = readPaths?.at(-1);
    incomingHint = lastRead !== undefined ? getDisplayPath(lastRead) : lastSearch;
  }

  // Active REPL calls emit repl_tool_call progress with the current inner
  // tool's name+input. Virtual messages don't arrive until REPL completes,
  // so this is the only source of a live hint during execution.
  if (isActiveGroup) {
    for (const id_0 of toolUseIds) {
      if (!inProgressToolUseIDs.has(id_0)) continue;
      const latest = lookups.progressMessagesByToolUseID.get(id_0)?.at(-1)?.data;
      if (latest?.type === 'repl_tool_call' && latest.phase === 'start') {
        const input = latest.toolInput as {
          command?: string;
          pattern?: string;
          queries?: Array<{
            pattern?: string;
          }>;
          file_path?: string;
        };
        // A Grep with several queries is hinted by its first.
        const pattern = input.pattern ?? input.queries?.[0]?.pattern;
        incomingHint = input.file_path ?? (pattern ? `"${pattern}"` : undefined) ?? input.command ?? latest.toolName;
      }
    }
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

  // Non-verbose mode: Show counts with blinking grey dot while active, green dot when finalized
  // Use present tense when active, past tense when finalized

  // Defensive: If all counts are 0, don't render the collapsed group
  // This shouldn't happen in normal operation, but handles edge cases
  if (!hasMemoryOps && !hasNonMemoryOps) {
    return null;
  }

  // Find the slowest in-progress shell command in this group. BashTool yields
  // progress every second but the collapsed renderer never showed it — long
  // commands (npm install, tests) looked frozen. Its elapsed goes on the
  // header next to the count — that's the line people watch — and its output
  // size stays on the ⎿ hint below.
  let slowestShellSeconds: number | undefined;
  let slowestShellLines = 0;
  if (isFullscreenEnvEnabled() && isActiveGroup) {
    for (const id_1 of toolUseIds) {
      if (!inProgressToolUseIDs.has(id_1)) continue;
      const data = lookups.progressMessagesByToolUseID.get(id_1)?.at(-1)?.data;
      // A Git batch ticks in milliseconds and counts no lines — a watch can
      // run for minutes, and without its clock the group looks frozen.
      const shell = data?.type === 'bash_progress' || data?.type === 'powershell_progress' ? {
        seconds: data.elapsedTimeSeconds,
        lines: data.totalLines
      } : data?.type === 'git_progress' ? {
        seconds: Math.floor(data.elapsedMs / 1000),
        lines: 0
      } : undefined;
      if (!shell) continue;
      if (slowestShellSeconds === undefined || shell.seconds > slowestShellSeconds) {
        slowestShellSeconds = shell.seconds;
        slowestShellLines = shell.lines;
      }
    }
  }
  // The header owns the clock now, so the hint only adds what it doesn't say.
  const shellProgressSuffix = slowestShellSeconds !== undefined && slowestShellSeconds >= SHELL_PROGRESS_MIN_SECONDS && slowestShellLines > 0 ? ` (${slowestShellLines} ${slowestShellLines === 1 ? 'line' : 'lines'})` : '';

  // The MCP calls keep their own clock. Each call's last mcp_progress tick
  // carries when it started and, once it is done, how long it took — the
  // ticks replace each other, so only the last one is guaranteed to be there.
  const mcpCalls: McpCallTiming[] = [];
  if (mcpCallCount > 0) {
    for (const id_2 of toolUseIds) {
      const tick = lookups.progressMessagesByToolUseID.get(id_2)?.findLast(p => p.data.type === 'mcp_progress')?.data;
      if (tick?.type !== 'mcp_progress') continue;
      mcpCalls.push({
        tick,
        running: isActiveGroup === true && inProgressToolUseIDs.has(id_2)
      });
    }
  }
  const mcpSpan = mcpBatchSpan(mcpCalls);

  // Build non-memory parts first (search, read, repl, mcp, bash) — these render
  // before memory so the line reads "Ran 3 shell commands, recalled 1 memory".
  const nonMemParts: React.ReactNode[] = [];

  // On a Nerd Font every part leads with its action's icon and the line drops
  // its leading dot column. The icons carry the dot's status: they fade while
  // the group runs, like a running tool row's, and go red with an error.
  const partIcons = getCollapsedPartIcons(nerdFont);
  const partStatus: ToolIconStatus = isActiveGroup ? anyError ? 'error' : 'running' : 'done';
  function partIcon(kind: CollapsedPartKind): React.ReactNode {
    return partIcons && <><ToolStatusGlyph icon={partIcons[kind]} status={partStatus} />{' '}</>;
  }

  // Git operations lead the line — they're the load-bearing outcome.
  function pushPart(kind: CollapsedPartKind, key: string, verb: string, body: React.ReactNode): void {
    const isFirst = nonMemParts.length === 0;
    if (!isFirst) nonMemParts.push(<Text key={`comma-${key}`}>, </Text>);
    nonMemParts.push(<Text key={key}>
        {partIcon(kind)}{isFirst ? verb[0]!.toUpperCase() + verb.slice(1) : verb} {body}
      </Text>);
  }
  if (isFullscreenEnvEnabled() && message.commits?.length) {
    const byKind = {
      committed: 'committed',
      amended: 'amended commit',
      'cherry-picked': 'cherry-picked'
    };
    for (const kind of ['committed', 'amended', 'cherry-picked'] as const) {
      const shas = message.commits.filter(c => c.kind === kind).map(c_0 => c_0.sha);
      if (shas.length) {
        pushPart('commit', kind, byKind[kind], <Text bold>{shas.join(', ')}</Text>);
      }
    }
  }
  if (isFullscreenEnvEnabled() && message.pushes?.length) {
    const branches = uniq(message.pushes.map(p => p.branch));
    pushPart('push', 'push', 'pushed to', <Text bold>{branches.join(', ')}</Text>);
  }
  if (isFullscreenEnvEnabled() && message.branches?.length) {
    const byAction = {
      merged: 'merged',
      rebased: 'rebased onto'
    };
    for (const b of message.branches) {
      pushPart('branch', `br-${b.action}-${b.ref}`, byAction[b.action], <Text bold>{b.ref}</Text>);
    }
  }
  if (isFullscreenEnvEnabled() && message.prs?.length) {
    const verbs = {
      created: 'created',
      edited: 'edited',
      merged: 'merged',
      commented: 'commented on',
      closed: 'closed',
      ready: 'marked ready'
    };
    for (const pr of message.prs) {
      pushPart('pr', `pr-${pr.action}-${pr.number}`, verbs[pr.action], pr.url ? <PrBadge number={pr.number} url={pr.url} bold /> : <Text bold>PR #{pr.number}</Text>);
    }
  }
  // Writes come next: like the git ops above, they're the outcome of the group,
  // not the lookups that led to it. One verb per kind, so a group that creates
  // and deletes doesn't flatten into "updated" — and the verbs are the tools'
  // own words, so an Edit reads as "Updated" and a Refactor rename as "Renamed". 'R' (a
  // file that changed path) and 'S' (a symbol renamed in place) share that last
  // row: both are a rename, and the ⎿ rows are what tell them apart.
  const writeVerbs = [['A', 'create', writeCounts.A, isActiveGroup ? 'creating' : 'created'], ['M', 'update', writeCounts.M, isActiveGroup ? 'updating' : 'updated'], ['D', 'delete', writeCounts.D, isActiveGroup ? 'deleting' : 'deleted'], ['R', 'rename', writeCounts.R + writeCounts.S, isActiveGroup ? 'renaming' : 'renamed']] as const;
  for (const [kind, part, count, verb] of writeVerbs) {
    if (count === 0) continue;
    pushPart(part, `write-${kind}`, verb, <>
          <Text bold>{count}</Text> {count === 1 ? 'file' : 'files'}
        </>);
  }
  if (searchCount > 0) {
    const isFirst_0 = nonMemParts.length === 0;
    const searchVerb = isActiveGroup ? isFirst_0 ? 'Searching for' : 'searching for' : isFirst_0 ? 'Searched for' : 'searched for';
    if (!isFirst_0) {
      nonMemParts.push(<Text key="comma-s">, </Text>);
    }
    nonMemParts.push(<Text key="search">
        {partIcon('search')}{searchVerb} <Text bold>{searchCount}</Text>{' '}
        {searchCount === 1 ? 'pattern' : 'patterns'}
      </Text>);
  }
  if (readCount > 0) {
    const isFirst_1 = nonMemParts.length === 0;
    const readVerb = isActiveGroup ? isFirst_1 ? 'Reading' : 'reading' : isFirst_1 ? 'Read' : 'read';
    if (!isFirst_1) {
      nonMemParts.push(<Text key="comma-r">, </Text>);
    }
    nonMemParts.push(<Text key="read">
        {partIcon('read')}{readVerb} <Text bold>{readCount}</Text>{' '}
        {readCount === 1 ? 'file' : 'files'}
      </Text>);
  }
  if (listCount > 0) {
    const isFirst_2 = nonMemParts.length === 0;
    const listVerb = isActiveGroup ? isFirst_2 ? 'Listing' : 'listing' : isFirst_2 ? 'Listed' : 'listed';
    if (!isFirst_2) {
      nonMemParts.push(<Text key="comma-l">, </Text>);
    }
    nonMemParts.push(<Text key="list">
        {partIcon('list')}{listVerb} <Text bold>{listCount}</Text>{' '}
        {listCount === 1 ? 'directory' : 'directories'}
      </Text>);
  }
  if (replCount > 0) {
    const replVerb = isActiveGroup ? "REPL'ing" : "REPL'd";
    if (nonMemParts.length > 0) {
      nonMemParts.push(<Text key="comma-repl">, </Text>);
    }
    nonMemParts.push(<Text key="repl">
        {partIcon('repl')}{replVerb} <Text bold>{replCount}</Text>{' '}
        {replCount === 1 ? 'time' : 'times'}
      </Text>);
  }
  if (mcpCallCount > 0) {
    const serverLabel = message.mcpServerNames?.map(n => n.replace(/^claude\.ai /, '')).join(', ') || 'MCP';
    const isFirst_3 = nonMemParts.length === 0;
    const verb_0 = isActiveGroup ? isFirst_3 ? 'Calling' : 'calling' : isFirst_3 ? 'Called' : 'called';
    if (!isFirst_3) {
      nonMemParts.push(<Text key="comma-mcp">, </Text>);
    }
    // The clock sits inside this part, not at the end of the line, so it
    // can't be read as the shell commands' or the memories' time.
    nonMemParts.push(<Text key="mcp">
        {partIcon('mcp')}{verb_0} {serverLabel}
        {mcpCallCount > 1 && <>
            {' '}
            <Text bold>{mcpCallCount}</Text> times
          </>}
        {mcpSpan && <McpGroupElapsedTime startedAt={mcpSpan.startedAt} endedAt={mcpSpan.endedAt} />}
      </Text>);
  }
  if (isFullscreenEnvEnabled() && bashCount > 0) {
    const isFirst_4 = nonMemParts.length === 0;
    const verb_1 = isActiveGroup ? isFirst_4 ? 'Running' : 'running' : isFirst_4 ? 'Ran' : 'ran';
    if (!isFirst_4) {
      nonMemParts.push(<Text key="comma-bash">, </Text>);
    }
    nonMemParts.push(<Text key="bash">
        {partIcon('bash')}{verb_1} <Text bold>{bashCount}</Text> shell{' '}
        {bashCount === 1 ? 'command' : 'commands'}
      </Text>);
  }

  // Build memory parts, one scope at a time in MEMORY_SCOPES order (global,
  // private, team) — rendered after nonMemParts. Reads are not among them: a
  // recalled memory is a context load, so it gets its own "Loaded …" line
  // below instead of a verb on this line.
  const hasPrecedingNonMem = nonMemParts.length > 0;
  const memParts: React.ReactNode[] = [];
  function pushMemPart(key: string, active: string, done: string, body: React.ReactNode): void {
    const isFirst = !hasPrecedingNonMem && memParts.length === 0;
    const verb = isActiveGroup ? active : done;
    if (!isFirst) memParts.push(<Text key={`comma-${key}`}>, </Text>);
    memParts.push(<Text key={key}>
        {partIcon('memory')}{isFirst ? verb[0]!.toUpperCase() + verb.slice(1) : verb} {body}
      </Text>);
  }
  for (const scope of MEMORY_SCOPES) {
    const ops = memoryOps?.[scope];
    if (!ops) continue;
    if (ops.search > 0) {
      pushMemPart(`${scope}-mem-search`, 'searching', 'searched', `${scope} memories`);
    }
    if (ops.write > 0) {
      pushMemPart(`${scope}-mem-write`, 'writing', 'wrote', <>
          <Text bold>{ops.write}</Text> {scope} {plural(ops.write, 'memory', 'memories')}
        </>);
    }
  }
  const hasWriteTotals = writeAdditions > 0 || writeDeletions > 0;
  // Every memory read is subtracted out of readCount (collapseReadSearch.ts),
  // so a group of nothing but recalls has no badge left to render. The
  // "Loaded …" line stands on its own then, exactly as a rules line does, and
  // takes over the expand hint the badge would have carried — and drops the
  // badge's top margin, so it sits flush under an attachment's Loaded line.
  const hasBadgeParts = nonMemParts.length > 0 || memParts.length > 0;
  return <Box flexDirection="column" marginTop={hasBadgeParts ? 1 : 0} backgroundColor={bg}>
      {hasBadgeParts && <Box flexDirection="row">
        {partIcons ? null : isActiveGroup ? <ToolUseLoader shouldAnimate isUnresolved isError={anyError} /> : <Box minWidth={2} />}
        <Text dimColor={!isActiveGroup}>
          {nonMemParts}
          {memParts}
          {slowestShellSeconds !== undefined && <ShellGroupElapsedTime elapsedTimeSeconds={slowestShellSeconds} />}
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
      {isActiveGroup && displayedHint !== undefined &&
    // Row layout: 4-wide gutter for ⎿, then a flex column for the text.
    // Ink's wrap stays inside the right column so continuation lines
    // indent under ⎿. MAX_HINT_CHARS in commandAsHint caps total at ~5 lines.
    <Box flexDirection="row">
          <Box width={4} flexShrink={0}>
            <Text dimColor>{'  ⎿ '}</Text>
          </Box>
          <Box flexDirection="column" flexGrow={1}>
            {displayedHint.split('\n').map((line, i, arr) => <Text key={`hint-${i}`} dimColor>
                {line}
                {i === arr.length - 1 && shellProgressSuffix}
              </Text>)}
          </Box>
        </Box>}
      {/* The latest written file, only while the group runs — a finished group is one line. */}
      {isActiveGroup && displayedWrite !== undefined && <Box flexDirection="row">
          <Box width={4} flexShrink={0}>
            <Text dimColor>{'  ⎿ '}</Text>
          </Box>
          <Box flexDirection="column" flexGrow={1}>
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
          </Box>
        </Box>}
      {message.hookTotalMs !== undefined && message.hookTotalMs > 0 && <Text dimColor>
          {'  ⎿ '}Ran {message.hookCount} PreToolUse{' '}
          {message.hookCount === 1 ? 'hook' : 'hooks'} (
          {formatSecondsShort(message.hookTotalMs)})
        </Text>}
    </Box>;
}
