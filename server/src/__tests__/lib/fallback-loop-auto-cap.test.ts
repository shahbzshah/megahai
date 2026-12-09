import http from 'http';
import type { AddressInfo } from 'net';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { initDb } from '../../db/index.js';
import { runFallbackLoop, newFallbackState } from '../../lib/fallback-loop.js';
import { newHedgeAbortError } from '../../lib/error-classify.js';
import { autoFirstByteTimeoutMs } from '../../lib/provider-timeout.js';
import { OpenAICompatProvider } from '../../providers/openai-compat.js';
import { acquireLease, releaseLease, resetLeases } from '../../services/ratelimit.js';
import type { RouteResult } from '../../services/router.js';
import type { ChatMessage } from '@freellmapi/shared/types.js';

/**
 * Auto first-byte cap: the wiring inbound-chat.ts applies to auto-routed
 * requests (options.timeoutMs + the loop's silent-window/abort hooks).
 *
 * BEFORE: a stalled auto attempt burned the provider's whole chat timeout —
 * 60s for an OpenAI-compatible adapter, 120s for AI Horde — before the
 * fallback loop could try the next candidate. AFTER: it fails over within
 * the cap (default 10s; 150ms in these tests so the suite stays fast).
 *
 * The loopback upstream plays the slow provider; the loop and the real
 * OpenAICompatProvider are wired exactly the way the auto path wires them.
 */

const CAP_MS = 150;
const SLOW_HEADERS_MS = 1200;

function frame(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}
const CONTENT = frame({ content: 'hello' });
const FINISH = frame({}, 'stop') + 'data: [DONE]\n\n';
const NON_STREAM_BODY = JSON.stringify({
  id: 'c1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

let server: http.Server;
let baseUrl = '';
const requested: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      const model = String(parsed.model ?? '');
      const isStream = parsed.stream === true;
      requested.push(model);
      if (model === 'slowheaders') {
        // Headers arrive far past the cap, then a normal JSON body.
        setTimeout(() => {
          if (res.writableEnded) return;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(NON_STREAM_BODY);
        }, SLOW_HEADERS_MS);
        return;
      }
      if (model === 'stall') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.flushHeaders();
        return; // headers only, then silence forever
      }
      if (!isStream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(NON_STREAM_BODY);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      res.write(CONTENT);
      res.write(FINISH);
      res.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

beforeEach(() => {
  initDb(':memory:');
  resetLeases();
  requested.length = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  resetLeases();
  vi.restoreAllMocks();
});

const MESSAGES: ChatMessage[] = [{ role: 'user', content: 'hi' }];
const standard = () => new OpenAICompatProvider({ platform: 'groq', name: 'Standard', baseUrl, timeoutMs: 60_000 });

let keySeq = 8000;
function route(provider: OpenAICompatProvider, modelId: string): RouteResult {
  const keyId = ++keySeq;
  const lease = acquireLease(provider.platform, modelId, keyId, 100);
  return {
    provider, modelId, modelDbId: 800000 + keyId, apiKey: 'k', keyId,
    keyLabel: null, platform: provider.platform, displayName: modelId, contextWindow: null, endpointScope: '',
    rpdLimit: null, tpdLimit: null, release: () => releaseLease(lease),
  };
}

/** Run one auto-shaped request over `ladder`: options.timeoutMs = cap plus the loop's silent-window hooks. */
async function serveAuto(ladder: RouteResult[], opts: { stream: boolean; timeoutMs: number }) {
  const state = newFallbackState();
  let hedgeAbort = new AbortController();
  const abortInFlight = vi.fn(() => { hedgeAbort.abort(newHedgeAbortError()); hedgeAbort = new AbortController(); });
  const served: { modelId: string; text: string }[] = [];
  const logFailure = vi.fn();
  const onExhausted = vi.fn();
  let i = 0;
  await runFallbackLoop({
    state,
    maxRetries: ladder.length,
    timeBudgetMs: 10_000,
    streaming: opts.stream,
    attemptSilentMs: CAP_MS,
    abortInFlight,
    logFailure,
    onFatal: vi.fn(),
    onRoutingExhausted: vi.fn(),
    onExhausted,
    route: () => {
      if (i >= ladder.length) throw new Error('no more routes');
      return ladder[i++];
    },
    dispatch: async (r: RouteResult) => {
      const options = {
        timeoutMs: opts.timeoutMs,
        signal: hedgeAbort.signal,
      };
      if (!opts.stream) {
        const result = await r.provider.chatCompletion(r.apiKey, MESSAGES, r.modelId, options);
        served.push({ modelId: r.modelId, text: result.choices?.[0]?.message?.content as string });
        return 'done';
      }
      let text = '';
      for await (const chunk of r.provider.streamChatCompletion(r.apiKey, MESSAGES, r.modelId, options)) {
        text += chunk.choices?.[0]?.delta?.content ?? '';
      }
      served.push({ modelId: r.modelId, text });
      return 'done';
    },
  } as any);
  return { served, abortInFlight, logFailure, onExhausted };
}

describe('autoFirstByteTimeoutMs', () => {
  const ORIGINAL = process.env.AUTO_FIRST_BYTE_TIMEOUT_MS;

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.AUTO_FIRST_BYTE_TIMEOUT_MS;
    else process.env.AUTO_FIRST_BYTE_TIMEOUT_MS = ORIGINAL;
  });

  it('defaults to 10s', () => {
    delete process.env.AUTO_FIRST_BYTE_TIMEOUT_MS;
    expect(autoFirstByteTimeoutMs()).toBe(10_000);
  });

  it('honours the env override and 0 disables the cap', () => {
    process.env.AUTO_FIRST_BYTE_TIMEOUT_MS = '2500';
    expect(autoFirstByteTimeoutMs()).toBe(2500);
    process.env.AUTO_FIRST_BYTE_TIMEOUT_MS = '0';
    expect(autoFirstByteTimeoutMs()).toBe(0);
  });

  it('falls back to the default on a malformed value', () => {
    process.env.AUTO_FIRST_BYTE_TIMEOUT_MS = 'soon';
    expect(autoFirstByteTimeoutMs()).toBe(10_000);
  });
});

describe('auto first-byte cap through the real provider + fallback loop', () => {
  it('streaming: a stalled first attempt fails over within the cap, not the 60s provider timeout', async () => {
    const t0 = Date.now();
    const out = await serveAuto([route(standard(), 'stall'), route(standard(), 'normal')], { stream: true, timeoutMs: CAP_MS });
    expect(out.served).toEqual([{ modelId: 'normal', text: 'hello' }]);
    expect(out.abortInFlight).toHaveBeenCalledTimes(1);
    expect(out.logFailure).toHaveBeenCalledTimes(1);
    expect(out.onExhausted).not.toHaveBeenCalled();
    // Without the cap this attempt would burn the adapter's 60s timeout.
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it('streaming: a healthy first attempt is served untouched', async () => {
    const out = await serveAuto([route(standard(), 'normal')], { stream: true, timeoutMs: CAP_MS });
    expect(out.served).toEqual([{ modelId: 'normal', text: 'hello' }]);
    expect(out.abortInFlight).not.toHaveBeenCalled();
  });

  it('non-streaming: a provider whose headers arrive after the cap fails over within the cap', async () => {
    const t0 = Date.now();
    const out = await serveAuto([route(standard(), 'slowheaders'), route(standard(), 'normal')], { stream: false, timeoutMs: CAP_MS });
    expect(out.served).toEqual([{ modelId: 'normal', text: 'hello' }]);
    expect(out.logFailure).toHaveBeenCalledTimes(1);
    expect(out.onExhausted).not.toHaveBeenCalled();
    // Headers arrive at 1200ms; without the cap this attempt would wait for
    // them (or the 60s adapter timeout on a truly dead provider).
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it('non-streaming: the cap is the bound — a 2s cap waits for the same slow headers', async () => {
    const t0 = Date.now();
    const out = await serveAuto([route(standard(), 'slowheaders')], { stream: false, timeoutMs: 2000 });
    expect(out.served).toEqual([{ modelId: 'slowheaders', text: 'hello' }]);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(1100);
    expect(elapsed).toBeLessThan(2500);
  });
});
