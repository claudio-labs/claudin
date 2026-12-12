import * as React from 'react'
import { useState } from 'react'
import { MessageResponse } from 'src/agent/ui/MessageResponse.js'
import { FilePathLink } from 'src/terminal/FilePathLink.js'
import { useTerminalSize } from 'src/terminal/hooks/useTerminalSize.js'
import { Box, Text } from 'src/terminal/ink.js'
import { getDisplayPath } from 'src/shared/fs/file.js'
import { StructuredDiffList } from 'src/vcs/diff/structured/StructuredDiffList.js'
import type {
  ApplyPatchChangeType,
  ApplyPatchFileResult,
  ApplyPatchOutput,
} from 'src/tools/ApplyPatchTool/applyPatch.js'
import { isResubmitSentinel, parsePatch } from 'src/tools/ApplyPatchTool/patchFormat.js'
import type { ThenRun } from 'src/tools/shared/editThen/editThenShape.js'

const LABEL: Record<ApplyPatchChangeType, string> = {
  add: 'Write',
  update: 'Update',
  move: 'Rename',
  delete: 'Delete',
}

// Render groups in this fixed order regardless of the order files appear in the
// patch, so the summary reads consistently.
const GROUP_ORDER: ApplyPatchChangeType[] = ['add', 'update', 'move', 'delete']

function targetPath(file: ApplyPatchFileResult): string {
  return file.type === 'move' && file.movePath ? file.movePath : file.absPath
}

export function renderToolUseMessage(
  input: Partial<{ patchText: string; then: readonly string[] | null }>,
  _options: { verbose: boolean },
): React.ReactNode {
  if (!input.patchText) return null
  // The permission dialog shows this line, so the commands are named in it.
  const then = input.then?.length ? ` · then ${input.then.join(' → ')}` : ''
  if (isResubmitSentinel(input.patchText)) return `resubmitted${then}`
  // Parse opportunistically — patchText may still be streaming in.
  try {
    const count = parsePatch(input.patchText).hunks.length
    if (count === 0) return null
    return `${count} file${count === 1 ? '' : 's'}${then}`
  } catch {
    return null
  }
}

type Group = {
  type: ApplyPatchChangeType
  files: ApplyPatchFileResult[]
  additions: number
  deletions: number
}

function groupFiles(files: ApplyPatchFileResult[]): Group[] {
  const groups: Group[] = []
  for (const type of GROUP_ORDER) {
    const groupFiles = files.filter(f => f.type === type)
    if (groupFiles.length === 0) continue
    groups.push({
      type,
      files: groupFiles,
      additions: groupFiles.reduce((n, f) => n + f.additions, 0),
      deletions: groupFiles.reduce((n, f) => n + f.deletions, 0),
    })
  }
  return groups
}

function groupLabel(group: Group): string {
  const n = group.files.length
  return `${LABEL[group.type]} ${n} file${n === 1 ? '' : 's'}`
}

/**
 * One file's `Update(path)` line and its added/removed counts, the way an Edit
 * result opens. `dim` for the rows under a condensed group header.
 */
function FileHeader({
  file,
  dim,
}: {
  file: ApplyPatchFileResult
  dim: boolean
}): React.ReactNode {
  const path = targetPath(file)
  return (
    <Box flexDirection="column">
      <Text>
        <Text bold>{LABEL[file.type]}</Text>
        {'('}
        <Text dimColor={dim}>
          <FilePathLink filePath={path}>{getDisplayPath(path)}</FilePathLink>
        </Text>
        {')'}
        {file.type === 'move' ? (
          <Text dimColor>{` (renamed from ${getDisplayPath(file.absPath)})`}</Text>
        ) : null}
      </Text>
      {file.additions > 0 || file.deletions > 0 ? (
        <Text dimColor={dim}>
          {file.additions > 0 ? (
            <>
              Added <Text bold>{file.additions}</Text>{' '}
              {file.additions > 1 ? 'lines' : 'line'}
            </>
          ) : null}
          {file.additions > 0 && file.deletions > 0 ? ', ' : null}
          {file.deletions > 0 ? (
            <>
              {file.additions === 0 ? 'R' : 'r'}emoved{' '}
              <Text bold>{file.deletions}</Text>{' '}
              {file.deletions > 1 ? 'lines' : 'line'}
            </>
          ) : null}
        </Text>
      ) : null}
    </Box>
  )
}

/**
 * One file of the patch shown as an Edit shows its result: the header, then
 * the hunks. A deleted file stops at "Removed N lines" — its hunk is the whole
 * file in red.
 */
function FileDiff({
  file,
  width,
}: {
  file: ApplyPatchFileResult
  width: number
}): React.ReactNode {
  return (
    <Box flexDirection="column">
      <FileHeader file={file} dim={false} />
      {file.type !== 'delete' && file.structuredPatch.length > 0 ? (
        // StructuredDiffList returns one node per hunk: stack them.
        <Box flexDirection="column">
          <StructuredDiffList
            hunks={file.structuredPatch}
            dim={false}
            width={width}
            filePath={targetPath(file)}
            firstLine={null}
          />
        </Box>
      ) : null}
    </Box>
  )
}

// One clickable group row. The header (label + aggregate counts) carries no
// disclosure marker; clicking it (or global verbose) reveals each file under a
// two-column indent, unmarked like the rest of a tool result. (We avoid a
// "▾"/"▸" chevron on the header — the small down-triangle is tofu in some
// fonts, and a glyph glued to the label reads as cramped.) Hover brightens the
// row by dropping dimColor (so it lights up to the normal foreground) rather
// than adding bold over dimColor — the latter renders as a muddy dark-gray in
// some terminals instead of reading as "active".
function GroupRow({
  group,
  expanded,
  labelWidth,
  onToggle,
}: {
  group: Group
  expanded: boolean
  labelWidth: number
  onToggle: () => void
}): React.ReactNode {
  const [hover, setHover] = useState(false)
  const n = group.files.length
  // Pad the noun so the +/− counts stay column-aligned across rows, matching
  // groupLabel().padEnd(labelWidth) — but split out the count digit so it can
  // render bold against the dim verb/noun.
  const labelPad = ' '.repeat(Math.max(labelWidth - groupLabel(group).length, 0))
  return (
    <Box flexDirection="column">
      <Box
        flexDirection="row"
        onClick={onToggle}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
      >
        <Text dimColor={!hover}>
          {`${LABEL[group.type]} `}
          <Text bold>{n}</Text>
          {` file${n === 1 ? '' : 's'}${labelPad}`}
        </Text>
        <Text color="success">{'  '}+{group.additions}</Text>
        <Text color="error">{' '}−{group.deletions}</Text>
      </Box>
      {expanded
        ? group.files.map(file => (
            <Box key={targetPath(file)} flexDirection="row">
              <Box width={2} flexShrink={0} />
              <FileHeader file={file} dim />
            </Box>
          ))
        : null}
    </Box>
  )
}

type ResultProps = {
  files: ApplyPatchFileResult[]
  notApplied: number
  alreadyApplied: number
  then: ThenRun[] | undefined
  verbose: boolean
}

/** What a patch adds around its files: changes left out, already on disk, `then` runs. */
function ResultNotes({
  notApplied,
  alreadyApplied,
  then,
}: Pick<ResultProps, 'notApplied' | 'alreadyApplied' | 'then'>): React.ReactNode {
  return (
    <>
      {notApplied > 0 ? (
        <Text color="warning">{`${notApplied} change${notApplied === 1 ? '' : 's'} not applied`}</Text>
      ) : null}
      {alreadyApplied > 0 ? (
        <Text dimColor>{`${alreadyApplied} already applied`}</Text>
      ) : null}
      {(then ?? []).map(run => (
        <Text key={run.command} dimColor={run.ran && run.exitCode === 0}>
          {`$ ${run.command}  `}
          {!run.ran ? (
            <Text dimColor>not run</Text>
          ) : run.exitCode === 0 ? (
            <Text color="success">✓</Text>
          ) : (
            <Text color="error">{run.exitCode === null ? '✗ interrupted' : `✗ exit ${run.exitCode}`}</Text>
          )}
        </Text>
      ))}
    </>
  )
}

/**
 * The patch outside a collapsed group: every file as an Edit result reads,
 * `Update(path)`, its counts and its diff, in patch order.
 */
function ApplyPatchDiffMessage({
  files,
  notApplied,
  alreadyApplied,
  then,
}: ResultProps): React.ReactNode {
  const { columns } = useTerminalSize()
  return (
    <MessageResponse>
      <Box flexDirection="column">
        <Box flexDirection="column" gap={1}>
          {files.map(file => (
            <FileDiff key={targetPath(file)} file={file} width={columns - 12} />
          ))}
        </Box>
        <ResultNotes notApplied={notApplied} alreadyApplied={alreadyApplied} then={then} />
      </Box>
    </MessageResponse>
  )
}

/** The condensed view (a sub-agent's progress): one row per change type. */
function ApplyPatchSummaryMessage({
  files,
  notApplied,
  alreadyApplied,
  then,
  verbose,
}: ResultProps): React.ReactNode {
  const [expanded, setExpanded] = useState<ReadonlySet<ApplyPatchChangeType>>(
    () => new Set(),
  )
  const groups = groupFiles(files)
  const labelWidth = Math.max(...groups.map(g => groupLabel(g).length))
  const toggle = (type: ApplyPatchChangeType) =>
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(type)) next.delete(type)
      else next.add(type)
      return next
    })
  return (
    <Box flexDirection="column" marginLeft={3}>
      {groups.map(group => (
        <GroupRow
          key={group.type}
          group={group}
          expanded={verbose || expanded.has(group.type)}
          labelWidth={labelWidth}
          onToggle={() => toggle(group.type)}
        />
      ))}
      <ResultNotes notApplied={notApplied} alreadyApplied={alreadyApplied} then={then} />
      {files.length > 0 ? <Text dimColor>run /diff to review full changes</Text> : null}
    </Box>
  )
}

export function renderToolResultMessage(
  output: ApplyPatchOutput,
  _progressMessagesForMessage: unknown,
  { style, verbose }: { style?: 'condensed'; verbose: boolean },
): React.ReactNode {
  const { files, then } = output
  const notApplied = output.notApplied?.length ?? 0
  const alreadyApplied = output.alreadyApplied?.length ?? 0
  if (files.length === 0 && alreadyApplied === 0) return null
  const props = { files, notApplied, alreadyApplied, then, verbose }
  return style === 'condensed' ? (
    <ApplyPatchSummaryMessage {...props} />
  ) : (
    <ApplyPatchDiffMessage {...props} />
  )
}
