// ui/ruminate.ts against this computer's own saved chats (19.11.2026, the decider's local check).
// Skipped unless KULA_LOCAL_CHATS=1. It reads ~/.kula-node/chats/*.json READ-ONLY and prints numbers
// only (chat id, answer index, thinking words, max reuse, the word it was first told at): never a
// word of the chats. Acceptance: 0eb190cb's rumination (the long thinking of 19 Nov, 1500+ words) is
// told at or before 70% of its thinking's words; a thinking in any chat but 0eb190cb and 3f3225ea
// (the earlier loop chat, whose long answers likely circled too) is never told. On a failure the
// per-check reuse series of every thinking of 600+ words is printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { circleGuard, EVERY } = await import('../src/ui/ruminate.ts');

const ON = process.env.KULA_LOCAL_CHATS === '1';
const SKIP = !ON && 'set KULA_LOCAL_CHATS=1 to read ~/.kula-node/chats (numbers only)';
const DIR = path.join(os.homedir(), '.kula-node', 'chats');
const RUMINATED = '0eb190cb';
const MAYBE = ['3f3225ea'];
const LONG = 1500;

interface Row { chat: string; i: number; words: number; maxReuse: number; told: number | null; series: number[] }

function measure(content: string): Omit<Row, 'chat' | 'i'> {
  const g = circleGuard();
  const series: number[] = [];
  let maxReuse = 0, last = -1;
  // a model streams a few characters at a time: 4 here
  for (let k = 0; k < content.length; k += 4) {
    g.push(content.slice(k, k + 4));
    const s = g.state();
    if (s.words !== last && s.words > 0 && s.words % EVERY === 0) { series.push(s.reuse); maxReuse = Math.max(maxReuse, s.reuse); }
    last = s.words;
  }
  return { words: g.state().words, maxReuse, told: g.circledAt(), series };
}

let memo: Row[] | null = null;
function rows(): Row[] {
  if (memo) return memo;
  const out: Row[] = [];
  for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.json')).sort()) {
    let chat: any;
    try { chat = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch { continue; }
    const msgs: any[] = Array.isArray(chat?.messages) ? chat.messages : [];
    msgs.forEach((m, i) => {
      if (m?.role !== 'assistant' || typeof m.content !== 'string' || !m.content.includes('<think>')) return;
      out.push({ chat: f.slice(0, 8), i, ...measure(m.content) });
    });
  }
  for (const r of out) console.log(`chat ${r.chat} answer ${r.i}: ${r.words} thinking words, max reuse ${r.maxReuse.toFixed(2)}, told at ${r.told === null ? 'never' : `word ${r.told} (${Math.round((r.told / r.words) * 100)}%)`}`);
  return (memo = out);
}
const series = (all: Row[]) => { for (const r of all) if (r.words >= 600) console.log(`series ${r.chat} answer ${r.i} (every ${EVERY} words): ${r.series.join(' ')}`); };

test('the saved rumination (0eb190cb, 1500+ thinking words) is told at or before 70% of its words', { skip: SKIP }, (t) => {
  const all = rows();
  const rum = all.filter((r) => r.chat === RUMINATED && r.words >= LONG);
  // the measured thinking is gone from disk (chat deleted or answered again): nothing to check, not a failure
  if (!rum.length) { t.skip(`chat ${RUMINATED} holds no thinking of ${LONG}+ words now (deleted or answered again since it was measured)`); return; }
  const bad = rum.filter((r) => r.told === null || r.told > 0.7 * r.words).map((r) => `${r.chat} answer ${r.i}: told at ${r.told} of ${r.words}`);
  if (bad.length) series(all);
  assert.deepEqual(bad, []);
});

test('ordinary thinking in the saved chats is never told', { skip: SKIP }, () => {
  const all = rows();
  const bad = all.filter((r) => r.chat !== RUMINATED && !MAYBE.includes(r.chat) && r.told !== null).map((r) => `${r.chat} answer ${r.i}: told at word ${r.told}`);
  // 0eb190cb's answers that are not the long rumination count as ordinary too
  for (const r of all) if (r.chat === RUMINATED && r.words < LONG && r.told !== null) bad.push(`${r.chat} answer ${r.i}: ${r.words} words told at word ${r.told}`);
  if (bad.length) series(all);
  assert.deepEqual(bad, []);
});
