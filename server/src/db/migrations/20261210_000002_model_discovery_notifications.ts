// Migration: model_discovery_notifications — unread "new models" for the dashboard banner
// Created: 2026-12-10
//
// DOWN: reversible (DROP TABLE)
//
// Daily provider discovery (services/provider-model-discovery.ts) registers
// models the endpoints serve that the catalog does not list yet. Each newly
// registered model gets one row here so the dashboard can show the operator
// what appeared since they last looked, grouped by category (coding, chat,
// video, image, audio, transcription, embedding). A model notifies once:
// UNIQUE(platform, model_id) + INSERT OR IGNORE means a re-registration
// never re-pops the banner. read_at is set when the operator views or
// dismisses the banner; the banner only queries read_at IS NULL.

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_discovery_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      model_id TEXT NOT NULL,
      category TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'provider',
      discovered_at TEXT NOT NULL,
      read_at TEXT,
      UNIQUE(platform, model_id)
    );
    CREATE INDEX IF NOT EXISTS idx_discovery_notifications_unread
      ON model_discovery_notifications(read_at);
  `);
}

export function down(db: Db): void {
  db.exec('DROP TABLE IF EXISTS model_discovery_notifications');
}
