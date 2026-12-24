import type { UUID } from 'crypto'
import { existsSync } from 'fs'
import React from 'react'
import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import { type LiveSession, listLiveSessions } from 'src/sessions/concurrentSessions.js'
import { deleteSessionFiles } from 'src/sessions/deleteSession.js'
import { saveCustomTitle, saveTag } from 'src/sessions/sessionStorage.js'
import { normalizeTopic } from 'src/sessions/topics.js'
import { sessionsIn, suggestTopics as askForTopics } from 'src/sessions/topicSuggestions.js'
import { SessionPreview } from 'src/sessions/ui/SessionPreview.js'
import {
  buildSessionRows,
  type CurrentSession,
  filterSessionRows,
  groupSessionRows,
  layoutSessionLines,
  layoutTopicLines,
  scrollStartFor,
  type SessionRow,
} from 'src/sessions/ui/sessionRows.js'
import { SESSION_LINE_ROWS, SessionsTable } from 'src/sessions/ui/SessionsTable.js'
import { errorMessage } from 'src/shared/errors.js'
import { logError } from 'src/shared/log.js'
import type { LogOption } from 'src/shared/types/logs.js'
import { useIsInsideModal, useModalOrTerminalSize } from 'src/terminal/contexts/modalContext.js'
import { useRegisterOverlay } from 'src/terminal/contexts/overlayContext.js'
import { Pane } from 'src/terminal/design-system/Pane.js'
import { useExitOnCtrlCDWithKeybindings } from 'src/terminal/hooks/useExitOnCtrlCDWithKeybindings.js'
import { useSearchInput } from 'src/terminal/hooks/useSearchInput.js'
import { useTerminalSize } from 'src/terminal/hooks/useTerminalSize.js'
import { Box, Text, useInput, useTerminalFocus } from 'src/terminal/ink.js'
import { SearchBox } from 'src/terminal/SearchBox.js'
import wrapText from 'src/terminal/ink/wrap-text.js'
import TextInput from 'src/terminal/text-input/TextInput.js'
import { getBranch } from 'src/vcs/git/git.js'
import { listWorktrees, type Worktree } from 'src/vcs/git/worktree/listWorktrees.js'

/** Header, search box, column header, the gap and status line. */
const CHROME_ROWS = 7
/** The Pane's own divider and the gap above it, drawn only outside the modal slot. */
const PANE_ROWS = 2
/** How often the list re-reads what runs here and in other instances. */
const REFRESH_MS = 1500
/** The topic view reads every session, this many at a time: a group is only right whole. */
const TOPIC_LOAD_COUNT = 200
/** An Enter this soon after a save, or a review opening, was not meant for what is there now. */
const ENTER_SETTLE_MS = 400

// Stable defaults: fresh literals would recompute the rows on every render.
const IDLE: CurrentSession = { turnActive: false, runningAgents: 0, costUSD: 0 }
const readIdle = (): CurrentSession => IDLE
const NO_SESSIONS: readonly string[] = []
const listOwnWorktrees = (): Promise<Worktree[]> => listWorktrees(getOriginalCwd())

/** `suggesting` waits for the topics asked for, `review` shows them unsaved. */
type Mode =
  | 'list'
  | 'search'
  | 'rename'
  | 'topic'
  | 'preview'
  | 'confirm'
  | 'delete'
  | 'suggesting'
  | 'review'

/** The keys of the modes that have their own; the others show the list's. */
const MODE_HINTS: Partial<Record<Mode, string>> = {
  search: 'Type to search · Enter/↓ to the list · Esc clear',
  rename: 'Enter save · Esc cancel',
  topic: 'Enter save, empty for none · Esc cancel',
  suggesting: 'Esc stop',
  review: '↑↓ look through · Enter save all · Esc drop',
}

function heldElsewhere(holder: { pid: number; cwd: string }, then: string): string {
  return `Open in another claudin (pid ${holder.pid}, ${holder.cwd}). Quit it there to ${then}.`
}

/** Why a row cannot be deleted, or undefined when it can: only an inactive one can. */
function deleteRefusal(row: SessionRow): string | undefined {
  if (row.holder) return heldElsewhere(row.holder, 'delete it')
  if (row.status === 'current') return 'This is the session you are in.'
  if (row.status === 'open') return 'Open in this claudin — it can be deleted once claudin restarts.'
  return undefined
}

export type SessionsScreenProps = {
  logs: readonly LogOption[]
  loading?: boolean
  /** The conversation this REPL is on; undefined in the startup picker. */
  currentSessionId?: string
  /** Live figures for the current session, fresher than its transcript; re-read while open. */
  readCurrent?: () => CurrentSession
  /** Sessions this process has visited, most recent first. */
  instanceSessionIds?: readonly string[]
  /** What switching would stop right now, in words; asked on each pick. */
  getRunningWork?: () => string | undefined
  /** `keepRunning`: switch without stopping that work (B in the confirmation). */
  onSelect: (log: LogOption, keepRunning?: boolean) => void
  onCancel: () => void
  onLoadMore?: (count: number) => void
  onLogsChanged?: () => void
  showAllProjects: boolean
  onToggleAllProjects?: () => void
  initialSearchQuery?: string
  maxHeight?: number
  loadLiveSessions?: () => Promise<LiveSession[]>
  loadWorktrees?: () => Promise<Worktree[]>
  /** Removes a session's files; the list drops its row once this resolves. */
  deleteSession?: (sessionId: string, transcriptPath: string | undefined) => Promise<void>
  /** Topics for the sessions without one, by session id; the user reviews them. */
  suggestTopics?: (rows: readonly SessionRow[], signal: AbortSignal) => Promise<ReadonlyMap<string, string>>
}

/**
 * The session list: this conversation and the others visited in this
 * process (green), the ones another claudin has open (yellow — resuming them
 * here would put two writers on one transcript), and the rest (grey).
 */
export function SessionsScreen({
  logs,
  loading = false,
  currentSessionId,
  readCurrent = readIdle,
  instanceSessionIds = NO_SESSIONS,
  getRunningWork,
  onSelect,
  onCancel,
  onLoadMore,
  onLogsChanged,
  showAllProjects,
  onToggleAllProjects,
  initialSearchQuery,
  maxHeight,
  loadLiveSessions = listLiveSessions,
  loadWorktrees = listOwnWorktrees,
  deleteSession = deleteSessionFiles,
  suggestTopics = askForTopics,
}: SessionsScreenProps): React.ReactNode {
  useRegisterOverlay('sessions-screen')
  const size = useModalOrTerminalSize(useTerminalSize())
  const insideModal = useIsInsideModal()
  const isTerminalFocused = useTerminalFocus()
  const height = maxHeight ?? size.rows
  const width = size.columns - (insideModal ? 2 : 4)

  const [mode, setMode] = React.useState<Mode>('list')
  const [liveElsewhere, setLiveElsewhere] = React.useState<LiveSession[]>([])
  const [releasedCostUSD, setReleasedCostUSD] = React.useState<ReadonlyMap<string, number>>(
    () => new Map(),
  )
  const [notice, setNotice] = React.useState<string>()
  const [pending, setPending] = React.useState<{ log: LogOption; work: string }>()
  const [pendingDelete, setPendingDelete] = React.useState<SessionRow>()
  const [deleted, setDeleted] = React.useState<ReadonlySet<string>>(() => new Set())
  /**
   * Topics saved from here, by session id; an empty one was removed. Each
   * stands in for the tag of the `log` it was saved over, until that session
   * is read again.
   */
  const [savedTopics, setSavedTopics] = React.useState<
    ReadonlyMap<string, { log: LogOption; topic: string }>
  >(() => new Map())
  const [suggested, setSuggested] = React.useState<ReadonlyMap<string, string>>()
  const suggestion = React.useRef<AbortController | undefined>(undefined)
  const [branch, setBranch] = React.useState<string>()
  const [worktrees, setWorktrees] = React.useState<readonly Worktree[]>([])
  const [branchOnly, setBranchOnly] = React.useState(false)
  const [byTopic, setByTopic] = React.useState(false)
  /** The session being named, and what is typed as its new title or topic. */
  const [named, setNamed] = React.useState<SessionRow>()
  const [draft, setDraft] = React.useState('')
  const [draftCursor, setDraftCursor] = React.useState(0)
  const [focusedId, setFocusedId] = React.useState<string>()
  const [current, setCurrent] = React.useState(readCurrent)
  const startRef = React.useRef(0)
  const enterMovedAt = React.useRef(0)

  const listHints = byTopic
    ? '↑↓ select · Enter open · type to search · Tab list · Ctrl+G topic · Ctrl+S suggest · Esc close'
    : [
        '↑↓ select · Enter open · type to search · Tab topics',
        onToggleAllProjects ? `Ctrl+A ${showAllProjects ? 'this project' : 'all projects'}` : undefined,
        branch ? 'Ctrl+B branch' : undefined,
        'Ctrl+V preview · Ctrl+R rename · Backspace/Del delete · Esc close',
      ]
        .filter(Boolean)
        .join(' · ')
  // The list's own hints even while a mode shows shorter ones, so the table
  // keeps its height.
  const hintRows = wrapText(listHints, width, 'wrap').split('\n').length
  const tableRows = height - CHROME_ROWS - hintRows - (insideModal ? 0 : PANE_ROWS)
  const visibleLines = Math.max(2, Math.floor(tableRows / SESSION_LINE_ROWS))

  // Re-read while open, so a turn that ends or an instance that goes idle
  // stops blinking, and costs keep up.
  React.useEffect(() => {
    let previous: LiveSession[] = []
    const onLive = (live: LiveSession[]): void => {
      const held = new Set(live.map(session => session.sessionId))
      const released = previous.filter(
        session => !held.has(session.sessionId) && session.costUSD !== undefined,
      )
      if (released.length > 0) {
        setReleasedCostUSD(known => {
          const next = new Map(known)
          for (const session of released) next.set(session.sessionId, session.costUSD!)
          return next
        })
      }
      previous = live
      setLiveElsewhere(live)
    }
    const refresh = (): void => {
      void loadLiveSessions().then(onLive, logError)
      setCurrent(readCurrent())
    }
    refresh()
    const timer = setInterval(refresh, REFRESH_MS)
    return () => clearInterval(timer)
  }, [loadLiveSessions, readCurrent])
  React.useEffect(() => {
    void getBranch().then(setBranch, logError)
    // Outside a repo there are none, and git says so by failing.
    void loadWorktrees().then(setWorktrees, () => {})
  }, [loadWorktrees])
  React.useEffect(() => () => suggestion.current?.abort(), [])

  const typing = mode === 'rename' || mode === 'topic'
  const exitState = useExitOnCtrlCDWithKeybindings(onCancel, undefined, !typing)
  const { query, setQuery, cursorOffset } = useSearchInput({
    isActive: mode === 'search',
    onExit: () => setMode('list'),
    onExitUp: () => setMode('list'),
    initialQuery: initialSearchQuery,
  })

  const allRows = React.useMemo(
    () =>
      buildSessionRows({
        logs,
        currentSessionId,
        instanceSessionIds,
        liveElsewhere,
        releasedCostUSD,
        current: branch ? { ...current, branch } : current,
        cwd: getOriginalCwd(),
        now: new Date(),
        worktrees,
        pathExists: existsSync,
      }),
    [logs, currentSessionId, instanceSessionIds, liveElsewhere, releasedCostUSD, current, branch, worktrees],
  )
  const kept = React.useMemo(
    () =>
      allRows
        .filter(row => !deleted.has(row.sessionId))
        .map(row => {
          const saved = savedTopics.get(row.sessionId)
          return saved && saved.log === row.log ? { ...row, topic: saved.topic || undefined } : row
        }),
    [allRows, deleted, savedTopics],
  )
  const rows = React.useMemo(() => {
    // Only what Enter saves, whatever the search and the branch filter say; a
    // session that got a topic since the request keeps it.
    if (suggested) {
      return groupSessionRows(
        kept.flatMap(row => {
          const topic = suggested.get(row.sessionId)
          return topic && !row.topic && row.status === 'inactive' ? [{ ...row, topic }] : []
        }),
      )
    }
    const onBranch = branchOnly && branch ? kept.filter(row => row.branch === branch) : kept
    const matching = filterSessionRows(onBranch, query)
    return byTopic ? groupSessionRows(matching) : matching
  }, [kept, suggested, branchOnly, branch, query, byTopic])
  const lines = React.useMemo(
    () => (byTopic ? layoutTopicLines(rows) : layoutSessionLines(rows)),
    [rows, byTopic],
  )

  // Focus follows a session, not a position, so rows loading in or a filter
  // changing does not move it; it starts on the first session to switch to.
  const byId = rows.findIndex(row => row.sessionId === focusedId)
  const fallback = rows[0]?.status === 'current' && rows.length > 1 ? 1 : 0
  const focusedIndex = byId >= 0 ? byId : fallback
  const focused: SessionRow | undefined = rows[focusedIndex]
  const focusLine = lines.findIndex(line => line.kind === 'row' && line.index === focusedIndex)
  // A topic's first session brings the header above it along.
  const underTopic = lines[focusLine - 1]?.kind === 'topic'
  const start = Math.min(
    scrollStartFor(startRef.current, Math.max(0, focusLine), visibleLines, lines.length),
    underTopic ? focusLine - 1 : Number.POSITIVE_INFINITY,
  )
  startRef.current = start

  // `logs`, so that each batch asks for the next one: a search or a topic with
  // few rows on screen still has older sessions to look through.
  React.useEffect(() => {
    if (!onLoadMore) return
    if (byTopic) onLoadMore(TOPIC_LOAD_COUNT)
    else if (focusedIndex + visibleLines * 2 >= rows.length) onLoadMore(visibleLines * 3)
  }, [logs, byTopic, focusedIndex, rows.length, visibleLines, onLoadMore])

  /**
   * The sessions other claudins have open, by id, re-read at the moment of
   * acting on one: it may have been opened since the list was drawn.
   */
  async function holdersNow(): Promise<ReadonlyMap<string, LiveSession>> {
    const live = await loadLiveSessions()
    setLiveElsewhere(live)
    return new Map(live.map(session => [session.sessionId, session]))
  }

  async function choose(row: SessionRow): Promise<void> {
    if (row.status === 'current') {
      onCancel()
      return
    }
    if (!row.log) return
    const holder = (await holdersNow()).get(row.sessionId)
    if (holder) {
      setNotice(heldElsewhere(holder, 'continue here'))
      return
    }
    const work = getRunningWork?.()
    if (work) {
      setPending({ log: row.log, work })
      setMode('confirm')
      return
    }
    onSelect(row.log)
  }

  // Backspace (the Mac's delete key) or Delete asks first; only Enter confirms,
  // so a second press never deletes. In the search box they stay editing keys.
  function requestDelete(row: SessionRow): void {
    const refusal = deleteRefusal(row)
    setNotice(refusal)
    if (!refusal && row.log) {
      setPendingDelete(row)
      setMode('delete')
    }
  }

  async function confirmDelete(row: SessionRow): Promise<void> {
    enterMovedAt.current = Date.now()
    setPendingDelete(undefined)
    setMode('list')
    const index = rows.findIndex(candidate => candidate.sessionId === row.sessionId)
    const next = rows[index + 1] ?? rows[index - 1]
    const holder = (await holdersNow()).get(row.sessionId)
    if (holder) {
      setNotice(heldElsewhere(holder, 'delete it'))
      return
    }
    try {
      await deleteSession(row.sessionId, row.log?.fullPath)
    } catch (error) {
      logError(error)
      setNotice(`Could not delete: ${errorMessage(error)}`)
      return
    }
    setFocusedId(next?.sessionId)
    setDeleted(known => new Set(known).add(row.sessionId))
    onLogsChanged?.()
  }

  // The row as it is now, not the one focused at Enter: a refresh can move
  // another session under the focus while the name is typed.
  function startTyping(next: 'rename' | 'topic', row: SessionRow, text: string): void {
    setNamed(row)
    setFocusedId(row.sessionId)
    setDraft(text)
    setDraftCursor(text.length)
    setMode(next)
  }

  function stopTyping(): void {
    setNamed(undefined)
    setDraft('')
    setMode('list')
  }

  async function submitRename({ sessionId, log }: SessionRow, value: string): Promise<void> {
    enterMovedAt.current = Date.now()
    stopTyping()
    const title = value.trim()
    if (!log || !title) return
    try {
      await saveCustomTitle(sessionId as UUID, title, log.fullPath)
    } catch (error) {
      logError(error)
      setNotice(`Could not rename: ${errorMessage(error)}`)
      return
    }
    onLogsChanged?.()
  }

  async function saveTopics(topics: ReadonlyArray<{ row: SessionRow; topic: string }>): Promise<void> {
    const holders = await holdersNow()
    const held: LiveSession[] = []
    const saved = new Map<string, { log: LogOption; topic: string }>()
    let failure: unknown
    for (const { row, topic } of topics) {
      const { sessionId, log } = row
      const holder = holders.get(sessionId)
      if (holder) held.push(holder)
      if (holder || !log) continue
      try {
        await saveTag(sessionId as UUID, topic, log.fullPath)
        saved.set(sessionId, { log, topic })
      } catch (error) {
        logError(error)
        failure = error
      }
    }
    setSavedTopics(known => new Map([...known, ...saved]))
    if (failure) setNotice(`Could not save the topic: ${errorMessage(failure)}`)
    else if (held.length === 1) setNotice(heldElsewhere(held[0]!, 'set its topic'))
    else if (held.length > 1) {
      setNotice(`${held.length} sessions are open in another claudin: their topics were not saved.`)
    }
  }

  async function submitTopic(row: SessionRow, value: string): Promise<void> {
    enterMovedAt.current = Date.now()
    stopTyping()
    const topic = normalizeTopic(value)
    if (row.log && topic !== (row.topic ?? '')) await saveTopics([{ row, topic }])
  }

  async function requestTopics(): Promise<void> {
    // One project's prompts do not go to the account another one is used with.
    if (showAllProjects) {
      setNotice('Topics are suggested for this project only. Press Ctrl+A to go back to it.')
      return
    }
    const controller = new AbortController()
    suggestion.current = controller
    setMode('suggesting')
    try {
      const own = sessionsIn(kept, [getOriginalCwd(), ...worktrees.map(w => w.path)])
      const topics = await suggestTopics(own, controller.signal)
      if (controller.signal.aborted) return
      if (topics.size > 0) {
        enterMovedAt.current = Date.now()
        setSuggested(topics)
        setMode('review')
        return
      }
      setNotice('No topics to suggest.')
    } catch (error) {
      if (controller.signal.aborted) return
      logError(error)
      setNotice(`Could not suggest topics: ${errorMessage(error)}`)
    }
    setMode('list')
  }

  function closeReview(): void {
    enterMovedAt.current = Date.now()
    setSuggested(undefined)
    setMode('list')
  }

  /**
   * Whether an Enter is left over from before what it does changed: pressed
   * twice, held down, or on its way as a review opened. One that is keeps the
   * wait going, so a held key never gets through.
   */
  function isLeftoverEnter(): boolean {
    if (Date.now() - enterMovedAt.current >= ENTER_SETTLE_MS) return false
    enterMovedAt.current = Date.now()
    return true
  }

  function move(delta: number): void {
    const next = rows[Math.max(0, Math.min(rows.length - 1, focusedIndex + delta))]
    if (next) setFocusedId(next.sessionId)
  }

  useInput(
    (input, key) => {
      if (mode === 'confirm') {
        if (key.return && pending) onSelect(pending.log)
        else if (input === 'b' && !key.ctrl && pending) onSelect(pending.log, true)
        else if (key.escape) {
          setPending(undefined)
          setMode('list')
        }
        return
      }
      if (mode === 'delete') {
        if (key.return && pendingDelete) void confirmDelete(pendingDelete)
        else if (key.escape) {
          setPendingDelete(undefined)
          setMode('list')
        }
        return
      }
      if (typing) {
        if (key.escape) stopTyping()
        return
      }
      if (mode === 'suggesting') {
        if (key.escape) {
          suggestion.current?.abort()
          setMode('list')
        }
        return
      }
      if (key.return && isLeftoverEnter()) return
      if (mode === 'review') {
        if (key.upArrow) move(-1)
        else if (key.downArrow) move(1)
        else if (key.return) {
          closeReview()
          void saveTopics(rows.map(row => ({ row, topic: row.topic! })))
        } else if (key.escape) closeReview()
        return
      }
      setNotice(undefined)
      if (key.upArrow) move(-1)
      else if (key.downArrow) move(1)
      else if (key.return) {
        if (focused) void choose(focused)
      } else if (key.escape) onCancel()
      else if (key.backspace || key.delete) {
        if (focused) requestDelete(focused)
      } else if (key.tab) setByTopic(on => !on)
      else if (key.ctrl) {
        const letter = input.toLowerCase()
        if (letter === 'a') onToggleAllProjects?.()
        else if (letter === 'b' && branch) setBranchOnly(on => !on)
        else if (letter === 'v' && focused?.log) setMode('preview')
        else if (letter === 'r' && focused?.log) startTyping('rename', focused, '')
        else if (letter === 'g' && focused?.log) startTyping('topic', focused, focused.topic ?? '')
        else if (letter === 's' && byTopic) void requestTopics()
      } else if (input === '/') setMode('search')
      else if (input && !key.meta) {
        setQuery(query + input)
        setMode('search')
      }
    },
    { isActive: mode !== 'search' && mode !== 'preview' },
  )

  if (mode === 'preview' && focused?.log) {
    return (
      <SessionPreview
        log={focused.log}
        onExit={() => setMode('list')}
        onSelect={() => {
          setMode('list')
          void choose(focused)
        }}
      />
    )
  }

  const filters = [
    byTopic ? 'by topic' : undefined,
    showAllProjects ? 'all projects' : undefined,
    branchOnly && branch ? `branch ${branch}` : undefined,
  ].filter(Boolean)

  const status =
    typing && named ? (
      <Box flexDirection="row">
        <Text>{mode === 'topic' ? 'Topic: ' : 'Rename: '}</Text>
        <TextInput
          value={draft}
          onChange={setDraft}
          onSubmit={value => void (mode === 'topic' ? submitTopic(named, value) : submitRename(named, value))}
          placeholder={mode === 'topic' ? 'What it is about, in a few words' : named.title}
          columns={Math.max(10, width - 8)}
          cursorOffset={draftCursor}
          onChangeCursorOffset={setDraftCursor}
          showCursor
        />
      </Box>
    ) : mode === 'confirm' && pending ? (
      <Text color="warning">Switching stops {pending.work} in this session. Enter to stop it and switch · B to keep it running · Esc to stay</Text>
    ) : mode === 'delete' && pendingDelete ? (
      <Text color="warning">Delete "{pendingDelete.title}" for good? Enter to delete · Esc to keep</Text>
    ) : mode === 'suggesting' ? (
      <Text dimColor>Asking for topics…</Text>
    ) : mode === 'review' ? (
      <Text color="warning">
        Suggested topics for {rows.length} {rows.length === 1 ? 'session' : 'sessions'}. Enter to save · Esc to drop
      </Text>
    ) : notice ? (
      <Text color="warning">{notice}</Text>
    ) : loading ? (
      <Text dimColor>Loading sessions…</Text>
    ) : rows.length === 0 ? (
      <Text dimColor>{query ? 'No sessions match.' : 'No sessions yet.'}</Text>
    ) : (
      <Text> </Text>
    )

  const hints = exitState.pending
    ? `Press ${exitState.keyName} again to exit`
    : (MODE_HINTS[mode] ?? listHints)

  return (
    <Pane color="suggestion">
      <Box flexDirection="column">
        <Text>
          <Text bold color="suggestion">
            Sessions
          </Text>
          <Text dimColor>
            {rows.length > 0 ? ` (${focusedIndex + 1} of ${rows.length})` : ''}
            {filters.length > 0 ? ` · ${filters.join(' · ')}` : ''}
          </Text>
        </Text>
        <SearchBox
          query={query}
          placeholder="Search…"
          isFocused={mode === 'search'}
          isTerminalFocused={isTerminalFocused}
          cursorOffset={cursorOffset}
        />
        <SessionsTable
          rows={rows}
          lines={lines}
          focusedIndex={focusedIndex}
          start={start}
          height={visibleLines}
          width={width}
        />
        <Box marginTop={1}>{status}</Box>
        <Text dimColor>{hints}</Text>
      </Box>
    </Pane>
  )
}
