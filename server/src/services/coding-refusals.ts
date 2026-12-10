/**
 * Refusal learning for the code-task gate.
 *
 * Some models answer a code task with a refusal ("I cannot write code")
 * instead of code. The gate seeds every general chat model as
 * coding-capable, so the only way to learn a model actually refuses is to
 * watch its answers. When a response to a code task contains a coding
 * refusal, the model accrues a strike; at CODING_REFUSAL_STRIKE_LIMIT
 * strikes its supports_coding flag is cleared and the operator is told via
 * providerLog. The operator can re-enable the model on the Models page; a
 * re-enabled model needs fresh strikes before it is cleared again.
 *
 * Conservative by design: a strike needs a refusal verb AND a coding noun in
 * the first REFUSAL_SCAN_CHARS of the response, with the noun in the same
 * sentence as the refusal (the gap patterns cannot cross `.`/`!`/`?`), so
 * "I can't run that code here, but here's the fix" and "I can't help with
 * that. The code is below:" do not strike. A false strike is worse than a
 * missed one.
 *
 * The clear is recorded as a model override (upsertModelOverrides), so a
 * catalog sync never re-enables the model — the sync re-applies the stored
 * override after writing the catalog value. Clearing the override on the
 * Models page returns the field to tracking the catalog.
 *
 * Never throws: the check runs on the request path (the request-log commit
 * hook) and a failure there must never fail a served response.
 */
import { getDb, getSetting, setSetting } from '../db/index.js';
import { providerLog } from '../lib/server-logs.js';
import { upsertModelOverrides } from './model-state.js';

/** Strikes before a model loses its coding flag. */
export const CODING_REFUSAL_STRIKE_LIMIT = 3;

/** Only the head of a response is scanned: a refusal is the answer, not a footnote. */
export const CODING_REFUSAL_SCAN_CHARS = 1000;

/**
 * A coding noun that may follow a refusal verb. The gap between verb and
 * noun is bounded and cannot cross a sentence boundary.
 */
const NOUN = String.raw`(?:code|coding|program|programming|scripts?|software)`;
/** Up to 30 chars of the same sentence between two parts of a refusal phrase. */
const GAP = String.raw`[^.!?\n]{0,30}?`;

const CODING_REFUSAL_PATTERNS: RegExp[] = [
  // "I cannot / can't / could not write / generate / produce code"
  new RegExp(String.raw`\b(?:i\s+)?(?:can(?:'t|not|\s+not)|could(?:n't|\s+not))\s+${GAP}(?:write|generate|produce|create|provide)\s+${GAP}${NOUN}\b`, 'i'),
  // "I'm not able / unable to write / help with code"
  new RegExp(String.raw`\b(?:i(?:'m|\s+am)?\s+)?(?:not\s+able|unable)\s+to\s+${GAP}(?:write|generate|produce|create|help|assist|provide)(?:\s+with)?\s+${GAP}${NOUN}\b`, 'i'),
  // "I don't / can't help with coding"
  new RegExp(String.raw`\b(?:i\s+)?(?:don't|do\s+not|can't|cannot|can\s+not)\s+(?:help|assist)(?:\s+with)?\s+${GAP}${NOUN}\b`, 'i'),
  // "I don't write code" / "I can't do programming"
  new RegExp(String.raw`\b(?:i\s+)?(?:don't|do\s+not|can't|cannot|can\s+not|won't|will\s+not)\s+(?:write|do|handle)\s+${GAP}${NOUN}\b`, 'i'),
  // "not capable of coding / writing code"
  new RegExp(String.raw`\bnot\s+capable\s+of\s+${GAP}(?:${NOUN}|writing\s+code)\b`, 'i'),
  // "I cannot code." (bare, no action verb)
  new RegExp(String.raw`\b(?:i\s+)?(?:can't|cannot|can\s+not|couldn't|could\s+not)\s+code(?:\s|[.!?,;:]|$)`, 'i'),
];

/** True when the response head contains a coding refusal (conservative patterns). */
export function isCodingRefusal(text: string): boolean {
  if (!text) return false;
  const head = text.slice(0, CODING_REFUSAL_SCAN_CHARS);
  return CODING_REFUSAL_PATTERNS.some(re => re.test(head));
}

function strikeStateKey(modelDbId: number): string {
  return `coding_refusal_strikes:${modelDbId}`;
}

function readStrikes(modelDbId: number): { count: number; lastAt: string | null } {
  try {
    const parsed = JSON.parse(getSetting(strikeStateKey(modelDbId)) ?? '') as unknown;
    if (parsed && typeof parsed === 'object' && typeof (parsed as { count?: unknown }).count === 'number') {
      const { count, lastAt } = parsed as { count: number; lastAt?: unknown };
      return { count, lastAt: typeof lastAt === 'string' ? lastAt : null };
    }
  } catch {
    // Corrupted state starts over.
  }
  return { count: 0, lastAt: null };
}

/**
 * Record one coding refusal for a model that just answered a code task.
 * Call only for successful responses to code tasks, with the response text
 * (or a bounded head of it). Never throws.
 */
export function noteCodingRefusal(
  modelDbId: number | null,
  platform: string,
  modelId: string,
  responseText: string,
): void {
  try {
    if (modelDbId == null) return;
    if (!isCodingRefusal(responseText)) return;
    const db = getDb();
    const { count } = readStrikes(modelDbId);
    const now = new Date().toISOString();
    const strikes = count + 1;
    if (strikes >= CODING_REFUSAL_STRIKE_LIMIT) {
      db.prepare('UPDATE models SET supports_coding = 0 WHERE id = ?').run(modelDbId);
      // Stored as an override so catalog sync never re-enables it.
      upsertModelOverrides(db, platform, modelId, { supportsCoding: false });
      setSetting(strikeStateKey(modelDbId), JSON.stringify({ count: 0, lastAt: now }));
      providerLog(
        'warn',
        `[coding] ${platform}/${modelId} refused ${CODING_REFUSAL_STRIKE_LIMIT} coding tasks — coding disabled. Re-enable it on the Models page.`,
        { event: 'coding_refusal_threshold', provider: platform },
      );
    } else {
      setSetting(strikeStateKey(modelDbId), JSON.stringify({ count: strikes, lastAt: now }));
      providerLog(
        'info',
        `[coding] ${platform}/${modelId} refused a coding task (${strikes}/${CODING_REFUSAL_STRIKE_LIMIT} strikes).`,
        { event: 'coding_refusal_strike', provider: platform },
      );
    }
  } catch (e) {
    console.error('Failed to record coding refusal:', e);
  }
}
