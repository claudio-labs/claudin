// The skills of a session that moves between the checkouts of its repository,
// through the Skill tool and the listing the model reads.
//
// Like rerootSession.test.ts, it moves process-wide state and puts it back.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { call as cd } from 'src/commands/cd/cd.js'
import { clearCommandsCache, getCommands } from 'src/commands/commands.js'
import { getSkillListingAttachments, resetSentSkillNames } from 'src/agent/attachments/skill-bash-gates.js'
import {
  getAdditionalDirectoriesForClaudeMd,
  getOriginalCwd,
  getProjectRoot,
  getSessionId,
  getSessionProjectDir,
  setAdditionalDirectoriesForClaudeMd,
  setOriginalCwd,
  setProjectRoot,
  switchSession,
} from 'src/platform/bootstrap/state.js'
import { enableConfigs } from 'src/platform/config/config.js'
import { setCwd } from 'src/platform/shell/Shell.js'
import { enterWorktreeRoot, leaveWorktreeRoot, rerootSession } from 'src/sessions/rerootSession.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { clearDynamicSkills, getDynamicSkills } from 'src/skills/loadSkillsDir.js'
import { skillChangeDetector } from 'src/skills/skillChangeDetector.js'
import type { AppState } from 'src/terminal/state/AppStateStore.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import { SKILL_TOOL_NAME } from 'src/tools/SkillTool/constants.js'
import { SkillTool } from 'src/tools/SkillTool/SkillTool.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'
import { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import { type Checkouts, makeCheckouts, writeFiles } from 'src/vcs/git/__testutils__/checkouts.js'
import { stopGitFileWatchers } from 'src/vcs/git/gitFilesystem.js'
import { restoreWorktreeSession } from 'src/vcs/git/worktree.js'

const ENV_KEYS = ['CLAUDIN_CONFIG_DIR', 'CLAUDIN_DISABLE_POLICY_SKILLS', 'NODE_ENV'] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))

const skill = (path: string, body: string) => ({ [`${path}/SKILL.md`]: `---\ndescription: ${body}\n---\n${body}\n` })

let repo: Checkouts
let worktree: string
let restore: () => void

beforeEach(() => {
  const before = { processCwd: process.cwd(), cwd: getCwd(), originalCwd: getOriginalCwd(), projectRoot: getProjectRoot(), id: getSessionId(), dir: getSessionProjectDir(), added: getAdditionalDirectoriesForClaudeMd() }
  restore = () => {
    process.chdir(before.processCwd)
    setCwd(before.cwd)
    setOriginalCwd(before.originalCwd)
    setProjectRoot(before.projectRoot)
    switchSession(before.id, before.dir)
    setAdditionalDirectoriesForClaudeMd(before.added)
    restoreWorktreeSession(null)
    stopGitFileWatchers()
  }
  enableConfigs()
  repo = makeCheckouts({
    ...skill('.claudin/skills/zz-both', 'as on main'),
    ...skill('apps/web/.claudin/skills/zz-web', 'for the web app'),
    'apps/web/a.ts': 'export const a = 1\n',
  })
  process.env.CLAUDIN_CONFIG_DIR = join(repo.base, 'config')
  process.env.CLAUDIN_DISABLE_POLICY_SKILLS = '1'
  worktree = repo.addWorktree('feature')
  writeFiles(repo.main, skill('.claudin/skills/zz-only-main', 'not committed'))
  writeFiles(worktree, { ...skill('.claudin/skills/zz-both', 'as on the branch'), ...skill('.claudin/skills/zz-only-here', 'new on the branch') })
  rerootSession(repo.main)
  resetSentSkillNames()
})

afterEach(() => {
  restore()
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  resetSentSkillNames()
  clearDynamicSkills()
  repo.remove()
})

function context(): ToolUseContext {
  const appState = {
    toolPermissionContext: getEmptyToolPermissionContext(),
    mcp: { commands: [], clients: [], tools: [], resources: {} },
  } as unknown as AppState
  return {
    abortController: new AbortController(),
    getAppState: () => appState,
    setAppState: () => {},
    messages: [],
    readFileState: new FileStateCache(100, 10_000_000),
    options: { tools: [{ name: SKILL_TOOL_NAME }], mainLoopModel: 'claude-opus-5-5', mcpClients: [], commands: [] },
  } as unknown as ToolUseContext
}

const enter = () =>
  enterWorktreeRoot({ originalCwd: repo.main, worktreePath: worktree, worktreeName: 'feature', sessionId: getSessionId(), attached: true })

const known = async (name: string) => (await SkillTool.validateInput!({ skill: name }, context())).result

/** What invoking the skill hands the model. */
async function invoke(name: string): Promise<string> {
  const result = await SkillTool.call({ skill: name }, context(), undefined as never, {
    message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'toolu_wt_1', name: SKILL_TOOL_NAME, input: {} }] },
  } as never)
  return JSON.stringify(result.newMessages)
}

/** A Read below `root`, and the skill it finds there, which is loaded in the background. */
async function readBelow(root: string): Promise<void> {
  await FileReadTool.call({ file_path: join(root, 'apps', 'web', 'a.ts') }, context() as never)
  for (let i = 0; i < 200 && !(await known('zz-web')); i++) await Bun.sleep(5)
}

test('in a worktree the skills are the branch’s, and the main checkout’s again after it', async () => {
  expect(await invoke('zz-both')).toContain('as on main')
  expect([await known('zz-only-main'), await known('zz-only-here')]).toEqual([true, false])

  enter()
  expect(await invoke('zz-both')).toContain('as on the branch')
  expect([await known('zz-only-main'), await known('zz-only-here')]).toEqual([false, true])

  leaveWorktreeRoot(repo.main)
  expect(await invoke('zz-both')).toContain('as on main')
  expect([await known('zz-only-main'), await known('zz-only-here')]).toEqual([true, false])
})

test('what changed in the main checkout meanwhile is read on the way back', async () => {
  await invoke('zz-both')
  enter()
  writeFiles(repo.main, skill('.claudin/skills/zz-both', 'changed meanwhile'))
  leaveWorktreeRoot(repo.main)
  expect(await invoke('zz-both')).toContain('changed meanwhile')
})

test('/cd keeps the skills of the directory it leaves, those found below it too', async () => {
  const there = join(repo.base, 'there')
  writeFiles(there, skill('.claudin/skills/zz-there', 'of another project'))
  // The REPL, which reads the commands again when it is told of a move.
  const unsubscribe = skillChangeDetector.subscribe(() => {
    clearCommandsCache()
    void getCommands(getOriginalCwd())
  })
  try {
    await readBelow(repo.main)
    await cd(there, context() as never)
    expect([await known('zz-there'), await known('zz-both'), await known('zz-web')]).toEqual([true, true, true])
  } finally {
    unsubscribe()
  }
})

test('entering announces what is new there, and leaving announces nothing again', async () => {
  // The listing is off under NODE_ENV=test.
  process.env.NODE_ENV = 'production'
  const announced = async () => {
    const [listing] = (await getSkillListingAttachments(context())) as Array<{ content: string } | undefined>
    return listing?.content.split('\n').filter(line => line.includes('zz-')) ?? []
  }
  expect(await announced()).toEqual(['- zz-both: as on main', '- zz-only-main: not committed'])
  enter()
  expect(await announced()).toEqual(['- zz-only-here: new on the branch'])
  leaveWorktreeRoot(repo.main)
  expect(await announced()).toEqual([])
})

test('a skill found below the main checkout is found again below the worktree, under the same name', async () => {
  await readBelow(repo.main)
  expect(await known('zz-web')).toBe(true)
  enter()
  expect(await known('zz-web')).toBe(false)
  await readBelow(worktree)
  expect(await known('zz-web')).toBe(true)
  expect(getDynamicSkills().map(c => c.description)).toEqual(['(from apps/web/, for files under it) for the web app'])
})
