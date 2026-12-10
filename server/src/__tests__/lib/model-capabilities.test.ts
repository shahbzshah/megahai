import { describe, it, expect } from 'vitest';
import {
  DOCUMENTED_CAPABILITY_FAMILIES,
  documentedCapabilities,
  isCodingCapableByDefault,
  modelIdentity,
  resolveCapabilityFlag,
  resolveCatalogCapabilities,
} from '../../lib/model-capabilities.js';

// #2260: the table that fills a capability flag the catalog left unset.

describe('modelIdentity', () => {
  it('drops routing prefixes and variant suffixes only', () => {
    expect(modelIdentity('anthropic/claude-haiku-4.5')).toBe('claude-haiku-4.5');
    expect(modelIdentity('@cf/meta/llama-4-scout-17b-16e-instruct')).toBe('llama-4-scout-17b-16e-instruct');
    expect(modelIdentity('qwen/qwen3.6-27b:free')).toBe('qwen3.6-27b');
    expect(modelIdentity('deepseek-v3.2:fp4')).toBe('deepseek-v3.2');
    expect(modelIdentity('gemma-4-31b-it-free')).toBe('gemma-4-31b-it');
    expect(modelIdentity('Qwen/Qwen3.5-397B-A17B')).toBe('qwen3.5-397b-a17b');
  });

  it('does not turn dashes into dots', () => {
    expect(modelIdentity('qwen3-5-9b')).toBe('qwen3-5-9b');
    expect(documentedCapabilities('qwen3-5-9b')).toEqual({ vision: false, tools: false, coding: false });
  });
});

describe('documentedCapabilities', () => {
  const cases: Array<[string, boolean, boolean, boolean]> = [
    // [model id as a platform lists it, vision, tools, coding]
    ['anthropic/claude-haiku-4.5', true, true, false],
    ['claude-sonnet-4-20250514', true, true, false],
    ['claude-opus-5-5', true, true, false],
    ['gpt-4o-2024-11-20', true, true, false],
    ['gpt-4o-mini', true, true, false],
    ['openai/gpt-4.1-nano', true, true, false],
    ['gpt-5-mini', true, true, false],
    ['gpt-5.4-nano', true, true, false],
    ['openai/gpt-oss-120b:free', false, true, false],
    ['free/gemini-2.5-flash', true, true, false],
    ['gemini-3.1-flash-lite-preview', true, true, false],
    ['gemini-flash-latest', true, true, false],
    ['gemini-4-hydrogen', true, false, false],
    ['google/gemma-4-26b-a4b-it:free', true, true, false],
    ['gemma-3-27b-it', true, false, false],
    ['@cf/meta/llama-4-scout-17b-16e-instruct', true, true, false],
    ['meta/llama-4-maverick-17b-128e-instruct', true, true, false],
    ['meta-llama/llama-3.3-70b-instruct:free', false, true, false],
    ['ministral-14b-latest', true, true, false],
    ['ministral-3b-2512', true, true, false],
    ['mistral-medium-latest', true, true, false],
    ['codestral-2508', false, true, true],
    ['open-mistral-nemo', false, true, false],
    ['qwen/qwen3.6-27b:free', true, true, false],
    ['Qwen3.5-397B-A17B', true, true, false],
    ['qwen3-vl-235b-a22b-instruct', true, true, false],
    ['Qwen2.5-VL-72B-Instruct', true, false, false],
    ['qwen/qwen3-235b-a22b-2507', false, false, false],
    ['qwen3-235b-a22b-instruct-2507', false, true, false],
    ['qwen3-coder-480b-a35b-instruct', false, true, true],
    ['qwen2.5-coder-32b-instruct', false, false, true],
    ['qwen-2.5-coder-32b-instruct', false, false, true],
    ['qwen3-coder-plus', false, false, true],
    ['mistral-code-latest', false, true, true],
    ['mistral-code-fim-latest', false, true, true],
    ['deepseek-coder-v2-lite-instruct', false, false, true],
    ['devstral-2512', false, true, true],
    ['north-mini-code-1-0', false, false, true],
    ['deepseek-v3.2', false, true, false],
    ['deepseek/deepseek-v4-pro', false, true, false],
    ['z-ai/glm-4.5-air:free', false, true, false],
    ['glm-4.6v-flash', true, true, false],
    ['moonshotai/kimi-k2.6', true, true, false],
    ['command-a-03-2025', false, true, false],
  ];
  it.each(cases)('%s -> vision %s, tools %s, coding %s', (id, vision, tools, coding) => {
    expect(documentedCapabilities(id)).toEqual({ vision, tools, coding });
  });

  it('knows nothing about fine-tunes, image/tts variants or unknown models', () => {
    for (const id of [
      'gemma-4-31b-novelist',
      'qwen3.8-27b-swift',
      'gemini-3.1-flash-image',
      'gemini-3.8-flash-tts',
      'gemini-robotics-er-2-preview',
      'gpt-5-chat-latest',
      'gpt-6-luna',
      'gemma-3-1b-it',
      'claude-3-haiku-20240307',
      'llama-3.2-3b-instruct',
      'community/someone/gpt-5.4-nano',
      'some-new-model',
    ]) {
      expect(documentedCapabilities(id), id).toEqual({ vision: false, tools: false, coding: false });
    }
  });

  it('cites a vendor source for every family', () => {
    for (const family of DOCUMENTED_CAPABILITY_FAMILIES) {
      expect(family.source).toMatch(/^https:\/\//);
      expect(family.vision || family.tools || family.coding).toBe(true);
      expect(family.pattern.source.startsWith('^') && family.pattern.source.endsWith('$')).toBe(true);
    }
  });
});

describe('resolveCapabilityFlag', () => {
  it('keeps an explicit catalog value, documented or not', () => {
    expect(resolveCapabilityFlag(true, false)).toBe(1);
    expect(resolveCapabilityFlag(false, true)).toBe(0); // relay strips it: stays off
  });

  it('fills an unset flag from the documented value', () => {
    expect(resolveCapabilityFlag(undefined, true)).toBe(1);
    expect(resolveCapabilityFlag(null, true)).toBe(1);
    expect(resolveCapabilityFlag(undefined, false)).toBe(0);
    expect(resolveCapabilityFlag(null, false)).toBe(0);
  });

  it('resolves both flags of a row independently', () => {
    expect(resolveCatalogCapabilities({ modelId: 'gpt-4o-mini', supportsVision: null, supportsTools: false }))
      .toEqual({ supportsVision: 1, supportsTools: 0, supportsCoding: 1 });
    expect(resolveCatalogCapabilities({ modelId: 'deepseek-v3.2' }))
      .toEqual({ supportsVision: 0, supportsTools: 1, supportsCoding: 1 });
  });
});

describe('isCodingCapableByDefault', () => {
  it('starts every general chat model coding-capable', () => {
    // The catalog carries no coding signal, and a narrow allowlist would
    // exclude models that demonstrably serve code.
    for (const id of [
      'gpt-4o-mini',
      'meta-llama/llama-3.3-70b-instruct',
      'nvidia/nemotron-3-nano-30b-a3b',
      'mistral-small-3.1-24b-instruct',
      'aisingapore/sea-lion-qwen',
      'qwen3-coder-480b-a35b-instruct',
      'codestral-2508',
    ]) {
      expect(isCodingCapableByDefault(id), id).toBe(true);
    }
  });

  it('excludes safety classifiers, community uploads and non-chat modalities', () => {
    for (const id of [
      'openai/gpt-oss-safeguard-20b',
      'ovh/Qwen3Guard-Gen-8B',
      'cloudflare/llama-guard-3-8b',
      'groq/llama-prompt-guard-2-86m',
      'nvidia/llama-3.1-nemoguard-8b-content-safety',
      'aisingapore/sea-guard',
      'community/someone/gpt-4o-mini',
    ]) {
      expect(isCodingCapableByDefault(id), id).toBe(false);
    }
    expect(isCodingCapableByDefault('gpt-4o-mini', 'image')).toBe(false);
    expect(isCodingCapableByDefault('gpt-4o-mini', 'audio')).toBe(false);
    expect(isCodingCapableByDefault('gpt-4o-mini', 'text')).toBe(true);
    expect(isCodingCapableByDefault('gpt-4o-mini', null)).toBe(true);
  });

  it('seeds coding from the default rule, not the documented table', () => {
    // A general model with no documented coding family still seeds 1; a
    // guard model never seeds 1, even though it is a chat row.
    expect(resolveCatalogCapabilities({ modelId: 'meta-llama/llama-3.3-70b-instruct' }).supportsCoding).toBe(1);
    expect(resolveCatalogCapabilities({ modelId: 'openai/gpt-oss-safeguard-20b' }).supportsCoding).toBe(0);
    expect(resolveCatalogCapabilities({ modelId: 'black-forest-labs/flux-1-schnell', modality: 'image' }).supportsCoding).toBe(0);
  });
});
