import React from 'react';
import { COLLAPSE_TOOLS, type CollapseToolId } from 'src/agent/tools/collapseTools.js';
import { SelectMulti } from 'src/terminal/custom-select/SelectMulti.js';
import { Box, Text } from 'src/terminal/ink.js';
type Props = {
  folded: ReadonlySet<CollapseToolId>;
  /** Receives the kinds left out, in list order. */
  onComplete: (uncollapsedTools: CollapseToolId[]) => void;
  onCancel: () => void;
};

const ID_COLUMN = Math.max(...COLLAPSE_TOOLS.map(tool => tool.id.length)) + 3;
// Module-level: SelectMulti resets its selection when the options array changes.
const OPTIONS = COLLAPSE_TOOLS.map(({
  id,
  example
}) => ({
  label: <Text>{id.padEnd(ID_COLUMN)}<Text dimColor>{example}</Text></Text>,
  value: id
}));

/**
 * `/config` → "Collapse tools": one checkbox per kind of action. A checked one
 * folds into the collapsed group; an unchecked one keeps its own row.
 * Space toggles, Enter saves, Esc cancels.
 */
export function CollapseToolsPicker({
  folded,
  onComplete,
  onCancel
}: Props): React.ReactNode {
  return <Box flexDirection="column" gap={1}>
      <Text>Choose which tools fold into one line:</Text>
      <SelectMulti options={OPTIONS} visibleOptionCount={OPTIONS.length} defaultValue={[...folded]} hideIndexes onSubmit={values => onComplete(COLLAPSE_TOOLS.map(tool => tool.id).filter(id => !values.includes(id)))} onCancel={onCancel} />
      <Text dimColor>Space toggles · an unchecked tool keeps its own row</Text>
    </Box>;
}
