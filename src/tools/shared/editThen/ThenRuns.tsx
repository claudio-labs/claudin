// What became of the `then` commands of a call, drawn under its own result: one row each and, where the
// result is spelled out, what a failed one printed.
import * as React from 'react'
import { Box, Text } from 'src/terminal/ink.js'
import { OutputLine } from 'src/tools/BashTool/ui/OutputLine.js'
import type { ThenRun } from 'src/tools/shared/editThen/editThenShape.js'

function verdictOf({ ran, exitCode }: ThenRun): React.ReactNode {
  if (!ran) return <Text dimColor>not run</Text>
  // Interrupted, or sent to the background, where it can still pass.
  if (exitCode === null) return <Text dimColor>did not finish</Text>
  return exitCode === 0 ? <Text color="success">✓</Text> : <Text color="error">{`✗ exit ${exitCode}`}</Text>
}

export function ThenRuns({ runs, verbose }: { runs: ThenRun[] | undefined; verbose: boolean }): React.ReactNode {
  return (
    <Box flexDirection="column">
      {(runs ?? []).map((run, index) => (
        <React.Fragment key={index}>
          <Text dimColor={run.ran && run.exitCode === 0}>
            {`$ ${run.command}  `}
            {verdictOf(run)}
          </Text>
          {verbose && run.exitCode ? <OutputLine content={run.output} verbose={verbose} isError /> : null}
        </React.Fragment>
      ))}
    </Box>
  )
}
