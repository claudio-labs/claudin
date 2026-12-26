import { feature } from 'bun:bundle';
import figures from 'figures';
import * as React from 'react';
import { SentryErrorBoundary } from 'src/platform/SentryErrorBoundary.js';
import { Box, Text, useTheme } from 'src/terminal/ink.js';
import { filterToolProgressMessages, type Tool, type Tools } from 'src/tools/Tool.js';
import type { NormalizedUserMessage, ProgressMessage } from 'src/shared/types/message.js';
import { deleteClassifierApproval, getClassifierApproval } from 'src/permissions/classifierApprovals.js';
import { withoutSystemReminders } from 'src/shared/text/displayTags.js';
import { extractTag, type buildMessageLookups } from 'src/agent/messages/messages.js';
import { MessageResponse, ToolResultBody } from 'src/agent/ui/MessageResponse.js';
import { HookProgressMessage } from 'src/agent/ui/messages/HookProgressMessage.js';
type Props = {
  message: NormalizedUserMessage;
  lookups: ReturnType<typeof buildMessageLookups>;
  toolUseID: string;
  progressMessagesForMessage: ProgressMessage[];
  style?: 'condensed';
  tool?: Tool;
  tools: Tools;
  verbose: boolean;
  width: number | string;
  isTranscriptMode?: boolean;
};
export function UserToolSuccessMessage({
  message,
  lookups,
  toolUseID,
  progressMessagesForMessage,
  style,
  tool,
  tools,
  verbose,
  width,
  isTranscriptMode
}: Props): React.ReactNode {
  const [theme] = useTheme();

  // Capture classifier approval once on mount, then delete from Map to prevent linear growth.
  // useState lazy initializer ensures the value persists across re-renders.
  const [classifierRule] = React.useState(() => getClassifierApproval(toolUseID));
  React.useEffect(() => {
    deleteClassifierApproval(toolUseID);
  }, [toolUseID]);

  const fallbackContent = React.useMemo(() => {
    if (!Array.isArray(message.message.content)) return null;
    const toolResultBlock = message.message.content.find(block => block.type === 'tool_result');
    if (!toolResultBlock || typeof toolResultBlock.content !== 'string') {
      return null;
    }
    // What the model read, which is all a sub-agent's result has: the notes to
    // the model in it are not for the user.
    return withoutSystemReminders(extractTag(toolResultBlock.content, 'persisted-output') ?? toolResultBlock.content).trimEnd();
  }, [message.message.content]);
  // Resumed transcripts deserialize toolUseResult via raw JSON.parse with no
  // validation (parseJSONL). A partial/corrupt/old-format result crashes
  // renderToolResultMessage on first field access (anthropics/claude-code#39817).
  // Validate against outputSchema before rendering.
  const parsedOutput = message.toolUseResult ? tool?.outputSchema?.safeParse(message.toolUseResult) : undefined;
  if (!message.toolUseResult || !tool || parsedOutput && !parsedOutput.success) {
    return fallbackContent ? <Box flexDirection="column">
          <Box flexDirection="column" width={width}>
            <ToolResultBody>{tool?.renderToolResultText?.(fallbackContent) ?? fallbackContent}</ToolResultBody>
            {feature('BASH_CLASSIFIER') ? classifierRule && <MessageResponse height={1}>
                    <Text dimColor>
                      <Text color="success">{figures.tick}</Text>
                      {' Auto-approved · matched '}
                      {`"${classifierRule}"`}
                    </Text>
                  </MessageResponse> : null}
          </Box>
          <SentryErrorBoundary>
            <HookProgressMessage hookEvent="PostToolUse" lookups={lookups} toolUseID={toolUseID} verbose={verbose} isTranscriptMode={isTranscriptMode} />
          </SentryErrorBoundary>
        </Box> : null;
  }
  const toolResult = parsedOutput?.data ?? message.toolUseResult;
  const renderedMessage = tool.renderToolResultMessage?.(toolResult as never, filterToolProgressMessages(progressMessagesForMessage), {
    style,
    theme,
    tools,
    verbose,
    isTranscriptMode,
    input: lookups.toolUseByToolUseID.get(toolUseID)?.input
  }) ?? null;

  // Don't render anything if the tool result message is null
  if (renderedMessage === null) {
    return null;
  }

  // Tools that return '' from userFacingName opt out of tool chrome and
  // render like plain assistant text. Skip the tool-result width constraint
  // so MarkdownTable's SAFETY_MARGIN=4 (tuned for the assistant-text 2-col
  // dot gutter) holds — otherwise tables wrap their box-drawing chars.
  const rendersAsAssistantText = tool.userFacingName(undefined) === '';
  return <Box flexDirection="column">
      <Box flexDirection="column" width={rendersAsAssistantText ? undefined : width}>
        <ToolResultBody>{renderedMessage}</ToolResultBody>
        {feature('BASH_CLASSIFIER') ? classifierRule && <MessageResponse height={1}>
                <Text dimColor>
                  <Text color="success">{figures.tick}</Text>
                  {' Auto-approved \u00b7 matched '}
                  {`"${classifierRule}"`}
                </Text>
              </MessageResponse> : null}
      </Box>
      <SentryErrorBoundary>
        <HookProgressMessage hookEvent="PostToolUse" lookups={lookups} toolUseID={toolUseID} verbose={verbose} isTranscriptMode={isTranscriptMode} />
      </SentryErrorBoundary>
    </Box>;
}
