import http from 'http';
import type { AddressInfo } from 'net';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getSetting } from '../../db/index.js';
import {
  healthTransitionAlert,
  noteHealthTransition,
  sendTelegramAlert,
  sendTelegramTestAlert,
  firedTelegramHealthAlert,
  telegramAlertPayload,
} from '../../services/telegram-alerts.js';

/**
 * Telegram health alerts: transition-only, deduped, fire-and-forget.
 *
 * A loopback HTTP server stands in for api.telegram.org (via
 * TELEGRAM_API_BASE_URL, which exists only for tests). The bot token in
 * these tests is the literal string 'test-token' — not a credential shape —
 * and the chat id is a placeholder.
 */

const TOKEN = 'test-token';
const CHAT_ID = '12345';

type Received = { method: string; path: string; body: string };
let server: http.Server;
let baseUrl = '';
let received: Received[] = [];
let respond: { status: number; body: unknown } = { status: 200, body: { ok: true, result: {} } };

const ORIGINAL_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ORIGINAL_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const ORIGINAL_BASE_URL = process.env.TELEGRAM_API_BASE_URL;

function restoreEnv() {
  if (ORIGINAL_TOKEN === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
  else process.env.TELEGRAM_BOT_TOKEN = ORIGINAL_TOKEN;
  if (ORIGINAL_CHAT_ID === undefined) delete process.env.TELEGRAM_CHAT_ID;
  else process.env.TELEGRAM_CHAT_ID = ORIGINAL_CHAT_ID;
  if (ORIGINAL_BASE_URL === undefined) delete process.env.TELEGRAM_API_BASE_URL;
  else process.env.TELEGRAM_API_BASE_URL = ORIGINAL_BASE_URL;
}

function configureTelegram() {
  process.env.TELEGRAM_BOT_TOKEN = TOKEN;
  process.env.TELEGRAM_CHAT_ID = CHAT_ID;
  process.env.TELEGRAM_API_BASE_URL = baseUrl;
}

/** Wait until the loopback server has seen n posts (the sender is fire-and-forget). */
async function waitForPosts(n: number, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (received.length < n) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${n} Telegram posts (got ${received.length})`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      received.push({ method: req.method ?? '', path: req.url ?? '', body });
      res.writeHead(respond.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(respond.body));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

beforeEach(() => {
  initDb(':memory:');
  received = [];
  respond = { status: 200, body: { ok: true, result: {} } };
  restoreEnv();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  restoreEnv();
  vi.restoreAllMocks();
});

describe('healthTransitionAlert (pure)', () => {
  it.each([
    ['healthy', 'invalid', 'down'],
    ['healthy', 'error', 'down'],
    ['unknown', 'invalid', 'down'],
    ['unknown', 'error', 'down'],
    ['invalid', 'healthy', 'up'],
    ['error', 'healthy', 'up'],
  ])('%s -> %s alerts %s', (from, to, direction) => {
    expect(healthTransitionAlert(from, to)).toBe(direction);
  });

  it.each([
    ['healthy', 'healthy'],
    ['healthy', 'unknown'],
    ['unknown', 'healthy'],
    ['invalid', 'error'],
    ['error', 'invalid'],
    ['invalid', 'invalid'],
    ['error', 'error'],
  ])('%s -> %s alerts nothing', (from, to) => {
    expect(healthTransitionAlert(from, to)).toBeNull();
  });
});

describe('telegramAlertPayload', () => {
  it('carries chat id and text, nothing else', () => {
    expect(telegramAlertPayload(CHAT_ID, 'hello')).toEqual({ chat_id: CHAT_ID, text: 'hello' });
  });
});

describe('noteHealthTransition (dedup + delivery)', () => {
  it('sends exactly one DOWN alert for a healthy -> invalid transition', async () => {
    configureTelegram();
    noteHealthTransition(7, 'groq', 'main', 'healthy', 'invalid', 'key validation failed (HTTP 401)');
    await waitForPosts(1);
    expect(received).toHaveLength(1);
    expect(received[0].method).toBe('POST');
    expect(received[0].path).toBe(`/bot${TOKEN}/sendMessage`);
    const body = JSON.parse(received[0].body);
    expect(body.chat_id).toBe(CHAT_ID);
    expect(body.text).toMatch(/groq.*main.*DOWN.*healthy → invalid/);
    expect(body.text).toContain('HTTP 401');
    expect(firedTelegramHealthAlert(7)).toBe('down');
  });

  it('does not repeat while the key stays down', async () => {
    configureTelegram();
    noteHealthTransition(7, 'groq', 'main', 'healthy', 'invalid');
    await waitForPosts(1);
    // Same transition observed again (e.g. a second code path): no second send.
    noteHealthTransition(7, 'groq', 'main', 'healthy', 'invalid');
    noteHealthTransition(7, 'groq', 'main', 'invalid', 'error');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(received).toHaveLength(1);
  });

  it('sends a recovery note on invalid -> healthy, then re-arms for the next outage', async () => {
    configureTelegram();
    noteHealthTransition(7, 'groq', 'main', 'healthy', 'invalid');
    await waitForPosts(1);
    noteHealthTransition(7, 'groq', 'main', 'invalid', 'healthy');
    await waitForPosts(2);
    expect(received[1].body).toMatch(/recovered.*invalid → healthy/);
    expect(firedTelegramHealthAlert(7)).toBe('up');
    noteHealthTransition(7, 'groq', 'main', 'healthy', 'error');
    await waitForPosts(3);
    expect(received[2].body).toMatch(/DOWN.*healthy → error/);
    expect(firedTelegramHealthAlert(7)).toBe('down');
  });

  it('sends nothing and writes no state when Telegram is not configured', async () => {
    // Env vars deliberately left unset.
    noteHealthTransition(7, 'groq', 'main', 'healthy', 'invalid');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(received).toHaveLength(0);
    expect(getSetting('telegram_health_alert:7')).toBeUndefined();
    expect(firedTelegramHealthAlert(7)).toBeNull();
  });

  it('a non-transition never sends', async () => {
    configureTelegram();
    noteHealthTransition(7, 'groq', 'main', 'healthy', 'healthy');
    noteHealthTransition(7, 'groq', 'main', 'unknown', 'healthy');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(received).toHaveLength(0);
  });
});

describe('sendTelegramAlert', () => {
  it('returns false on an HTTP error and never throws', async () => {
    configureTelegram();
    respond = { status: 500, body: { ok: false } };
    await expect(sendTelegramAlert('x')).resolves.toBe(false);
  });

  it('returns false when Telegram answers ok:false', async () => {
    configureTelegram();
    respond = { status: 200, body: { ok: false, description: 'Forbidden' } };
    await expect(sendTelegramAlert('x')).resolves.toBe(false);
  });

  it('returns false when unconfigured, without touching the network', async () => {
    await expect(sendTelegramAlert('x')).resolves.toBe(false);
    expect(received).toHaveLength(0);
  });
});

describe('sendTelegramTestAlert', () => {
  it('reports unconfigured when the env vars are missing', async () => {
    await expect(sendTelegramTestAlert()).resolves.toEqual({ configured: false, sent: false });
  });

  it('sends the test message when configured', async () => {
    configureTelegram();
    const result = await sendTelegramTestAlert();
    expect(result).toEqual({ configured: true, sent: true });
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0].body).text).toMatch(/test alert/);
  });
});
