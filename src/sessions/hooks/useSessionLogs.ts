import { useCallback, useEffect, useRef, useState } from 'react'
import {
  enrichLogs,
  INITIAL_ENRICH_COUNT,
  loadAllProjectsMessageLogsProgressive,
  loadSameRepoMessageLogsProgressive,
  type SessionLogResult,
} from 'src/sessions/sessionStorage.js'
import { logError } from 'src/shared/log.js'
import type { LogOption } from 'src/shared/types/logs.js'

export type SessionLogs = {
  logs: LogOption[]
  loading: boolean
  /** The last load failed; what was listed before it stays. */
  failed: boolean
  showAllProjects: boolean
  toggleAllProjects: () => void
  /** Read up to `count` more sessions, past the ones listed. */
  loadMore: (count: number) => void
  /** Read again from the start, as many as are listed now. */
  reload: () => void
}

/**
 * The logs behind the session list, for /resume and the startup picker: the
 * newest sessions first, the rest as the list asks for them.
 *
 * `worktreePaths` is undefined while it is being looked up.
 */
export function useSessionLogs(worktreePaths: string[] | undefined): SessionLogs {
  const [logs, setLogs] = useState<LogOption[]>([])
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [showAllProjects, setShowAllProjects] = useState(false)
  const listing = useRef<SessionLogResult | null>(null)
  const lastLoad = useRef(0)
  const reads = useRef<Promise<void>>(Promise.resolve())

  const load = useCallback(
    async (allProjects: boolean, count: number): Promise<void> => {
      if (!worktreePaths) return
      const id = ++lastLoad.current
      setLoading(true)
      setFailed(false)
      try {
        const result = allProjects
          ? await loadAllProjectsMessageLogsProgressive(undefined, count)
          : await loadSameRepoMessageLogsProgressive(worktreePaths, undefined, count)
        if (id !== lastLoad.current) return
        listing.current = result
        setLogs(result.logs)
      } catch (error) {
        logError(error)
        if (id === lastLoad.current) setFailed(true)
      } finally {
        if (id === lastLoad.current) setLoading(false)
      }
    },
    [worktreePaths],
  )

  useEffect(() => {
    void load(false, INITIAL_ENRICH_COUNT)
  }, [load])

  // One read at a time: each starts where the one before it stopped.
  const loadMore = useCallback((count: number): void => {
    reads.current = reads.current
      .then(async () => {
        const current = listing.current
        if (!current || current.nextIndex >= current.allStatLogs.length) return
        const more = await enrichLogs(current.allStatLogs, current.nextIndex, count)
        current.nextIndex = more.nextIndex
        // A reload since then has its own listing.
        if (more.logs.length === 0 || current !== listing.current) return
        const offset = current.logs.length
        more.logs.forEach((log, i) => {
          log.value = offset + i
        })
        current.logs = current.logs.concat(more.logs)
        setLogs(current.logs)
      })
      .catch(logError)
  }, [])

  const toggleAllProjects = useCallback((): void => {
    setShowAllProjects(!showAllProjects)
    void load(!showAllProjects, INITIAL_ENRICH_COUNT)
  }, [showAllProjects, load])

  const reload = useCallback((): void => {
    const listed = listing.current?.logs.length ?? 0
    void load(showAllProjects, Math.max(INITIAL_ENRICH_COUNT, listed))
  }, [showAllProjects, load])

  return { logs, loading, failed, showAllProjects, toggleAllProjects, loadMore, reload }
}
