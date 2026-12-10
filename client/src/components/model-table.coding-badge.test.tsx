// @vitest-environment jsdom
//
// Group-row Coding badge: the grouped Models table row shows the union of its
// members' capability badges. Vision and Tools were there; Coding was missing
// even on Qwen3 Coder rows, though the per-provider row and the detail page
// already showed it. Mounts the real SortableGroupRow and checks the badge
// appears (and only) when a member is coding-capable.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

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

import { MemoryRouter } from 'react-router-dom'
import { DndContext } from '@dnd-kit/core'
import { I18nProvider } from '@/i18n'
import { SortableGroupRow } from './model-table'
import type { ModelGroupRow } from '@/lib/routing'

type GroupMember = ModelGroupRow['members'][number]

function member(modelDbId: number, coding: boolean): GroupMember {
  return {
    modelDbId, priority: modelDbId, effectivePriority: modelDbId, penalty: 0,
    rateLimitHits: 0, enabled: true, platform: 'openai',
    modelId: `m${modelDbId}`, displayName: `m${modelDbId}`,
    intelligenceRank: 1, speedRank: 1, sizeLabel: '', rpmLimit: null, rpdLimit: null,
    monthlyTokenBudget: '0', contextWindow: 1000, supportsVision: false, supportsTools: false,
    supportsCoding: coding,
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

function codingBadge() {
  return container.querySelector('[title="Coding-capable: the router considers it for code tasks"]')
}

describe('group-row Coding badge', () => {
  it('shows the Coding badge when a member is coding-capable', () => {
    render({ key: 'g1', label: 'Some Model', members: [member(1, true)] })
    const badge = codingBadge()
    expect(badge).not.toBeNull()
    expect(badge!.textContent).toBe('Coding')
  })

  it('shows no Coding badge when no member is coding-capable', () => {
    render({ key: 'g1', label: 'Some Model', members: [member(1, false)] })
    expect(codingBadge()).toBeNull()
  })

  it('shows the badge when only one of several members is coding-capable (union, like Vision/Tools)', () => {
    render({ key: 'g1', label: 'Some Model', members: [member(1, false), member(2, true)] })
    expect(codingBadge()).not.toBeNull()
  })
})
