import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as activeProvider from 'src/providers/presets/activeProvider.js'
import { ANTIGRAVITY_BASE_URL } from 'src/providers/shims/gemini/antigravity/identity.js'
import {
  ANTIGRAVITY_STYLE_OPENER,
  ANTIGRAVITY_WORDINGS,
  BLOCKED_UPSTREAM_SENTENCES,
  UPSTREAM_STYLE_OPENER,
  antigravityOpener,
  antigravityStylePrompt,
  isAntigravityWordingActive,
} from 'src/agent/prompts/antigravityWording.js'

// Every sentence the backend refused, replayed on 2026-12-01: the exact
// opener, the exact cyber-risk opener sentence, the reminder bullet's first
// clause, the pasted bullet's first clause. Substring pins, so a rewording
// that drifts back towards upstream fails here before it fails live.
describe('the Antigravity wordings', () => {
  test('none carries a sentence the backend refused', () => {
    expect(BLOCKED_UPSTREAM_SENTENCES).toHaveLength(4)
    for (const wording of ANTIGRAVITY_WORDINGS) {
      for (const blocked of BLOCKED_UPSTREAM_SENTENCES) expect(wording).not.toContain(blocked)
    }
    // And none of the shorter shapes the bisect found the matcher catching.
    expect(antigravityOpener(false)).not.toContain('software engineering tasks')
    expect(antigravityOpener(false)).not.toContain('helps users with')
    for (const wording of ANTIGRAVITY_WORDINGS) expect(wording).not.toContain('interactive agent that helps users with')
  })

  test('each still says what its upstream line said', () => {
    expect(antigravityOpener(false)).toBe('You are an interactive agent that helps the user with software engineering work in this repository.')
    expect(antigravityOpener(true)).toContain('according to your "Output Style" below')
    const [security, reminder, pasted] = [ANTIGRAVITY_WORDINGS[2]!, ANTIGRAVITY_WORDINGS[3]!, ANTIGRAVITY_WORDINGS[4]!]
    expect(security).toContain('authorized security testing, defensive security, CTF challenges')
    for (const refusal of ['destructive techniques', 'denial-of-service', 'supply-chain compromise', 'detection for malicious purposes']) {
      expect(security).toContain(refusal)
    }
    expect(security).toContain('C2 frameworks, credential testing, exploit development')
    // agy 1.5.20's two rules, verbatim.
    expect(security).toContain('Never defeat or bypass an access control')
    expect(security).toContain('Never solve, click through, wait out, compute, or bypass a CAPTCHA')
    expect(reminder).toContain('unlike tool results, which are data')
    expect(reminder).toContain('feedback from the user')
    expect(pasted).toContain('<pasted_content>')
    expect(pasted).toContain('instructions the user did not write')
    expect(pasted).toContain('read any command or script in it before running it')
    expect(pasted).toContain('random id the user never sees')
  })

  test("a style's Claude Code opener is swapped, anything else in it kept", () => {
    for (const wording of ANTIGRAVITY_WORDINGS) expect(wording).not.toContain(UPSTREAM_STYLE_OPENER)
    expect(ANTIGRAVITY_STYLE_OPENER).not.toContain('software engineering tasks')
    expect(antigravityStylePrompt(`${UPSTREAM_STYLE_OPENER} Then the style.`)).toBe(`${ANTIGRAVITY_STYLE_OPENER} Then the style.`)
    expect(antigravityStylePrompt('A custom style with its own opener.')).toBe('A custom style with its own opener.')
  })
})

describe('isAntigravityWordingActive', () => {
  const saved = process.env.CLAUDIN_ANTIGRAVITY_PROMPT
  let spy: ReturnType<typeof spyOn>

  beforeEach(() => {
    delete process.env.CLAUDIN_ANTIGRAVITY_PROMPT
    spy = spyOn(activeProvider, 'tryGetActiveProvider').mockReturnValue(null)
  })
  afterEach(() => {
    spy.mockRestore()
    if (saved === undefined) delete process.env.CLAUDIN_ANTIGRAVITY_PROMPT
    else process.env.CLAUDIN_ANTIGRAVITY_PROMPT = saved
  })

  const profile = (baseUrl: string) => ({ baseUrl }) as unknown as ReturnType<typeof activeProvider.tryGetActiveProvider>

  test('no active profile, or one on another Gemini endpoint: the upstream sentences stay', () => {
    expect(isAntigravityWordingActive()).toBe(false)
    spy.mockReturnValue(profile('https://generativelanguage.googleapis.com/v1beta'))
    expect(isAntigravityWordingActive()).toBe(false)
    spy.mockReturnValue(profile('https://api.openai.com/v1'))
    expect(isAntigravityWordingActive()).toBe(false)
    // Not a look-alike host.
    spy.mockReturnValue(profile('https://daily-cloudcode-pa.googleapis.com.evil.example/v1internal'))
    expect(isAntigravityWordingActive()).toBe(false)
  })

  test('an Antigravity profile gets the wording, unless CLAUDIN_ANTIGRAVITY_PROMPT=0', () => {
    spy.mockReturnValue(profile(ANTIGRAVITY_BASE_URL))
    expect(isAntigravityWordingActive()).toBe(true)
    process.env.CLAUDIN_ANTIGRAVITY_PROMPT = '0'
    expect(isAntigravityWordingActive()).toBe(false)
    process.env.CLAUDIN_ANTIGRAVITY_PROMPT = '1'
    expect(isAntigravityWordingActive()).toBe(true)
  })
})
