import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  routeRequest, refreshStatsCache, setRoutingStrategy, getRoutingScores, speedTiebreak,
} from '../../services/router.js';
import * as ratelimit from '../../services/ratelimit.js';
import { getDb, initDb } from '../../db/index.js';
import { addToActiveChain } from '../helpers/chain.js';

vi.mock('../../services/ratelimit.js', async () => {
  const actual = await vi.importActual('../../services/ratelimit.js');
  return {
    ...actual,
    canMakeRequest: vi.fn(() => true),
    canUseTokens: vi.fn(() => true),
    isOnCooldown: vi.fn(() => false),
  };
});

vi.mock('../../lib/crypto.js', async () => {
  const actual = await vi.importActual('../../lib/crypto.js');
  return { ...actual, decrypt: vi.fn(() => 'mocked-api-key') };
});

const ORIGINAL_DEV_MODE = process.env.DEV_MODE;
const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

// Same shape as router-speed-scoring.test.ts: one model + key per platform.
function addModel(opts: { platform: string; modelId: string; priority: number }): number {
  const db = getDb();
  db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, monthly_token_budget, enabled)
    VALUES (?, ?, ?, 3, 5, 'Large', '~50M', 1)
  `).run(opts.platform, opts.modelId, opts.modelId);
  const id = (db.prepare('SELECT id FROM models WHERE platform = ? AND model_id = ?')
    .get(opts.platform, opts.modelId) as { id: number }).id;
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, opts.priority);
  addToActiveChain(id, opts.priority);
  db.prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'k', 'enc', 'iv', 'tag', 'healthy', 1)
  `).run(opts.platform);
  return id;
}

// Fresh rows (age 0 → decay weight 1) so the arithmetic is exact.
function addRequests(platform: string, modelId: string, opts: {
  successes: number; failures: number; outTokens?: number; latencyMs?: number; ttfbMs?: number | null;
}) {
  const ins = getDb().prepare(`
    INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms, error, ttfb_ms)
    VALUES (?, ?, 1, ?, 0, ?, ?, ?, ?)
  `);
  for (let i = 0; i < opts.successes; i++) {
    ins.run(platform, modelId, 'success', opts.outTokens ?? 100, opts.latencyMs ?? 1000, null, opts.ttfbMs ?? null);
  }
  for (let i = 0; i < opts.failures; i++) {
    ins.run(platform, modelId, 'error', 0, opts.latencyMs ?? 1000, 'boom', opts.ttfbMs ?? null);
  }
}

describe('speedTiebreak (pure)', () => {
  it('prefers the faster model on a near-tie with data on both sides', () => {
    expect(speedTiebreak(
      { score: 0.5, speed: 0.9, hasSpeed: true },
      { score: 0.51, speed: 0.1, hasSpeed: true },
    )).toBeLessThan(0);
    expect(speedTiebreak(
      { score: 0.51, speed: 0.1, hasSpeed: true },
      { score: 0.5, speed: 0.9, hasSpeed: true },
    )).toBeGreaterThan(0);
  });

  it('does nothing without speed data on either side', () => {
    expect(speedTiebreak(
      { score: 0.5, speed: 0.9, hasSpeed: false },
      { score: 0.51, speed: 0.1, hasSpeed: true },
    )).toBe(0);
    expect(speedTiebreak(
      { score: 0.5, speed: 0.9, hasSpeed: true },
      { score: 0.51, speed: 0.1, hasSpeed: false },
    )).toBe(0);
  });

  it('does nothing when the score gap is clear', () => {
    expect(speedTiebreak(
      { score: 0.5, speed: 0.9, hasSpeed: true },
      { score: 0.6, speed: 0.1, hasSpeed: true },
    )).toBe(0);
  });

  it('ties on equal speed', () => {
    expect(speedTiebreak(
      { score: 0.5, speed: 0.5, hasSpeed: true },
      { score: 0.5, speed: 0.5, hasSpeed: true },
    )).toBe(0);
  });
});

describe('near-tie speed preference in auto routing', () => {
  beforeEach(() => {
    process.env.DEV_MODE = 'true';
    process.env.NODE_ENV = 'test';
    initDb(':memory:');
    getDb().exec('DELETE FROM fallback_config; DELETE FROM api_keys; DELETE FROM models; DELETE FROM requests;');
    setRoutingStrategy('balanced');
    vi.clearAllMocks();
    (ratelimit.canMakeRequest as any).mockReturnValue(true);
    (ratelimit.canUseTokens as any).mockReturnValue(true);
    (ratelimit.isOnCooldown as any).mockReturnValue(false);
  });

  afterEach(() => {
    if (ORIGINAL_DEV_MODE === undefined) delete process.env.DEV_MODE; else process.env.DEV_MODE = ORIGINAL_DEV_MODE;
    if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  });

  // The slow model is maximally reliable (100/100) but takes 30s a turn;
  // the fast model is middling-reliable (55/100) but answers in ~1s. Under
  // Balanced weights the slow one still scores a hair higher (reliability
  // 0.5 × 0.99 vs 0.5 × 0.55 outweighs speed 0.25 × 0.03 vs 0.25 × 0.89),
  // so without the tiebreak it would head the chain — and every auto
  // request would start on the 30s model.
  function seedNearTie() {
    addModel({ platform: 'groq', modelId: 'slow', priority: 1 });
    addModel({ platform: 'google', modelId: 'fast', priority: 2 });
    addRequests('groq', 'slow', { successes: 100, failures: 0, latencyMs: 30000, ttfbMs: 20000 });
    addRequests('google', 'fast', { successes: 55, failures: 45, latencyMs: 1000, ttfbMs: 200 });
    refreshStatsCache(getDb(), true);
  }

  it('ranks the fast model first in the deterministic display order despite the lower score', () => {
    seedNearTie();
    const { scores } = getRoutingScores();
    const slow = scores.find(s => s.modelId === 'slow')!;
    const fast = scores.find(s => s.modelId === 'fast')!;
    // The slow model genuinely scores higher — the tiebreak is doing the
    // reordering, not the score.
    expect(slow.score).toBeGreaterThan(fast.score);
    expect(slow.score - fast.score).toBeLessThanOrEqual(0.02);
    expect(scores[0].modelId).toBe('fast');
  });

  it('picks the fast model most of the time on live (sampled) routing', () => {
    seedNearTie();
    let fastPicks = 0;
    const runs = 200;
    for (let i = 0; i < runs; i++) {
      if (routeRequest(100).modelId === 'fast') fastPicks++;
    }
    // Without the tiebreak the slow model wins ~every draw (higher score);
    // with it the fast model wins whenever the sampled scores land within
    // the epsilon, which the tight posteriors make the common case.
    expect(fastPicks / runs).toBeGreaterThanOrEqual(0.6);
  });

  it('does not apply when neither model has speed data', () => {
    addModel({ platform: 'groq', modelId: 'slow', priority: 1 });
    addModel({ platform: 'google', modelId: 'fast', priority: 2 });
    refreshStatsCache(getDb(), true);
    const { scores } = getRoutingScores();
    // No history: identical reliability (prior) and speed (prior) — the
    // scores tie exactly, so manual priority decides and slow stays first.
    expect(scores[0].modelId).toBe('slow');
  });
});
