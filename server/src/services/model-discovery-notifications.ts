import type { Db } from '../db/types.js';
import { classifyModelId, type DiscoveredModel } from './model-discovery.js';

/**
 * Whether a model id is coding-capable by the seed rule — a local mirror of
 * the coding gate's rule (lib/model-capabilities.ts, which lives in the
 * still-uncommitted coding-routing work at the time this shipped): every
 * general chat model counts as coding-capable by default; only safety
 * classifiers and community uploads do not. The identity normalization is
 * the same as the gate's modelIdentity: lowercase, last path segment (a
 * community/ path is kept whole so nothing matches), no :variant suffix,
 * no -free suffix. Kept here so the discovery commit stands alone; switch
 * to the shared import once the coding-routing commit lands.
 */
export function isCodingCapableByDefault(modelId: string): boolean {
  let id = modelId.trim().toLowerCase();
  if (/(?:^|\/)community\//.test(id)) return false;
  const slash = id.lastIndexOf('/');
  if (slash >= 0) id = id.slice(slash + 1);
  const colon = id.indexOf(':');
  if (colon >= 0) id = id.slice(0, colon);
  id = id.replace(/-free$/, '');
  if (/guard|content-safety|topic-control/.test(id)) return false;
  return true;
}

// ── New-model notifications for daily provider discovery ────────────────────
//
// Each model an automatic discovery pass registers gets one row in
// model_discovery_notifications, so the dashboard banner can show the
// operator what appeared since they last looked. The banner groups by
// category; marking read is a single UPDATE (all unread, or a chosen set).

/** Categories a discovered model is tagged with at registration. Chat models
 *  split into Coding vs Chat by the same seed rule the coding gate uses
 *  (lib/model-capabilities.ts, read-only here); anything discernibly not a
 *  chat model keeps the kind discovery already classified it as. */
export type DiscoveryCategory =
  | 'coding'
  | 'chat'
  | 'video'
  | 'image'
  | 'audio'
  | 'transcription'
  | 'embedding';

export function categoryOfDiscovered(model: DiscoveredModel): DiscoveryCategory {
  // Prefer the kind discovery already classified; a bare { id } (dashboard
  // picks, tests) classifies from the id the same way toDiscovered does.
  const kind = model.kind ?? classifyModelId(model.id);
  if (kind !== undefined) return kind;
  return isCodingCapableByDefault(model.id) ? 'coding' : 'chat';
}

export interface DiscoveryNotification {
  id: number;
  platform: string;
  modelId: string;
  category: DiscoveryCategory;
  source: string;
  discoveredAt: string;
}

export interface NewDiscoveryNotification {
  platform: string;
  modelId: string;
  category: DiscoveryCategory;
  /** 'provider' for the keyed-provider pass, 'builtin' for the allowlisted
   *  built-in pass, 'custom' for custom endpoints. */
  source: string;
}

function toNotification(row: {
  id: number;
  platform: string;
  model_id: string;
  category: string;
  source: string;
  discovered_at: string;
}): DiscoveryNotification {
  return {
    id: row.id,
    platform: row.platform,
    modelId: row.model_id,
    category: row.category as DiscoveryCategory,
    source: row.source,
    discoveredAt: row.discovered_at,
  };
}

/**
 * Record one notification per newly registered model. INSERT OR IGNORE on the
 * UNIQUE(platform, model_id): a model notifies once ever, so a later
 * re-registration (or a second pass that finds the same row) never re-pops
 * the banner. Returns how many rows were actually inserted.
 */
export function recordDiscoveryNotifications(db: Db, items: NewDiscoveryNotification[]): number {
  if (items.length === 0) return 0;
  const now = new Date().toISOString();
  const insert = db.prepare(`
    INSERT OR IGNORE INTO model_discovery_notifications (platform, model_id, category, source, discovered_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  let inserted = 0;
  for (const item of items) {
    inserted += insert.run(item.platform, item.modelId, item.category, item.source, now).changes as number;
  }
  return inserted;
}

/** Unread notifications, newest first. The banner reads only these. */
export function listUnreadDiscoveryNotifications(db: Db): DiscoveryNotification[] {
  return (
    db.prepare(`
      SELECT id, platform, model_id, category, source, discovered_at
        FROM model_discovery_notifications
       WHERE read_at IS NULL
       ORDER BY discovered_at DESC, platform ASC, model_id ASC
    `).all() as Array<{
      id: number;
      platform: string;
      model_id: string;
      category: string;
      source: string;
      discovered_at: string;
    }>
  ).map(toNotification);
}

/**
 * Mark notifications read. With no ids, marks every unread row (the banner's
 * View/Dismiss both do this); with ids, only those rows. Returns the count
 * actually marked.
 */
export function markDiscoveryNotificationsRead(db: Db, ids?: number[]): number {
  if (ids !== undefined && ids.length === 0) return 0;
  if (ids === undefined) {
    return (db.prepare(`
      UPDATE model_discovery_notifications SET read_at = datetime('now') WHERE read_at IS NULL
    `).run().changes as number);
  }
  const mark = db.prepare('UPDATE model_discovery_notifications SET read_at = datetime(\'now\') WHERE id = ? AND read_at IS NULL');
  let marked = 0;
  for (const id of ids) marked += mark.run(id).changes as number;
  return marked;
}
