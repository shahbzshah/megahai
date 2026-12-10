import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import type { Platform } from '@freellmapi/shared/types.js';
import { getProvider } from '../../providers/index.js';
import { OpenAICompatProvider } from '../../providers/openai-compat.js';
import {
  discoverGoogleModels,
  keyedProviderPlatforms,
  parseGoogleModels,
  registerDiscoveredEmbeddingModels,
  registerDiscoveredMediaModels,
  resetProviderDiscoveryThrottle,
  runProviderModelDiscovery,
  triggerProviderModelDiscovery,
} from '../../services/provider-model-discovery.js';
import {
  categoryOfDiscovered,
  listUnreadDiscoveryNotifications,
  markDiscoveryNotificationsRead,
  recordDiscoveryNotifications,
} from '../../services/model-discovery-notifications.js';
import { registerDiscoveredModels } from '../../services/builtin-model-discovery.js';
import { applyCatalog } from '../../services/catalog-sync.js';

// Daily provider discovery: keyed built-in providers fill their model list
// from their own /models every day instead of waiting for the monthly
// catalog snapshot. These tests pin the add-only pass (new models register,
// existing/paid/failing ones never block the rest), the narrowed #1348 rule
// (a discovered row survives the catalog sync until the catalog adopts that
// exact model), the category tagging, and the notification ledger.

type AnyCatalog = Parameters<typeof applyCatalog>[1];

const realFetch = globalThis.fetch;

function catalogModel(platform: string, modelId: string, enabled = true): AnyCatalog['models'][number] {
  return {
    platform,
    modelId,
    displayName: `${modelId} (catalog)`,
    intelligenceRank: 10,
    speedRank: 5,
    sizeLabel: 'Large',
    limits: { rpm: 30, rpd: 1000, tpm: null, tpd: null },
    monthlyTokenBudget: '~1M',
    contextWindow: 131072,
    enabled,
    supportsVision: false,
    supportsTools: true,
  };
}

function catalogOf(models: AnyCatalog['models'], extra: Partial<AnyCatalog> = {}): AnyCatalog {
  return { version: '2099.01.01', generatedAt: new Date().toISOString(), tier: 'monthly', models, quirks: [], ...extra };
}

function addKey(platform: string, secret = 'sk-test', status = 'healthy'): number {
  const { encrypted, iv, authTag } = encrypt(secret);
  const info = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, '', ?, ?, ?, ?, 1)
  `).run(platform, encrypted, iv, authTag, status);
  return Number(info.lastInsertRowid);
}

/**
 * Stub a provider's /models at the adapter, not at global fetch: the
 * adapter routes through the proxy dispatcher (undici), which a globalThis
 * stub never intercepts in a proxied sandbox — the call would go out to the
 * real provider instead. Spying on fetchModelCatalog keeps the test hermetic.
 */
function stubProviderModels(platform: string, ids: Array<string | Record<string, unknown>>) {
  const provider = getProvider(platform as Platform);
  if (!(provider instanceof OpenAICompatProvider)) throw new Error(`${platform} is not an OpenAI-compatible provider`);
  // mockImplementation, not mockResolvedValue: a Response body can only be
  // read once, and a second discovery pass would get a consumed body.
  return vi.spyOn(provider, 'fetchModelCatalog').mockImplementation(async () =>
    new Response(
      JSON.stringify({ object: 'list', data: ids.map(id => typeof id === 'string' ? { id } : id) }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  );
}

function chatRows(platform: string, source = 'discovered') {
  return getDb().prepare(
    'SELECT model_id, source FROM models WHERE platform = ? AND source = ? ORDER BY model_id',
  ).all(platform, source) as Array<{ model_id: string; source: string }>;
}

describe('daily provider model discovery', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    delete process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS;
    initDb(':memory:');
    resetProviderDiscoveryThrottle();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
    delete process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS;
  });

  describe('keyedProviderPlatforms', () => {
    it('covers keyed platforms but never custom or the built-in allowlist', () => {
      addKey('groq');
      addKey('custom');
      addKey('siliconflow');
      addKey('mistral', 'sk-test', 'invalid');
      const platforms = keyedProviderPlatforms(getDb());
      expect(platforms).toContain('groq');
      expect(platforms).not.toContain('custom');
      expect(platforms).not.toContain('siliconflow');
      expect(platforms).not.toContain('mistral');
    });
  });

  describe('runProviderModelDiscovery', () => {
    it('registers a new chat model and notifies with the coding category', async () => {
      addKey('groq');
      stubProviderModels('groq', ['llama-3.3-70b-versatile-new']);
      const result = await runProviderModelDiscovery(getDb());
      expect(result.platforms).toBe(1);
      expect(result.added).toBe(1);
      expect(result.failures).toEqual([]);
      const rows = chatRows('groq');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ model_id: 'llama-3.3-70b-versatile-new', source: 'discovered' });
      const notes = listUnreadDiscoveryNotifications(getDb());
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({ platform: 'groq', modelId: 'llama-3.3-70b-versatile-new', category: 'coding' });
    });

    it('skips models that already exist and never re-notifies them', async () => {
      addKey('groq');
      stubProviderModels('groq', ['llama-3.3-70b-versatile-new']);
      const first = await runProviderModelDiscovery(getDb());
      expect(first.added).toBe(1);
      const second = await runProviderModelDiscovery(getDb());
      expect(second.added).toBe(0);
      expect(second.skipped).toBe(1);
      expect(chatRows('groq')).toHaveLength(1);
      expect(listUnreadDiscoveryNotifications(getDb())).toHaveLength(1);
    });

    it('skips paid models and logs them', async () => {
      addKey('groq');
      stubProviderModels('groq', [{ id: 'paid-model-x', pricing: { prompt: '0.000001', completion: '0.000002' } }]);
      const result = await runProviderModelDiscovery(getDb());
      expect(result.added).toBe(0);
      expect(result.paidSkipped).toBe(1);
      expect(chatRows('groq')).toHaveLength(0);
      expect(listUnreadDiscoveryNotifications(getDb())).toHaveLength(0);
    });

    it('a failing provider does not stop the others', async () => {
      addKey('groq');
      addKey('mistral');
      vi.spyOn(getProvider('groq' as Platform) as OpenAICompatProvider, 'fetchModelCatalog')
        .mockRejectedValue(new Error('network down'));
      stubProviderModels('mistral', ['mistral-small-new']);
      const result = await runProviderModelDiscovery(getDb());
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0].platform).toBe('groq');
      expect(result.added).toBe(1);
      expect(chatRows('mistral')).toHaveLength(1);
      expect(chatRows('groq')).toHaveLength(0);
    });

    it('skips providers with no usable key', async () => {
      addKey('groq', 'sk-test', 'invalid');
      stubProviderModels('groq', ['llama-3.3-70b-versatile-new']);
      const result = await runProviderModelDiscovery(getDb());
      expect(result.platforms).toBe(0);
      expect(result.added).toBe(0);
    });
  });

  describe('narrowed #1348 rule', () => {
    it('a discovered row survives a catalog sync that does not list it', async () => {
      addKey('groq');
      stubProviderModels('groq', ['llama-3.3-70b-versatile-new']);
      await runProviderModelDiscovery(getDb());
      expect(chatRows('groq')).toHaveLength(1);
      // The catalog lists a DIFFERENT groq model: the platform is managed,
      // but the discovered row is not adopted — it must stay.
      applyCatalog(getDb(), catalogOf([catalogModel('groq', 'llama-3.1-8b-instant')]));
      const rows = chatRows('groq');
      expect(rows.map(r => r.model_id)).toContain('llama-3.3-70b-versatile-new');
      expect(rows.find(r => r.model_id === 'llama-3.3-70b-versatile-new')?.source).toBe('discovered');
    });

    it('a discovered row is adopted, not deleted, when the catalog lists it', async () => {
      addKey('groq');
      stubProviderModels('groq', ['llama-3.3-70b-versatile-new']);
      await runProviderModelDiscovery(getDb());
      applyCatalog(getDb(), catalogOf([catalogModel('groq', 'llama-3.3-70b-versatile-new')]));
      const rows = chatRows('groq', 'catalog');
      expect(rows.map(r => r.model_id)).toContain('llama-3.3-70b-versatile-new');
      // Adopted: no discovered copy remains.
      expect(chatRows('groq', 'discovered')).toHaveLength(0);
    });
  });

  describe('non-chat kinds', () => {
    it('registers a video model on a video platform with the video category', async () => {
      addKey('novai');
      stubProviderModels('novai', ['hunyuan-video-new']);
      const result = await runProviderModelDiscovery(getDb());
      expect(result.added).toBe(1);
      const media = getDb().prepare(
        "SELECT model_id, modality, source FROM media_models WHERE platform = 'novai'",
      ).all() as Array<{ model_id: string; modality: string; source: string }>;
      expect(media).toHaveLength(1);
      expect(media[0]).toMatchObject({ model_id: 'hunyuan-video-new', modality: 'video', source: 'discovered' });
      expect(listUnreadDiscoveryNotifications(getDb())).toMatchObject([
        { platform: 'novai', modelId: 'hunyuan-video-new', category: 'video' },
      ]);
    });

    it('skips a video model on a platform the video system cannot serve', async () => {
      addKey('groq');
      stubProviderModels('groq', ['hunyuan-video-new']);
      const result = await runProviderModelDiscovery(getDb());
      expect(result.added).toBe(0);
      expect(result.mediaUnsupportedSkipped).toBe(1);
      expect(getDb().prepare("SELECT COUNT(*) AS c FROM media_models").get() as { c: number }).toMatchObject({ c: 0 });
    });

    it('registers an embedding model only when the width is advertised', () => {
      const withWidth = registerDiscoveredEmbeddingModels(getDb(), 'mistral', [
        { modelId: 'mistral-embed-new', dimensions: 1024 },
      ]);
      expect(withWidth.created).toEqual(['mistral-embed-new']);
      const withoutWidth = registerDiscoveredEmbeddingModels(getDb(), 'mistral', [
        { modelId: 'mistral-embed-nodims' },
      ]);
      expect(withoutWidth.skippedNoDimensions).toEqual(['mistral-embed-nodims']);
      const rows = getDb().prepare(
        'SELECT model_id, dimensions, source FROM embedding_models WHERE platform = ?',
      ).all('mistral') as Array<{ model_id: string; dimensions: number; source: string }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ model_id: 'mistral-embed-new', dimensions: 1024, source: 'discovered' });
    });

    it('registers an image model on an image platform', () => {
      const result = registerDiscoveredMediaModels(getDb(), 'groq', [
        { modelId: 'flux-schnell-new', modality: 'image' },
      ]);
      expect(result.created).toEqual(['flux-schnell-new']);
      const media = getDb().prepare(
        "SELECT model_id, modality FROM media_models WHERE platform = 'groq'",
      ).all() as Array<{ model_id: string; modality: string }>;
      expect(media).toEqual([{ model_id: 'flux-schnell-new', modality: 'image' }]);
    });
  });

  describe('Google list API', () => {
    it('parses the Gemini list: generateContent only, prefix stripped', () => {
      const parsed = parseGoogleModels({
        models: [
          { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1048576 },
          { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
          { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 1048576 },
        ],
      });
      expect(parsed.map(m => m.id)).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);
      expect(parsed[0].contextWindow).toBe(1048576);
    });

    it('discovers Gemini models with the stored key', async () => {
      addKey('google');
      globalThis.fetch = vi.fn(async () => new Response(
        JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash-new', supportedGenerationMethods: ['generateContent'] }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as any;
      const result = await runProviderModelDiscovery(getDb());
      expect(result.added).toBe(1);
      expect(chatRows('google')).toMatchObject([{ model_id: 'gemini-2.5-flash-new', source: 'discovered' }]);
    });

    it('a rejected Google key is a failure, not a crash', async () => {
      addKey('google');
      globalThis.fetch = vi.fn(async () => new Response(
        JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'API key not valid.' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )) as any;
      await expect(discoverGoogleModels('bad-key')).rejects.toMatchObject({ status: 401 });
      const result = await runProviderModelDiscovery(getDb());
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0].platform).toBe('google');
    });
  });

  describe('categories', () => {
    it('tags code-named chat models coding and guard models chat', () => {
      expect(categoryOfDiscovered({ id: 'qwen3-coder-30b', ownedBy: null })).toBe('coding');
      expect(categoryOfDiscovered({ id: 'llama-guard-4-12b', ownedBy: null })).toBe('chat');
      expect(categoryOfDiscovered({ id: 'wan2.2-t2v', ownedBy: null })).toBe('video');
      expect(categoryOfDiscovered({ id: 'flux-schnell', ownedBy: null })).toBe('image');
      expect(categoryOfDiscovered({ id: 'whisper-large-v3', ownedBy: null })).toBe('transcription');
    });
  });

  describe('notifications ledger', () => {
    it('records once, lists unread, marks read', () => {
      expect(recordDiscoveryNotifications(getDb(), [
        { platform: 'groq', modelId: 'model-a', category: 'coding', source: 'provider' },
        { platform: 'groq', modelId: 'model-a', category: 'coding', source: 'provider' },
      ])).toBe(1);
      expect(listUnreadDiscoveryNotifications(getDb())).toHaveLength(1);
      expect(markDiscoveryNotificationsRead(getDb())).toBe(1);
      expect(listUnreadDiscoveryNotifications(getDb())).toHaveLength(0);
      expect(markDiscoveryNotificationsRead(getDb())).toBe(0);
    });
  });

  describe('key-added trigger', () => {
    it('runs once per platform per hour and dedups in flight', async () => {
      addKey('groq');
      stubProviderModels('groq', ['llama-3.3-70b-versatile-new']);
      const first = triggerProviderModelDiscovery(getDb(), 'groq', 'key_added');
      expect(first).not.toBeNull();
      // Same platform while the first run is in flight returns the same promise.
      expect(triggerProviderModelDiscovery(getDb(), 'groq', 'key_added')).toBe(first);
      await first;
      // Within the hour, no second run.
      expect(triggerProviderModelDiscovery(getDb(), 'groq', 'key_added')).toBeNull();
      expect(chatRows('groq')).toHaveLength(1);
    });

    it('ignores custom endpoints and the built-in allowlist', () => {
      expect(triggerProviderModelDiscovery(getDb(), 'custom', 'key_added')).toBeNull();
      expect(triggerProviderModelDiscovery(getDb(), 'siliconflow', 'key_added')).toBeNull();
    });
  });

  describe('registerDiscoveredModels interplay', () => {
    it('never touches a catalog row for the same model', () => {
      applyCatalog(getDb(), catalogOf([catalogModel('groq', 'llama-3.3-70b-versatile-new')]));
      const result = registerDiscoveredModels(getDb(), 'groq', [{ modelId: 'llama-3.3-70b-versatile-new' }], { explicit: false });
      expect(result).toMatchObject({ created: [], existing: ['llama-3.3-70b-versatile-new'] });
    });
  });
});
