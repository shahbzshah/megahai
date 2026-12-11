// @vitest-environment jsdom
//
// ?model= deep link: opening /playground?model=<id> pre-selects that model,
// so the Models list Chat button lands straight in a chat with the model
// (or with one provider pinned, for a platform:model_id value).
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n'
import PlaygroundPage from './PlaygroundPage'

let root: Root
let container: HTMLDivElement
let client: QueryClient

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  HTMLElement.prototype.scrollIntoView ??= () => {}
  window.matchMedia ??= vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
})

beforeEach(() => {
  localStorage.clear()
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { enabled: false } } })
  client.setQueryData(['unified-key'], { apiKey: 'gateway-key' })
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  client.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.history.pushState({}, '', '/')
})

async function openPlaygroundWithModel(model: string) {
  window.history.pushState({}, '', `/playground?model=${encodeURIComponent(model)}`)
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en"><PlaygroundPage /></I18nProvider>
    </QueryClientProvider>,
  ))
}

it('pre-selects the linked model (canonical id)', async () => {
  await openPlaygroundWithModel('z-ai/glm-5.3')
  expect(container.textContent).toContain('Using z-ai/glm-5.3. Switch models in the selector above.')
})

it('pre-selects a provider pin (platform:model_id)', async () => {
  await openPlaygroundWithModel('electronhub:glm-5.3:dev')
  expect(container.textContent).toContain('Using electronhub:glm-5.3:dev. Switch models in the selector above.')
})

it('remembers the linked model like a picker choice', async () => {
  await openPlaygroundWithModel('z-ai/glm-5.3')
  expect(localStorage.getItem('playground.model')).toBe('z-ai/glm-5.3')
})

it('falls back to Auto when no model is linked', async () => {
  window.history.pushState({}, '', '/playground')
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en"><PlaygroundPage /></I18nProvider>
    </QueryClientProvider>,
  ))
  expect(container.textContent).toContain('Using Auto (fallback chain). Switch models in the selector above.')
})
