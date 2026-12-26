import * as React from 'react';
import type { ProgressMessage } from 'src/shared/types/message.js';
import type { WaitProgress } from 'src/shared/types/tools.js';
import { ShellProgressMessage } from 'src/tools/BashTool/ui/ShellProgressMessage.js';

/** A wait on a row of its own: the last line it read and for how long it has waited, as a running command shows them. */
export function renderToolUseProgressMessage(progressMessages: ProgressMessage<WaitProgress>[]): React.ReactNode {
  const tick = progressMessages.at(-1)?.data;
  if (!tick) return null;
  const line = tick.lastLine ?? '';
  return <ShellProgressMessage output={line} fullOutput={line} elapsedTimeSeconds={tick.elapsedTimeSeconds} verbose={false} />;
}
