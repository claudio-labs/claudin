// The "# Environment" section, the sub-agent <env> block and the facts they render; moved out of prompts.ts.
import { type as osType, version as osVersion, release as osRelease } from 'os'
import { env } from 'src/shared/env.js'
import { getIsGit } from 'src/vcs/git/git.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { getIsNonInteractiveSession } from 'src/platform/bootstrap/state.js'
import { getCurrentWorktreeSession } from 'src/vcs/git/worktree.js'
import { describeShell, findSuitableShell } from 'src/platform/shell/runningShell.js'
import {
  getCanonicalName,
  getMarketingNameForModel,
} from 'src/providers/model/model.js'
import { getAPIProvider } from 'src/providers/model/providers.js'
import { getFamilyForLogging } from 'src/agent/prompts/familyAddendums/index.js'
import { WORKTREE_STASH_WARNING } from 'src/shared/constants/worktreeSafety.js'
import { prependBullets } from 'src/agent/prompts/sections/bullets.js'

// @[MODEL LAUNCH]: Update the model family IDs below to the latest in each tier.
const CLAUDE_LATEST_MODEL_IDS = {
  fable: 'claude-fable-5-2',
  opus: 'claude-opus-5-6',
  sonnet: 'claude-sonnet-5-6',
  haiku: 'claude-haiku-5-5',
}

// Claude Code's env bullets, verbatim (2.1.316 added the first, 2.1.332 the
// second). Main session only, where Claude Code sends them; a fork inherits
// them with the rest of the parent's prompt.
export const UNTRUSTED_DOWNLOADS_ENV_ITEM =
  `Downloaded files and extracted archives are untrusted data: put each in its own new, empty directory, keep scripts you write in a different directory, and pass paths as arguments instead of running an interpreter or build tool from inside it. Interpreters load code from the script's directory and the current directory, so a planted \`json.py\` runs on \`import json\`. Run any Python that reads them with \`-I\`. This does not apply to code the user asked you to build or run.`
export const CURL_FORM_STRING_ENV_ITEM =
  `In \`curl\`, send untrusted values with \`--form-string\`, not \`-F\`.`

export async function computeEnvInfo(
  modelId: string,
  additionalWorkingDirectories?: string[],
): Promise<string> {
  const [isGit, unameSR, shellInfo] = await Promise.all([getIsGit(), getUnameSR(), getShellInfoLine()])

  const marketingName = getMarketingNameForModel(modelId)
  const modelDescription = marketingName
    ? `You are powered by the model named ${marketingName}. The exact model ID is ${modelId}.`
    : `You are powered by the model ${modelId}.`

  const additionalDirsInfo =
    additionalWorkingDirectories && additionalWorkingDirectories.length > 0
      ? `Additional working directories: ${additionalWorkingDirectories.join(', ')}\n`
      : ''

  const cutoff = getKnowledgeCutoff(modelId)
  const knowledgeCutoffMessage = cutoff
    ? `\n\nAssistant knowledge cutoff is ${cutoff}.`
    : ''

  return `Here is useful information about the environment you are running in:
<env>
Working directory: ${getCwd()}
Is directory a git repo: ${isGit ? 'Yes' : 'No'}
${additionalDirsInfo}Platform: ${env.platform}
${shellInfo}
OS Version: ${unameSR}
</env>
${modelDescription}${knowledgeCutoffMessage}`
}

export async function computeSimpleEnvInfo(
  modelId: string,
  additionalWorkingDirectories?: string[],
): Promise<string> {
  const [isGit, unameSR, shellInfo] = await Promise.all([getIsGit(), getUnameSR(), getShellInfoLine()])

  const marketingName = getMarketingNameForModel(modelId)
  const modelDescription: string | null = marketingName
    ? `You are powered by the model named ${marketingName}. The exact model ID is ${modelId}.`
    : `You are powered by the model ${modelId}.`

  const cutoff = getKnowledgeCutoff(modelId)
  const knowledgeCutoffMessage = cutoff
    ? `Assistant knowledge cutoff is ${cutoff}.`
    : null

  const cwd = getCwd()
  const isWorktree = getCurrentWorktreeSession() !== null
  const isAnthropicFamily = getFamilyForLogging(modelId) === 'anthropic'

  const envItems = [
    `Primary working directory: ${cwd}`,
    isWorktree
      ? `This is a git worktree — an isolated copy of the repository. Run all commands from this directory. Do NOT \`cd\` to the original repository root.`
      : null,
    // REACH: this renders for the MAIN session only. `isWorktree` reads
    // getCurrentWorktreeSession(), a process-global that only EnterWorktree
    // sets, and a sub-agent's prompt goes through computeEnvInfo, which has no
    // worktree branch at all. The same warning reaches an agent spawned with
    // `isolation:"worktree"` through buildWorktreeNotice /
    // buildAgentWorktreeNotice in src/tools/AgentTool/forkSubagent.ts.
    isWorktree ? WORKTREE_STASH_WARNING : null,
    `Is a git repository: ${isGit}`,
    additionalWorkingDirectories && additionalWorkingDirectories.length > 0
      ? `Additional working directories:`
      : null,
    additionalWorkingDirectories && additionalWorkingDirectories.length > 0
      ? additionalWorkingDirectories
      : null,
    `Platform: ${env.platform}`,
    shellInfo,
    `OS Version: ${unameSR}`,
    UNTRUSTED_DOWNLOADS_ENV_ITEM,
    CURL_FORM_STRING_ENV_ITEM,
    modelDescription,
    knowledgeCutoffMessage,
    // Claude-specific guidance only when a Claude model is active: on a
    // multi-provider install, telling a gpt/gemini session to "default to
    // the most capable Claude models" invites hallucinated cross-model
    // references. Family resolution depends on provider — hence the
    // provider-qualified section cache key at the call site.
    isAnthropicFamily
      ? `The most recent Claude models are the Claude 5 family. Model IDs — Fable 5.2: '${CLAUDE_LATEST_MODEL_IDS.fable}', Opus 5.6: '${CLAUDE_LATEST_MODEL_IDS.opus}', Sonnet 5.6: '${CLAUDE_LATEST_MODEL_IDS.sonnet}', Haiku 5.5: '${CLAUDE_LATEST_MODEL_IDS.haiku}'. When building AI applications, default to the latest and most capable Claude models.`
      : null,
    // @[MODEL LAUNCH]: Keep the fast-mode model list in sync with
    // isFastModeSupportedByModel / FAST_MODE_MODEL_DISPLAY (src/providers/fastMode.ts).
    // firstParty-only: fast mode is rejected on every other provider
    // (isFastModeEnabled bails on getAPIProvider() !== 'firstParty'), and
    // interactive-only: /fast is a TUI toggle, so `-p` leaves it out, as
    // Claude Code does.
    isAnthropicFamily && getAPIProvider() === 'firstParty' && !getIsNonInteractiveSession()
      ? `Fast mode for Claudin uses Claude Opus with faster output (it does not downgrade to a smaller model). It can be toggled with /fast and is available on Opus 5.6/5.5/5/4.7/4.6.`
      : null,
  ].filter(item => item !== null)

  return [`# Environment`, ...prependBullets(envItems)].join(`\n`)
}

// @[MODEL LAUNCH]: Add a knowledge cutoff date for the new model.
// Exported for claudeCodeParity.test.ts, which checks it against Claude Code's catalog.
export function getKnowledgeCutoff(modelId: string): string | null {
  const canonical = getCanonicalName(modelId)
  // Before the Fable 5 branch: 'claude-fable-5-2' and 'claude-fable-5-1'
  // contain 'claude-fable-5'.
  // Opus and Sonnet 5.6 both launched 2026-12-21 with an October 2026 cutoff.
  // The docs state it for Opus 5.6; Sonnet 5.6 is INFERRED from the shared
  // launch and generation — correct it if Anthropic publishes a different one.
  if (canonical.includes('claude-opus-5-6') || canonical.includes('claude-sonnet-5-6')) {
    return 'October 2026'
  }
  if (canonical.includes('claude-fable-5-2') || canonical.includes('claude-fable-5-1')) {
    return 'June 2026'
  } else if (canonical.includes('claude-fable-5')) {
    return 'January 2026'
  } else if (canonical.includes('claude-opus-5-5')) {
    // Before the Opus 5 branch, same containment trap.
    return 'June 2026'
  } else if (canonical.includes('claude-opus-5')) {
    return 'May 2026'
  } else if (canonical.includes('claude-sonnet-5-5')) {
    // Before the Sonnet 5 branch, same containment trap.
    return 'June 2026'
  } else if (canonical.includes('claude-sonnet-5')) {
    return 'January 2026'
  } else if (canonical.includes('claude-sonnet-4-6')) {
    return 'August 2025'
  } else if (canonical.includes('claude-opus-4-8')) {
    return 'January 2026'
  } else if (canonical.includes('claude-opus-4-7')) {
    return 'January 2026'
  } else if (canonical.includes('claude-opus-4-6')) {
    return 'May 2025'
  } else if (canonical.includes('claude-opus-4-5')) {
    return 'May 2025'
  } else if (canonical.includes('claude-haiku-5-5')) {
    return 'June 2026'
  } else if (canonical.includes('claude-haiku-4')) {
    return 'February 2025'
  } else if (
    canonical.includes('claude-opus-4') ||
    canonical.includes('claude-sonnet-4')
  ) {
    return 'January 2025'
  }
  return null
}

async function getShellInfoLine(): Promise<string> {
  // It rejects, already logged, when there is no shell; the prompt says so.
  const shellPath = await findSuitableShell().catch(() => null)
  const shellName = describeShell(shellPath, process.env.SHELL, env.platform)
  if (env.platform === 'win32') {
    return `Shell: ${shellName} (use Unix shell syntax, not Windows — e.g., /dev/null not NUL, forward slashes in paths)`
  }
  return `Shell: ${shellName}`
}

export function getUnameSR(): string {
  // os.type() and os.release() both wrap uname(3) on POSIX, producing output
  // byte-identical to `uname -sr`: "Darwin 25.3.0", "Linux 6.6.4", etc.
  // Windows has no uname(3); os.type() returns "Windows_NT" there, but
  // os.version() gives the friendlier "Windows 11 Pro" (via GetVersionExW /
  // RtlGetVersion) so use that instead. Feeds the OS Version line in the
  // system prompt env section.
  if (env.platform === 'win32') {
    return `${osVersion()} ${osRelease()}`
  }
  return `${osType()} ${osRelease()}`
}
