import * as React from 'react';
import { MessageResponse } from 'src/agent/ui/MessageResponse.js';
import type { ProgressMessage } from 'src/shared/types/message.js';
import type { WaitProgress } from 'src/shared/types/tools.js';
import { Box, Text } from 'src/terminal/ink.js';
import { ShellProgressMessage } from 'src/tools/BashTool/ui/ShellProgressMessage.js';
import { ThenRuns } from 'src/tools/shared/editThen/ThenRuns.js';
import type { ThenRun } from 'src/tools/shared/editThen/editThenShape.js';

/** A wait on a row of its own: the last line it read and for how long it has waited, as a running command shows them. */
export function renderToolUseProgressMessage(progressMessages: ProgressMessage<WaitProgress>[]): React.ReactNode {
  const tick = progressMessages.at(-1)?.data;
  if (!tick) return null;
  const line = tick.lastLine ?? '';
  return <ShellProgressMessage output={line} fullOutput={line} elapsedTimeSeconds={tick.elapsedTimeSeconds} verbose={false} />;
}

/** How the wait ended, and what came of the commands that followed it. */
export function renderWaitResult(status: string, then: ThenRun[] | undefined, verbose: boolean): React.ReactNode {
  return <MessageResponse>
      <Box flexDirection="column">
        <Text>{status}</Text>
        <ThenRuns runs={then} verbose={verbose} />
      </Box>
    </MessageResponse>;
}
