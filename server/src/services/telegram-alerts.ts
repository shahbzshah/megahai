/**
 * Telegram health alerts: tell the operator when a key goes down or recovers.
 *
 * The 5-minute health checker (services/health.ts) already knows every status
 * transition; until now the only record of one was a line in the dashboard log
 * viewer, which nobody watches in real time. This service turns a transition
 * into one Telegram message, following the budget-alerts shape:
 *
 *   - Transition-only: healthy/unknown -> invalid/error sends one DOWN alert,
 *     invalid/error -> healthy sends one short recovery note. A key that stays
 *     down across passes sends nothing more — the transition is the dedup.
 *   - Dedup state: the last alerted direction per key lives in the settings
 *     table (`telegram_health_alert:<keyId>`), so a restart or a second code
 *     path observing the same transition cannot double-send.
 *   - Delivery: POST to the Telegram Bot API with a 10s timeout,
 *     fire-and-forget; failures are logged once and swallowed. The sender
 *     never throws into the health pass or the request path.
 *
 * Configuration is two env vars, read at send time so a redeploy (or a
 * settings change) picks them up without a code change:
 * TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID. When either is missing the
 * service is inert: transitions are still computed (cheap) but nothing is
 * sent and no dedup state is written, so configuring it later alerts on the
 * next real transition.
 *
 * Secret hygiene: the bot token rides in the request URL (Telegram's only
 * auth scheme for sendMessage), so this module NEVER logs a URL, a response
 * body, or an error object — only fixed strings and an HTTP status code.
 * The console redactor (lib/log-redaction.ts) also masks `bot<id>:<secret>`
 * shapes as a backstop.
 */
import { getSetting, setSetting } from '../db/index.js';
import { providerLog } from '../lib/server-logs.js';

export type HealthAlertDirection = 'down' | 'up';

const DOWN_FROM = new Set(['healthy', 'unknown']);
const DOWN_TO = new Set(['invalid', 'error']);
const UP_FROM = new Set(['invalid', 'error']);

/**
 * Pure transition decision: which alert, if any, does a status change earn?
 * A first check that lands 'healthy' is not a recovery (unknown -> healthy
 * is a new key proving itself, not a comeback), and moving between two down
 * states (invalid -> error) is not a second outage.
 */
export function healthTransitionAlert(from: string, to: string): HealthAlertDirection | null {
  if (DOWN_FROM.has(from) && DOWN_TO.has(to)) return 'down';
  if (UP_FROM.has(from) && to === 'healthy') return 'up';
  return null;
}

function stateKey(keyId: number): string {
  return `telegram_health_alert:${keyId}`;
}

/** Test/admin helper: the last alerted direction for a key, if any. */
export function firedTelegramHealthAlert(keyId: number): HealthAlertDirection | null {
  const raw = getSetting(stateKey(keyId));
  return raw === 'down' || raw === 'up' ? raw : null;
}

export interface TelegramAlertConfig {
  token: string;
  chatId: string;
}

/** Env config, read at send time. Null when Telegram is not configured. */
export function telegramAlertConfig(): TelegramAlertConfig | null {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !chatId) return null;
  return { token, chatId };
}

/**
 * Bot API base URL. TELEGRAM_API_BASE_URL exists only so tests can point the
 * sender at a loopback server; production always uses api.telegram.org.
 */
export function telegramApiBaseUrl(): string {
  const raw = process.env.TELEGRAM_API_BASE_URL?.trim();
  if (raw) {
    try {
      const u = new URL(raw);
      if (u.protocol === 'https:' || u.protocol === 'http:') return raw.replace(/\/$/, '');
    } catch {
      // Malformed override → fall through to the real API.
    }
  }
  return 'https://api.telegram.org';
}

/** sendMessage payload. Pure so the wire shape is testable. */
export function telegramAlertPayload(chatId: string, text: string): { chat_id: string; text: string } {
  return { chat_id: chatId, text };
}

export function healthDownMessage(
  platform: string,
  label: string,
  from: string,
  to: string,
  detail?: string | null,
): string {
  const line = `⚠️ MegahAI: ${platform} key '${label}' is DOWN (${from} → ${to}).`;
  return detail ? `${line}\n${detail.slice(0, 200)}` : line;
}

export function healthRecoveryMessage(platform: string, label: string, from: string): string {
  return `✅ MegahAI: ${platform} key '${label}' recovered (${from} → healthy).`;
}

/**
 * Send one Telegram message. Returns true only when Telegram answered
 * ok:true. Never throws; never logs a URL, a body, or an error object —
 * the token is in the request path.
 */
export async function sendTelegramAlert(text: string): Promise<boolean> {
  const cfg = telegramAlertConfig();
  if (!cfg) return false;
  try {
    // proxyFetch honours the same outbound proxy the rest of the server uses;
    // import lazily so unit tests without a proxy config stay cheap.
    const { proxyFetch } = await import('../lib/proxy.js');
    const res = await proxyFetch(`${telegramApiBaseUrl()}/bot${cfg.token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(telegramAlertPayload(cfg.chatId, text)),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      providerLog('warn', `[telegram] alert delivery failed (HTTP ${res.status})`, { event: 'telegram_alert_failed' });
      return false;
    }
    const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
    if (!body?.ok) {
      providerLog('warn', '[telegram] alert delivery failed (API error)', { event: 'telegram_alert_failed' });
      return false;
    }
    return true;
  } catch {
    providerLog('warn', '[telegram] alert delivery failed', { event: 'telegram_alert_failed' });
    return false;
  }
}

/**
 * Observe a key status transition and alert on it exactly once. Never
 * throws: health alerting must not break the checker or the request path it
 * observes. The dedup state is written before the fire-and-forget send, so
 * a failed delivery is logged once and not retried — the next pass sees no
 * new transition to re-alert on, and a retry would only repeat a message
 * the operator may already have received.
 */
export function noteHealthTransition(
  keyId: number,
  platform: string,
  label: string | null,
  from: string,
  to: string,
  detail?: string | null,
): void {
  try {
    const direction = healthTransitionAlert(from, to);
    if (!direction) return;
    if (!telegramAlertConfig()) return;
    if (firedTelegramHealthAlert(keyId) === direction) return;
    const name = label?.trim() ? label.trim() : `key ${keyId}`;
    const text =
      direction === 'down'
        ? healthDownMessage(platform, name, from, to, detail)
        : healthRecoveryMessage(platform, name, from);
    setSetting(stateKey(keyId), direction);
    void sendTelegramAlert(text);
  } catch {
    // Alerting is observational; a failure here must never fail a check.
  }
}

/** Send a fixed test message through the sender. For the admin test endpoint. */
export async function sendTelegramTestAlert(): Promise<{ configured: boolean; sent: boolean }> {
  if (!telegramAlertConfig()) return { configured: false, sent: false };
  const sent = await sendTelegramAlert(
    'MegahAI test alert: Telegram health alerts are wired up. You will get one message when a key goes down and one when it recovers.',
  );
  return { configured: true, sent };
}
