import { describe, expect, test } from 'bun:test'
import { suggestTopics } from 'src/sessions/topicSuggestions.js'
import type { SessionRow } from 'src/sessions/ui/sessionRows.js'
import type { LogOption } from 'src/shared/types/logs.js'

function row(
  sessionId: string,
  { log, ...extra }: Partial<Omit<SessionRow, 'log'>> & { log?: Partial<LogOption> } = {},
): SessionRow {
  const now = new Date()
  return {
    sessionId,
    status: 'inactive',
    running: false,
    title: sessionId,
    agents: '0',
    where: 'repo',
    branch: 'main',
    tokens: '',
    cost: '$0.00',
    when: '1d ago',
    log: {
      date: '',
      messages: [],
      value: 0,
      created: now,
      modified: now,
      firstPrompt: 'ok',
      messageCount: 0,
      isSidechain: false,
      sessionId,
      customTitle: `Title of ${sessionId}`,
      fullPath: `/sessions/${sessionId}.jsonl`,
      ...log,
    },
    ...extra,
  }
}

async function run(
  rows: SessionRow[],
  answer: string | ((prompt: string) => string),
  { prompts = {}, stacks = {} }: { prompts?: Record<string, string>; stacks?: Record<string, number> } = {},
) {
  const asked: string[] = []
  const suggested = await suggestTopics(rows, new AbortController().signal, {
    ask: async (_system, prompt) => {
      asked.push(prompt)
      return typeof answer === 'string' ? answer : answer(prompt)
    },
    readFirstPrompt: async path => prompts[path] ?? '',
    readBranchStacks: async () => new Map(Object.entries(stacks)),
  })
  return { suggested: [...suggested], asked }
}

const answerOf = (...topics: Array<[string, number[]]>): string =>
  JSON.stringify({ topics: topics.map(([topic, sessions]) => ({ topic, sessions })) })

describe('what the model is asked', () => {
  test('inactive sessions without a topic, with what places them; those with one as examples', async () => {
    const { asked } = await run(
      [
        row('cur', { status: 'current' }),
        row('held', { status: 'elsewhere' }),
        row('a', { branch: 'feat/api', log: { prNumber: 12 } }),
        row('b', { branch: 'feat/model', topic: 'login' }),
        row('c'),
      ],
      answerOf(),
      { prompts: { '/sessions/a.jsonl': 'add the\n  second account' }, stacks: { 'feat/api': 7, 'feat/model': 7 } },
    )
    expect(asked).toEqual([
      [
        'Sessions that have a topic:',
        '- login: Title of b (branch feat/model, stack 7)',
        '',
        'Sessions to sort:',
        '1. Title of a (branch feat/api, PR #12, stack 7) first prompt: "add the second account"',
        '2. Title of c (branch main)',
      ].join('\n'),
    ])
  })

  test('the title a failed generation leaves says nothing', async () => {
    const { asked } = await run([row('a', { branch: '', log: { customTitle: 'Claudin' } })], answerOf(), {
      prompts: { '/sessions/a.jsonl': 'fix the login' },
    })
    expect(asked[0]).toContain('1. (no title) first prompt: "fix the login"')
  })

  test('nothing when every session has a topic', async () => {
    const { asked, suggested } = await run([row('a', { topic: 'login' })], answerOf(['x', [1]]))
    expect(asked).toEqual([])
    expect(suggested).toEqual([])
  })

  test('the 100 newest at a time', async () => {
    const { asked } = await run(Array.from({ length: 130 }, (_, i) => row(`s${i}`)), answerOf())
    expect(asked[0]).toContain('100. Title of s99 ')
    expect(asked[0]).not.toContain('101. ')
  })
})

describe('what its answer becomes', () => {
  const rows = [row('a'), row('b'), row('c'), row('d', { topic: 'Login' })]

  test('a topic per session, in the spelling already in use', async () => {
    const { suggested } = await run(rows, answerOf(['login', [1, 3]], ['  work\ntrees ', [2]]))
    expect(suggested).toEqual([['a', 'Login'], ['c', 'Login'], ['b', 'work trees']])
  })

  test('numbers it made up, a blank topic and a second topic for a session are dropped', async () => {
    const { suggested } = await run(rows, answerOf(['login', [0, 1, 99, -1, 1.5]], [' ', [2]], ['other', [1]]))
    expect(suggested).toEqual([['a', 'Login']])
  })

  test('JSON in a fence or after reasoning is read; anything else is an error', async () => {
    const fenced = `<think>{maybe}</think>Here it is:\n\`\`\`json\n${answerOf(['login', [1]])}\n\`\`\``
    expect((await run(rows, fenced)).suggested).toEqual([['a', 'Login']])
    for (const answer of ['', 'I cannot do that.', '{"topics": "none"}']) {
      await expect(run(rows, answer)).rejects.toThrow('the model did not answer with topics')
    }
  })
})
