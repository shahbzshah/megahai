// @vitest-environment jsdom
//
// Group-row Chat link: every Models table row offers a Chat button that deep
// links to the Playground with that model pre-selected, so testing one model
// (or one provider, from the detail page) is one tap instead of hunting in
// the picker. Mounts the real SortableGroupRow and checks the link's href.
//
// This jsdom build surfaces no Storage on window (see auth-gate tests, which
// stub fetch instead of touching storage); the i18n provider reads one at
// mount, so give it a minimal in-memory shim before any import runs.
if (!globalThis.localStorage) {
  const store = new Map<string, string>()
  // @ts-expect-error minimal shim
  globalThis.localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  }
}

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { DndContext } from '@dnd-kit/core'
import { I18nProvider } from '@/i18n'
import { SortableGroupRow } from './model-table'
import type { ModelGroupRow } from '@/lib/routing'

type GroupMember = ModelGroupRow['members'][number]

function member(modelDbId: number, canonicalId: string): GroupMember {
  return {
    modelDbId, priority: modelDbId, effectivePriority: modelDbId, penalty: 0,
    rateLimitHits: 0, enabled: true, platform: 'z-ai',
    modelId: 'glm-5.3', canonicalId, displayName: 'GLM 5.3',
    intelligenceRank: 1, speedRank: 1, sizeLabel: '', rpmLimit: null, rpdLimit: null,
    monthlyTokenBudget: '0', contextWindow: 1000, supportsVision: false, supportsTools: false,
    supportsCoding: false,
  } as unknown as GroupMember
}

let root: Root
let container: HTMLDivElement

function render(group: ModelGroupRow) {
  root = createRoot(container)
  act(() => {
    root.render(
      <I18nProvider>
        <MemoryRouter>
          <DndContext>
            <table>
              <tbody>
                <SortableGroupRow group={group} rank={1} editableRank={false} onToggleGroup={() => {}} />
              </tbody>
            </table>
          </DndContext>
        </MemoryRouter>
      </I18nProvider>,
    )
  })
}

beforeEach(() => { container = document.createElement('div'); document.body.appendChild(container) })
afterEach(() => { act(() => root.unmount()); container.remove() })

function chatLink() {
  return container.querySelector<HTMLAnchorElement>('a[href^="/playground?model="]')
}

describe('group-row Chat link', () => {
  it('links to the Playground with the model pre-selected', () => {
    render({ key: 'g1', label: 'GLM 5.3', members: [member(1, 'z-ai/glm-5.3')] })
    const link = chatLink()
    expect(link).not.toBeNull()
    expect(link!.getAttribute('href')).toBe('/playground?model=z-ai%2Fglm-5.3')
    expect(link!.textContent).toContain('Chat')
  })

  it('falls back to the bare model id when there is no canonical id', () => {
    render({ key: 'g1', label: 'GLM 5.3', members: [member(1, undefined as unknown as string)] })
    expect(chatLink()!.getAttribute('href')).toBe('/playground?model=glm-5.3')
  })
})
