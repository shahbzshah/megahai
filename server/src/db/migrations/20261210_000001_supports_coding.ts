// Migration: per-model coding capability for the code-task gate
// Created: 2026-12-10
//
// DOWN: reversible (DROP COLUMN)
//
// The router already knows code vs chat tasks (task-type.ts) and re-weights
// for code (scoring.ts), but that is only a soft preference: a model that
// refuses coding can still be picked. `supports_coding` is the hard gate:
// when the task is code, auto routing only considers models with the flag
// set. The operator can correct any model by hand on the Models page, and
// refusal learning clears the flag after 3 coding refusals.
//
// Seed rule (isCodingCapableByDefault, lib/model-capabilities.ts): every
// general chat model starts at 1. The upstream catalog carries no coding
// signal, and a narrow allowlist of the 21 code-named rows would exclude
// models that demonstrably serve code (SEA-LION Qwen, Llama 3.3 70B,
// Nemotron, Mistral Small) and shrink the auto pool by ~70%. Only the rows
// that cannot be chat models start at 0: safety classifiers (guard /
// safeguard / nemoguard / prompt-guard / SEA-Guard / content-safety /
// topic-control) and community uploads. The documented code families
// (qwen-coder, codestral, devstral, north-mini-code, deepseek-coder) are
// named explicitly in the same file for auditability.
//
// Guarded like every other column add: catalog-sync re-runs migrations over
// a live schema, so the ALTER must be idempotent, and the seed runs only in
// the branch that adds the column, so a re-run never re-marks a row the
// operator (or refusal learning) has since switched off.

import type { Db } from '../types.js';
import { isCodingCapableByDefault } from '../../lib/model-capabilities.js';

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some(col => col.name === column);
}

export function up(db: Db): void {
  if (hasColumn(db, 'models', 'supports_coding')) return;
  db.prepare('ALTER TABLE models ADD COLUMN supports_coding INTEGER NOT NULL DEFAULT 0').run();
  // Only on the run that adds the column, so a re-run never re-marks a row
  // the operator or refusal learning has since switched off.
  const rows = db.prepare('SELECT id, model_id FROM models').all() as { id: number; model_id: string }[];
  const mark = db.prepare('UPDATE models SET supports_coding = 1 WHERE id = ?');
  for (const row of rows) {
    if (isCodingCapableByDefault(row.model_id)) mark.run(row.id);
  }
}

export function down(db: Db): void {
  if (hasColumn(db, 'models', 'supports_coding')) {
    db.prepare('ALTER TABLE models DROP COLUMN supports_coding').run();
  }
}
