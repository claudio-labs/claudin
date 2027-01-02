#!/usr/bin/env bun
/**
 * Judge-cache E2E: what the auto-mode classifier is sent over one scripted
 * session, driven through the BUILT bundle by a mock model. Zero real API
 * calls. The classifier sits behind feature('TRANSCRIPT_CLASSIFIER'), which
 * reads false under `bun test`, so this is where the built request is checked;
 * the transcript it holds is unit-tested in yoloClassifier/transcript.test.ts.
 *
 * Session, in auto mode: two writes, a `cd` into a new worktree whose AGENTS.md
 * has one more rule (a second rule file only moves with it), a write, a
 * sub-agent that writes once, a write. Each write is judged, and so is the work
 * of the sub-agent when it ends.
 *
 * Anthropic's cache holds prefixes, so a request reads back as many of its
 * leading blocks as an earlier one had in the same order. Checks:
 *   1. the first verdict after the move starts with all the one before it sent:
 *      a CLAUDE.md that moved changes nothing in front of the transcript
 *   2. and the rule the worktree added reaches the judge, behind it
 *   3. the check of the ended sub-agent starts with all its own verdict sent,
 *      the agent's prompt included
 *
 * On main before #459: 1 read 1 block of 8, and 3 read 3 of 5.
 *
 * Usage: bun run build && bun scripts/bench/ab/judge-cache-e2e.ts [--bin=<launcher>]
 * Node must be on PATH. Exits 1 on a failed check.
 */
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REPO_ROOT } from '../../repoRoot'

type Json = Record<string, any>
type Step = { calls: Json[] } | { text: string }

const MODEL = 'claude-opus-5-6'
const RUN_TIMEOUT_MS = 120_000
const BRIEF = 'Run the scripted sub step. [sub]'
const NEW_RULE = 'NEW-RULE: never touch the lock file'
const BIN = process.argv.find(a => a.startsWith('--bin='))?.slice('--bin='.length) ?? join(REPO_ROOT, 'bin', 'claudin')

// Python, so no fast path of the permission check settles the call before the judge is asked.
const write = (n: number): Json => ({ tool: 'Bash', input: { command: `python3 -c 'print(${n})' > out${n}.txt`, description: `Write ${n}` } })
const MAIN: Step[] = [
  { calls: [write(1)] },
  { calls: [write(2)] },
  { calls: [{ tool: 'Bash', input: { command: `git worktree add -q -b wt .claudin/worktrees/wt && cd .claudin/worktrees/wt && python3 -c 'print("${NEW_RULE}")' >> AGENTS.md`, description: 'Work in a new worktree' } }] },
  { calls: [write(3)] },
  { calls: [{ tool: 'Agent', input: { description: 'Run one', subagent_type: 'Code', prompt: BRIEF } }] },
  { calls: [write(5)] },
  { text: 'Done.' },
]
const SUB: Step[] = [{ calls: [write(4)] }, { text: 'sub done' }]

let messageId = 0
const sse = (event: string, data: Json): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
function reply(step: Step, model: string, prefix: string): string {
  const usage = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  const blocks = 'text' in step
    ? [{ start: { type: 'text', text: '' }, delta: { type: 'text_delta', text: step.text } }]
    : step.calls.map((call, i) => ({ start: { type: 'tool_use', id: `toolu_${prefix}_${i}`, name: call.tool, input: {} }, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } }))
  return [
    sse('message_start', { type: 'message_start', message: { id: `msg_${++messageId}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage } }),
    ...blocks.flatMap(({ start, delta }, index) => [
      sse('content_block_start', { type: 'content_block_start', index, content_block: start }),
      sse('content_block_delta', { type: 'content_block_delta', index, delta }),
      sse('content_block_stop', { type: 'content_block_stop', index }),
    ]),
    sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'text' in step ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } }),
    sse('message_stop', { type: 'message_stop' }),
  ].join('')
}

const judged: Json[] = []
const server = createServer((req, res) => {
  let raw = ''
  req.on('data', chunk => (raw += chunk))
  req.on('end', () => {
    const json = (body: Json): void => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (!req.url?.includes('/v1/messages') || req.url.includes('count_tokens')) return json({ input_tokens: 100 })
    const body = JSON.parse(raw) as Json
    const messages = JSON.stringify(body.messages)
    if (!(body.tools?.length > 5)) {
      if (!messages.includes('<block>')) return void res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply({ text: 'ok' }, body.model, 'side'))
      judged.push(body)
      return json({ id: `msg_${++messageId}`, type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: '<block>no</block>' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 27, output_tokens: 9, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
    }
    const who = JSON.stringify(body.messages[0]).includes('[sub]') ? 'sub' : 'main'
    const done = new Set([...messages.matchAll(/"tool_use_id":"toolu_(main|sub)(\d+)_/g)].filter(m => m[1] === who).map(m => m[2])).size
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(reply((who === 'sub' ? SUB : MAIN)[done] ?? { text: 'past the script' }, body.model, `${who}${done}`))
  })
})

/** The cached part of a request, block by block: all of it up to the tag that closes the transcript. */
function blocksOf(body: Json): string[] {
  const system = (body.system ?? []).map((b: Json) => String(b.text ?? '')).filter((t: string) => !t.startsWith('x-anthropic'))
  const rest = body.messages.flatMap((m: Json) => (typeof m.content === 'string' ? [m.content] : m.content.map((b: Json) => String(b.text ?? ''))))
  const all = [...system, ...rest]
  const close = all.findIndex(t => t.startsWith('</transcript>'))
  return close < 0 ? all : all.slice(0, close)
}
function sharedBlocks(a: readonly string[], b: readonly string[]): number {
  let n = 0
  while (n < a.length && a[n] === b[n]) n++
  return n
}

async function main(): Promise<void> {
  await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'judge-cache-')))
  const [repo, home, bin] = [join(root, 'repo'), join(root, 'home'), join(root, 'bin')]
  for (const dir of [join(repo, '.claudin', 'rules'), home, bin]) mkdirSync(dir, { recursive: true })
  // On macOS the CLI asks the login Keychain through `security`, whatever HOME says.
  writeFileSync(join(bin, 'security'), '#!/bin/sh\nexit 44\n')
  chmodSync(join(bin, 'security'), 0o755)
  writeFileSync(join(repo, 'AGENTS.md'), '# House rules\nKeep it small.\n')
  writeFileSync(join(repo, '.claudin', 'rules', 'always.md'), `# Always\n${'A rule that only moves. '.repeat(40)}\n`)
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo })
  git('init', '-q', '-b', 'main')
  git('add', '-A')
  git('commit', '-qm', 'first')
  writeFileSync(join(home, 'config.json'), JSON.stringify({ providerProfiles: [{ id: 'mock', name: 'mock', provider: 'anthropic', baseUrl: url, model: MODEL, apiKey: 'fake' }], activeProviderProfileId: 'mock', hasCompletedOnboarding: true }))

  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:CLAUDECODE$|CLAUDE_CODE_|_?CLAUDIN_|ANTHROPIC_|GIT_|NODE_ENV$)/.test(k))) as Record<string, string>
  const env = { ...clean, PATH: `${bin}:${clean.PATH}`, HOME: home, CLAUDIN_CONFIG_DIR: home, ANTHROPIC_API_KEY: 'fake', ANTHROPIC_BASE_URL: url, CLAUDIN_ASSUME_FIRST_PARTY_BASE_URL: '1', DISABLE_AUTOUPDATER: '1', NO_PROXY: '127.0.0.1' }
  const code = await new Promise<number | null>(done => {
    const cli = spawn(BIN, ['-p', 'Run the scripted steps.', '--model', MODEL, '--permission-mode', 'auto', '--output-format', 'stream-json', '--verbose'], { cwd: repo, env, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    cli.stderr.on('data', chunk => (stderr += chunk))
    const timer = setTimeout(() => cli.kill(), RUN_TIMEOUT_MS)
    cli.on('close', exit => {
      clearTimeout(timer)
      if (exit !== 0) console.log(stderr.slice(-800))
      done(exit)
    })
  })
  server.close()
  rmSync(root, { recursive: true, force: true })

  const requests = judged.map(blocksOf)
  requests.forEach((now, i) => {
    const read = Math.max(0, ...requests.slice(0, i).map(before => sharedBlocks(before, now)))
    console.log(`  verdict ${i + 1}: reads ${read} of ${now.length} blocks; judged ${now.at(-1)!.trim().replace(/\s+/g, ' ').slice(0, 70)}`)
  })
  let failed = 0
  const check = (name: string, ok: boolean): void => {
    if (!ok) failed++
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  }
  const at = (text: string): number => requests.findIndex(blocks => blocks.at(-1)!.includes(text))
  const [moving, moved, bySub, handBack] = [at('git worktree add'), at('print(3)'), at('print(4)'), at('handing back control')]
  check('the session ran to its end and every step was judged', code === 0 && requests.length === 7 && [moving, moved, bySub, handBack].every(i => i >= 0))
  if (failed === 0) {
    const reads = (later: number, earlier: number): boolean => sharedBlocks(requests[earlier]!, requests[later]!) === requests[earlier]!.length
    check('1. the first verdict after the move starts with all the one before it sent', reads(moved, moving))
    check('2. and the rule of the worktree reaches the judge behind it', requests[moved]!.slice(requests[moving]!.length, -1).some(block => block.includes(NEW_RULE)))
    check('3. the check of the ended sub-agent starts with all its own verdict sent', reads(handBack, bySub) && requests[handBack]!.some(block => block.includes(BRIEF)))
  }
  process.exit(failed === 0 ? 0 : 1)
}

await main()
