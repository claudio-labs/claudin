import { existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { basename, dirname, resolve } from 'path'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useRegisterOverlay } from 'src/terminal/contexts/overlayContext.js'
import {
  clearFileSuggestionCaches,
  getProjectFilePaths,
} from 'src/terminal/prompt-suggestion/fileSuggestions.js'
import type { DiffFile } from 'src/vcs/diff/hooks/useDiffData.js'
import { useTerminalSize } from 'src/terminal/hooks/useTerminalSize.js'
import { useWorkspaceDiff } from 'src/vcs/diff/hooks/useWorkspaceDiff.js'
import { Box, Text, useInput, useTheme } from 'src/terminal/ink.js'
import type {
  LocalJSXCommandContext,
  LocalJSXCommandOnDone,
} from 'src/shared/types/command.js'
import type { TreeRow } from 'src/vcs/diff/ui/fileTree.js'
import { findGitRoot } from 'src/vcs/git/git.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { writeTextContent } from 'src/shared/fs/file.js'
import { readFileSyncWithMetadata } from 'src/shared/fs/fileRead.js'
import { isFullscreenEnvEnabled } from 'src/terminal/render/fullscreen.js'
import { focusKeyHint } from 'src/terminal/keybindings/focusKeyHint.js'
import { useKeybindings } from 'src/terminal/keybindings/useKeybinding.js'
import { logError } from 'src/shared/log.js'
import { hasNerdFontGlyphs } from 'src/terminal/terminalFont.js'
import type { Color } from 'src/terminal/ink/styles.js'
import { getTheme, type Theme, themeColorToAnsi } from 'src/terminal/theme/theme.js'
import { Dialog } from 'src/terminal/design-system/Dialog.js'
import { DiffFileList, INLINE_LIST_WIDTH } from 'src/vcs/diff/ui/DiffFileList.js'
import { expectEditorHighlighter } from 'src/vcs/diff/structured/colorDiff.js'
import {
  backspace,
  createEditorState,
  deleteCharUnderCursor,
  deleteLine,
  type EditorState,
  enterInsert,
  gotoBottom,
  gotoLine,
  gotoTop,
  insertNewline,
  insertText,
  leaveInsert,
  markSaved,
  moveDown,
  moveLeft,
  moveLineEnd,
  moveLineStart,
  moveRight,
  moveUp,
  movePage,
  openAbove,
  openBelow,
  parseExCommand,
  pasteAfter,
  pasteBefore,
  redo,
  serialize,
  undo,
  wordBackward,
  wordForward,
  yankLine,
} from 'src/terminal/explorer/editorState.js'
import { createPrefill, resolveNewFilePath } from 'src/terminal/explorer/explorerActions.js'
import { FilePane } from 'src/terminal/explorer/FilePane.js'
import { buildFileIndex, FuzzyOverlay } from 'src/terminal/explorer/fuzzyFinder.js'
import {
  buildChangedRows,
  buildExplorerGroup,
  buildExplorerRows,
  CHANGED_GROUP_KEY,
  collectChangedFiles,
  initialCollapsed,
} from 'src/terminal/explorer/tree.js'

type Props = {
  onDone: LocalJSXCommandOnDone
  context: LocalJSXCommandContext
}

/**
 * Git status → tint for the tree (modified amber, new/untracked green, renamed
 * blue). These must be THEME keys: `colorize` only understands theme values
 * (`ansi:*`, `#hex`, `rgb()`, `ansi256()`), so a bare `'yellow'` silently
 * renders uncolored.
 */
const STATUS_COLORS: Record<string, keyof Theme> = {
  modified: 'warning',
  new: 'success',
  untracked: 'success',
  renamed: 'suggestion',
}

function statusOf(f: DiffFile): string {
  if (f.isUntracked) return 'untracked'
  if (f.isNewFile) return 'new'
  if (f.renamedFrom) return 'renamed'
  return 'modified'
}

type OpenFile = {
  relPath: string
  fullPath: string
  root: string
  encoding: BufferEncoding
  lineEnding: 'LF' | 'CRLF'
  finalNewline: boolean
  firstLine: string | null
  mtimeMs: number
  /** Set when the file can be viewed but not edited (binary / >2MB). */
  notice: string | null
}

const MAX_EDIT_BYTES = 2 * 1024 * 1024

/**
 * The unsaved edit of each folder an explorer is open on. The REPL takes the
 * dialog off the screen without closing it, as ctrl+o does for the transcript,
 * and mounts a new one after that, which finds the edit here.
 */
const unsavedEdits = new Map<string, { open: OpenFile; editor: EditorState }>()

/** Top-aligned border title (mirrors DiffDialog.paneTitle). */
function paneTitle(text: string): {
  content: string
  position: 'top'
  align: 'start'
} {
  return { content: ` ${text} `, position: 'top', align: 'start' }
}

export function ExplorerDialog({ onDone, context }: Props): React.ReactNode {
  const { columns, rows } = useTerminalSize()
  const [theme] = useTheme()
  useRegisterOverlay('explorer-dialog', true)

  const root = useMemo(() => getCwd(), [])

  // ── layout (mirrors DiffDialog) ───────────────────────────────────────────
  const split = isFullscreenEnvEnabled() && columns >= 100
  const leftWidth = Math.max(30, Math.min(50, Math.round(columns * 0.3)))
  // Each pane's frame is a TOP RULE ONLY — no sides, no base — so it costs one
  // row instead of two and two columns less of width. Both budgets below take
  // that back as content, which keeps the dialog exactly as tall as before.
  const contentHeight = Math.max(6, rows - 11)
  const paneHeight = contentHeight + 1
  const rightWidth = Math.max(20, columns - leftWidth - 8)
  // Inline (no side pane) the tree stands in for the editor pane, which already
  // uses the same budget — so it gets the same height instead of a fixed 15,
  // which both wasted a tall terminal and overflowed a short one.
  const listMaxVisible = Math.max(3, contentHeight - 2)
  // Side by side, the open file reads as its own surface — the same tint the
  // /diff side panel uses. Empty string on the `terminal` and `ansi` themes,
  // which inherit the user's palette rather than guess an rgb(). Inline there
  // is no second column to separate, so the tint stays off.
  const paneBackground = split ? getTheme(theme).sidePanelBackground : ''
  // FilePane's rows are pre-rendered ANSI, which the Box's fill does not reach.
  const paneBackgroundSgr = paneBackground
    ? themeColorToAnsi(paneBackground, true)
    : null

  // ── state ─────────────────────────────────────────────────────────────────
  const [paths, setPaths] = useState<string[] | null>(null)
  // The "Changed" group starts collapsed: it is a quick-access accessory, and
  // on a busy repo its files would otherwise push the project tree — the point
  // of the explorer — off the bottom of the list.
  const [collapsed, setCollapsed] = useState<Set<string>>(
    () => new Set([CHANGED_GROUP_KEY]),
  )
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [focus, setFocus] = useState<'tree' | 'editor'>(() => (unsavedEdits.has(root) ? 'editor' : 'tree'))
  const [open, setOpen] = useState<OpenFile | null>(() => unsavedEdits.get(root)?.open ?? null)
  const [editor, setEditor] = useState<EditorState | null>(() => unsavedEdits.get(root)?.editor ?? null)
  useEffect(() => {
    if (open && editor?.dirty) unsavedEdits.set(root, { open, editor })
    else unsavedEdits.delete(root)
  }, [root, open, editor])
  const [treeMessage, setTreeMessage] = useState('')
  // `/` quick-open overlay state (null when closed).
  const [fuzzy, setFuzzy] = useState<{ query: string; selected: number } | null>(
    null,
  )
  // `a` create / `r` rename path-entry overlay (null when closed). One union so
  // both reuse the same typing handler and right-pane input line.
  const [prompt, setPrompt] = useState<
    | { kind: 'create'; value: string }
    | { kind: 'rename'; from: string; root: string; value: string }
    | null
  >(null)
  // Pending `d` delete confirmation for a file (null when not confirming).
  const [confirmDelete, setConfirmDelete] = useState<{
    relPath: string
    root: string
  } | null>(null)
  // An action that would drop the open file's unsaved edits, held back until
  // the user says what happens to them (null when nothing is waiting).
  const [leaving, setLeaving] = useState<{ go: () => void } | null>(null)
  // Pending first key of a two-stroke chord (g for gg, d for dd, y for yy).
  const pendingOpRef = useRef<string | null>(null)

  // ── data ──────────────────────────────────────────────────────────────────
  useEffect(() => {
    let alive = true
    getProjectFilePaths().then(p => {
      if (!alive) return
      setPaths(p)
      setCollapsed(prev => {
        const next = initialCollapsed(buildExplorerGroup(root, p))
        // Keep the user's "Changed" toggle if they hit it while files loaded.
        if (prev.has(CHANGED_GROUP_KEY)) next.add(CHANGED_GROUP_KEY)
        return next
      })
    })
    return () => {
      alive = false
    }
  }, [root])

  const group = useMemo(
    () => buildExplorerGroup(root, paths ?? []),
    [root, paths],
  )
  const treeRows = useMemo(
    () => buildExplorerRows(group, collapsed),
    [group, collapsed],
  )

  const fileIndex = useMemo(() => buildFileIndex(paths ?? []), [paths])
  const fuzzyResults = useMemo(
    () => (fuzzy ? fileIndex.search(fuzzy.query, 50) : []),
    [fileIndex, fuzzy],
  )

  // Git status for tree tinting + the "Changed" quick-access group at the top.
  const workspace = useWorkspaceDiff(
    // The repo's own root, not the folder the explorer is open on: git names
    // changed files from there, and `d` would delete a namesake in here.
    useMemo(() => {
      const repo = findGitRoot(root)
      return repo ? [repo] : []
    }, [root]),
    useMemo(() => [root], [root]),
  )
  const changedFiles = useMemo(
    () => collectChangedFiles(root, workspace.groups),
    [workspace.groups, root],
  )
  const statusByPath = useMemo(() => {
    const m = new Map<string, string>()
    for (const e of changedFiles) {
      m.set(e.label, STATUS_COLORS[statusOf(e.file)] ?? 'warning')
    }
    return m
  }, [changedFiles])
  const changedRows = useMemo<TreeRow[]>(
    () => buildChangedRows(changedFiles, collapsed),
    [changedFiles, collapsed],
  )
  const allRows = useMemo(
    () => [...changedRows, ...treeRows],
    [changedRows, treeRows],
  )

  const highlighter = useMemo(() => {
    if (!open || open.notice) return null
    const H = expectEditorHighlighter()
    return H ? new H(open.fullPath, open.firstLine, theme) : null
  }, [open, theme])

  // Clamp selection if the row list shrank (e.g. a collapse).
  useEffect(() => {
    if (selectedIndex > allRows.length - 1) {
      setSelectedIndex(Math.max(0, allRows.length - 1))
    }
  }, [allRows.length, selectedIndex])

  /** Run `go`, which gives up the open buffer, asking first about unsaved edits. */
  function leaveBuffer(go: () => void): void {
    if (editor?.dirty) setLeaving({ go })
    else go()
  }

  /** Closes for good: an edit still unsaved by now was given up. */
  const finish: LocalJSXCommandOnDone = (...result) => {
    unsavedEdits.delete(root)
    onDone(...result)
  }

  const close = (): void =>
    leaveBuffer(() => finish('Explorer closed', { display: 'system' }))

  /** Apply a pure editor transform, preserving the null guard. */
  const apply = (fn: (s: EditorState) => EditorState): void =>
    setEditor(e => (e ? fn(e) : e))

  function toggleDir(key: string): void {
    setCollapsed(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  /** Re-list project files after a create/delete/rename so the tree reflects disk. */
  function refreshFiles(): void {
    clearFileSuggestionCaches()
    getProjectFilePaths()
      .then(setPaths)
      .catch(logError)
  }

  function openFileAt(relPath: string, fileRoot: string): void {
    // Drop any half-typed tree chord (e.g. a lone 'g') so it can't leak into
    // the editor's chord handler and eat the first keystroke after focus moves.
    pendingOpRef.current = null
    // The file being edited is already open: go back to it as it is.
    if (editor?.dirty && open?.fullPath === resolve(fileRoot, relPath)) {
      setTreeMessage('')
      setFocus('editor')
      return
    }
    leaveBuffer(() => loadFile(relPath, fileRoot))
  }

  /** Read a file from disk into the editor, in place of the open one. */
  function loadFile(relPath: string, fileRoot: string): void {
    const fullPath = resolve(fileRoot, relPath)
    let st
    try {
      st = statSync(fullPath)
    } catch (e) {
      logError(e)
      setTreeMessage(`Cannot open ${relPath}`)
      return
    }
    // Too large to edit: open a read-only stub without loading the whole file.
    if (st.size > MAX_EDIT_BYTES) {
      setOpen({
        relPath,
        fullPath,
        root: fileRoot,
        encoding: 'utf8',
        lineEnding: 'LF',
        finalNewline: true,
        firstLine: null,
        mtimeMs: st.mtimeMs,
        notice: 'File too large to edit (>2MB) — read-only',
      })
      setEditor(createEditorState(''))
      // A file is open now, so whatever the tree last complained about no
      // longer holds — the message is sticky until something replaces it.
      setTreeMessage('')
      setFocus('editor')
      return
    }
    // readFileSyncWithMetadata normalizes CRLF→LF and detects encoding + EOL in
    // one pass. The buffer stays LF; writeTextContent re-applies CRLF on save,
    // so a CRLF file edited at a line end no longer embeds stray \r (BLOCKER).
    let meta
    try {
      meta = readFileSyncWithMetadata(fullPath)
    } catch (e) {
      logError(e)
      setTreeMessage(`Cannot read ${relPath}`)
      return
    }
    const raw = meta.content
    setOpen({
      relPath,
      fullPath,
      root: fileRoot,
      encoding: meta.encoding,
      lineEnding: meta.lineEndings,
      finalNewline: raw.endsWith('\n'),
      firstLine: raw.split('\n', 1)[0] ?? null,
      mtimeMs: st.mtimeMs,
      notice: raw.includes('\u0000') ? 'Binary file — not editable' : null,
    })
    setEditor(createEditorState(raw))
    setTreeMessage('')
    setFocus('editor')
  }

  /** Create an empty file, with its folders, and open it ready to type. */
  function createFile(relPath: string, fullPath: string): void {
    // It may exist by now: saving the edits brought it back, or the agent wrote it.
    if (existsSync(fullPath)) {
      loadFile(relPath, root)
      return
    }
    try {
      mkdirSync(dirname(fullPath), { recursive: true })
      writeFileSync(fullPath, '', { flag: 'wx' })
      refreshFiles()
    } catch (e) {
      logError(e)
      setTreeMessage(`Cannot create ${relPath}`)
      return
    }
    loadFile(relPath, root)
    setEditor(e => (e ? enterInsert(e, 'i') : e))
  }

  /** Write the buffer to disk. Returns a status message. */
  function save(force: boolean): { ok: boolean; message: string } {
    if (!open || !editor) return { ok: false, message: 'No file' }
    if (open.notice) return { ok: false, message: 'File is read-only' }
    // Conflict guard: refuse if the file changed on disk since we opened it.
    if (!force) {
      try {
        const st = statSync(open.fullPath)
        if (st.mtimeMs !== open.mtimeMs) {
          return {
            ok: false,
            message: 'File changed on disk — :w! to overwrite',
          }
        }
      } catch (e) {
        logError(e)
      }
    }
    const content = serialize(editor.lines, open.finalNewline)
    try {
      writeTextContent(open.fullPath, content, open.encoding, open.lineEnding)
    } catch (e) {
      logError(e)
      return { ok: false, message: 'Write failed' }
    }
    // Keep the agent's view of the file coherent so its next Edit/Write doesn't
    // trip the "modified since read" guard.
    let mtimeMs = open.mtimeMs
    try {
      mtimeMs = statSync(open.fullPath).mtimeMs
      context.readFileState?.set(open.fullPath, {
        content,
        timestamp: mtimeMs,
        offset: undefined,
        limit: undefined,
      })
    } catch (e) {
      logError(e)
    }
    setOpen(o => (o ? { ...o, mtimeMs } : o))
    apply(markSaved)
    const n = editor.lines.length
    return { ok: true, message: `"${open.relPath}" ${n}L written` }
  }

  // ── input ───────────────────────────────────────────────────────────────
  function handleTreeKey(input: string, key: KeyState): void {
    if (key.escape || (key.ctrl && input === 'c') || input === 'q') {
      close()
      return
    }
    const row = allRows[selectedIndex]
    // Paging. ctrl+d/ctrl+u are the advertised keys because they reach here in
    // every render mode; PgUp/PgDn only do inline, since in fullscreen the
    // REPL's Scroll-context handlers consume them first. Both are checked
    // before the plain-letter chain so ctrl+d can't hit the `d` delete prompt.
    const last = Math.max(0, allRows.length - 1)
    if (key.pageDown || (key.ctrl && input === 'd')) {
      const step = key.ctrl ? Math.max(1, Math.floor(listMaxVisible / 2)) : listMaxVisible
      setSelectedIndex(i => Math.min(last, i + step))
      return
    }
    if (key.pageUp || (key.ctrl && input === 'u')) {
      const step = key.ctrl ? Math.max(1, Math.floor(listMaxVisible / 2)) : listMaxVisible
      setSelectedIndex(i => Math.max(0, i - step))
      return
    }
    if (input === 'g') {
      if (pendingOpRef.current === 'g') {
        pendingOpRef.current = null
        setSelectedIndex(0)
      } else {
        pendingOpRef.current = 'g'
      }
      return
    }
    pendingOpRef.current = null
    if (key.downArrow || input === 'j') {
      setSelectedIndex(i => Math.min(allRows.length - 1, i + 1))
    } else if (key.upArrow || input === 'k') {
      setSelectedIndex(i => Math.max(0, i - 1))
    } else if (input === 'G') {
      setSelectedIndex(Math.max(0, allRows.length - 1))
    } else if (key.rightArrow || input === 'l') {
      if (!row) return
      if (row.kind === 'file') openFileAt(row.file.path, row.root)
      else if (row.collapsed) toggleDir(row.key)
    } else if (key.leftArrow || input === 'h') {
      if (row && row.kind !== 'file' && !row.collapsed) toggleDir(row.key)
    } else if (key.return) {
      if (!row) return
      if (row.kind === 'file') openFileAt(row.file.path, row.root)
      else toggleDir(row.key)
    } else if (input === '/') {
      setFuzzy({ query: '', selected: 0 })
    } else if (input === '@') {
      // Mention the path as seen from the explorer root — a nested repo's file
      // is `inner/site/index.html` here, not the repo-relative `site/index.html`.
      if (row?.kind === 'file') mentionFile(row.label ?? row.file.path)
    } else if (input === 'a') {
      setPrompt({ kind: 'create', value: createPrefill(row, root) })
    } else if (input === 'd') {
      if (row?.kind === 'file')
        setConfirmDelete({ relPath: row.file.path, root: row.root })
      else setTreeMessage('Select a file to delete')
    } else if (input === 'r') {
      if (row?.kind === 'file')
        setPrompt({
          kind: 'rename',
          from: row.file.path,
          root: row.root,
          value: row.file.path,
        })
      else setTreeMessage('Select a file to rename')
    }
  }

  /** Typing handler for the `a` create / `r` rename path overlay. */
  function handlePromptKey(input: string, key: KeyState): void {
    if (!prompt) return
    if (key.escape) {
      setPrompt(null)
      return
    }
    if (key.return) {
      const res = resolveNewFilePath(root, prompt.value)
      if (!res.ok) {
        setTreeMessage(res.message)
        setPrompt(null)
        return
      }
      if (prompt.kind === 'create') {
        setPrompt(null)
        // An existing file opens like any other.
        if (existsSync(res.fullPath)) openFileAt(res.relPath, root)
        else leaveBuffer(() => createFile(res.relPath, res.fullPath))
        return
      }
      // rename
      const oldFull = resolve(prompt.root, prompt.from)
      if (res.fullPath !== oldFull && existsSync(res.fullPath)) {
        setTreeMessage(`Target exists: ${res.relPath}`)
        setPrompt(null)
        return
      }
      const wasOpen = open?.fullPath === oldFull
      setPrompt(null)
      try {
        mkdirSync(dirname(res.fullPath), { recursive: true })
        renameSync(oldFull, res.fullPath)
        context.readFileState?.delete(oldFull)
        refreshFiles()
        setTreeMessage(`Renamed → ${res.relPath}`)
      } catch (e) {
        logError(e)
        setTreeMessage(`Cannot rename ${prompt.from}`)
        return
      }
      if (!wasOpen) return
      if (!editor?.dirty) {
        loadFile(res.relPath, root)
        return
      }
      // Unsaved edits go with the file: reading it again would drop them.
      setOpen(o => (o ? { ...o, relPath: res.relPath, fullPath: res.fullPath, root } : o))
      setTreeMessage('')
      setFocus('editor')
      return
    }
    if (key.backspace || key.delete) {
      setPrompt(p => (p ? { ...p, value: p.value.slice(0, -1) } : p))
      return
    }
    if (input && !key.ctrl && !key.meta) {
      setPrompt(p => (p ? { ...p, value: p.value + input } : p))
    }
  }

  /** Confirm (`y`/`Y`) or cancel (any other key) a pending file delete. */
  function handleConfirmDeleteKey(input: string): void {
    if (!confirmDelete) return
    if (input !== 'y' && input !== 'Y') {
      setConfirmDelete(null)
      return
    }
    const { relPath, root: fileRoot } = confirmDelete
    const fullPath = resolve(fileRoot, relPath)
    setConfirmDelete(null)
    try {
      unlinkSync(fullPath)
      context.readFileState?.delete(fullPath)
      refreshFiles()
      setTreeMessage(`Deleted ${relPath}`)
      if (open?.fullPath === fullPath) backToTree()
    } catch (e) {
      logError(e)
      setTreeMessage(`Cannot delete ${relPath}`)
    }
  }

  function mentionFile(relPath: string): void {
    leaveBuffer(() => finish(undefined, { nextInput: `@${relPath} ` }))
  }

  /** Unsaved edits: `y` saves them and goes on, `n` drops them, any other key stays. */
  function handleLeavingKey(input: string): void {
    if (!leaving) return
    setLeaving(null)
    if (input === 'n' || input === 'N') {
      leaving.go()
      return
    }
    if (input !== 'y' && input !== 'Y') return
    const res = save(false)
    if (res.ok) {
      leaving.go()
      return
    }
    // Refused: back to the file, where the message says what can be done.
    setEditor(e => (e ? { ...leaveInsert(e), command: '', message: res.message } : e))
    setFocus('editor')
  }

  function handleEditorKey(input: string, key: KeyState): void {
    if (!editor) return
    if (key.ctrl && input === 'c') {
      close()
      return
    }
    if (editor.mode === 'command') {
      if (key.escape) {
        setEditor(e => (e ? { ...e, mode: 'normal', command: '' } : e))
      } else if (key.return) {
        runExCommand(editor.command)
      } else if (key.backspace || key.delete) {
        setEditor(e => {
          if (!e) return e
          const cmd = e.command.slice(0, -1)
          return { ...e, command: cmd, mode: cmd === '' ? 'normal' : 'command' }
        })
      } else if (input && !key.ctrl && !key.meta) {
        setEditor(e => (e ? { ...e, command: e.command + input } : e))
      }
      return
    }
    if (editor.mode === 'insert') {
      if (key.escape) apply(leaveInsert)
      else if (key.return) apply(insertNewline)
      else if (key.backspace || key.delete) apply(backspace)
      else if (input && !key.ctrl && !key.meta) apply(e => insertText(e, input))
      return
    }
    // ── NORMAL ──
    const editable = !open?.notice
    if (pendingOpRef.current) {
      const op = pendingOpRef.current
      pendingOpRef.current = null
      if (op === 'd' && input === 'd') {
        if (editable) apply(deleteLine)
      } else if (op === 'y' && input === 'y') apply(yankLine)
      else if (op === 'g' && input === 'g') apply(gotoTop)
      return
    }
    if (key.escape) {
      setFocus('tree')
      return
    }
    if (key.ctrl && input === 'r') {
      if (editable) apply(redo)
      return
    }
    // Paging moves the cursor; FilePane's viewport follows it. Checked before
    // the switch so ctrl+d isn't taken as the `dd` chord's first stroke.
    if (key.pageDown || key.pageUp || (key.ctrl && (input === 'd' || input === 'u'))) {
      const step = key.ctrl
        ? Math.max(1, Math.floor(contentHeight / 2))
        : contentHeight
      const down = key.pageDown || input === 'd'
      apply(e => movePage(e, down ? step : -step))
      return
    }
    switch (input) {
      case 'd':
      case 'y':
      case 'g':
        pendingOpRef.current = input
        return
      case 'i':
      case 'a':
      case 'A':
      case 'I':
        if (editable) apply(e => enterInsert(e, input))
        return
      case 'o':
        if (editable) apply(openBelow)
        return
      case 'O':
        if (editable) apply(openAbove)
        return
      case 'x':
        if (editable) apply(deleteCharUnderCursor)
        return
      case 'p':
        if (editable) apply(pasteAfter)
        return
      case 'P':
        if (editable) apply(pasteBefore)
        return
      case 'u':
        if (editable) apply(undo)
        return
      case 'h':
        apply(moveLeft)
        return
      case 'l':
        apply(moveRight)
        return
      case 'j':
        apply(moveDown)
        return
      case 'k':
        apply(moveUp)
        return
      case 'w':
        apply(wordForward)
        return
      case 'b':
        apply(wordBackward)
        return
      case '0':
        apply(moveLineStart)
        return
      case '$':
        apply(moveLineEnd)
        return
      case 'G':
        apply(gotoBottom)
        return
      case ':':
        setEditor(e => (e ? { ...e, mode: 'command', command: '', message: '' } : e))
        return
      case '/':
        setFuzzy({ query: '', selected: 0 })
        return
      case '@':
        if (open) mentionFile(open.relPath)
        return
    }
    if (key.leftArrow) apply(moveLeft)
    else if (key.rightArrow) apply(moveRight)
    else if (key.downArrow) apply(moveDown)
    else if (key.upArrow) apply(moveUp)
  }

  function runExCommand(raw: string): void {
    const action = parseExCommand(raw)
    if (action.kind === 'none') {
      setEditor(e => (e ? { ...e, mode: 'normal', command: '' } : e))
      return
    }
    if (action.kind === 'invalid') {
      setEditor(e =>
        e
          ? { ...e, mode: 'normal', command: '', message: `Not a command: :${action.raw}` }
          : e,
      )
      return
    }
    if (action.kind === 'goto') {
      setEditor(e => (e ? { ...gotoLine(e, action.line), mode: 'normal', command: '' } : e))
      return
    }
    const wantsWrite = action.kind === 'write' || action.kind === 'writeQuit'
    const wantsQuit = action.kind === 'quit' || action.kind === 'writeQuit'
    if (wantsWrite) {
      const res = save(action.force)
      if (!res.ok) {
        setEditor(e => (e ? { ...e, mode: 'normal', command: '', message: res.message } : e))
        return
      }
      if (wantsQuit) {
        backToTree()
        return
      }
      setEditor(e => (e ? { ...e, mode: 'normal', command: '', message: res.message } : e))
      return
    }
    // quit
    if (editor?.dirty && !action.force) {
      setEditor(e =>
        e ? { ...e, mode: 'normal', command: '', message: 'No write since last change (:q! to discard)' } : e,
      )
      return
    }
    backToTree()
  }

  function backToTree(): void {
    setOpen(null)
    setEditor(null)
    setFocus('tree')
  }

  function handleFuzzyKey(input: string, key: KeyState): void {
    if (key.escape) {
      setFuzzy(null)
      return
    }
    if (key.return) {
      const r = fuzzyResults[fuzzy?.selected ?? 0]
      setFuzzy(null)
      if (r) openFileAt(r.path, root)
      return
    }
    if (key.upArrow) {
      setFuzzy(f => (f ? { ...f, selected: Math.max(0, f.selected - 1) } : f))
    } else if (key.downArrow) {
      setFuzzy(f =>
        f ? { ...f, selected: Math.min(fuzzyResults.length - 1, f.selected + 1) } : f,
      )
    } else if (key.backspace || key.delete) {
      setFuzzy(f => (f ? { ...f, query: f.query.slice(0, -1), selected: 0 } : f))
    } else if (input && !key.ctrl && !key.meta) {
      setFuzzy(f => (f ? { ...f, query: f.query + input, selected: 0 } : f))
    }
  }

  // ctrl+→ / ctrl+← move between the tree and the editor, and so do ctrl+x
  // then →/← (for macOS, which keeps ctrl+arrows). They are registry actions
  // rather than keys of the handler below: Chat handlers stay registered under
  // every dialog (useCancelRequest), so a raw ctrl+x never reaches this
  // dialog, and only a registered action can win the chord's second key.
  // Registered first, they also take the ctrl+arrows before the plain-arrow
  // chains, which would read ctrl+→ as `l` and ctrl+← as `h` in the tree.
  useKeybindings(
    {
      'explorer:focusEditor': () => {
        // From the editor, the rightmost pane, the key is just used up.
        if (focus !== 'tree') return
        if (open) setFocus('editor')
        else setTreeMessage('Open a file first')
      },
      'explorer:focusTree': () => {
        // Works from every editor mode: insert and command are left first so
        // the file isn't parked mid-edit. In the tree it is just used up.
        if (focus !== 'editor' || !editor) return
        if (editor.mode === 'insert') apply(leaveInsert)
        else if (editor.mode === 'command')
          setEditor(e => (e ? { ...e, mode: 'normal', command: '' } : e))
        setFocus('tree')
      },
    },
    { context: 'Explorer', isActive: !prompt && !confirmDelete && !leaving && !fuzzy },
  )

  useInput((input, key) => {
    const k = key as KeyState
    // Only a bare letter answers a question: ctrl+y is not a yes.
    const answer = k.ctrl || k.meta ? '' : input
    if (prompt) handlePromptKey(input, k)
    else if (confirmDelete) handleConfirmDeleteKey(answer)
    else if (leaving) handleLeavingKey(answer)
    else if (fuzzy) handleFuzzyKey(input, k)
    else if (focus === 'tree') handleTreeKey(input, k)
    else handleEditorKey(input, k)
  })

  // ── render ──────────────────────────────────────────────────────────────
  const projectLine = (
    <Text dimColor>{`  ${basename(root)}  ${paths ? `${paths.length} files` : 'loading…'}`}</Text>
  )

  const treePane =
    paths === null ? (
      <Text dimColor>Loading project files…</Text>
    ) : allRows.length === 0 ? (
      <Text dimColor>No files</Text>
    ) : (
      <DiffFileList
        rows={allRows}
        selectedIndex={selectedIndex}
        maxVisible={listMaxVisible}
        width={split ? leftWidth : Math.min(columns - 4, INLINE_LIST_WIDTH)}
        statusByPath={statusByPath}
        alignFiles
      />
    )

  const editorPane =
    open && editor ? (
      <FilePane
        highlighter={highlighter}
        lines={editor.lines}
        cursor={editor.cursor}
        focused={focus === 'editor'}
        height={contentHeight}
        width={rightWidth}
        readOnlyNotice={open.notice}
        backgroundSgr={paneBackgroundSgr}
      />
    ) : (
      <Text dimColor>Select a file and press Enter to open it.</Text>
    )

  const modeLine = (() => {
    if (leaving)
      return `Save changes to "${basename(open?.relPath ?? '')}"? (y save · n discard · esc stay)`
    if (confirmDelete) return `Delete "${confirmDelete.relPath}"? (y/n)`
    if (prompt?.kind === 'create') return 'type name · enter create · esc cancel'
    if (prompt?.kind === 'rename') return 'new name · enter rename · esc cancel'
    if (fuzzy) return 'type to find · ↑/↓ select · enter open · esc cancel'
    if (editor?.mode === 'command') return `:${editor.command}`
    if (editor?.mode === 'insert') return '-- INSERT --'
    if (editor?.message) return editor.message
    if (treeMessage) return treeMessage
    if (focus === 'editor')
      return `NORMAL · i insert · ^d/^u page · / find · @ chat · :w save · :q quit · ${focusKeyHint('←', true)}/esc tree`
    return `j/k move · ^d/^u page · l/enter open${
      open ? ` · ${focusKeyHint('→', true)} editor` : ''
    } · a new · d del · r ren · / find · @ chat · q close`
  })()

  const editorTitle = open
    ? `${open.relPath}${editor?.dirty ? ' [+]' : ''}  ${(editor?.cursor.row ?? 0) + 1}:${(editor?.cursor.col ?? 0) + 1}`
    : 'Editor'

  const promptOverlay = prompt ? (
    <Box flexDirection="column">
      <Text>
        <Text dimColor>{`${prompt.kind === 'create' ? 'new' : 'rename'} ❯ `}</Text>
        {prompt.value}
        <Text dimColor>▏</Text>
      </Text>
    </Box>
  ) : null

  const rightContent = promptOverlay ? (
    promptOverlay
  ) : fuzzy ? (
    <FuzzyOverlay
      query={fuzzy.query}
      results={fuzzyResults}
      selected={fuzzy.selected}
      width={rightWidth}
      maxVisible={contentHeight}
    />
  ) : (
    editorPane
  )
  const rightTitle = prompt
    ? prompt.kind === 'create'
      ? 'New file'
      : 'Rename'
    : fuzzy
      ? 'Find file'
      : editorTitle

  // Indent the "Files" header to line up with the entry name column
  // (lead 2 + caret 2 + icon 2 when Nerd glyphs render), less the one column a
  // start-aligned border title is always offset by: render-border.ts reserves it
  // for the corner glyph, which a borderless left edge never draws.
  const filesTitle = {
    content: `${' '.repeat(3 + (hasNerdFontGlyphs() ? 2 : 0))}Files `,
    position: 'top' as const,
    align: 'start' as const,
  }

  // Both panes are TOP BORDER ONLY: the rule carries the title the way a pane
  // border used to, but without the vertical edges — the text gets those two
  // columns back and the frame costs one row per pane instead of two.
  const body = split ? (
    <Box flexDirection="row" gap={1}>
      <Box
        width={leftWidth}
        flexShrink={0}
        height={paneHeight}
        overflow="hidden"
        flexDirection="column"
        borderStyle="round"
        borderBottom={false}
        borderLeft={false}
        borderRight={false}
        borderColor={focus === 'tree' ? 'permission' : 'subtle'}
        borderText={filesTitle}
      >
        {treePane}
      </Box>
      <Box
        flexGrow={1}
        height={paneHeight}
        overflow="hidden"
        flexDirection="column"
        borderStyle="round"
        borderBottom={false}
        borderLeft={false}
        borderRight={false}
        borderColor={
          prompt || fuzzy || focus === 'editor' ? 'permission' : 'subtle'
        }
        borderText={paneTitle(rightTitle)}
        backgroundColor={paneBackground ? (paneBackground as Color) : undefined}
      >
        {rightContent}
      </Box>
    </Box>
  ) : (
    <Box flexDirection="column" marginTop={1}>
      {prompt || fuzzy
        ? rightContent
        : focus === 'tree'
          ? treePane
          : editorPane}
    </Box>
  )

  return (
    <Dialog
      title={<Text bold>Explorer</Text>}
      onCancel={close}
      color="background"
      hideInputGuide
      isCancelActive={false}
    >
      {projectLine}
      {body}
      <Text color={leaving ? 'warning' : undefined} dimColor={!leaving} italic={!leaving}>
        {modeLine}
      </Text>
    </Dialog>
  )
}

/** Minimal Ink key shape (avoids importing ink's Key type across the boundary). */
type KeyState = {
  upArrow: boolean
  downArrow: boolean
  leftArrow: boolean
  rightArrow: boolean
  return: boolean
  escape: boolean
  backspace: boolean
  delete: boolean
  ctrl: boolean
  meta: boolean
  shift: boolean
  tab: boolean
  pageUp: boolean
  pageDown: boolean
}
