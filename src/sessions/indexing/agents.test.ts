import { describe, expect, test } from 'bun:test'
import { link, mkdir, readdir, readFile, rm } from 'fs/promises'
import { basename, dirname } from 'path'
import { readAgentMetadata, writeAgentMetadata } from 'src/sessions/indexing/agents.js'
import { getAgentTranscriptPath } from 'src/sessions/pure/paths.js'
import { createAgentId } from 'src/shared/data/uuid.js'
import type { AgentId } from 'src/shared/types/ids.js'

// runAgent writes an agent's metadata without awaiting it, and a resume (or
// runAgent.test's poll) may read it meanwhile: a rewrite must never show the
// file empty, which a plain writeFile does between its truncate and its write.

function metadataPath(agentId: AgentId): string {
  return getAgentTranscriptPath(agentId).replace(/\.jsonl$/, '.meta.json')
}

describe('agent metadata sidecar', () => {
  test('a rewrite replaces the file instead of truncating it in place', async () => {
    const agentId = createAgentId()
    const path = metadataPath(agentId)
    const before = `${path}.before`
    try {
      await writeAgentMetadata(agentId, { agentType: 'Code' })
      // A hard link keeps the inode it was made on: a file written in place
      // shows it the new bytes, one replaced by a rename leaves it the old.
      await link(path, before)
      await writeAgentMetadata(agentId, { agentType: 'Code', toolFilter: 'async' })
      expect(JSON.parse(await readFile(before, 'utf8'))).toEqual({ agentType: 'Code' })
      expect(await readAgentMetadata(agentId)).toEqual({ agentType: 'Code', toolFilter: 'async' })
    } finally {
      await rm(before, { force: true })
      await rm(path, { force: true })
    }
  })

  test('two writes at once leave the second whole and no staging copy', async () => {
    const agentId = createAgentId()
    const path = metadataPath(agentId)
    try {
      await Promise.all([
        writeAgentMetadata(agentId, { agentType: 'Code' }),
        writeAgentMetadata(agentId, { agentType: 'Plan' }),
      ])
      const siblings = (await readdir(dirname(path))).filter(name => name.startsWith(basename(path)))
      expect(siblings).toEqual([basename(path)])
      expect((await readAgentMetadata(agentId))?.agentType).toBe('Plan')
    } finally {
      await rm(path, { force: true })
    }
  })

  // runAgent writes the worktree path when the agent starts, and the cleanup
  // rewrites the file without it when the agent ends. After a fast run the
  // first write can still be in flight, and landing last it would point a
  // resume at the deleted worktree.
  test('overlapping writes land in call order, so a slow first write cannot win', async () => {
    const agentId = createAgentId()
    const path = metadataPath(agentId)
    try {
      const slow = writeAgentMetadata(agentId, { agentType: 'Code', worktreePath: '/gone', description: 'x'.repeat(20_000_000) })
      const fast = writeAgentMetadata(agentId, { agentType: 'Code', description: 'look around' })
      await Promise.all([slow, fast])
      expect(await readAgentMetadata(agentId)).toEqual({ agentType: 'Code', description: 'look around' })
    } finally {
      await rm(path, { force: true })
    }
  })

  test('a write that cannot land fails and takes its staging copy with it', async () => {
    const agentId = createAgentId()
    const path = metadataPath(agentId)
    try {
      // A directory where the file goes: the rename into place fails.
      await mkdir(path, { recursive: true })
      await expect(writeAgentMetadata(agentId, { agentType: 'Code' })).rejects.toThrow()
      const siblings = (await readdir(dirname(path))).filter(name => name.startsWith(basename(path)))
      expect(siblings).toEqual([basename(path)])
    } finally {
      await rm(path, { recursive: true, force: true })
    }
  })
})
