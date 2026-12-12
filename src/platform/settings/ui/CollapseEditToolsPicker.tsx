import React from 'react';
import { COLLAPSIBLE_EDIT_TOOLS } from 'src/agent/tools/collapseEditTools.js';
import { SelectMulti } from 'src/terminal/custom-select/SelectMulti.js';
import { Box, Text } from 'src/terminal/ink.js';
type Props = {
  initialTools: ReadonlySet<string>;
  onComplete: (tools: string[]) => void;
  onCancel: () => void;
};

// Module-level: SelectMulti resets its selection when the options array changes.
const OPTIONS = COLLAPSIBLE_EDIT_TOOLS.map(name => ({
  label: name,
  value: name
}));

/**
 * `/config` → "Collapse edits": one checkbox per edit tool. A checked tool
 * folds into the collapsed group; an unchecked one keeps its own diff block.
 * Space toggles, Enter saves, Esc cancels.
 */
export function CollapseEditToolsPicker({
  initialTools,
  onComplete,
  onCancel
}: Props): React.ReactNode {
  return <Box flexDirection="column" gap={1}>
      <Text>Choose which edit tools fold into the collapsed group:</Text>
      <SelectMulti options={OPTIONS} defaultValue={COLLAPSIBLE_EDIT_TOOLS.filter(name => initialTools.has(name))} hideIndexes onSubmit={values => onComplete(COLLAPSIBLE_EDIT_TOOLS.filter(name => values.includes(name)))} onCancel={onCancel} />
      <Text dimColor>Space toggles · an unchecked tool keeps its own diff</Text>
    </Box>;
}
