import type { Db } from '../db/types.js';
import type { Scheduler } from '../lib/scheduler.js';
import type { Platform } from '@freellmapi/shared/types.js';
import { getProvider, hasProvider } from '../providers/index.js';
import { OpenAICompatProvider } from '../providers/openai-compat.js';
import { decrypt } from '../lib/crypto.js';
import { setSetting } from '../db/index.js';
import {
  type DiscoveredModel,
  ModelDiscoveryError,
  parseModelCatalog,
  readCappedBody,
  hasModelList,
} from './model-discovery.js';
import {
  autoRegistrable,
  BUILTIN_DISCOVERY_PLATFORMS,
  discoverBuiltinModels,
  registerDiscoveredModels,
} from './builtin-model-discovery.js';
import { customModelSyncFreePatterns, customModelSyncIntervalMs } from './custom-model-sync.js';
import { DISCOVERED_MODEL_SOURCE } from './catalog-sync.js';
import { isCatalogModelTombstoned } from './model-state.js';
import { MEDIA_PLATFORMS, TRANSCRIPTION_PLATFORMS, VIDEO_PLATFORMS } from './media.js';
import {
  categoryOfDiscovered,
  recordDiscoveryNotifications,
  type DiscoveryCategory,
  type NewDiscoveryNotification,
} from './model-discovery-notifications.js';
import { sendTelegramAlert } from './telegram-alerts.js';

// ── Daily model discovery for keyed built-in providers ──────────────────────
//
// The catalog sync pulls the signed catalog twice a day, but free installs
// only get the monthly snapshot — a model a provider released yesterday can
// take a month to appear. This pass asks each provider the operator already
// holds a key for what it serves RIGHT NOW (its own /models, with the
// operator's own key) and registers whatever is new, the same way the
// custom-endpoint sync (#674) and built-in discovery (#1348) already do.
//
// Deliberate bounds (copied from the custom-model sync):
//  - ADD ONLY. A model that vanishes upstream is left alone — an automated
//    pass must never delete a row the operator may have tuned by hand.
//  - One failing provider is logged and skipped; the others still sync.
//  - List calls only — no chat calls, no quota spent. Invalid/unchecked keys
//    are skipped; a provider with no list endpoint stays catalog-only.
//  - Free-only: the same autoRegistrable classification as the built-in pass
//    (paid models skipped and logged; ambiguous never goes live).
//  - Discovered rows survive the catalog sync: catalog-sync only retires a
//    discovered row once the catalog has adopted that exact model, so a
//    model the catalog does not list stays registered here.

const GOOGLE_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const DISCOVERY_TIMEOUT_MS = 30_000;
const LAST_RUN_SETTING = 'provider_discovery_last_run';

/** Glob match where `*` matches any run of chars (incl. empty). Same helper
 *  as the custom-model sync (#746). */
function patternMatches(pattern: string, id: string): boolean {
  const escaped = pattern.split('*').map(seg => seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${escaped.join('.*')}$`).test(id);
}

/** Models the automatic pass may register from a non-chat kind: the same
 *  paid/free-patterns rules as autoRegistrable, applied to media and
 *  embedding ids. Returns the accepted models plus the paid skip count. */
function mediaRegistrable<T extends DiscoveredModel>(models: T[]): { accepted: T[]; paid: number } {
  const freePatterns = customModelSyncFreePatterns();
  const accepted: T[] = [];
  let paid = 0;
  for (const model of models) {
    if (model.priceNote !== undefined && model.isFree !== true) { paid += 1; continue; }
    if (freePatterns.length > 0 && !freePatterns.some(p => patternMatches(p, model.id))) { paid += 1; continue; }
    accepted.push(model);
  }
  return { accepted, paid };
}

interface KeyRow {
  id: number;
  platform: string;
  encrypted_key: string;
  iv: string;
  auth_tag: string;
  proxy_encrypted?: string | null;
  proxy_iv?: string | null;
  proxy_auth_tag?: string | null;
}

function usableKeys(db: Db, platform: string): KeyRow[] {
  return db.prepare(`
    SELECT id, platform, encrypted_key, iv, auth_tag, proxy_encrypted, proxy_iv, proxy_auth_tag
      FROM api_keys
     WHERE platform = ? AND enabled = 1 AND status != 'invalid'
     ORDER BY CASE status WHEN 'healthy' THEN 0 ELSE 1 END, id
  `).all(platform) as KeyRow[];
}

/** Platforms with a stored, enabled, non-invalid key. Custom endpoints are
 *  the custom-model sync's job; the built-in allowlist keeps its own
 *  mode-gated pass. */
export function keyedProviderPlatforms(db: Db): string[] {
  return (
    db.prepare(`
      SELECT DISTINCT platform FROM api_keys WHERE enabled = 1 AND status != 'invalid'
    `).all() as { platform: string }[]
  )
    .map(r => r.platform)
    .filter(p => p !== 'custom' && !(BUILTIN_DISCOVERY_PLATFORMS as readonly string[]).includes(p));
}

// ── Google AI Studio (`platform: 'google'`) ──────────────────────────────────
//
// Google is not OpenAI-compatible, so discoverProviderModels cannot reach it.
// Its own list endpoint is GET /v1beta/models with the key in the
// x-goog-api-key header (the same call validateKey already makes). Entries
// carry `name: "models/<id>"` and a supportedGenerationMethods array; only
// generateContent-capable entries are chat models (embedding models list
// embedContent only and are catalog rows already).
export function parseGoogleModels(payload: unknown): DiscoveredModel[] {
  if (!hasModelList(payload)) return [];
  const parsed = parseModelCatalog(payload);
  // parseModelCatalog reads `name` as the id and keeps the `models/` prefix;
  // Google ids need the prefix stripped, the generateContent gate applied,
  // and inputTokenLimit as the context window (it is not one of the generic
  // context keys parseModelCatalog knows).
  const record = payload as { models?: unknown };
  const entries = Array.isArray(record.models) ? record.models : [];
  const generationCapable = new Map<string, number | undefined>();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.replace(/^models\//, '') : '';
    const methods = rec.supportedGenerationMethods;
    if (!name || !Array.isArray(methods) || !methods.includes('generateContent')) continue;
    const inputLimit = typeof rec.inputTokenLimit === 'number' && Number.isFinite(rec.inputTokenLimit) && rec.inputTokenLimit > 0
      ? Math.trunc(rec.inputTokenLimit)
      : undefined;
    generationCapable.set(name, inputLimit);
  }
  return parsed
    .map(m => ({ ...m, id: m.id.replace(/^models\//, '') }))
    .filter(m => generationCapable.has(m.id))
    .map(m => ({ ...m, contextWindow: generationCapable.get(m.id) ?? m.contextWindow }));
}

export async function discoverGoogleModels(apiKey: string): Promise<DiscoveredModel[]> {
  let res: Response;
  try {
    res = await fetch(GOOGLE_MODELS_URL, {
      method: 'GET',
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
  } catch (err) {
    const reason = (err as Error)?.name === 'TimeoutError' ? 'timed out' : ((err as Error)?.message ?? 'unknown error');
    throw new ModelDiscoveryError(502, `Could not reach ${GOOGLE_MODELS_URL}: ${reason}`);
  }
  const bodyText = await readCappedBody(res);
  if (!res.ok) {
    // Google's bad-key signal is 400 INVALID_ARGUMENT (API_KEY_INVALID), not
    // 401 — see GoogleProvider.validateKey (#268).
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new ModelDiscoveryError(401, `Google rejected the key (HTTP ${res.status})`);
    }
    throw new ModelDiscoveryError(502, `${GOOGLE_MODELS_URL} returned HTTP ${res.status}`);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    throw new ModelDiscoveryError(502, `${GOOGLE_MODELS_URL} did not return a model list (response was not JSON).`);
  }
  if (!hasModelList(payload)) {
    throw new ModelDiscoveryError(502, `${GOOGLE_MODELS_URL} did not return a model list in a format this gateway understands.`);
  }
  return parseGoogleModels(payload);
}

// ── Non-chat registration ────────────────────────────────────────────────────
//
// Chat models go through registerDiscoveredModels (models table). A video /
// image / audio / transcription id registered as a chat model would 404
// forever (#1051), so those go to their native media_models rows instead —
// but only on platforms the media system knows how to serve (the same sets
// the catalog uses), so a discovered video id on a text-only provider is
// skipped, not registered into a dead end. Embedding ids need an advertised
// width: embedding_models.dimensions is NOT NULL and the width is not
// something to guess, so one without it is skipped and logged.

export interface RegisterDiscoveredMediaResult {
  created: string[];
  existing: string[];
  tombstoned: string[];
  unsupported: string[];
}

const MEDIA_MODALITY_PLATFORM: Record<'image' | 'audio' | 'video' | 'transcription', ReadonlySet<string>> = {
  image: MEDIA_PLATFORMS,
  audio: MEDIA_PLATFORMS,
  video: VIDEO_PLATFORMS,
  transcription: TRANSCRIPTION_PLATFORMS,
};

export function registerDiscoveredMediaModels(
  db: Db,
  platform: string,
  entries: Array<{ modelId: string; modality: 'image' | 'audio' | 'video' | 'transcription' }>,
): RegisterDiscoveredMediaResult {
  const result: RegisterDiscoveredMediaResult = { created: [], existing: [], tombstoned: [], unsupported: [] };
  const exists = db.prepare("SELECT 1 FROM media_models WHERE platform = ? AND model_id = ? AND endpoint_scope = ''");
  const maxPriority = db.prepare('SELECT COALESCE(MAX(priority), 0) AS m FROM media_models WHERE modality = ?');
  const insert = db.prepare(`
    INSERT INTO media_models
      (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id, meta_json, source, endpoint_scope)
    VALUES (@platform, @modelId, @modelId, @modality, @priority, 1, '', NULL, NULL, @source, '')
    ON CONFLICT(platform, model_id, endpoint_scope) DO NOTHING
  `);
  for (const entry of entries) {
    if (!MEDIA_MODALITY_PLATFORM[entry.modality].has(platform)) {
      result.unsupported.push(entry.modelId);
      continue;
    }
    if (exists.get(platform, entry.modelId)) {
      result.existing.push(entry.modelId);
      continue;
    }
    if (isCatalogModelTombstoned(db, 'media', platform, entry.modelId)) {
      result.tombstoned.push(entry.modelId);
      continue;
    }
    insert.run({
      platform,
      modelId: entry.modelId,
      modality: entry.modality,
      priority: (maxPriority.get(entry.modality) as { m: number }).m + 1,
      source: DISCOVERED_MODEL_SOURCE,
    });
    result.created.push(entry.modelId);
  }
  return result;
}

export interface RegisterDiscoveredEmbeddingResult {
  created: string[];
  existing: string[];
  /** Embedding ids with no advertised width — cannot be registered. */
  skippedNoDimensions: string[];
}

export function registerDiscoveredEmbeddingModels(
  db: Db,
  platform: string,
  entries: Array<{ modelId: string; dimensions?: number }>,
): RegisterDiscoveredEmbeddingResult {
  const result: RegisterDiscoveredEmbeddingResult = { created: [], existing: [], skippedNoDimensions: [] };
  const exists = db.prepare('SELECT 1 FROM embedding_models WHERE platform = ? AND model_id = ?');
  const maxPriority = db.prepare('SELECT COALESCE(MAX(priority), 0) AS m FROM embedding_models');
  const insert = db.prepare(`
    INSERT INTO embedding_models
      (family, platform, model_id, display_name, dimensions, max_input_tokens, priority, enabled, quota_label, source)
    VALUES (@family, @platform, @modelId, @modelId, @dimensions, NULL, @priority, 1, '', @source)
    ON CONFLICT(platform, model_id) DO NOTHING
  `);
  for (const entry of entries) {
    if (exists.get(platform, entry.modelId)) {
      result.existing.push(entry.modelId);
      continue;
    }
    if (entry.dimensions === undefined) {
      result.skippedNoDimensions.push(entry.modelId);
      continue;
    }
    insert.run({
      family: platform,
      platform,
      modelId: entry.modelId,
      dimensions: entry.dimensions,
      priority: (maxPriority.get() as { m: number }).m + 1,
      source: DISCOVERED_MODEL_SOURCE,
    });
    result.created.push(entry.modelId);
  }
  return result;
}

// ── The daily pass ───────────────────────────────────────────────────────────

export interface ProviderDiscoveryResult {
  platforms: number;
  /** Chat + media + embedding rows created. */
  added: number;
  /** Already present (catalog, user or earlier discovery): left untouched. */
  skipped: number;
  tombstoned: number;
  nonChatSkipped: number;
  paidSkipped: number;
  /** Non-chat ids on a platform the media system cannot serve. */
  mediaUnsupportedSkipped: number;
  /** Embedding ids with no advertised width. */
  embeddingSkipped: number;
  /** Notification rows actually inserted (a model notifies once ever). */
  notified: number;
  failures: Array<{ platform: string; error: string }>;
}

export interface ProviderDiscoveryLastRun {
  at: string;
  platforms: number;
  added: number;
  failures: number;
}

export function lastProviderDiscoveryRun(db: Db): ProviderDiscoveryLastRun | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(LAST_RUN_SETTING) as { value: string } | undefined;
  const raw = row?.value;
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ProviderDiscoveryLastRun;
  } catch {
    return null;
  }
}

function discoveryDigest(created: NewDiscoveryNotification[]): string {
  const byCategory = new Map<DiscoveryCategory, string[]>();
  for (const item of created) {
    const list = byCategory.get(item.category) ?? [];
    list.push(`${item.platform}/${item.modelId}`);
    byCategory.set(item.category, list);
  }
  const order: DiscoveryCategory[] = ['coding', 'chat', 'video', 'image', 'audio', 'transcription', 'embedding'];
  const lines: string[] = [`🆕 MegahAI: ${created.length} new model${created.length === 1 ? '' : 's'} discovered`];
  for (const category of order) {
    const list = byCategory.get(category);
    if (!list) continue;
    const shown = list.slice(0, 10);
    const label = category[0].toUpperCase() + category.slice(1);
    lines.push(`${label} (${list.length}): ${shown.join(', ')}${list.length > shown.length ? `, and ${list.length - shown.length} more` : ''}`);
  }
  return lines.join('\n');
}

/**
 * One automatic discovery pass over every keyed built-in provider (or just
 * `only`, when given). ADD-ONLY, like the custom-model sync.
 */
export async function runProviderModelDiscovery(db: Db, only?: string): Promise<ProviderDiscoveryResult> {
  const result: ProviderDiscoveryResult = {
    platforms: 0, added: 0, skipped: 0, tombstoned: 0, nonChatSkipped: 0, paidSkipped: 0,
    mediaUnsupportedSkipped: 0, embeddingSkipped: 0, notified: 0, failures: [],
  };
  const createdNotifications: NewDiscoveryNotification[] = [];
  const platforms = only ? [only] : keyedProviderPlatforms(db);

  for (const platform of platforms) {
    if (!hasProvider(platform as Platform)) continue;
    const provider = getProvider(platform as Platform);
    const keys = usableKeys(db, platform);
    if (keys.length === 0) continue;
    // A provider with no list endpoint stays catalog-only — silently, it is
    // not a failure.
    const isOpenAiCompat = provider instanceof OpenAICompatProvider;
    if (!isOpenAiCompat && platform !== 'google') continue;
    result.platforms += 1;
    try {
      const discovered = isOpenAiCompat
        ? await discoverBuiltinModels(provider, keys[0]!)
        : await discoverGoogleModels(decrypt(keys[0]!.encrypted_key, keys[0]!.iv, keys[0]!.auth_tag));

      const { accepted, nonChat, paid } = autoRegistrable(discovered, platform);
      result.nonChatSkipped += nonChat;
      result.paidSkipped += paid;
      const chatResult = registerDiscoveredModels(
        db,
        platform,
        accepted.map(m => ({ modelId: m.id, contextWindow: m.contextWindow, vision: m.vision })),
        { explicit: false },
      );
      const createdChat = new Set(chatResult.created);
      result.added += chatResult.created.length;
      result.skipped += chatResult.existing.length;
      result.tombstoned += chatResult.tombstoned.length;
      const chatRegistered = accepted.filter(m => createdChat.has(m.id));
      for (const m of chatRegistered) {
        createdNotifications.push({ platform, modelId: m.id, category: categoryOfDiscovered(m), source: 'provider' });
      }

      // Non-chat kinds keep their native tables (never the chat pool, #1051).
      const mediaModels = discovered.filter(
        (m): m is DiscoveredModel & { kind: 'image' | 'audio' | 'video' | 'transcription' } =>
          m.kind === 'image' || m.kind === 'audio' || m.kind === 'video' || m.kind === 'transcription',
      );
      const { accepted: mediaAccepted, paid: mediaPaid } = mediaRegistrable(mediaModels);
      result.paidSkipped += mediaPaid;
      const mediaRegistered = registerDiscoveredMediaModels(
        db,
        platform,
        mediaAccepted.map(m => ({ modelId: m.id, modality: m.kind })),
      );
      result.added += mediaRegistered.created.length;
      result.skipped += mediaRegistered.existing.length;
      result.tombstoned += mediaRegistered.tombstoned.length;
      result.mediaUnsupportedSkipped += mediaRegistered.unsupported.length;
      for (const modelId of mediaRegistered.created) {
        const kind = mediaAccepted.find(m => m.id === modelId)?.kind;
        if (kind) createdNotifications.push({ platform, modelId, category: kind, source: 'provider' });
      }

      const embeddingModels = discovered.filter(m => m.kind === 'embedding');
      const { accepted: embeddingAccepted, paid: embeddingPaid } = mediaRegistrable(embeddingModels);
      result.paidSkipped += embeddingPaid;
      const embeddingRegistered = registerDiscoveredEmbeddingModels(
        db,
        platform,
        embeddingAccepted.map(m => ({ modelId: m.id, dimensions: m.dimensions })),
      );
      result.added += embeddingRegistered.created.length;
      result.skipped += embeddingRegistered.existing.length;
      result.embeddingSkipped += embeddingRegistered.skippedNoDimensions.length;
      for (const modelId of embeddingRegistered.created) {
        createdNotifications.push({ platform, modelId, category: 'embedding', source: 'provider' });
      }
    } catch (err: unknown) {
      const message = (err as Error)?.message ?? String(err);
      result.failures.push({ platform, error: message });
      console.error(`[provider-model-discovery] ${platform}: ${message}`);
    }
  }

  if (createdNotifications.length > 0) {
    result.notified = recordDiscoveryNotifications(db, createdNotifications);
    // Secondary channel only: inert until the Telegram bot is configured, and
    // a failed send never fails the run.
    void sendTelegramAlert(discoveryDigest(createdNotifications)).catch(() => {});
  }
  try {
    setSetting(LAST_RUN_SETTING, JSON.stringify({
      at: new Date().toISOString(),
      platforms: result.platforms,
      added: result.added,
      failures: result.failures.length,
    } satisfies ProviderDiscoveryLastRun));
  } catch {
    // The last-run note is cosmetic; a settings write must not fail the run.
  }
  return result;
}

// Event-driven pass (a key was just saved for this platform). At most one in
// flight per platform, and at most one an hour, so saving keys in a burst
// never turns into a /models poll.
const inFlight = new Map<string, Promise<ProviderDiscoveryResult>>();
const lastEventRunMs = new Map<string, number>();
const EVENT_MIN_GAP_MS = 60 * 60 * 1000;

export function triggerProviderModelDiscovery(
  db: Db,
  platform: string,
  reason: 'key_added',
): Promise<ProviderDiscoveryResult> | null {
  if (reason !== 'key_added') return null;
  if (platform === 'custom' || (BUILTIN_DISCOVERY_PLATFORMS as readonly string[]).includes(platform)) return null;
  if (!hasProvider(platform as Platform)) return null;
  const pending = inFlight.get(platform);
  if (pending) return pending;
  const last = lastEventRunMs.get(platform) ?? 0;
  if (Date.now() - last < EVENT_MIN_GAP_MS) return null;
  lastEventRunMs.set(platform, Date.now());
  const run = runProviderModelDiscovery(db, platform)
    .catch((err: unknown): ProviderDiscoveryResult => {
      console.error(`[provider-model-discovery] ${platform}: ${(err as Error)?.message ?? err}`);
      return {
        platforms: 0, added: 0, skipped: 0, tombstoned: 0, nonChatSkipped: 0, paidSkipped: 0,
        mediaUnsupportedSkipped: 0, embeddingSkipped: 0, notified: 0, failures: [],
      };
    })
    .finally(() => inFlight.delete(platform));
  inFlight.set(platform, run);
  return run;
}

/** Test hook: forget event throttling between cases. */
export function resetProviderDiscoveryThrottle(): void {
  inFlight.clear();
  lastEventRunMs.clear();
}

/** Run the pass on the custom-model sync cadence (CUSTOM_MODEL_SYNC_INTERVAL_MS,
 *  daily by default; 0 disables both). */
export function startProviderModelDiscovery(db: Db, scheduler: Scheduler): (() => void) | null {
  const intervalMs = customModelSyncIntervalMs();
  if (intervalMs <= 0) return null;
  return scheduler.every(intervalMs, () => { void runProviderModelDiscovery(db); }, { name: 'provider-model-discovery' });
}
