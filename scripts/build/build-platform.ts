/**
 * One platform's release payload, in dist/bin/<platform>/: the binary, the
 * ripgrep and sharp that ship beside it, and a smoke test of the three.
 *
 * build-binaries.yml runs it on a runner of the platform, and inside Alpine for
 * the musl ones, so every leg is the same one command. TypeScript and not sh,
 * because a Windows checkout gives a shell script CRLF endings.
 *
 * Usage: bun run scripts/build/build-platform.ts linux-x64-musl
 */

import { join } from 'node:path'
import { REPO_ROOT } from '../repoRoot'

const platform = process.argv[2]
if (!platform) {
  console.error('Usage: bun run scripts/build/build-platform.ts <platform>')
  process.exit(2)
}

const binary = join(REPO_ROOT, 'dist', 'bin', platform, platform.startsWith('win32-') ? 'claudin.exe' : 'claudin')
const env = {
  ...process.env,
  CLAUDIN_COMPILE: '1',
  CLAUDIN_RELEASE_BUILD: '1',
  CLAUDIN_COMPILE_TARGET: `bun-${platform.replace(/^win32-/, 'windows-')}`,
}

const COMMANDS = [
  ['bun', 'install', '--frozen-lockfile'],
  ['bun', 'run', 'scripts/build/build.ts'],
  ['bun', 'run', 'scripts/build/vendor-ripgrep.ts'],
  ['bun', 'run', 'scripts/build/vendor-sharp.ts'],
  [binary, '--version'],
  [binary, '--help'],
  // Those two never load the main chunk, so a binary that crashes at startup
  // passes them (#310 did). This runs a copy outside the checkout, through round
  // trips against a local mock.
  ['bun', 'run', 'scripts/verify/smoke-binary.ts', binary],
]

for (const command of COMMANDS) {
  console.log(`\n$ ${command.join(' ')}`)
  const { exitCode } = Bun.spawnSync(command, { cwd: REPO_ROOT, env, stdio: ['ignore', 'inherit', 'inherit'] })
  if (exitCode !== 0) {
    console.error(`✗ ${platform}: \`${command.join(' ')}\` exited with ${exitCode}`)
    process.exit(1)
  }
}
