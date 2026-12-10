/**
 * Whether a model id is coding-capable by the seed rule — a local mirror of
 * the server coding gate's rule (server/src/lib/model-capabilities.ts): every
 * general chat model counts as coding-capable by default; only safety
 * classifiers and community uploads do not. Kept here so the Models page
 * category filter works from the model id alone; switch the filter to the
 * server's per-model supportsCoding flag once the coding-routing commit
 * lands, so operator corrections and refusal learning show up here too.
 */
export function isCodingCapableByDefault(modelId: string): boolean {
  let id = modelId.trim().toLowerCase()
  if (/(?:^|\/)community\//.test(id)) return false
  const slash = id.lastIndexOf('/')
  if (slash >= 0) id = id.slice(slash + 1)
  const colon = id.indexOf(':')
  if (colon >= 0) id = id.slice(0, colon)
  id = id.replace(/-free$/, '')
  if (/guard|content-safety|topic-control/.test(id)) return false
  return true
}
