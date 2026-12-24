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
  /** Whether `logs` are of every project: it changes with them, not at the toggle. */
  showAllProjects: boolean
  toggleAllProjects: () => void
  /** Read up to `count` more sessions, past the ones listed. */
  loadMore: (count: number) => void
  /** Read again from the start, as many as are listed now. */
  reload: () => void
  /** Let go of every session, for an owner that outlives the list. */
  clear: () => void
}

type Listing = SessionLogResult & { allProjects: boolean }

const NOTHING: Listing = { logs: [], allStatLogs: [], nextIndex: 0, allProjects: false }

/**
 * The logs behind the session list, for /resume and the startup picker: the
 * newest sessions first, the rest as the list asks for them.
 *
 * `worktreePaths` is undefined while it is being looked up.
 */
export function useSessionLogs(worktreePaths: string[] | undefined): SessionLogs {
  // The logs and the projects they are of are one state, so no render has one
  // without the other.
  const [listed, setListed] = useState<Pick<Listing, 'logs' | 'allProjects'>>(NOTHING)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const listing = useRef<Listing>(NOTHING)
  /** The projects last asked for, which a load under way has yet to list. */
  const wantsAllProjects = useRef(false)
  const lastLoad = useRef(0)
  const reads = useRef<Promise<void>>(Promise.resolve())

  const show = useCallback((next: Listing): void => {
    listing.current = next
    setListed({ logs: next.logs, allProjects: next.allProjects })
  }, [])

  const load = useCallback(
    async (allProjects: boolean, count: number): Promise<void> => {
      if (!worktreePaths) return
      const id = ++lastLoad.current
      wantsAllProjects.current = allProjects
      setLoading(true)
      setFailed(false)
      try {
        const result = allProjects
          ? await loadAllProjectsMessageLogsProgressive(undefined, count)
          : await loadSameRepoMessageLogsProgressive(worktreePaths, undefined, count)
        if (id === lastLoad.current) show({ ...result, allProjects })
      } catch (error) {
        logError(error)
        if (id !== lastLoad.current) return
        wantsAllProjects.current = listing.current.allProjects
        setFailed(true)
      } finally {
        if (id === lastLoad.current) setLoading(false)
      }
    },
    [worktreePaths, show],
  )

  useEffect(() => {
    void load(false, INITIAL_ENRICH_COUNT)
  }, [load])

  // One read at a time: each starts where the one before it stopped.
  const loadMore = useCallback(
    (count: number): void => {
      reads.current = reads.current
        .then(async () => {
          const current = listing.current
          if (current.nextIndex >= current.allStatLogs.length) return
          const more = await enrichLogs(current.allStatLogs, current.nextIndex, count)
          // A load since then has its own listing.
          if (current !== listing.current) return
          const offset = current.logs.length
          more.logs.forEach((log, i) => {
            log.value = offset + i
          })
          show({ ...current, logs: current.logs.concat(more.logs), nextIndex: more.nextIndex })
        })
        .catch(logError)
    },
    [show],
  )

  const toggleAllProjects = useCallback((): void => {
    void load(!wantsAllProjects.current, INITIAL_ENRICH_COUNT)
  }, [load])

  const reload = useCallback((): void => {
    void load(wantsAllProjects.current, Math.max(INITIAL_ENRICH_COUNT, listing.current.logs.length))
  }, [load])

  const clear = useCallback((): void => {
    lastLoad.current++
    show(NOTHING)
  }, [show])

  return {
    logs: listed.logs,
    showAllProjects: listed.allProjects,
    loading,
    failed,
    toggleAllProjects,
    loadMore,
    reload,
    clear,
  }
}
