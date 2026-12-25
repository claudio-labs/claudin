/**
 * Whether a `gh` command only reads, and only from the user's own GitHub.
 *
 * Bash asks about every gh command; here one that only reads skips that, so it
 * has to be on a list with the flags it takes: `GH_READ_ONLY_COMMANDS`, which
 * PowerShell uses too, and whose callback refuses a repository on another host.
 * `gh api` is not on it, because its arguments decide whether it reads.
 */
import {
  type FlagArgType,
  GH_READ_ONLY_COMMANDS,
  validateFlags,
} from 'src/platform/shell/readOnlyCommandValidation.js'
import { reachesProgramAsWritten } from 'src/tools/BashTool/readOnlyValidation.js'
import type { GitCommandAccepted } from 'src/tools/GitTool/grammar.js'

type Flags = Readonly<Record<string, FlagArgType>>

/** What gh does to a JSON answer before printing it. Not `-t`, short for `--template`: `gh auth status -t` prints the token. */
const FORMAT_FLAGS: Flags = { '--jq': 'string', '-q': 'string', '--template': 'string' }
const FORMAT_WITH_VALUE_RE = /^(?:--jq|-q|--template)=/

/** Whether `args[i]` is an expression for one of FORMAT_FLAGS. */
function isFormat(args: readonly string[], i: number): boolean {
  return Object.hasOwn(FORMAT_FLAGS, args[i - 1] ?? '') || FORMAT_WITH_VALUE_RE.test(args[i] ?? '')
}

/** gh's jq reads the environment, tokens included; Bash refuses this in `jq` as well. */
const JQ_ENV_RE = /\$ENV\b|\benv\b/

const API_FLAGS: Flags = {
  ...FORMAT_FLAGS,
  '--paginate': 'none',
  '--slurp': 'none',
  '--include': 'none',
  '-i': 'none',
  '--silent': 'none',
  '--allow-escape-sequences': 'none',
}
/** A field turns a REST call into a POST. GraphQL always posts, and its document decides. */
const GRAPHQL_FLAGS: Flags = { ...API_FLAGS, '--raw-field': 'string', '-f': 'string', '--field': 'string', '-F': 'string' }
const GRAPHQL_CHANGE_RE = /mutation|subscription/i
/** gh puts the branch's name for a `{branch}` in one of these, after this looked, and a clone names its branches. */
const FILLED_DOCUMENT_RE = /(?:-F|--field)[= ]query\b/

const accepts = (args: readonly string[], safeFlags: Flags): boolean => validateFlags([...args], 0, { safeFlags })

function apiOnlyReads(args: readonly string[]): boolean {
  const endpoint = args.find(arg => API_FLAGS[arg] !== 'none')
  if (endpoint === undefined || endpoint.startsWith('-') || args.some(arg => arg.includes('://'))) return false
  if (endpoint !== 'graphql') return accepts(args, API_FLAGS)
  // `query=@file` sends a document, or a file, that the command does not show.
  return (
    accepts(args, GRAPHQL_FLAGS) &&
    !FILLED_DOCUMENT_RE.test(args.join(' ')) &&
    !args.some(arg => GRAPHQL_CHANGE_RE.test(arg) || arg.includes('=@'))
  )
}

export function ghOnlyReads({ core, args }: GitCommandAccepted): boolean {
  if (!reachesProgramAsWritten(core)) return false
  if (args.some((arg, i) => isFormat(args, i) && JQ_ENV_RE.test(arg))) return false
  if (args[0] === 'api') return apiOnlyReads(args.slice(1))
  const entry = GH_READ_ONLY_COMMANDS[`gh ${args[0]} ${args[1]}`]
  if (entry === undefined) return false
  // A jq expression is full of slashes that name no repository.
  const names = args.filter((_, i) => i > 1 && !isFormat(args, i))
  return accepts(args.slice(2), { ...FORMAT_FLAGS, ...entry.safeFlags }) && !entry.additionalCommandIsDangerousCallback?.(core, names)
}
