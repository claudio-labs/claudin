import figures from 'figures'
import React from 'react'
import { type LiveSession, listLiveSessions } from 'src/sessions/concurrentSessions.js'
import { errorMessage } from 'src/shared/errors.js'
import { logError } from 'src/shared/log.js'
import { truncateToWidth } from 'src/shared/text/truncate.js'
import { useIsInsideModal, useModalOrTerminalSize } from 'src/terminal/contexts/modalContext.js'
import { useRegisterOverlay } from 'src/terminal/contexts/overlayContext.js'
import { Pane } from 'src/terminal/design-system/Pane.js'
import { useExitOnCtrlCDWithKeybindings } from 'src/terminal/hooks/useExitOnCtrlCDWithKeybindings.js'
import { useTerminalSize } from 'src/terminal/hooks/useTerminalSize.js'
import { Box, Text, useInput } from 'src/terminal/ink.js'
import { stringWidth } from 'src/terminal/ink/stringWidth.js'
import { hasNerdFontGlyphs } from 'src/terminal/terminalFont.js'
import TextInput from 'src/terminal/text-input/TextInput.js'
import { BRANCH_ICON, WORKTREE_ICON } from 'src/vcs/git/format-branch.js'
import type { Worktree } from 'src/vcs/git/worktree/listWorktrees.js'
import { validateWorktreeSlug } from 'src/vcs/git/worktree/slugNaming.js'
import {
  buildWorktreeRows,
  removalRefusal,
  type WorktreeRow,
} from 'src/vcs/git/worktree/ui/worktreeRows.js'
import { readWorktreeChanges, type WorktreeChanges } from 'src/vcs/git/worktree/worktreeChanges.js'

/** Title, column header, the gap and status line, the hints; the Pane's two outside a modal. */
const CHROME_ROWS = 7
const LEAD_WIDTH = 4 // the cursor, then the status dot
const GAP = '  '
const STATE_WIDTH = 12
const SYNC_WIDTH = 9
const HELD_WIDTH = 10

type Mode = 'list' | 'create' | 'remove' | 'busy'

export type WorktreesScreenProps = {
  loadWorktrees: () => Promise<Worktree[]>
  /** The root of the checkout this session works in. */
  currentRoot: string
  /** Resolves once the session is there; the screen closes itself. */
  onEnter: (row: WorktreeRow) => Promise<void>
  onCreate: (name: string) => Promise<void>
  onRemove: (row: WorktreeRow) => Promise<void>
  onCancel: () => void
  maxHeight?: number
  loadLiveSessions?: () => Promise<LiveSession[]>
  readChanges?: (path: string) => Promise<WorktreeChanges | null>
}

function pad(text: string, width: number): string {
  const cut = truncateToWidth(text, width)
  return cut + ' '.repeat(Math.max(0, width - stringWidth(cut)))
}

/**
 * The repository's worktrees: which one this session is in, what each holds,
 * and who else works there. Enter moves the session, as a `cd` into it would.
 */
export function WorktreesScreen({
  loadWorktrees,
  currentRoot,
  onEnter,
  onCreate,
  onRemove,
  onCancel,
  maxHeight,
  loadLiveSessions = listLiveSessions,
  readChanges = readWorktreeChanges,
}: WorktreesScreenProps): React.ReactNode {
  useRegisterOverlay('worktrees-screen')
  const size = useModalOrTerminalSize(useTerminalSize())
  const insideModal = useIsInsideModal()
  const width = size.columns - (insideModal ? 2 : 4)
  const visible = Math.max(3, (maxHeight ?? size.rows) - CHROME_ROWS)

  const [mode, setMode] = React.useState<Mode>('list')
  const [worktrees, setWorktrees] = React.useState<readonly Worktree[]>()
  const [changes, setChanges] = React.useState<ReadonlyMap<string, WorktreeChanges | null>>(() => new Map())
  const [liveElsewhere, setLiveElsewhere] = React.useState<LiveSession[]>([])
  const [focusedPath, setFocusedPath] = React.useState<string>()
  const [notice, setNotice] = React.useState<string>()
  const [name, setName] = React.useState('')
  const [nameCursor, setNameCursor] = React.useState(0)
  const mounted = React.useRef(true)
  React.useEffect(() => () => void (mounted.current = false), [])

  const reload = React.useCallback(async (): Promise<void> => {
    const [listed, live] = await Promise.all([loadWorktrees(), loadLiveSessions()])
    if (!mounted.current) return
    setWorktrees(listed)
    setLiveElsewhere(live)
    // Each fills its row in as it answers: `git status` takes a second in a
    // large checkout, and the list is of use before that.
    for (const { path, bare, prunable } of listed) {
      if (bare || prunable !== undefined) continue
      void readChanges(path).then(read => {
        if (mounted.current) setChanges(known => new Map(known).set(path, read))
      }, logError)
    }
  }, [loadWorktrees, loadLiveSessions, readChanges])
  React.useEffect(() => {
    reload().catch(error => {
      if (!mounted.current) return
      setWorktrees([])
      setNotice(errorMessage(error))
    })
  }, [reload])

  const rows = React.useMemo(
    () => buildWorktreeRows({ worktrees: worktrees ?? [], changes, liveElsewhere, currentRoot }),
    [worktrees, changes, liveElsewhere, currentRoot],
  )
  const byPath = rows.findIndex(row => row.worktree.path === focusedPath)
  const focusedIndex = byPath >= 0 ? byPath : Math.max(0, rows.findIndex(row => row.current))
  const focused: WorktreeRow | undefined = rows[focusedIndex]
  const start = Math.max(0, Math.min(focusedIndex - Math.floor(visible / 2), rows.length - visible))

  const exitState = useExitOnCtrlCDWithKeybindings(onCancel, undefined, mode !== 'create')

  /** Run what a key asked for; on failure the list is back with the reason. */
  async function run(work: () => Promise<void>, then?: () => Promise<void>): Promise<void> {
    setMode('busy')
    setNotice(undefined)
    try {
      await work()
      await then?.()
    } catch (error) {
      logError(error)
      if (mounted.current) setNotice(errorMessage(error))
    }
    if (mounted.current) setMode('list')
  }

  function submitName(value: string): void {
    const slug = value.trim()
    try {
      if (slug === '') throw new Error('A worktree needs a name.')
      validateWorktreeSlug(slug)
    } catch (error) {
      setNotice(errorMessage(error))
      return
    }
    void run(() => onCreate(slug))
  }

  function requestRemoval(row: WorktreeRow): void {
    const refusal = removalRefusal(row)
    setNotice(refusal)
    if (!refusal) setMode('remove')
  }

  useInput(
    (input, key) => {
      if (mode === 'create') {
        if (key.escape) {
          setNotice(undefined)
          setMode('list')
        }
        return
      }
      if (mode === 'remove') {
        if (key.return && focused) void run(() => onRemove(focused), reload)
        else if (key.escape) setMode('list')
        return
      }
      setNotice(undefined)
      if (key.upArrow || key.downArrow) {
        const next = rows[focusedIndex + (key.upArrow ? -1 : 1)]
        if (next) setFocusedPath(next.worktree.path)
      } else if (key.escape) onCancel()
      else if (!focused) return
      else if (key.return) {
        if (focused.current) onCancel()
        else if (focused.state === 'gone') setNotice('Its directory is gone. Backspace takes it off the list.')
        else void run(() => onEnter(focused))
      } else if (key.backspace || key.delete) requestRemoval(focused)
      else if (input === 'n' && !key.ctrl && !key.meta) {
        setName('')
        setNameCursor(0)
        setMode('create')
      }
    },
    { isActive: mode !== 'busy' },
  )

  const nerd = hasNerdFontGlyphs()
  const shared = Math.max(24, width - LEAD_WIDTH - STATE_WIDTH - SYNC_WIDTH - HELD_WIDTH - GAP.length * 4)
  const nameWidth = Math.floor(shared * 0.45)
  const branchWidth = shared - nameWidth

  const status =
    mode === 'create' ? (
      <Box flexDirection="row">
        <Text>New worktree: </Text>
        <TextInput
          value={name}
          onChange={value => {
            setNotice(undefined)
            setName(value)
          }}
          onSubmit={submitName}
          placeholder="name"
          columns={Math.max(10, width - 14)}
          cursorOffset={nameCursor}
          onChangeCursorOffset={setNameCursor}
          showCursor
        />
      </Box>
    ) : mode === 'remove' && focused ? (
      <Text color="warning">
        Remove the worktree {focused.name}?{focused.worktree.branch ? ` The branch ${focused.worktree.branch} stays.` : ''} Enter to remove · Esc to keep
      </Text>
    ) : notice ? (
      <Text color="warning">{notice}</Text>
    ) : mode === 'busy' ? (
      <Text dimColor>Working…</Text>
    ) : worktrees === undefined ? (
      <Text dimColor>Loading worktrees…</Text>
    ) : (
      <Text> </Text>
    )

  const hints = exitState.pending
    ? `Press ${exitState.keyName} again to exit`
    : mode === 'create'
      ? 'Enter create and enter it · Esc cancel'
      : '↑↓ select · Enter work there · N new · Backspace/Del remove · Esc close'

  return (
    <Pane color="suggestion">
      <Box flexDirection="column">
        <Text>
          <Text bold color="suggestion">
            Worktrees
          </Text>
          <Text dimColor>{rows.length > 0 ? ` (${focusedIndex + 1} of ${rows.length})` : ''}</Text>
        </Text>
        <Text dimColor bold>
          {' '.repeat(LEAD_WIDTH) +
            [pad('Worktree', nameWidth), pad('Branch', branchWidth), pad('Changes', STATE_WIDTH), pad('Remote', SYNC_WIDTH)].join(GAP)}
        </Text>
        <Box flexDirection="column" minHeight={Math.min(visible, Math.max(3, rows.length))}>
          {rows.slice(start, start + visible).map((row, i) => (
            <WorktreeLine
              key={row.worktree.path}
              row={row}
              focused={start + i === focusedIndex}
              nerd={nerd}
              nameWidth={nameWidth}
              branchWidth={branchWidth}
            />
          ))}
        </Box>
        <Box marginTop={1}>{status}</Box>
        {/* The name box has the status line, so its complaint takes this one. */}
        {mode === 'create' && notice ? (
          <Text color="warning" wrap="truncate">
            {notice}
          </Text>
        ) : (
          <Text dimColor>{hints}</Text>
        )}
      </Box>
    </Pane>
  )
}

/** One line in one `<Text>`, so a narrow terminal cuts it instead of wrapping columns apart. */
function WorktreeLine({
  row,
  focused,
  nerd,
  nameWidth,
  branchWidth,
}: {
  row: WorktreeRow
  focused: boolean
  nerd: boolean
  nameWidth: number
  branchWidth: number
}): React.ReactNode {
  const icon = nerd && !row.worktree.main ? `${WORKTREE_ICON} ` : ''
  const branch = row.branch ? `${nerd ? BRANCH_ICON : '⎇'} ${row.branch}` : ''
  const dot = row.current ? 'success' : row.heldBy.length > 0 ? 'warning' : 'inactive'
  const held = row.current ? 'here' : row.heldBy.map(pid => `pid ${pid}`).join(' ')
  return (
    <Text wrap="truncate">
      <Text color="suggestion">{focused ? `${figures.pointer} ` : '  '}</Text>
      <Text color={dot}>● </Text>
      <Text color={focused ? 'suggestion' : undefined} bold={focused}>
        {pad(`${icon}${row.name}`, nameWidth)}
      </Text>
      {GAP}
      <Text color="suggestion">{pad(branch, branchWidth)}</Text>
      {GAP}
      <Text color={row.state === 'gone' ? 'error' : undefined} dimColor={row.state === 'clean'}>
        {pad(row.state, STATE_WIDTH)}
      </Text>
      {GAP}
      {pad(row.sync, SYNC_WIDTH)}
      <Text dimColor>
        {GAP}
        {held}
      </Text>
    </Text>
  )
}
