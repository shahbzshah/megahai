import { describe, expect, it } from 'vitest'
import { readModelParam } from './playground-model-param'

describe('readModelParam', () => {
  it('returns the model id from ?model=', () => {
    expect(readModelParam('?model=z-ai%2Fglm-5.3')).toBe('z-ai/glm-5.3')
  })

  it('returns a provider pin unchanged (platform:model_id)', () => {
    expect(readModelParam('?model=electronhub%3Aglm-5.3%3Adev')).toBe('electronhub:glm-5.3:dev')
  })

  it('returns null when there is no model param', () => {
    expect(readModelParam('')).toBeNull()
    expect(readModelParam('?foo=bar')).toBeNull()
  })

  it('returns null for a blank model param', () => {
    expect(readModelParam('?model=')).toBeNull()
    expect(readModelParam('?model=%20%20')).toBeNull()
  })

  it('trims surrounding whitespace', () => {
    expect(readModelParam('?model=%20auto%20')).toBe('auto')
  })

  it('ignores other params around it', () => {
    expect(readModelParam('?foo=1&model=deepseek%2Fdeepseek-v4-flash&bar=2')).toBe('deepseek/deepseek-v4-flash')
  })
})
