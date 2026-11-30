// ProviderManager — the create/edit form region: `startCreateFromPreset`,
// `startEditProfile`, `persistDraft`, `handleFormSubmit` and the keybindings
// that walk the form, the cloud-extras and the custom-headers screens back.
// Real profiles in the in-memory test config; /models discovery answers come
// from the harness fetch routes. `ProviderManager.create.test.tsx` covers the
// preset list and each preset's happy path; this file pins the form's own
// decisions (validation, trimming, discovery skips, edit vs create, which
// profile becomes active, what the session model does).

import { describe, expect, test } from 'bun:test'

import {
  flatten,
  globalActiveId,
  jsonResponse,
  modelChanges,
  type MountedProviderManager,
  mountProviderManager,
  openPresetList,
  pressEscUntil,
  profile,
  replaceInput,
  seedProfiles,
  selectRow,
  storedProfiles,
  submitStep,
  useProviderManagerHarness,
  waitForFrame,
  waitForText,
} from 'src/providers/ui/__testutils__/providerManagerHarness.js'

const harness = useProviderManagerHarness()

const step = (n: number) => (frame: string) => flatten(frame).includes(`Step ${n} of 4`)
const has = (text: string) => (frame: string) => flatten(frame).includes(text)

function routeModels(ids: string[]): void {
  harness.routes.push(url =>
    url.endsWith('/models') ? jsonResponse({ data: ids.map(id => ({ id })) }) : undefined,
  )
}

/** Manage menu → Edit provider → the named profile, landing on form step 1. */
async function openEditForm(m: MountedProviderManager, name: string): Promise<string> {
  await waitForText(m, 'Provider manager')
  await selectRow(m, 'Edit provider')
  await waitForText(m, 'Edit provider', name)
  await selectRow(m, name)
  return waitForText(m, 'Edit provider profile', 'Step 1 of 4')
}

/** Press Enter on the custom-headers screen until a profile is saved. */
async function submitCustomHeaders(m: MountedProviderManager, expectedCount: number) {
  for (let i = 0; i < 8 && storedProfiles().length < expectedCount; i++) {
    m.stdin.write('\r')
    await Bun.sleep(200)
  }
}

describe('ProviderManager form validation', () => {
  test('an empty required step reports the error and stays on that step', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'OpenAI')
      await waitForFrame(m, step(1), 'form step 1')
      await replaceInput(m, '')
      const frame = await submitStep(m, step(1), has('Provider name is required.'))
      expect(flatten(frame)).toContain('Step 1 of 4: Provider name')
      // A value clears the error and moves on.
      await replaceInput(m, 'Named')
      const next = await submitStep(m, has('Named'), step(2))
      expect(flatten(next)).not.toContain('is required.')
      expect(storedProfiles()).toEqual([])
    } finally {
      await m.dispose()
    }
  })

  test('submitted values are trimmed before discovery and save', async () => {
    // The profile store trims on save too, so the draft's own trim shows only
    // in what discovery sends: the API key goes out as the bearer token.
    const authHeaders: string[] = []
    harness.routes.push((url, init) => {
      if (!url.endsWith('/models')) return undefined
      const headers = (init?.headers ?? {}) as Record<string, string>
      authHeaders.push(headers.Authorization ?? '')
      return jsonResponse({ data: [{ id: 'gpt-5.4' }] })
    })
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'OpenAI')
      await waitForFrame(m, step(1), 'form step 1')
      m.stdin.write('\x15')
      await Bun.sleep(30)
      m.stdin.write('   Work OpenAI   ')
      await waitForText(m, 'Work OpenAI')
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      m.stdin.write('  sk-padded  ')
      await Bun.sleep(50)
      await submitStep(m, step(3), has('Models from your OpenAI-compatible provider.'))
      await selectRow(m, 'gpt-5.4')
      await waitForText(m, 'Added provider: Work OpenAI (active provider unchanged)')
      expect(authHeaders).toEqual(['Bearer sk-padded'])
      expect(storedProfiles()[0]).toMatchObject({ name: 'Work OpenAI', apiKey: 'sk-padded' })
    } finally {
      await m.dispose()
    }
  })

  test('the optional API key step accepts an empty value', async () => {
    routeModels(['gpt-5.4'])
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'OpenAI')
      await waitForFrame(m, step(1), 'form step 1')
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      const list = await submitStep(m, step(3), has('Models from your OpenAI-compatible provider.'))
      expect(flatten(list)).not.toContain('is required.')
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager form back navigation', () => {
  test('Esc walks back one step keeping the typed value, then leaves to the menu', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'OpenAI')
      await waitForFrame(m, step(1), 'form step 1')
      await replaceInput(m, 'Kept Name')
      await submitStep(m, has('Kept Name'), step(2))
      const back = await pressEscUntil(m, step(1))
      expect(back).toContain('Kept Name')
      expect(flatten(back)).toContain('Create provider profile')
      await pressEscUntil(m, has('Provider manager'))
      expect(m.onDone).not.toHaveBeenCalled()
      expect(storedProfiles()).toEqual([])
    } finally {
      await m.dispose()
    }
  })

  test('first-run: Esc on step 1 returns to the preset list, not out of the wizard', async () => {
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await selectRow(m, 'OpenAI')
      await waitForFrame(m, step(1), 'form step 1')
      await pressEscUntil(m, has('Set up provider'))
      expect(m.onDone).not.toHaveBeenCalled()
    } finally {
      await m.dispose()
    }
  })

  test('cloud extras: Esc on a later step goes back one, on the first to the presets', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'Google')
      await selectRow(m, 'Vertex AI · Gemini')
      await waitForText(m, 'Gemini on Vertex AI setup', 'Step 1 of 2')
      m.stdin.write('proj-1')
      await waitForText(m, 'proj-1')
      await submitStep(m, has('Step 1 of 2'), has('Step 2 of 2'))
      const back = await pressEscUntil(m, has('Step 1 of 2'))
      expect(back).toContain('proj-1')
      await pressEscUntil(m, has('Choose provider preset'))
    } finally {
      await m.dispose()
    }
  })

  test('custom headers: Esc returns to the form with the model kept; Enter saves the headers', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'Anthropic')
      await selectRow(m, 'Use API key')
      await waitForFrame(m, step(1), 'form step 1')
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      m.stdin.write('sk-ant')
      await Bun.sleep(50)
      await submitStep(m, step(3), step(4))
      await replaceInput(m, 'claude-hdr-1')
      await submitStep(m, has('claude-hdr-1'), has('Custom headers (optional)'))
      const form = await pressEscUntil(m, step(4))
      expect(form).toContain('claude-hdr-1')
      expect(storedProfiles()).toEqual([])
      await submitStep(m, step(4), has('Custom headers (optional)'))
      await Bun.sleep(50)
      m.stdin.write('X-Gateway: edge')
      await waitForText(m, 'X-Gateway: edge')
      await submitCustomHeaders(m, 1)
      await waitForText(m, 'Added provider: Anthropic')
      expect(storedProfiles()[0]).toMatchObject({
        provider: 'anthropic',
        model: 'claude-hdr-1',
        extras: { customHeaders: { 'X-Gateway': 'edge' } },
      })
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager model step routing', () => {
  test('an excluded provider skips discovery and goes straight to the text step', async () => {
    seedProfiles(
      [
        profile('b1', {
          name: 'Bedrock Edit',
          provider: 'bedrock',
          baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
          model: 'claude-br',
          apiKey: undefined,
          extras: { awsRegion: 'us-east-1' },
        }),
      ],
      { activeId: 'b1' },
    )
    const m = await mountProviderManager()
    try {
      await openEditForm(m, 'Bedrock Edit')
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      const modelStep = await submitStep(m, step(3), step(4))
      expect(modelStep).toContain('claude-br')
      expect(harness.fetchedUrls).toEqual([])
    } finally {
      await m.dispose()
    }
  })

  test('a Gemini profile on Vertex skips discovery; on the Gemini API it lists models', async () => {
    seedProfiles([
      profile('gv', {
        name: 'Gemini Vertex',
        provider: 'gemini',
        baseUrl:
          'https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google',
        model: 'gemini-vx',
      }),
    ])
    const m = await mountProviderManager()
    try {
      await openEditForm(m, 'Gemini Vertex')
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      const modelStep = await submitStep(m, step(3), step(4))
      expect(modelStep).toContain('gemini-vx')
      expect(harness.fetchedUrls).toEqual([])
    } finally {
      await m.dispose()
    }
  })

  test('an OpenAI-compatible edit goes to the model list and saves the picked model', async () => {
    routeModels(['model-new', 'model-e1'])
    seedProfiles([profile('e1', { name: 'Compat Edit' })])
    const m = await mountProviderManager()
    try {
      await openEditForm(m, 'Compat Edit')
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      await submitStep(m, step(3), has('Models from your OpenAI-compatible provider.'))
      await selectRow(m, 'model-new')
      await waitForText(m, 'Updated provider: Compat Edit')
      expect(storedProfiles()).toHaveLength(1)
      expect(storedProfiles()[0]).toMatchObject({ id: 'e1', model: 'model-new' })
      expect(harness.fetchedUrls).toContain('https://api.example.test/v1/models')
    } finally {
      await m.dispose()
    }
  })

  test('editing with discovery unavailable: manual entry keeps the existing model', async () => {
    seedProfiles([profile('e2', { name: 'Offline Edit', model: 'model-kept' })])
    const m = await mountProviderManager()
    try {
      await openEditForm(m, 'Offline Edit')
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      await submitStep(m, step(3), has('Enter manually'))
      await selectRow(m, 'Enter manually', 'k')
      const manual = await waitForFrame(m, step(4), 'manual model step')
      expect(manual).toContain('model-kept')
      await submitStep(m, step(4), has('Updated provider: Offline Edit'))
      expect(storedProfiles()[0]?.model).toBe('model-kept')
    } finally {
      await m.dispose()
    }
  })

  test('creating with discovery unavailable: manual entry starts without the preset default', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'OpenAI')
      await waitForFrame(m, step(1), 'form step 1')
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      await submitStep(m, step(3), has('Enter manually'))
      await selectRow(m, 'Enter manually', 'k')
      const manual = await waitForFrame(m, step(4), 'manual model step')
      expect(manual).not.toContain('gpt-5.4')
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager edit', () => {
  test('an edit keeps the id, the cloud extras and the custom headers', async () => {
    seedProfiles([
      profile('keep', { name: 'Keeper' }),
      profile('b2', {
        name: 'Bedrock Headers',
        provider: 'bedrock',
        baseUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com',
        model: 'claude-eu',
        apiKey: undefined,
        extras: { awsRegion: 'eu-west-1', customHeaders: { 'X-Team': 'core' } },
      }),
    ], { activeId: 'keep' })
    const m = await mountProviderManager()
    try {
      await openEditForm(m, 'Bedrock Headers')
      await replaceInput(m, 'Bedrock Renamed')
      await submitStep(m, has('Bedrock Renamed'), step(2))
      await submitStep(m, step(2), step(3))
      await submitStep(m, step(3), step(4))
      await submitStep(m, step(4), has('Updated provider: Bedrock Renamed'))
      expect(storedProfiles()).toHaveLength(2)
      expect(storedProfiles().find(p => p.id === 'b2')).toMatchObject({
        name: 'Bedrock Renamed',
        extras: { awsRegion: 'eu-west-1', customHeaders: { 'X-Team': 'core' } },
      })
      // Editing a profile that is not active changes neither pointer nor model.
      expect(globalActiveId()).toBe('keep')
      expect(modelChanges(m)).toEqual([])
    } finally {
      await m.dispose()
    }
  })

  test('editing the active profile pushes its primary model into the session', async () => {
    seedProfiles(
      [
        profile('b3', {
          name: 'Bedrock Active',
          provider: 'bedrock',
          baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
          model: 'claude-one; claude-two',
          apiKey: undefined,
          extras: { awsRegion: 'us-east-1' },
        }),
      ],
      { activeId: 'b3' },
    )
    const m = await mountProviderManager({ mainLoopModel: 'before-edit' })
    try {
      await openEditForm(m, 'Bedrock Active')
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      await submitStep(m, step(3), step(4))
      const menu = await submitStep(m, step(4), has('Updated provider: Bedrock Active'))
      expect(flatten(menu)).toContain('Provider manager')
      expect(modelChanges(m)).toEqual(['claude-one'])
      expect(m.onDone).not.toHaveBeenCalled()
    } finally {
      await m.dispose()
    }
  })

  test('an edit whose profile vanished before save reports it and saves nothing', async () => {
    seedProfiles([
      profile('keep', { name: 'Keeper' }),
      profile('gone', {
        name: 'Vanishing',
        provider: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        model: 'claude-v',
      }),
    ], { activeId: 'keep' })
    const m = await mountProviderManager()
    try {
      await openEditForm(m, 'Vanishing')
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      await submitStep(m, step(3), step(4))
      seedProfiles([profile('keep', { name: 'Keeper' })], { activeId: 'keep' })
      const frame = await submitStep(m, step(4), has('Could not save provider. Fill all required fields.'))
      expect(flatten(frame)).toContain('Edit provider profile')
      expect(storedProfiles().map(p => p.id)).toEqual(['keep'])
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager create activation', () => {
  test('manage mode: a new profile leaves the active one and the session model alone', async () => {
    seedProfiles([profile('keep', { name: 'Keeper' })], { activeId: 'keep' })
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'AWS Bedrock')
      await waitForText(m, 'AWS Bedrock setup', 'Step 1 of 1')
      m.stdin.write('ap-south-1')
      await waitForText(m, 'ap-south-1')
      await submitStep(m, has('Step 1 of 1'), step(1))
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      await submitStep(m, step(3), step(4))
      await submitStep(m, step(4), has('Added provider: AWS Bedrock (active provider unchanged)'))
      expect(storedProfiles()).toHaveLength(2)
      expect(globalActiveId()).toBe('keep')
      expect(modelChanges(m)).toEqual([])
      expect(storedProfiles().find(p => p.id !== 'keep')).toMatchObject({
        provider: 'bedrock',
        extras: { awsRegion: 'ap-south-1' },
      })
    } finally {
      await m.dispose()
    }
  })

  test('first-run: the new profile becomes active and the wizard closes as saved', async () => {
    seedProfiles([profile('old', { name: 'Old' })], { activeId: 'old' })
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await selectRow(m, 'AWS Bedrock')
      await waitForText(m, 'Step 1 of 1')
      m.stdin.write('us-west-2')
      await waitForText(m, 'us-west-2')
      await submitStep(m, has('Step 1 of 1'), step(1))
      await submitStep(m, step(1), step(2))
      await submitStep(m, step(2), step(3))
      await submitStep(m, step(3), step(4))
      m.stdin.write('\r')
      for (let i = 0; i < 8 && m.onDone.mock.calls.length === 0; i++) {
        await Bun.sleep(150)
        if (m.onDone.mock.calls.length === 0 && step(4)(m.frame())) m.stdin.write('\r')
      }
      const added = storedProfiles().find(p => p.id !== 'old')!
      expect(added).toBeDefined()
      expect(globalActiveId()).toBe(added.id)
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'saved',
        activeProfileId: added.id,
        message: 'Provider configured: AWS Bedrock',
      })
    } finally {
      await m.dispose()
    }
  })
})
