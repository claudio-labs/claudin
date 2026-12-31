/**
 * The skills, commands and agents a linked worktree has: its own checkout's
 * when git tracks them, the main checkout's too when git keeps `.claudin/`
 * out of the worktree. Real repositories; no module is mocked.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { join } from 'path'
import { getActualAgentFilePath } from 'src/agent/ui/agents/agentFileUtils.js'
import { clearCommandsCache } from 'src/commands/commands.js'
import { getProjectRoot, setProjectRoot } from 'src/platform/bootstrap/state.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { clearDynamicSkills, getSkillDirCommands } from 'src/skills/loadSkillsDir.js'
import { clearAgentDefinitionsCache, getAgentDefinitionsWithOverrides } from 'src/tools/AgentTool/loadAgentsDir.js'
import { type Checkouts, makeCheckouts, writeFiles } from 'src/vcs/git/__testutils__/checkouts.js'

const savedProjectRoot = getProjectRoot()
const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let repo: Checkouts

const skill = (name: string, description = name) => ({ [`.claudin/skills/${name}/SKILL.md`]: `---\ndescription: ${description}\n---\nBody.\n` })
const agent = (name: string, description = name) => ({ [`.claudin/agents/${name}.md`]: `---\nname: ${name}\ndescription: ${description}\n---\nBody.\n` })
const command = (name: string) => ({ [`.claudin/commands/${name}.md`]: `${name}\n` })

beforeEach(clearCaches)

afterEach(() => {
  setProjectRoot(savedProjectRoot)
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  clearCaches()
  repo.remove()
})

function clearCaches(): void {
  clearCommandsCache()
  clearDynamicSkills()
  clearAgentDefinitionsCache()
}

function project(tracked: Record<string, string>): Checkouts {
  repo = makeCheckouts(tracked)
  process.env.CLAUDIN_CONFIG_DIR = join(repo.base, 'config')
  return repo
}

/** `name: description` of what a session in `cwd` gets from the project. */
async function offered(cwd: string): Promise<{ skills: string[]; agents: string[] }> {
  setProjectRoot(cwd)
  const fromProject = (source: string | undefined) => source === 'projectSettings'
  const skills = (await getSkillDirCommands(cwd)).filter(c => c.type === 'prompt' && fromProject(c.source))
  const { allAgents } = await getAgentDefinitionsWithOverrides(cwd)
  return {
    skills: skills.map(c => `${c.name}: ${c.description}`).sort(),
    agents: allAgents.filter(a => fromProject(a.source)).map(a => `${a.agentType}: ${a.whenToUse}`).sort(),
  }
}

test('tracked, a worktree has what its branch has', async () => {
  const { main, addWorktree } = project({ ...skill('deploy'), ...agent('reviewer'), ...command('ship') })
  const worktree = addWorktree('feature')
  writeFiles(main, { ...skill('later'), ...agent('later') })
  writeFiles(worktree, skill('deploy', 'as the branch has it'))
  expect(await offered(worktree)).toEqual({ skills: ['deploy: as the branch has it', 'ship: ship'], agents: ['reviewer: reviewer'] })
})

test('out of git, a worktree has the main checkout’s, nested or beside it', async () => {
  const { base, main, addWorktree } = project({ '.gitignore': '/.claudin\n' })
  writeFiles(main, { ...skill('deploy'), ...agent('reviewer'), ...command('ship') })
  for (const worktree of [addWorktree('nested'), addWorktree('sibling', join(base, 'sibling'))]) {
    expect(await offered(worktree)).toEqual({ skills: ['deploy: deploy', 'ship: ship'], agents: ['reviewer: reviewer'] })
  }
})

test('one written in the worktree adds to them, and wins over the one it is named after', async () => {
  const { main, addWorktree } = project({ '.gitignore': '.claudin/skills/\n.claudin/agents/\n' })
  writeFiles(main, { ...skill('deploy'), ...skill('review'), ...agent('reviewer'), ...agent('planner') })
  const worktree = addWorktree('feature')
  writeFiles(worktree, { ...skill('deploy', 'here'), ...skill('new'), ...agent('reviewer', 'here') })
  expect(await offered(worktree)).toEqual({
    skills: ['deploy: here', 'new: new', 'review: review'],
    agents: ['planner: planner', 'reviewer: here'],
  })
  // Where /agents edits and deletes each of them.
  const { allAgents } = await getAgentDefinitionsWithOverrides(worktree)
  const files = runWithCwdOverride(worktree, () => allAgents.filter(a => a.source === 'projectSettings').map(getActualAgentFilePath))
  expect(files.sort()).toEqual([join(main, '.claudin', 'agents', 'planner.md'), join(worktree, '.claudin', 'agents', 'reviewer.md')])
})

test('of two agents with one name the worktree’s runs, whatever their files are called', async () => {
  const { main, addWorktree } = project({ '.gitignore': '.claudin/agents/\n' })
  writeFiles(main, agent('reviewer', 'on main'))
  const worktree = addWorktree('feature')
  writeFiles(worktree, { '.claudin/agents/mine.md': '---\nname: reviewer\ndescription: here\n---\nBody.\n' })
  setProjectRoot(worktree)
  const { activeAgents } = await getAgentDefinitionsWithOverrides(worktree)
  expect(activeAgents.filter(a => a.agentType === 'reviewer').map(a => a.whenToUse)).toEqual(['here'])
})

test('of two commands with one name too', async () => {
  const { main, addWorktree } = project({ '.gitignore': '.claudin/commands/\n' })
  writeFiles(main, { '.claudin/commands/ship.md': '---\ndescription: on main\n---\nx\n' })
  const worktree = addWorktree('feature')
  writeFiles(worktree, { '.claudin/commands/ship/SKILL.md': '---\ndescription: here\n---\nx\n' })
  setProjectRoot(worktree)
  const [first] = (await getSkillDirCommands(worktree)).filter(c => c.name === 'ship')
  expect(first?.description).toBe('here')
})
