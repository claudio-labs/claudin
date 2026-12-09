/**
 * Which other agent's project config Claudin reads: the startup question in a
 * project set up for several, and `/harness`.
 */
import * as React from 'react'

import {
  describeHarnessContents,
  formatHarnessTokens,
  type ProjectHarness,
} from 'src/platform/foreignConfig/harnesses.js'
import type { Harness } from 'src/platform/import/types.js'
import { ConfigurableShortcutHint } from 'src/terminal/ConfigurableShortcutHint.js'
import { type OptionWithDescription, Select } from 'src/terminal/custom-select/index.js'
import { Byline } from 'src/terminal/design-system/Byline.js'
import { Dialog } from 'src/terminal/design-system/Dialog.js'
import { KeyboardShortcutHint } from 'src/terminal/design-system/KeyboardShortcutHint.js'
import { Text } from 'src/terminal/ink.js'

export type HarnessPickerProps = {
  cwd: string
  harnesses: readonly ProjectHarness[]
  /** What `all` keeps in context, from `estimateAllTokens`. */
  allTokens: number
  /** The setting as it is; unset at the startup question. */
  current?: Harness
  /** What Esc does, as the footer says it: "cancel" unless given. */
  cancelLabel?: string
  onChoose: (harness: Harness) => void
  onCancel: () => void
}

function labelled(label: string, value: Harness, current: Harness | undefined): string {
  return value === current ? `${label} (current)` : label
}

/** One option per agent found, then every agent, then none. */
export function harnessOptions({
  cwd,
  harnesses,
  allTokens,
  current,
}: Pick<HarnessPickerProps, 'cwd' | 'harnesses' | 'allTokens' | 'current'>): OptionWithDescription<Harness>[] {
  return [
    ...harnesses.map(harness => ({
      label: labelled(harness.label, harness.id, current),
      value: harness.id,
      description: `${describeHarnessContents(harness, cwd)} · ${formatHarnessTokens(harness.tokens)}`,
    })),
    {
      label: labelled('All', 'all', current),
      value: 'all',
      description: `${current === undefined ? 'every agent, as now' : 'every agent'} · ${formatHarnessTokens(allTokens)}`,
    },
    {
      label: labelled('None', 'none', current),
      value: 'none',
      description: "only Claudin's own: .claudin/, AGENTS.md or CLAUDE.md, .agents/skills",
    },
  ]
}

function title(harnesses: readonly ProjectHarness[]): string {
  if (harnesses.length === 1) return `This project has config for ${harnesses[0]!.label}`
  return `This project has config for ${harnesses.length} agents`
}

export function HarnessPicker(props: HarnessPickerProps): React.ReactNode {
  const options = harnessOptions(props)
  return (
    <Dialog
      title={title(props.harnesses)}
      subtitle="Which one's context should Claudin read? Its instruction file, rules, skills, commands, agents and hooks."
      onCancel={props.onCancel}
      inputGuide={exitState =>
        exitState.pending ? (
          <Text>Press {exitState.keyName} again to exit</Text>
        ) : (
          <Byline>
            <KeyboardShortcutHint shortcut="Enter" action="choose" />
            <ConfigurableShortcutHint
              action="confirm:no"
              context="Confirmation"
              fallback="Esc"
              description={props.cancelLabel ?? 'cancel'}
            />
          </Byline>
        )
      }
    >
      <Select
        options={options}
        defaultValue={props.current}
        defaultFocusValue={props.current ?? options[0]!.value}
        visibleOptionCount={options.length}
        onChange={props.onChoose}
        onCancel={props.onCancel}
      />
      <Text dimColor>
        Saved to .claudin/settings.local.json, for you only · /harness changes it
      </Text>
    </Dialog>
  )
}
