import React from 'react'
import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import { Box, Text } from 'src/terminal/ink.js'
import { shouldShowAlwaysAllowOptions } from 'src/permissions/permissionsLoader.js'
import { usePermissionRequestLogging } from 'src/permissions/ui/hooks.js'
import { PermissionDialog } from 'src/permissions/ui/PermissionDialog.js'
import {
  PermissionPrompt,
  type PermissionPromptOption,
} from 'src/permissions/ui/PermissionPrompt.js'
import type { PermissionRequestProps } from 'src/permissions/ui/PermissionRequest.js'
import { PermissionRuleExplanation } from 'src/permissions/ui/PermissionRuleExplanation.js'
import { monitorSource } from 'src/tools/MonitorTool/monitorSource.js'
import { shellCommandOf } from 'src/tools/WaitForTool/shellCommand.js'

type OptionValue = 'yes' | 'yes-dont-ask-again' | 'no'

export function MonitorPermissionRequest({
  toolUseConfirm,
  onDone,
  onReject,
  workerBadge,
}: PermissionRequestProps) {
  const { command, setup, ws, mcp_event, description } = toolUseConfirm.input as {
    command?: string
    setup?: string
    ws?: { url: string }
    mcp_event?: { server: string; event: string }
    description?: string
  }
  // Shared by Monitor and WaitFor — both delegate to the Bash rules — so the
  // label comes from the tool rather than a literal.
  const label = toolUseConfirm.tool.userFacingName(toolUseConfirm.input)
  // A WaitFor setup runs once before the first poll, and the Bash rules judged
  // the two as one command, so the dialog shows that command.
  const source = setup
    ? shellCommandOf({ command: command ?? '', setup })
    : monitorSource({ command, ws, mcp_event })

  usePermissionRequestLogging(toolUseConfirm)

  const handleSelect = (
    value: OptionValue,
    feedback?: string,
  ) => {
    switch (value) {
      case 'yes': {
        toolUseConfirm.onAllow(toolUseConfirm.input, [], feedback)
        onDone()
        break
      }
      case 'yes-dont-ask-again': {
        // The rules the Bash check suggested for the command it judged, as the
        // Bash dialog saves them: one per part of a compound command or of a
        // WaitFor `setup && command`, and the exact command where no prefix is
        // safe. The first two words alone left the other parts asking again,
        // and widened `python3 -m http.server 8000` to any `python3 -m`.
        // Rules only: for a command that writes a file the check suggests
        // acceptEdits mode and the directory instead, which this row never
        // promised.
        const suggestedRules = ('suggestions' in toolUseConfirm.permissionResult
          ? toolUseConfirm.permissionResult.suggestions ?? []
          : []
        ).filter(update => update.type === 'addRules')
        if (suggestedRules.length) {
          toolUseConfirm.onAllow(toolUseConfirm.input, suggestedRules)
          onDone()
          break
        }
        // No suggested rule (an ask rule decided it, or the command writes a
        // file): save the rule under 'Bash'
        // toolName because checkPermissions
        // delegates to bashToolHasPermission which matches rules against
        // BashTool. Using 'Monitor' here would create a rule that's never
        // checked. Command-specific prefix (like BashTool's shellRuleMatching).
        const cmdForRule = command?.trim() || ''
        const prefix = cmdForRule.split(/\s+/).slice(0, 2).join(' ')
        toolUseConfirm.onAllow(toolUseConfirm.input, prefix ? [
          {
            type: 'addRules',
            rules: [{ toolName: 'Bash', ruleContent: `${prefix}:*` }],
            behavior: 'allow',
            destination: 'localSettings',
          },
        ] : [])
        onDone()
        break
      }
      case 'no': {
        toolUseConfirm.onReject(feedback)
        onReject()
        onDone()
        break
      }
    }
  }

  const handleCancel = () => {
    toolUseConfirm.onReject()
    onReject()
    onDone()
  }

  // A Monitor `ws` or `mcp_event` source is asked for every time: there is no
  // Bash rule that could stand for a socket or an event stream.
  const showAlwaysAllow = !ws && !mcp_event && shouldShowAlwaysAllowOptions()
  const originalCwd = getOriginalCwd()

  const options: PermissionPromptOption<OptionValue>[] = [
    {
      label: 'Yes',
      value: 'yes',
      feedbackConfig: { type: 'accept' },
    },
  ]

  if (showAlwaysAllow) {
    options.push({
      label: (
        <Text>
          Yes, and don&apos;t ask again for{' '}
          <Text bold>{label}</Text> commands in{' '}
          <Text bold>{originalCwd}</Text>
        </Text>
      ),
      value: 'yes-dont-ask-again',
    })
  }

  options.push({
    label: 'No',
    value: 'no',
    feedbackConfig: { type: 'reject' },
  })

  const toolAnalyticsContext = {
    toolName: toolUseConfirm.tool.name,
    isMcp: toolUseConfirm.tool.isMcp ?? false,
  }

  return (
    <PermissionDialog title={label} workerBadge={workerBadge}>
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Text>
          {label}({source})
        </Text>
        {description ? (
          <Text dimColor>{description}</Text>
        ) : null}
      </Box>
      <Box flexDirection="column">
        <PermissionRuleExplanation
          permissionResult={toolUseConfirm.permissionResult}
          toolType="tool"
        />
        <PermissionPrompt
          options={options}
          onSelect={handleSelect}
          onCancel={handleCancel}
          toolAnalyticsContext={toolAnalyticsContext}
        />
      </Box>
    </PermissionDialog>
  )
}
