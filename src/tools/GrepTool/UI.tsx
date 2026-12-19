import { c as _c } from "react-compiler-runtime";
import type { ToolResultBlockParam } from '@anthropic-ai/sdk/resources/index.mjs';
import React from 'react';
import { CtrlOToExpand } from 'src/terminal/CtrlOToExpand.js';
import { FallbackToolUseErrorMessage } from 'src/agent/ui/FallbackToolUseErrorMessage.js';
import { MessageResponse } from 'src/agent/ui/MessageResponse.js';
import { TOOL_SUMMARY_MAX_LENGTH } from 'src/tools/constants/toolLimits.js';
import { Box, Text } from 'src/terminal/ink.js';
import type { ToolProgressData } from 'src/tools/Tool.js';
import type { ProgressMessage } from 'src/shared/types/message.js';
import { FILE_NOT_FOUND_CWD_NOTE, getDisplayPath } from 'src/shared/fs/file.js';
import { truncate } from 'src/shared/text/format.js';
import { extractTag } from 'src/agent/messages/messages.js';

// Reusable component for search result summaries
function SearchResultSummary(t0: {
  count: number;
  countLabel: string;
  // Read after the count label: "Found 2 files without a match".
  qualifier?: string;
  secondaryCount?: number;
  secondaryLabel?: string;
  content?: string;
  verbose: boolean;
}) {
  const $ = _c(27);
  const {
    count,
    countLabel,
    qualifier,
    secondaryCount,
    secondaryLabel,
    content,
    verbose
  } = t0;
  let t1;
  if ($[0] !== count) {
    t1 = <Text bold={true}>{count} </Text>;
    $[0] = count;
    $[1] = t1;
  } else {
    t1 = $[1];
  }
  let t2;
  if ($[2] !== count || $[3] !== countLabel || $[26] !== qualifier) {
    t2 = (count === 0 || count > 1 ? countLabel : countLabel.slice(0, -1)) + (qualifier ?? '');
    $[2] = count;
    $[3] = countLabel;
    $[26] = qualifier;
    $[4] = t2;
  } else {
    t2 = $[4];
  }
  let t3;
  if ($[5] !== t1 || $[6] !== t2) {
    t3 = <Text>Found {t1}{t2}</Text>;
    $[5] = t1;
    $[6] = t2;
    $[7] = t3;
  } else {
    t3 = $[7];
  }
  const primaryText = t3;
  let t4;
  if ($[8] !== secondaryCount || $[9] !== secondaryLabel) {
    t4 = secondaryCount !== undefined && secondaryLabel ? <Text>{" "}across <Text bold={true}>{secondaryCount} </Text>{secondaryCount === 0 || secondaryCount > 1 ? secondaryLabel : secondaryLabel.slice(0, -1)}</Text> : null;
    $[8] = secondaryCount;
    $[9] = secondaryLabel;
    $[10] = t4;
  } else {
    t4 = $[10];
  }
  const secondaryText = t4;
  if (verbose) {
    let t5;
    if ($[11] === Symbol.for("react.memo_cache_sentinel")) {
      t5 = <Text dimColor={true}>    </Text>;
      $[11] = t5;
    } else {
      t5 = $[11];
    }
    let t6;
    if ($[12] !== primaryText || $[13] !== secondaryText) {
      t6 = <Box flexDirection="row"><Text>{t5}{primaryText}{secondaryText}</Text></Box>;
      $[12] = primaryText;
      $[13] = secondaryText;
      $[14] = t6;
    } else {
      t6 = $[14];
    }
    let t7;
    if ($[15] !== content) {
      t7 = <Box marginLeft={4}><Text>{content}</Text></Box>;
      $[15] = content;
      $[16] = t7;
    } else {
      t7 = $[16];
    }
    let t8;
    if ($[17] !== t6 || $[18] !== t7) {
      t8 = <Box flexDirection="column">{t6}{t7}</Box>;
      $[17] = t6;
      $[18] = t7;
      $[19] = t8;
    } else {
      t8 = $[19];
    }
    return t8;
  }
  let t5;
  if ($[20] !== count) {
    t5 = count > 0 && <CtrlOToExpand />;
    $[20] = count;
    $[21] = t5;
  } else {
    t5 = $[21];
  }
  let t6;
  if ($[22] !== primaryText || $[23] !== secondaryText || $[24] !== t5) {
    t6 = <MessageResponse height={1}><Text>{primaryText}{secondaryText} {t5}</Text></MessageResponse>;
    $[22] = primaryText;
    $[23] = secondaryText;
    $[24] = t5;
    $[25] = t6;
  } else {
    t6 = $[25];
  }
  return t6;
}
type Output = {
  mode?: 'content' | 'files_with_matches' | 'files_without_match' | 'count' | 'symbols';
  numFiles: number;
  filenames: string[];
  content?: string;
  numLines?: number; // For content mode
  numMatches?: number; // For count and symbols mode
};
export function renderToolUseMessage({
  pattern,
  path,
  queries
}: Partial<{
  pattern: string;
  path?: string;
  queries: Array<{
    pattern: string;
    path?: string;
  }>;
}>, {
  verbose
}: {
  verbose: boolean;
}): React.ReactNode {
  if (queries && queries.length > 0) {
    return queries.map(query => {
      const where = query.path ?? path;
      return where ? `"${query.pattern}" in "${verbose ? where : getDisplayPath(where)}"` : `"${query.pattern}"`;
    }).join(', ');
  }
  if (!pattern) {
    return null;
  }
  const parts = [`pattern: "${pattern}"`];
  if (path) {
    parts.push(`path: "${verbose ? path : getDisplayPath(path)}"`);
  }
  return parts.join(', ');
}
export function renderToolUseErrorMessage(result: ToolResultBlockParam['content'], {
  verbose
}: {
  verbose: boolean;
}): React.ReactNode {
  if (!verbose && typeof result === 'string' && extractTag(result, 'tool_use_error')) {
    const errorMessage = extractTag(result, 'tool_use_error');
    if (errorMessage?.includes(FILE_NOT_FOUND_CWD_NOTE)) {
      return <MessageResponse>
          <Text color="error">File not found</Text>
        </MessageResponse>;
    }
    return <MessageResponse>
        <Text color="error">Error searching files</Text>
      </MessageResponse>;
  }
  return <FallbackToolUseErrorMessage result={result} verbose={verbose} />;
}
export function renderToolResultMessage({
  mode = 'files_with_matches',
  filenames,
  numFiles,
  content,
  numLines,
  numMatches
}: Output, _progressMessagesForMessage: ProgressMessage<ToolProgressData>[], {
  verbose
}: {
  verbose: boolean;
}): React.ReactNode {
  if (mode === 'content') {
    return <SearchResultSummary count={numLines ?? 0} countLabel="lines" content={content} verbose={verbose} />;
  }
  if (mode === 'count') {
    return <SearchResultSummary count={numMatches ?? 0} countLabel="matches" secondaryCount={numFiles} secondaryLabel="files" content={content} verbose={verbose} />;
  }
  if (mode === 'symbols') {
    return <SearchResultSummary count={numMatches ?? 0} countLabel="symbols" secondaryCount={numFiles} secondaryLabel="files" content={content} verbose={verbose} />;
  }

  // files_with_matches and files_without_match modes; the second lists the
  // files LACKING the pattern, and says so as the model is told.
  const fileListContent = filenames.map(filename => filename).join('\n');
  return <SearchResultSummary count={numFiles} countLabel="files" qualifier={mode === 'files_without_match' ? ' without a match' : undefined} content={fileListContent} verbose={verbose} />;
}
export function getToolUseSummary(input: Partial<{
  pattern: string;
  queries: Array<{
    pattern: string;
  }>;
  path?: string;
  glob?: string;
  type?: string;
  output_mode?: 'content' | 'files_with_matches' | 'files_without_match' | 'count' | 'symbols';
  head_limit?: number;
}> | undefined): string | null {
  if (input?.queries && input.queries.length > 0) {
    return truncate(input.queries.map(query => query.pattern).join(', '), TOOL_SUMMARY_MAX_LENGTH);
  }
  if (!input?.pattern) {
    return null;
  }
  return truncate(input.pattern, TOOL_SUMMARY_MAX_LENGTH);
}
