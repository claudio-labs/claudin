import { describe, expect, mock, test } from 'bun:test'
import { createForegroundTurn, type TurnEvent, type TurnSink } from 'src/agent/repl/controllers/turnHandoff.js'

function sink() {
  const pushed: TurnEvent[] = []
  const end = mock((_error?: unknown) => {})
  const s: TurnSink = { push: event => pushed.push(event), end }
  return { sink: s, pushed, end }
}

describe('turnHandoff', () => {
  test('nothing is handed over while no turn runs', () => {
    const turns = createForegroundTurn()
    const adopt = mock(() => sink().sink)
    expect(turns.handOff(adopt)).toBe(false)
    expect(adopt).not.toHaveBeenCalled()
  })

  test('the running turn goes to the sink made from its own controller, still running', () => {
    const turns = createForegroundTurn()
    const controller = new AbortController()
    const release = mock(() => {})
    const target = sink()
    const adopt = mock((_controller: AbortController) => target.sink)
    turns.begin(7, controller, release)
    expect(turns.sinkFor(7)).toBeUndefined()

    expect(turns.handOff(adopt)).toBe(true)

    expect(adopt).toHaveBeenCalledWith(controller)
    expect(controller.signal.aborted).toBe(false)
    expect(release).toHaveBeenCalledTimes(1)
    expect(turns.sinkFor(7)).toBe(target.sink)
  })

  test('the sink exists before the foreground is released', () => {
    const turns = createForegroundTurn()
    const order: string[] = []
    turns.begin(
      1,
      new AbortController(),
      () => order.push('release'),
    )
    turns.handOff(() => {
      order.push('adopt')
      return sink().sink
    })
    expect(order).toEqual(['adopt', 'release'])
  })

  test('a turn cancelled with Esc is not handed over', () => {
    const turns = createForegroundTurn()
    const controller = new AbortController()
    const release = mock(() => {})
    turns.begin(1, controller, release)
    controller.abort('user-cancel')
    const adopt = mock(() => sink().sink)
    expect(turns.handOff(adopt)).toBe(false)
    expect(adopt).not.toHaveBeenCalled()
    expect(release).not.toHaveBeenCalled()
  })

  test('a turn is handed over once', () => {
    const turns = createForegroundTurn()
    turns.begin(1, new AbortController(), () => {})
    expect(turns.handOff(() => sink().sink)).toBe(true)
    const again = mock(() => sink().sink)
    expect(turns.handOff(again)).toBe(false)
    expect(again).not.toHaveBeenCalled()
  })

  test('the end of a handed-over turn reaches its sink once, with the failure if any', () => {
    const turns = createForegroundTurn()
    const ok = sink()
    turns.begin(1, new AbortController(), () => {})
    turns.handOff(() => ok.sink)
    expect(turns.end(1)).toBe(true)
    expect(ok.end).toHaveBeenCalledTimes(1)
    expect(ok.end).toHaveBeenCalledWith(undefined)
    expect(turns.sinkFor(1)).toBeUndefined()
    expect(turns.end(1)).toBe(false)
    expect(ok.end).toHaveBeenCalledTimes(1)

    const failed = sink()
    const error = new Error('stream died')
    turns.begin(2, new AbortController(), () => {})
    turns.handOff(() => failed.sink)
    expect(turns.end(2, error)).toBe(true)
    expect(failed.end).toHaveBeenCalledWith(error)
  })

  test('a turn never handed over ends quietly and cannot be handed over after', () => {
    const turns = createForegroundTurn()
    turns.begin(1, new AbortController(), () => {})
    expect(turns.end(1, new Error('thrown in front'))).toBe(false)
    expect(turns.handOff(() => sink().sink)).toBe(false)
  })

  test('a newer turn in front neither takes the handed-over one\'s events nor is ended by it', () => {
    const turns = createForegroundTurn()
    const kept = sink()
    turns.begin(1, new AbortController(), () => {})
    turns.handOff(() => kept.sink)
    const front = new AbortController()
    turns.begin(3, front, () => {})

    expect(turns.sinkFor(1)).toBe(kept.sink)
    expect(turns.sinkFor(3)).toBeUndefined()
    turns.end(1)

    const adopt = mock((_controller: AbortController) => sink().sink)
    expect(turns.handOff(adopt)).toBe(true)
    expect(adopt).toHaveBeenCalledWith(front)
  })

  test('a stale end from an older turn leaves the one in front running', () => {
    const turns = createForegroundTurn()
    turns.begin(1, new AbortController(), () => {})
    const front = new AbortController()
    turns.begin(2, front, () => {})
    expect(turns.end(1)).toBe(false)
    const adopt = mock((_controller: AbortController) => sink().sink)
    expect(turns.handOff(adopt)).toBe(true)
    expect(adopt).toHaveBeenCalledWith(front)
  })
})
