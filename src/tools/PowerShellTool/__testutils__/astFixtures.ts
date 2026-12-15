// The AST fixtures PowerShell's own parser produced for the cover corpus, and
// the two facts that tie a fixture to the code that reads it.
//
// scripts/codegen/capture-powershell-ast.ts writes one file per corpus command
// into ../__fixtures__/ast/ by running the argv production builds through a
// real pwsh (in Docker). __testutils__/fakePwsh.ts answers parse invocations
// from these files. Both sides import this module, so the decoding of a parse
// invocation and the staleness hash exist once.
//
// No bun:test import here: the capture script runs under `bun run`.
import { createHash } from 'crypto'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { PARSE_SCRIPT_BODY } from 'src/platform/shell/powershell/parser.js'

export const AST_FIXTURE_DIR = join(import.meta.dir, '..', '__fixtures__', 'ast')

export const CAPTURE_SCRIPT = 'scripts/codegen/capture-powershell-ast.ts'

export type AstFixture = {
  /** The command handed to parsePowerShellCommand. */
  command: string
  /** `$PSVersionTable.PSVersion` of the pwsh that parsed it. */
  pwshVersion: string
  /** The image digest the capture ran in. */
  image: string
  /** sha256 of PARSE_SCRIPT_BODY at capture time. */
  parseScriptSha256: string
  /** The JSON pwsh printed on stdout, parsed. */
  output: unknown
}

// The wrapper parser.ts puts in front of PARSE_SCRIPT_BODY.
const ENCODED_COMMAND_RE = /^\$EncodedCommand = '([A-Za-z0-9+/=]*)'\n/

export function parseScriptSha256(): string {
  return createHash('sha256').update(PARSE_SCRIPT_BODY).digest('hex')
}

/**
 * The command a pwsh argv carries when that argv is the parse invocation
 * parser.ts builds — `-NoProfile -NonInteractive -NoLogo -EncodedCommand
 * <UTF-16LE base64 of "$EncodedCommand = '<UTF-8 base64>'\n" + PARSE_SCRIPT_BODY>`.
 * Null for any other argv, including one whose script body is not the current
 * PARSE_SCRIPT_BODY.
 */
export function decodeParseInvocation(args: readonly string[]): string | null {
  if (args.length !== 5) return null
  if (args[0] !== '-NoProfile' || args[1] !== '-NonInteractive' || args[2] !== '-NoLogo') return null
  if (args[3] !== '-EncodedCommand') return null
  const script = Buffer.from(args[4] ?? '', 'base64').toString('utf16le')
  const match = ENCODED_COMMAND_RE.exec(script)
  if (!match) return null
  if (script.slice(match[0].length) !== PARSE_SCRIPT_BODY) return null
  return Buffer.from(match[1] ?? '', 'base64').toString('utf8')
}

let cached: Map<string, AstFixture> | undefined

/**
 * Every captured fixture, keyed by command. Throws when a fixture was captured
 * from a different parse script: its AST may no longer be what pwsh emits.
 */
export function loadAstFixtures(): Map<string, AstFixture> {
  if (cached) return cached
  const current = parseScriptSha256()
  const byCommand = new Map<string, AstFixture>()
  const stale: string[] = []
  for (const file of readdirSync(AST_FIXTURE_DIR).sort()) {
    if (!file.endsWith('.json')) continue
    const fixture = JSON.parse(readFileSync(join(AST_FIXTURE_DIR, file), 'utf8')) as AstFixture
    if (fixture.parseScriptSha256 !== current) stale.push(file)
    byCommand.set(fixture.command, fixture)
  }
  if (stale.length > 0) {
    throw new Error(
      `PowerShell AST fixtures were captured from a different PARSE_SCRIPT_BODY (${stale.join(', ')}). ` +
        `Re-run \`bun run ${CAPTURE_SCRIPT}\`.`,
    )
  }
  cached = byCommand
  return byCommand
}
