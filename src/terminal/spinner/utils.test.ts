import { describe, expect, test } from 'bun:test'
import { advanceCounter, fitSpinnerMessage } from 'src/terminal/spinner/utils.js'

describe('fitSpinnerMessage', () => {
  test('draws the ellipsis as three dots when the message fits', () => {
    expect(fitSpinnerMessage('Whirlpooling…', 80)).toBe('Whirlpooling...')
  })

  test('cuts a long task name to half the terminal width', () => {
    const fitted = fitSpinnerMessage(
      'Refatorando o parser de configuração do provider para aceitar perfis aninhados…',
      80,
    )
    expect(fitted).toBe('Refatorando o parser de configuração...')
    expect(fitted.length).toBeLessThanOrEqual(40)
  })

  test('measures by display width, not code units', () => {
    const fitted = fitSpinnerMessage('修复身份验证错误并更新测试用例…', 20)
    expect(fitted).toBe('修复身...')
  })
})

describe('advanceCounter', () => {
  const after = (ms: number, tick: number): number => {
    let shown = 0
    for (let t = tick; t <= ms; t += tick) shown = advanceCounter(shown, 4000, tick)
    return shown
  }

  test('climbs at the same speed whatever the cadence', () => {
    for (const ms of [96, 480, 960]) {
      expect(after(ms, 48)).toBe(after(ms, 16))
    }
    expect(after(480, 16)).toBe(1500)
  })

  test('lands on the target and never passes it', () => {
    expect(advanceCounter(3990, 4000, 1000)).toBe(4000)
    expect(advanceCounter(4000, 4000, 1000)).toBe(4000)
  })

  test('a render between two ticks does not move it', () => {
    expect(advanceCounter(100, 4000, 0)).toBe(100)
  })
})
