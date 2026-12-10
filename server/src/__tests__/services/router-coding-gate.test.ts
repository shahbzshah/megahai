import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Request } from 'express';
import {
  routeRequest, setRoutingStrategy, resolveRoutingChain,
} from '../../services/router.js';
import { resolveTaskType, TASK_TYPE_HEADER } from '../../lib/task-type.js';
import { routingExhaustionBody } from '../../lib/fallback-loop.js';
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

// Insert a model + its fallback entry; returns the model id.
function addModel(opts: {
  platform: string; modelId: string; name: string;
  intelligenceRank: number; sizeLabel: string; budget: string; priority: number;
  coding?: boolean;
}): number {
  const db = getDb();
  db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, monthly_token_budget, enabled, supports_vision, supports_tools, supports_coding)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, 1, ?)
  `).run(opts.platform, opts.modelId, opts.name, opts.intelligenceRank, 1, opts.sizeLabel, opts.budget, opts.coding ? 1 : 0);
  const id = (db.prepare('SELECT id FROM models WHERE platform = ? AND model_id = ?')
    .get(opts.platform, opts.modelId) as { id: number }).id;
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, opts.priority);
  addToActiveChain(id, opts.priority);
  // every platform needs at least one healthy key to be routable
  db.prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'k', 'enc', 'iv', 'tag', 'healthy', 1)
  `).run(opts.platform);
  return id;
}

const CODER = { platform: 'groq', modelId: 'coder', name: 'Coder', intelligenceRank: 5, sizeLabel: 'Small', budget: '~10M', priority: 2, coding: true };
const CHATTER = { platform: 'google', modelId: 'chatter', name: 'Chatter', intelligenceRank: 1, sizeLabel: 'Frontier', budget: '~10M', priority: 1 };

// Minimal request shape for resolveTaskType: header + body.model, as proxy.ts sees it.
function reqWith(headerValue: string | undefined, model?: unknown): Request {
  const headers: Record<string, string | string[] | undefined> = {};
  if (headerValue !== undefined) headers[TASK_TYPE_HEADER] = headerValue;
  return { headers, body: model !== undefined ? { model } : {} } as unknown as Request;
}

describe('coding gate', () => {
  beforeEach(() => {
    process.env.DEV_MODE = 'true';
    process.env.NODE_ENV = 'test';
    initDb(':memory:');
    // initDb seeds the real catalog; wipe it so each test controls its own
    // models/keys (and seeded models don't share a platform with ours).
    getDb().exec('DELETE FROM fallback_config; DELETE FROM api_keys; DELETE FROM models; DELETE FROM requests;');
    vi.clearAllMocks();
    (ratelimit.canMakeRequest as any).mockReturnValue(true);
    (ratelimit.canUseTokens as any).mockReturnValue(true);
    (ratelimit.isOnCooldown as any).mockReturnValue(false);
    // Priority strategy: the chain order is deterministic, so a pick proves
    // the gate (not the bandit) chose the model.
    setRoutingStrategy('priority');
  });

  afterEach(() => {
    if (ORIGINAL_DEV_MODE === undefined) delete process.env.DEV_MODE; else process.env.DEV_MODE = ORIGINAL_DEV_MODE;
    if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  });

  it('a code task skips a higher-priority non-coding model for a coding one', () => {
    addModel(CHATTER);
    addModel(CODER);
    const route = routeRequest(100, undefined, undefined, false, false, undefined, undefined, false, undefined, 0, 'code');
    expect(route.modelId).toBe('coder');
  });

  it('a chat task is not gated (the higher-priority model wins)', () => {
    addModel(CHATTER);
    addModel(CODER);
    const route = routeRequest(100, undefined, undefined, false, false, undefined, undefined, false, undefined, 0, 'chat');
    expect(route.modelId).toBe('chatter');
    const auto = routeRequest(100);
    expect(auto.modelId).toBe('chatter');
  });

  it('a sticky non-coding model is gated on a code task, like vision', () => {
    const chatterId = addModel(CHATTER);
    addModel(CODER);
    const route = routeRequest(100, undefined, chatterId, false, false, undefined, undefined, false, undefined, 0, 'code');
    expect(route.modelId).toBe('coder');
  });

  it('an explicitly pinned model is never gated', () => {
    const chatterId = addModel(CHATTER);
    addModel(CODER);
    // The client named the model: its own choice, even for a code task.
    const route = routeRequest(100, undefined, chatterId, false, false, undefined, undefined, false, undefined, 0, 'code', undefined, 'chatter');
    expect(route.modelId).toBe('chatter');
    // An auto:* label is not a pin: auto:code still gates.
    const autoCode = routeRequest(100, undefined, chatterId, false, false, undefined, undefined, false, undefined, 0, 'code', undefined, 'auto:code');
    expect(autoCode.modelId).toBe('coder');
  });

  it('an empty coding pool throws a plain-language error, not a silent refusal-prone route', () => {
    addModel(CHATTER);
    let caught: any;
    try {
      routeRequest(100, undefined, undefined, false, false, undefined, undefined, false, undefined, 0, 'code');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeDefined();
    expect(caught.message).toMatch(/^No coding-capable model is available right now/);
    expect(caught.diagnostics).toEqual(expect.arrayContaining([expect.stringContaining(': no coding support')]));
    // The dispatcher's exhaustion body turns it into a 422 clients can act on.
    const body = routingExhaustionBody(caught);
    expect(body.status).toBe(422);
    expect(body.code).toBe('no_coding_model');
    expect(body.message).toMatch(/No coding-capable model is available right now/);
  });

  it('auto:code resolves to the active chain, not a missing profile', () => {
    addModel(CHATTER);
    addModel(CODER);
    const resolved = resolveRoutingChain('auto:code');
    expect(resolved.strategyKey).toBe('auto:code');
    expect(resolved.chain.map(c => c.model_id).sort()).toEqual(['chatter', 'coder']);
    expect(resolved.strategyOverride).toBeUndefined();
    // The other aliases are untouched.
    expect(resolveRoutingChain('auto').strategyKey).toBe('auto');
    expect(() => resolveRoutingChain('auto:nope')).toThrow(/Profile 'nope' not found/);
  });

  it("a bare model 'auto:code' request (no header, plain message) routes only to coding models", () => {
    addModel(CHATTER);
    addModel(CODER);
    // The exact path an API client takes (proxy.ts): no task header, a plain
    // message with no code markers, only body.model = 'auto:code'. The alias
    // alone must force the gate — not just the Playground toggle path, which
    // sends the header too.
    const taskType = resolveTaskType(
      reqWith(undefined, 'auto:code'),
      undefined,
      [{ role: 'user', content: 'hello there' }],
    );
    expect(taskType).toBe('code');
    const resolved = resolveRoutingChain('auto:code');
    expect(resolved.strategyKey).toBe('auto:code');
    // auto:code is an auto model, never a pin (proxy.ts pinnedModelId = null).
    const route = routeRequest(100, undefined, undefined, false, false, undefined, resolved.chain, false, undefined, 0, taskType, resolved.strategyOverride, null);
    expect(route.modelId).toBe('coder');
    // Sanity: the same plain message without the alias is not gated.
    const plainTask = resolveTaskType(reqWith(undefined, 'auto'), undefined, [{ role: 'user', content: 'hello there' }]);
    expect(plainTask).toBeUndefined();
    const plainChain = resolveRoutingChain('auto');
    const plainRoute = routeRequest(100, undefined, undefined, false, false, undefined, plainChain.chain, false, undefined, 0, plainTask, plainChain.strategyOverride, null);
    expect(plainRoute.modelId).toBe('chatter');
  });
});
