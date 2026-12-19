import { describe, expect, test } from 'bun:test'
import { QueryGuard } from 'src/agent/QueryGuard.js'
import { whenTurnEnds } from 'src/agent/repl/whenTurnEnds.js'

describe('whenTurnEnds', () => {
  test('runs at once when no turn is running', () => {
    const ran: string[] = []
    whenTurnEnds(new QueryGuard(), () => ran.push('now'))
    expect(ran).toEqual(['now'])
  })

  test('holds through dispatch and the run, and runs once when the turn ends', () => {
    const guard = new QueryGuard()
    const ran: string[] = []
    guard.reserve()
    whenTurnEnds(guard, () => ran.push('held'))
    const generation = guard.tryStart()!
    expect(ran).toEqual([])
    guard.end(generation)
    expect(ran).toEqual(['held'])
    guard.reserve()
    guard.cancelReservation()
    expect(ran).toEqual(['held'])
  })

  test('a cancelled turn ends it too', () => {
    const guard = new QueryGuard()
    const ran: string[] = []
    guard.tryStart()
    whenTurnEnds(guard, () => ran.push('held'))
    guard.forceEnd()
    expect(ran).toEqual(['held'])
  })

  test('a stale end from an older turn is not the end of the running one', () => {
    const guard = new QueryGuard()
    const ran: string[] = []
    const old = guard.tryStart()!
    guard.forceEnd()
    guard.tryStart()
    whenTurnEnds(guard, () => ran.push('held'))
    guard.end(old)
    expect(ran).toEqual([])
    guard.forceEnd()
    expect(ran).toEqual(['held'])
  })

  test('two holds land in the order they were made', () => {
    const guard = new QueryGuard()
    const ran: string[] = []
    guard.tryStart()
    whenTurnEnds(guard, () => ran.push('first'))
    whenTurnEnds(guard, () => ran.push('second'))
    guard.forceEnd()
    expect(ran).toEqual(['first', 'second'])
  })
})
