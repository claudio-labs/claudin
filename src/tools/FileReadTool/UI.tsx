import type { ToolResultBlockParam } from '@anthropic-ai/sdk/resources/index.mjs';
import * as React from 'react';
import { extractTag } from 'src/agent/messages/messages.js';
import { FallbackToolUseErrorMessage } from 'src/agent/ui/FallbackToolUseErrorMessage.js';
import { FilePathLink } from 'src/terminal/FilePathLink.js';
import { InlineImage } from 'src/terminal/image/InlineImage.js';
import { MessageResponse } from 'src/agent/ui/MessageResponse.js';
import { Text } from 'src/terminal/ink.js';
import { FILE_NOT_FOUND_CWD_NOTE, getDisplayPath } from 'src/shared/fs/file.js';
import { formatFileSize } from 'src/shared/text/format.js';
import { getPlansDirectory } from 'src/agent/plans/plans.js';
import { getTaskOutputDir } from 'src/agent/tasks/diskOutput.js';
import type { Input, Output } from 'src/tools/FileReadTool/schemas.js';

/**
 * Check if a file path is an agent output file and extract the task ID.
 * Agent output files follow the pattern: {projectTempDir}/tasks/{taskId}.output
 */
function getAgentOutputTaskId(filePath: string): string | null {
  const prefix = `${getTaskOutputDir()}/`;
  const suffix = '.output';
  if (filePath.startsWith(prefix) && filePath.endsWith(suffix)) {
    const taskId = filePath.slice(prefix.length, -suffix.length);
    // Validate it looks like a task ID (alphanumeric, reasonable length)
    if (taskId.length > 0 && taskId.length <= 20 && /^[a-zA-Z0-9_-]+$/.test(taskId)) {
      return taskId;
    }
  }
  return null;
}

/** How many paths a batch's tool-use line names before "+N more". */
const BATCH_PATHS_NAMED = 3;

/** "3 files: a.ts, b.ts, c.ts" — the tool-use line of a batch Read (batchRead.ts). */
function batchUseSummary(paths: readonly string[]): string {
  const named = paths.slice(0, BATCH_PATHS_NAMED).map(p => getDisplayPath(p));
  const more = paths.length - named.length;
  return `${paths.length} files: ${named.join(', ')}${more > 0 ? `, +${more} more` : ''}`;
}
export function renderToolUseMessage({
  file_path,
  file_paths,
  offset,
  limit,
  pages
}: Partial<Input>, {
  verbose
}: {
  verbose: boolean;
}): React.ReactNode {
  if (file_paths !== undefined) {
    return batchUseSummary(file_paths);
  }
  if (!file_path) {
    return null;
  }

  // For agent output files, return empty string so no parentheses are shown
  // The task ID is displayed separately by AssistantToolUseMessage
  if (getAgentOutputTaskId(file_path)) {
    return '';
  }
  const displayPath = verbose ? file_path : getDisplayPath(file_path);
  if (pages) {
    return <>
        <FilePathLink filePath={file_path}>{displayPath}</FilePathLink>
        {` · pages ${pages}`}
      </>;
  }
  if (verbose && (offset || limit)) {
    const startLine = offset ?? 1;
    const lineRange = limit ? `lines ${startLine}-${startLine + limit - 1}` : `from line ${startLine}`;
    return <>
        <FilePathLink filePath={file_path}>{displayPath}</FilePathLink>
        {` · ${lineRange}`}
      </>;
  }
  return <FilePathLink filePath={file_path}>{displayPath}</FilePathLink>;
}
export function renderToolUseTag({
  file_path
}: Partial<Input>): React.ReactNode {
  const agentTaskId = file_path ? getAgentOutputTaskId(file_path) : null;

  // Show agent task ID for Read tool when reading agent output
  if (!agentTaskId) {
    return null;
  }
  return <Text dimColor> {agentTaskId}</Text>;
}
// The prefixes stripLineNumberPrefix takes off. No \s here: it crosses line ends, so a run of blank lines would take quadratic time.
const NUMBERED_LINE_RE = /^ *\d+[\u2192\t]/gm;

/** A Read by its text alone: how much of the file it was, as below. With no numbered line (an outline, "unchanged"), its first line says what it is. */
export function renderToolResultText(text: string): React.ReactNode {
  const lines = text.match(NUMBERED_LINE_RE)?.length ?? 0;
  if (lines === 0) return <MessageResponse height={1}><Text wrap="truncate-end">{text.split('\n')[0]}</Text></MessageResponse>;
  return <MessageResponse height={1}>
      <Text>
        Read <Text bold>{lines}</Text> {lines === 1 ? 'line' : 'lines'}
      </Text>
    </MessageResponse>;
}
export function renderToolResultMessage(output: Output): React.ReactNode {
  // TODO: Render recursively
  switch (output.type) {
    case 'image':
      {
        // outputSchema's 'image' arm (FileReadTool.ts) never gained the
        // `filePath` field its internal ImageResult type has carried since
        // it was added for Kitty-terminal inline rendering — bolt it on
        // here rather than losing the feature.
        const {
          originalSize,
          filePath
        } = output.file as typeof output.file & { filePath?: string };
        const formattedSize = formatFileSize(originalSize);
        const fallback = <Text>Read image ({formattedSize})</Text>;
        // Omit height when InlineImage may grow into multi-row placeholders;
        // MessageResponse's height={1} + overflowY="hidden" would clip the
        // image to a single row. Without filePath there's no inline render
        // path, so keep the original single-line layout.
        if (filePath) {
          return <MessageResponse>
            <InlineImage path={filePath} fallback={fallback} />
          </MessageResponse>;
        }
        return <MessageResponse height={1}>{fallback}</MessageResponse>;
      }
    case 'notebook':
      {
        const {
          cells
        } = output.file;
        if (!cells || cells.length < 1) {
          return <Text color="error">No cells found in notebook</Text>;
        }
        return <MessageResponse height={1}>
          <Text>
            Read <Text bold>{cells.length}</Text> cells
          </Text>
        </MessageResponse>;
      }
    case 'pdf':
      {
        const {
          originalSize
        } = output.file;
        const formattedSize = formatFileSize(originalSize);
        return <MessageResponse height={1}>
          <Text>Read PDF ({formattedSize})</Text>
        </MessageResponse>;
      }
    case 'parts':
      {
        return <MessageResponse height={1}>
          <Text>
            Read <Text bold>{output.file.count}</Text>{' '}
            {output.file.count === 1 ? 'page' : 'pages'} (
            {formatFileSize(output.file.originalSize)})
          </Text>
        </MessageResponse>;
      }
    case 'text':
      {
        const {
          numLines
        } = output.file;
        return <MessageResponse height={1}>
          <Text>
            Read <Text bold>{numLines}</Text>{' '}
            {numLines === 1 ? 'line' : 'lines'}
          </Text>
        </MessageResponse>;
      }
    case 'file_unchanged':
      {
        return <MessageResponse height={1}>
          <Text dimColor>Unchanged since last read</Text>
        </MessageResponse>;
      }
    case 'outline':
      {
        const {
          symbolCount,
          preview,
          totalLines
        } = output.file;
        if (preview) {
          return <MessageResponse height={1}>
            <Text>
              Read preview (<Text bold>{totalLines}</Text> lines)
            </Text>
          </MessageResponse>;
        }
        return <MessageResponse height={1}>
          <Text>
            Read outline (<Text bold>{symbolCount}</Text>{' '}
            {symbolCount === 1 ? 'symbol' : 'symbols'})
          </Text>
        </MessageResponse>;
      }
    case 'batch':
      {
        // Numbered lines only: an outline or an unchanged stub shows none, and
        // then the count is left out rather than printed as 0.
        const {
          files,
          notShown
        } = output;
        const lines = files.reduce((sum, file) => sum + file.lines, 0);
        const total = files.length + notShown.length;
        const tail = `${notShown.length > 0 ? ` of ${total}` : ''} ${total === 1 ? 'file' : 'files'}${lines > 0 ? ` (${lines} lines)` : ''}`;
        return <MessageResponse height={1}>
          <Text>
            Read <Text bold>{files.length}</Text>{tail}
          </Text>
        </MessageResponse>;
      }
  }
}
export function renderToolUseErrorMessage(result: ToolResultBlockParam['content'], {
  verbose
}: {
  verbose: boolean;
}): React.ReactNode {
  if (!verbose && typeof result === 'string') {
    // FileReadTool throws from call() so errors lack <tool_use_error> wrapping —
    // check the raw string directly for the cwd note marker.
    if (result.includes(FILE_NOT_FOUND_CWD_NOTE)) {
      return <MessageResponse>
          <Text color="error">File not found</Text>
        </MessageResponse>;
    }
    if (extractTag(result, 'tool_use_error')) {
      return <MessageResponse>
          <Text color="error">Error reading file</Text>
        </MessageResponse>;
    }
  }
  return <FallbackToolUseErrorMessage result={result} verbose={verbose} />;
}
export function userFacingName(input: Partial<Input> | undefined): string {
  if (input?.file_path?.startsWith(getPlansDirectory())) {
    return 'Reading Plan';
  }
  if (input?.file_path && getAgentOutputTaskId(input.file_path)) {
    return 'Read agent output';
  }
  return 'Read';
}
export function getToolUseSummary(input: Partial<Input> | undefined): string | null {
  if (input?.file_paths !== undefined) {
    return batchUseSummary(input.file_paths);
  }
  if (!input?.file_path) {
    return null;
  }
  // For agent output files, just show the task ID
  const agentTaskId = getAgentOutputTaskId(input.file_path);
  if (agentTaskId) {
    return agentTaskId;
  }
  return getDisplayPath(input.file_path);
}
