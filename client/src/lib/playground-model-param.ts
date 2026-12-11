// Deep link into the Playground with one model pre-selected:
//   /playground?model=<canonical id>    — the whole group; the router picks the provider
//   /playground?model=<platform:model>   — one provider pinned (server exact-match)
// The link applies once on load, is remembered like a picker choice, and is
// then dropped from the URL so later picker choices survive a reload.
export function readModelParam(search: string): string | null {
  const raw = new URLSearchParams(search).get('model')
  const value = raw?.trim()
  return value ? value : null
}
