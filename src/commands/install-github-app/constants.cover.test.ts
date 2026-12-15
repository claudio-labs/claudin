// Pins the constants /install-github-app writes into a user's repository,
// ahead of their move to commands/install-github-app/ (plan: arch slice
// ownership, A4). The workflow files and the PR text are shipped verbatim, so
// a byte digest guards each one, and readable assertions say which parts are
// load-bearing: setupGitHubActions.ts rewrites the `anthropic_api_key` line by
// regex, so that exact line must stay present once per workflow.
//
// Constants only — there is no logic here to reach.
import { describe, expect, test } from 'bun:test'
import { createHash } from 'crypto'
import * as githubApp from 'src/commands/install-github-app/constants.js'
import {
  CODE_REVIEW_PLUGIN_WORKFLOW_CONTENT,
  GITHUB_ACTION_SETUP_DOCS_URL,
  PR_BODY,
  PR_TITLE,
  WORKFLOW_CONTENT,
} from 'src/commands/install-github-app/constants.js'
import { parse as parseYaml } from 'yaml'

const API_KEY_LINE_RE = /anthropic_api_key: \$\{\{ secrets\.ANTHROPIC_API_KEY \}\}/g
const MENTION_RE = /@claude/g

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

type Workflow = {
  name: string
  on: Record<string, { types: string[] } | undefined>
  jobs: Record<
    string,
    {
      if?: string
      'runs-on': string
      permissions: Record<string, string>
      steps: Array<{ name: string; id?: string; uses: string; with?: Record<string, string | number> }>
    }
  >
}

describe('the export surface', () => {
  test('exactly five constants, all strings', () => {
    expect(Object.keys(githubApp).sort()).toEqual([
      'CODE_REVIEW_PLUGIN_WORKFLOW_CONTENT',
      'GITHUB_ACTION_SETUP_DOCS_URL',
      'PR_BODY',
      'PR_TITLE',
      'WORKFLOW_CONTENT',
    ])
    for (const value of Object.values(githubApp)) expect(typeof value).toBe('string')
  })

  test('byte digests of every constant', () => {
    expect({
      CODE_REVIEW_PLUGIN_WORKFLOW_CONTENT: sha256(CODE_REVIEW_PLUGIN_WORKFLOW_CONTENT),
      GITHUB_ACTION_SETUP_DOCS_URL: sha256(GITHUB_ACTION_SETUP_DOCS_URL),
      PR_BODY: sha256(PR_BODY),
      PR_TITLE: sha256(PR_TITLE),
      WORKFLOW_CONTENT: sha256(WORKFLOW_CONTENT),
    }).toEqual({
      CODE_REVIEW_PLUGIN_WORKFLOW_CONTENT: '325d0c1c3cd26bacc599aa2f263a453b2f0e7d57df5f763c94c1748607916009',
      GITHUB_ACTION_SETUP_DOCS_URL: 'd623a424373458ffaeafada0b2c6787aa2087d439bc7b0b640c2a82e65970627',
      PR_BODY: '2fcc0e16fc74ecb6aeb55c51e8ce14ed01ff9ff615abce1c3dd65ed9bb881102',
      PR_TITLE: 'bad3178e377850b8defb0302a6ab7a021a81e0522582d72824972e16eef0e1e8',
      WORKFLOW_CONTENT: 'b537181223df2b1f7d7a75de5b1d95a188b9c0f876433ad73edae77ecd25146a',
    })
  })
})

describe('PR title and docs link', () => {
  test('values', () => {
    expect(PR_TITLE).toBe('Add Claude Code GitHub Workflow')
    expect(GITHUB_ACTION_SETUP_DOCS_URL).toBe('https://github.com/anthropics/claude-code-action/blob/main/docs/setup.md')
  })
})

describe('WORKFLOW_CONTENT (the @claude mention workflow)', () => {
  const wf = parseYaml(WORKFLOW_CONTENT) as Workflow

  test('is valid YAML named "Claude Code", ending in a blank line', () => {
    expect(wf.name).toBe('Claude Code')
    expect(WORKFLOW_CONTENT.startsWith('name: Claude Code\n')).toBe(true)
    expect(WORKFLOW_CONTENT.endsWith('\n\n')).toBe(true)
  })

  test('triggers on comments, reviews and issues', () => {
    expect(wf.on).toEqual({
      issue_comment: { types: ['created'] },
      pull_request_review_comment: { types: ['created'] },
      issues: { types: ['opened', 'assigned'] },
      pull_request_review: { types: ['submitted'] },
    })
  })

  test('one job, gated on an @claude mention in each event kind', () => {
    expect(Object.keys(wf.jobs)).toEqual(['claude'])
    const job = wf.jobs.claude!
    expect(job['runs-on']).toBe('ubuntu-latest')
    expect(job.if!.match(MENTION_RE)).toHaveLength(5)
    expect(job.if).toContain("github.event_name == 'issue_comment'")
    expect(job.if).toContain("github.event_name == 'pull_request_review_comment'")
    expect(job.if).toContain("github.event_name == 'pull_request_review'")
    expect(job.if).toContain('contains(github.event.issue.title, \'@claude\')')
    expect(job.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
      issues: 'read',
      'id-token': 'write',
      actions: 'read',
    })
  })

  test('checks out shallow, then runs claude-code-action@v1 with the API key secret', () => {
    const [checkout, run] = wf.jobs.claude!.steps
    expect(checkout).toEqual({ name: 'Checkout repository', uses: 'actions/checkout@v4', with: { 'fetch-depth': 1 } })
    expect(run!.uses).toBe('anthropics/claude-code-action@v1')
    expect(run!.id).toBe('claude')
    expect(run!.with).toEqual({
      anthropic_api_key: '${{ secrets.ANTHROPIC_API_KEY }}',
      additional_permissions: 'actions: read\n',
    })
  })

  test('the API key line setupGitHubActions rewrites appears exactly once, unescaped', () => {
    expect(WORKFLOW_CONTENT.match(API_KEY_LINE_RE)).toHaveLength(1)
    expect(WORKFLOW_CONTENT).not.toContain('\\${{')
  })
})

describe('CODE_REVIEW_PLUGIN_WORKFLOW_CONTENT', () => {
  const wf = parseYaml(CODE_REVIEW_PLUGIN_WORKFLOW_CONTENT) as Workflow

  test('runs on pull_request events, with no author filter active', () => {
    expect(wf.name).toBe('Claude Code Review')
    expect(wf.on).toEqual({ pull_request: { types: ['opened', 'synchronize', 'ready_for_review', 'reopened'] } })
    expect(Object.keys(wf.jobs)).toEqual(['claude-review'])
    expect(wf.jobs['claude-review']!.if).toBeUndefined()
    expect(wf.jobs['claude-review']!.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
      issues: 'read',
      'id-token': 'write',
    })
  })

  test('runs the code-review plugin from the claude-code marketplace on the PR', () => {
    const run = wf.jobs['claude-review']!.steps[1]!
    expect(run.uses).toBe('anthropics/claude-code-action@v1')
    expect(run.with).toEqual({
      anthropic_api_key: '${{ secrets.ANTHROPIC_API_KEY }}',
      plugin_marketplaces: 'https://github.com/anthropics/claude-code.git',
      plugins: 'code-review@claude-code-plugins',
      prompt: '/code-review:code-review ${{ github.repository }}/pull/${{ github.event.pull_request.number }}',
    })
    expect(CODE_REVIEW_PLUGIN_WORKFLOW_CONTENT.match(API_KEY_LINE_RE)).toHaveLength(1)
  })
})

describe('PR_BODY', () => {
  test('heading, mention instructions and the allowed_tools example', () => {
    expect(PR_BODY.startsWith('## 🤖 Installing Claude Code GitHub App\n')).toBe(true)
    expect(PR_BODY).toContain('### What is Claude Code?')
    expect(PR_BODY).toContain('### How it works')
    expect(PR_BODY).toContain('### Important Notes')
    expect(PR_BODY).toContain('### Security')
    expect(PR_BODY).toContain(
      '```\nallowed_tools: Bash(npm install),Bash(npm run build),Bash(npm run lint),Bash(npm run test)\n```',
    )
    expect(PR_BODY.endsWith("let's try mentioning @claude in a comment on any PR to get started!")).toBe(true)
  })
})
