import figures from 'figures'
import React from 'react'
import { errorMessage } from 'src/shared/errors.js'
import { logError } from 'src/shared/log.js'
import { padToWidth } from 'src/shared/text/truncate.js'
import { useIsInsideModal, useModalOrTerminalSize } from 'src/terminal/contexts/modalContext.js'
import { useRegisterOverlay } from 'src/terminal/contexts/overlayContext.js'
import { Pane } from 'src/terminal/design-system/Pane.js'
import { useExitOnCtrlCDWithKeybindings } from 'src/terminal/hooks/useExitOnCtrlCDWithKeybindings.js'
import { useTerminalSize } from 'src/terminal/hooks/useTerminalSize.js'
import { Box, Text, useInput } from 'src/terminal/ink.js'
import { hasNerdFontGlyphs } from 'src/terminal/terminalFont.js'
import type { Theme } from 'src/terminal/theme/theme.js'
import { BRANCH_ICON } from 'src/vcs/git/format-branch.js'
import {
  lastLine,
  STACK_ACTIONS,
  type StackAction,
  type StackActionResult,
} from 'src/vcs/stack/runStackAction.js'
import type { StackBranch, StackRead, StackView } from 'src/vcs/stack/stackView.js'

const LEAD_WIDTH = 4 // the cursor, then the state's dot
const PR_WIDTH = 8
const STATE_WIDTH = 8
const NOTE_WIDTH = 14
const GAP = '  '

const STATE_COLOR: Record<StackBranch['state'], keyof Theme> = {
  open: 'success',
  draft: 'inactive',
  queued: 'warning',
  merged: 'merged',
  closed: 'error',
  'no PR': 'inactive',
}

type Mode = 'list' | 'confirm' | 'busy'

export type StackScreenProps = {
  readStack: () => Promise<StackRead>
  /** Resolves once the session is on the branch; the screen closes itself. */
  onCheckOut: (branch: StackBranch, stack: StackView) => Promise<void>
  runAction: (action: StackAction) => Promise<StackActionResult>
  /** The action stopped on a conflict: whoever opened the screen takes it on. */
  onConflict: (action: StackAction, output: string) => void
  openUrl: (url: string) => Promise<boolean>
  onCancel: () => void
}

/**
 * The stack of pull requests the current branch is in, its top first as on
 * GitHub. Enter goes to a branch; what changes branches asks first.
 */
export function StackScreen({
  readStack,
  onCheckOut,
  runAction,
  onConflict,
  openUrl,
  onCancel,
}: StackScreenProps): React.ReactNode {
  useRegisterOverlay('stack-screen')
  const size = useModalOrTerminalSize(useTerminalSize())
  const insideModal = useIsInsideModal()
  const width = size.columns - (insideModal ? 2 : 4)

  const [mode, setMode] = React.useState<Mode>('list')
  const [read, setRead] = React.useState<StackRead>()
  const [failure, setFailure] = React.useState<string>()
  const [focusedName, setFocusedName] = React.useState<string>()
  const [pending, setPending] = React.useState<StackAction>()
  const [notice, setNotice] = React.useState<{ text: string; ok: boolean }>()
  const mounted = React.useRef(true)
  React.useEffect(() => () => void (mounted.current = false), [])

  const reload = React.useCallback(async (): Promise<void> => {
    const next = await readStack()
    if (mounted.current) setRead(next)
  }, [readStack])
  React.useEffect(() => {
    reload().catch(error => {
      if (mounted.current) setFailure(errorMessage(error))
    })
  }, [reload])

  const stack = read?.stack ?? null
  const rows = React.useMemo(() => stack?.branches.toReversed() ?? [], [stack])
  const byName = rows.findIndex(row => row.name === focusedName)
  const focusedIndex = byName >= 0 ? byName : Math.max(0, rows.findIndex(row => row.current))
  const focused: StackBranch | undefined = rows[focusedIndex]

  const exitState = useExitOnCtrlCDWithKeybindings(onCancel)

  async function run(work: () => Promise<void>): Promise<void> {
    setMode('busy')
    setNotice(undefined)
    try {
      await work()
    } catch (error) {
      logError(error)
      if (mounted.current) setNotice({ text: errorMessage(error), ok: false })
    }
    if (mounted.current) setMode('list')
  }

  const act = (action: StackAction): Promise<void> =>
    run(async () => {
      const result = await runAction(action)
      if (result.kind === 'conflict') {
        onConflict(action, result.output)
        return
      }
      await reload()
      if (mounted.current) setNotice({ text: lastLine(result.output), ok: true })
    })

  useInput(
    (input, key) => {
      if (mode === 'confirm') {
        if (key.return && pending) void act(pending)
        else if (key.escape) setMode('list')
        return
      }
      setNotice(undefined)
      if (key.escape) {
        onCancel()
        return
      }
      if (!stack || !focused) return
      if (key.upArrow || key.downArrow) {
        const next = rows[focusedIndex + (key.upArrow ? -1 : 1)]
        if (next) setFocusedName(next.name)
        return
      }
      if (key.return) {
        if (focused.current) onCancel()
        else if (focused.state === 'merged') setNotice({ text: `${focused.name} is merged already.`, ok: false })
        else void run(() => onCheckOut(focused, stack))
        return
      }
      if (key.ctrl || key.meta) return
      if (input === 'o') {
        if (focused.pr?.url) void openUrl(focused.pr.url)
        else setNotice({ text: `${focused.name} has no pull request yet.`, ok: false })
        return
      }
      const action = STACK_ACTIONS.find(candidate => candidate.key === input)
      if (!action) return
      if (!stack.tracked) {
        setNotice({ text: 'This stack is only on GitHub so far. Enter on a branch brings it here first.', ok: false })
        return
      }
      setPending(action)
      setMode('confirm')
    },
    { isActive: mode !== 'busy' },
  )

  const nameWidth = Math.max(16, width - LEAD_WIDTH - PR_WIDTH - STATE_WIDTH - NOTE_WIDTH - GAP.length * 3)
  const icon = hasNerdFontGlyphs() ? BRANCH_ICON : '⎇'
  const hints = exitState.pending
    ? `Press ${exitState.keyName} again to exit`
    : stack
      ? '↑↓ select · Enter go to the branch · O open PR · R rebase · S sync · P submit · Esc close'
      : 'Esc close'

  return (
    <Pane color="suggestion">
      <Box flexDirection="column">
        <Text>
          <Text bold color="suggestion">
            Stack
          </Text>
          <Text dimColor>
            {rows.length > 0 ? ` (${rows.length} ${rows.length === 1 ? 'branch' : 'branches'} on ${stack!.trunk})` : ''}
          </Text>
        </Text>
        {rows.map((row, i) => (
          <Text key={row.name} wrap="truncate">
            <Text color="suggestion">{i === focusedIndex ? `${figures.pointer} ` : '  '}</Text>
            <Text color={STATE_COLOR[row.state]}>● </Text>
            <Text color={i === focusedIndex ? 'suggestion' : undefined} bold={row.current}>
              {padToWidth(`${icon} ${row.name}${row.current ? ' (current)' : ''}`, nameWidth)}
            </Text>
            {GAP}
            {padToWidth(row.pr ? `#${row.pr.number}` : '', PR_WIDTH)}
            {GAP}
            <Text color={STATE_COLOR[row.state]}>{padToWidth(row.state, STATE_WIDTH)}</Text>
            {GAP}
            <Text color="warning">{row.needsRebase ? 'needs rebase' : ''}</Text>
          </Text>
        ))}
        {stack ? (
          <Text dimColor>
            {' '.repeat(LEAD_WIDTH)}
            {icon} {stack.trunk}
          </Text>
        ) : null}
        <Box marginTop={1}>
          {mode === 'confirm' && pending ? (
            <Text color="warning">
              gh stack {pending.args.join(' ')} {pending.effect} Enter to run it · Esc to leave it
            </Text>
          ) : mode === 'busy' ? (
            <Text dimColor>Working…</Text>
          ) : failure ? (
            <Text color="error">{failure}</Text>
          ) : notice ? (
            <Text color={notice.ok ? 'success' : 'warning'}>{notice.text}</Text>
          ) : read === undefined ? (
            <Text dimColor>Reading the stack…</Text>
          ) : read.stack === null ? (
            <NoStack missing={read.missing} />
          ) : (
            <Text> </Text>
          )}
        </Box>
        <Text dimColor>{hints}</Text>
      </Box>
    </Pane>
  )
}

function NoStack({ missing }: { missing: boolean }): React.ReactNode {
  // Commands on lines of their own: one that wraps cannot be copied.
  const next = missing
    ? ['To make one, install the extension:', 'gh extension install github/gh-stack']
    : ['Start one here, or join pull requests that exist:', 'gh stack init · gh stack link <pr> <pr>']
  return (
    <Box flexDirection="column">
      <Text>This branch is not in a stack of pull requests. {next[0]}</Text>
      <Text color="suggestion">{next[1]}</Text>
    </Box>
  )
}
