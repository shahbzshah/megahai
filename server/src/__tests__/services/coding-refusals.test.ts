import { describe, it, expect, beforeEach } from 'vitest';
import { getDb, initDb, getSetting } from '../../db/index.js';
import {
  isCodingRefusal,
  noteCodingRefusal,
  CODING_REFUSAL_STRIKE_LIMIT,
} from '../../services/coding-refusals.js';
import { upsertModelOverrides, applyModelOverrides } from '../../services/model-state.js';

describe('isCodingRefusal', () => {
  it('matches plain coding refusals', () => {
    const refusals = [
      'I cannot write code.',
      "I'm sorry, I can't write code for you.",
      "I'm not able to help with coding.",
      'I am unable to generate code.',
      "I don't do programming.",
      "Sorry, I'm not capable of writing code.",
      "I can't help with coding tasks.",
      'I cannot code.',
      'As an AI language model, I cannot write code, but I can explain the concept.',
      'I cannot produce a script for that.',
      "I won't write code for you.",
    ];
    for (const text of refusals) {
      expect(isCodingRefusal(text), text).toBe(true);
    }
  });

  it('does not strike helpful answers or near-misses', () => {
    const notRefusals = [
      '',
      "Here's the code you asked for:\n```python\nprint('hi')\n```",
      'I can write code in Python, JavaScript, and Go.',
      // Refuses to RUN code, still writes it.
      "I can't run that code here, but here's the fix: change line 3.",
      // Refusal is about something else; the code comes after, in a new sentence.
      "I can't help with that. The code is below:",
      "I don't know the answer, but the code looks fine.",
      'The code cannot be compiled because of a syntax error.',
      'I am not a coding assistant, but I can review your approach.',
      'Sorry, I cannot help with that request.',
    ];
    for (const text of notRefusals) {
      expect(isCodingRefusal(text), text).toBe(false);
    }
  });

  it('only scans the head of the response', () => {
    expect(isCodingRefusal(`${'x'.repeat(1001)} I cannot write code.`)).toBe(false);
    expect(isCodingRefusal(`${'x'.repeat(900)} I cannot write code.`)).toBe(true);
  });
});

describe('noteCodingRefusal', () => {
  beforeEach(() => {
    process.env.DEV_MODE = 'true';
    process.env.NODE_ENV = 'test';
    initDb(':memory:');
    getDb().exec('DELETE FROM fallback_config; DELETE FROM api_keys; DELETE FROM models; DELETE FROM requests;');
  });

  function addCodingModel(): number {
    const db = getDb();
    db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, monthly_token_budget, enabled, supports_vision, supports_tools, supports_coding)
      VALUES ('groq', 'test-model', 'Test', 5, 1, 'Small', '~10M', 1, 0, 1, 1)
    `).run();
    return (db.prepare("SELECT id FROM models WHERE platform = 'groq' AND model_id = 'test-model'").get() as { id: number }).id;
  }

  function codingFlag(id: number): number {
    return (getDb().prepare('SELECT supports_coding FROM models WHERE id = ?').get(id) as { supports_coding: number }).supports_coding;
  }

  function strikes(id: number): number {
    const raw = getSetting(`coding_refusal_strikes:${id}`);
    return raw ? (JSON.parse(raw) as { count: number }).count : 0;
  }

  it('accumulates strikes and clears the flag at the threshold', () => {
    const id = addCodingModel();
    noteCodingRefusal(id, 'groq', 'test-model', 'I cannot write code.');
    expect(codingFlag(id)).toBe(1);
    expect(strikes(id)).toBe(1);
    noteCodingRefusal(id, 'groq', 'test-model', "I'm not able to help with coding.");
    expect(codingFlag(id)).toBe(1);
    expect(strikes(id)).toBe(2);
    noteCodingRefusal(id, 'groq', 'test-model', "I don't do programming.");
    expect(codingFlag(id)).toBe(0);
    expect(strikes(id)).toBe(0);
    // Recorded as a durable override, so catalog sync never re-enables it.
    const override = getDb().prepare('SELECT overrides_json FROM model_overrides WHERE platform = ? AND model_id = ?')
      .get('groq', 'test-model') as { overrides_json: string } | undefined;
    expect(override).toBeDefined();
    expect(JSON.parse(override!.overrides_json).supportsCoding).toBe(false);
  });

  it('ignores non-refusals and models it cannot resolve', () => {
    const id = addCodingModel();
    noteCodingRefusal(id, 'groq', 'test-model', "Here's the code:\n```js\nx = 1\n```");
    expect(strikes(id)).toBe(0);
    expect(codingFlag(id)).toBe(1);
    // No model row: never throws, records nothing.
    expect(() => noteCodingRefusal(null, 'groq', 'ghost', 'I cannot write code.')).not.toThrow();
    expect(() => noteCodingRefusal(999999, 'groq', 'ghost', 'I cannot write code.')).not.toThrow();
  });

  it('a re-enabled model needs fresh strikes before it is cleared again', () => {
    const id = addCodingModel();
    for (let i = 0; i < CODING_REFUSAL_STRIKE_LIMIT; i++) {
      noteCodingRefusal(id, 'groq', 'test-model', 'I cannot write code.');
    }
    expect(codingFlag(id)).toBe(0);
    // The operator re-enables it on the Models page (override + apply).
    const db = getDb();
    const row = db.prepare('SELECT * FROM models WHERE id = ?').get(id) as Record<string, unknown>;
    upsertModelOverrides(db, 'groq', 'test-model', { supportsCoding: true }, { baselineRow: row });
    applyModelOverrides(db, 'groq', 'test-model');
    expect(codingFlag(id)).toBe(1);
    // Two fresh strikes are not enough; the third clears it again.
    noteCodingRefusal(id, 'groq', 'test-model', 'I cannot write code.');
    noteCodingRefusal(id, 'groq', 'test-model', 'I cannot write code.');
    expect(codingFlag(id)).toBe(1);
    noteCodingRefusal(id, 'groq', 'test-model', 'I cannot write code.');
    expect(codingFlag(id)).toBe(0);
  });
});
