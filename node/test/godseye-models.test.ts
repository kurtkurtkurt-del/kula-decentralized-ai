// god's eye, branch 10 models: its load cards say what a tap would really do (P15, D7 and P8 note a).
// An apart load that leaves this computer out says here:false (kula's engine runs this computer in
// apart unless told so); a card that loads a model not on this computer says it is fetched first,
// and the memory warning prefers a smaller model that is already here. Cards only; nothing runs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'kula-models-'));
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const models = await import('../src/godseye/branches/models.ts');
const { GodsEye, dark, BRANCH_IDS } = await import('../src/godseye/index.ts');

const AT = 1_000_000;
const dev = (o: Record<string, unknown> = {}): any => ({
  id: 'p1', name: 'pixel', kind: 'phone', via: 'wifi', where: '192.168.1.33:50551', reachedBy: 'lan',
  reachable: true, reachMs: 12, reason: null, checkedAt: AT, lastOk: null, ramMb: 6000, bwGBs: null,
  gpu: null, tls: true, waitingPair: false, plugged: null, holds: null, trust: null, ...o,
});
const model = (o: Record<string, unknown> = {}): any => ({
  id: 'm', name: 'M', file: 'm.gguf', size: 1e9, quant: 'Q4_K_M', params_b: 1, catalog: true, here: true, needMb: 1000, ...o,
});
const snap = (o: Record<string, any> = {}): any => ({
  at: AT, host: { name: 'mac', freeMb: 8000 }, devices: [], models: [], projects: [], ...o,
  work: { loaded: null, loading: null, chatting: 0, plan: [], decisions: [], llama: true, ...(o.work ?? {}) },
});
const local = { id: 'local', name: 'mac', local: true, busy: false, tps: null, done: 0 };
const loaded = (mode: string, m: any, devices: any[]) => ({ mode, model: { id: m.id, name: m.name, file: m.file, size: m.size }, ctx: 4096, since: 1, devices });

/** a models branch and a look function: each look moves the clock 5 s */
function branch() {
  let t = AT;
  const b = models.create({ now: () => t, load: <T,>(f: T): T => f, save: () => {}, emit: () => {}, peek: () => null } as any);
  const look = (s: any) => { t += 5000; s.at = t; b.observe(s, null); };
  return { b, look, card: (id: string) => b.view().suggestions.find((x: any) => x.id === id) };
}

test('loaded apart on a phone with no row for this computer: bigger and tight cards keep this computer out', () => {
  const small = model({ id: 'small', name: 'Small', file: 's.gguf', needMb: 2000 });
  const big = model({ id: 'big', name: 'Big', file: 'b.gguf', needMb: 3000 });
  const tiny = model({ id: 'tiny', name: 'Tiny', file: 't.gguf', needMb: 800 });
  const work = { loaded: loaded('apart', small, [{ id: 'p1', name: 'pixel', local: false, busy: false, tps: null, done: 0 }]) };
  const { look, card } = branch();
  for (let i = 0; i < 4; i++) look(snap({ devices: [dev()], models: [small, big, tiny], work }));
  const bigger = card('models:bigger:big');
  assert.ok(bigger, 'no bigger card');
  assert.deepEqual(bigger.action, { do: 'load', model: 'big', mode: 'apart', devices: ['p1'], here: false });
  // the phone's memory drops: Small no longer fits it, Tiny does
  for (let i = 0; i < 4; i++) look(snap({ devices: [dev({ ramMb: 2000 })], models: [small, big, tiny], work }));
  const tight = card('models:tight:p1');
  assert.ok(tight, 'no tight card');
  assert.deepEqual(tight.action, { do: 'load', model: 'tiny', mode: 'apart', devices: ['p1'], here: false });
});

test('loaded apart with this computer in it: no here:false (this computer stays in by default)', () => {
  const small = model({ id: 'small', name: 'Small', file: 's.gguf', needMb: 2000 });
  const big = model({ id: 'big', name: 'Big', file: 'b.gguf', needMb: 3000 });
  const work = { loaded: loaded('apart', small, [local, { id: 'p1', name: 'pixel', local: false, busy: false, tps: null, done: 0 }]) };
  const { look, card } = branch();
  for (let i = 0; i < 4; i++) look(snap({ devices: [dev()], models: [small, big], work }));
  const bigger = card('models:bigger:big');
  assert.ok(bigger, 'no bigger card');
  assert.deepEqual(bigger.action, { do: 'load', model: 'big', mode: 'apart', devices: ['p1'] });
});

test('a bigger model not on this computer: the card says it is fetched first and how big it is (D7)', () => {
  const cur = model({ id: 'small', name: 'Small', file: 's.gguf', size: 2e9, needMb: 2500 });
  const big = model({ id: 'big', name: 'Qwen3 30B-A3B', file: 'q.gguf', size: 18.5e9, needMb: 19000, here: false });
  const { look, card } = branch();
  for (let i = 0; i < 4; i++) look(snap({ host: { name: 'mac', freeMb: 30000 }, models: [cur, big], work: { loaded: loaded('here', cur, [local]) } }));
  const c = card('models:bigger:big');
  assert.ok(c, 'no bigger card');
  assert.deepEqual(c.action, { do: 'load', model: 'big', mode: 'here', devices: [] });
  assert.match(c.why, /it is fetched first \(17\.2 GB\)/);
});

test('a bigger model already here says nothing about fetching', () => {
  const cur = model({ id: 'small', name: 'Small', file: 's.gguf', size: 2e9, needMb: 2500 });
  const big = model({ id: 'big', name: 'Big', file: 'b.gguf', size: 4e9, needMb: 4500 });
  const { look, card } = branch();
  for (let i = 0; i < 4; i++) look(snap({ host: { name: 'mac', freeMb: 30000 }, models: [cur, big], work: { loaded: loaded('here', cur, [local]) } }));
  const c = card('models:bigger:big');
  assert.ok(c, 'no bigger card');
  assert.doesNotMatch(c.why, /fetch/);
});

/** loaded here at 4 GB free, then this computer's memory drops to 1 GB free: Mid no longer fits */
function tightHere(smaller: any[]) {
  const mid = model({ id: 'mid', name: 'Mid', file: 'mid.gguf', size: 5e9, needMb: 6000 });
  const all = [mid, ...smaller];
  const work = { loaded: loaded('here', mid, [local]) };
  const { look, card } = branch();
  look(snap({ host: { name: 'mac', freeMb: 4000 }, models: all, work }));
  for (let i = 0; i < 4; i++) look(snap({ host: { name: 'mac', freeMb: 1000 }, models: all, work }));
  return card('models:tight:local');
}

test('memory dropped here: the warning prefers a smaller model already on this computer', () => {
  const away = model({ id: 'away', name: 'Away', file: 'a.gguf', size: 3e9, needMb: 4500, here: false });
  const tiny = model({ id: 'tiny', name: 'Tiny', file: 't.gguf', size: 0.6e9, needMb: 1000 });
  const c = tightHere([away, tiny]);
  assert.ok(c, 'no tight card');
  assert.deepEqual(c.action, { do: 'load', model: 'tiny', mode: 'here', devices: [] });
  assert.doesNotMatch(c.why, /fetch/);
});

test('memory dropped here and only a model not here fits: the warning says it is fetched first', () => {
  const away = model({ id: 'away', name: 'Away', file: 'a.gguf', size: 3e9, needMb: 4500, here: false });
  const c = tightHere([away]);
  assert.ok(c, 'no tight card');
  assert.deepEqual(c.action, { do: 'load', model: 'away', mode: 'here', devices: [] });
  assert.match(c.why, /Away \(4\.4 GB\) fits; it is fetched first \(2\.8 GB\)/);
});

// 19.11.2026: kula stopped an answer that kept repeating (ui/loop.ts, work.loops)
test('a loop of the loaded model: a card loads the smallest bigger model that fits; none fits: a warning', () => {
  const cur = model({ id: 'q2', name: 'Qwen3.5 2B', file: 'q2.gguf', size: 1.3e9, needMb: 2000 });
  const mid = model({ id: 'q4', name: 'Qwen3.5 4B', file: 'q4.gguf', size: 2.7e9, needMb: 3500 });
  const huge = model({ id: 'q9', name: 'Qwen3.5 9B', file: 'q9.gguf', size: 6e9, needMb: 7000 });
  const work = (loops?: any) => ({ loaded: loaded('here', cur, [local]), ...(loops ? { loops } : {}) });
  const { look, card, b } = branch();
  for (let i = 0; i < 4; i++) look(snap({ host: { name: 'mac', freeMb: 8000 }, models: [cur, mid, huge], work: work() }));
  assert.equal(b.view().suggestions.filter((c: any) => c.id.startsWith('models:loop')).length, 0, 'no loop yet: no card');
  for (let i = 0; i < 4; i++) look(snap({ host: { name: 'mac', freeMb: 8000 }, models: [cur, mid, huge], work: work({ n: 1, at: AT + 21000, model: 'q2' }) }));
  const c = card('models:loop:q4');
  assert.ok(c, 'no loop card');
  assert.equal(c.kind, 'suggest');
  assert.deepEqual(c.action, { do: 'load', model: 'q4', mode: 'here', devices: [] });
  assert.match(c.title, /Qwen3\.5 2B got stuck repeating itself: load Qwen3\.5 4B/);
  assert.doesNotMatch(c.why + c.title, /naber|what's up/, 'never the text');

  // nothing bigger fits: a warning without an action
  const w = branch();
  for (let i = 0; i < 4; i++) w.look(snap({ host: { name: 'mac', freeMb: 2600 }, models: [cur, mid], work: work({ n: 1, at: AT + 1000, model: 'q2' }) }));
  const warn = w.card('models:loop:q2');
  assert.ok(warn, 'no loop warning');
  assert.equal(warn.kind, 'warn');
  assert.equal(warn.action, null);

  // another model loaded now: the old loop says nothing about it
  const o = branch();
  for (let i = 0; i < 4; i++) o.look(snap({ host: { name: 'mac', freeMb: 8000 }, models: [cur, mid, huge], work: { loaded: loaded('here', mid, [local]), loops: { n: 1, at: AT + 1000, model: 'q2' } } }));
  assert.equal(o.b.view().suggestions.filter((x: any) => x.id.startsWith('models:loop')).length, 0);
});

// 19.11.2026 (Fable verdict 1, DO 2): the loop card's step up is a real one (BIGGER ×), one already here first
test('a loop card skips a model only a little bigger, and prefers a bigger model already here to a smaller one to fetch', () => {
  const cur = model({ id: 'q2', name: 'Qwen3.5 2B', file: 'q2.gguf', size: 1.3e9, needMb: 2000 });
  const nudge = model({ id: 'q2b', name: 'Nudge 2B', file: 'q2b.gguf', size: 1.35e9, needMb: 2050 });   // ~2.5% bigger
  const three = model({ id: 'q3', name: 'Qwen 3B', file: 'q3.gguf', size: 2e9, needMb: 2700, here: false });
  const four = model({ id: 'q4', name: 'Qwen3.5 4B', file: 'q4.gguf', size: 2.7e9, needMb: 3500, here: true });
  const work = { loaded: loaded('here', cur, [local]), loops: { n: 1, at: AT + 1000, model: 'q2' } };
  const loopCards = (b: any) => b.view().suggestions.filter((c: any) => c.id.startsWith('models:loop'));

  // only a ~2.5% step: skipped, so nothing bigger is worth it: the warning
  const a = branch();
  for (let i = 0; i < 4; i++) a.look(snap({ host: { name: 'mac', freeMb: 8000 }, models: [cur, nudge], work }));
  assert.deepEqual(loopCards(a.b).map((c: any) => c.id), ['models:loop:q2']);
  assert.equal(loopCards(a.b)[0].kind, 'warn');

  // the nudge is skipped for the real step up too
  const n = branch();
  for (let i = 0; i < 4; i++) n.look(snap({ host: { name: 'mac', freeMb: 8000 }, models: [cur, nudge, four], work }));
  assert.deepEqual(loopCards(n.b).map((c: any) => c.id), ['models:loop:q4']);

  // a 3B to fetch and a 4B already here both fit and both are >= BIGGER ×: the 4B here wins
  assert.ok(three.needMb >= cur.needMb * models.BIGGER && four.needMb >= cur.needMb * models.BIGGER);
  const h = branch();
  for (let i = 0; i < 4; i++) h.look(snap({ host: { name: 'mac', freeMb: 8000 }, models: [cur, three, four], work }));
  const c = h.card('models:loop:q4');
  assert.ok(c, `no here-first loop card: ${loopCards(h.b).map((x: any) => x.id)}`);
  assert.deepEqual(c.action, { do: 'load', model: 'q4', mode: 'here', devices: [] });
  assert.doesNotMatch(c.why, /fetched first/);
  assert.equal(h.card('models:loop:q3'), undefined);

  // with no bigger one here, the smallest that fits: the 3B, fetched first
  const f = branch();
  for (let i = 0; i < 4; i++) f.look(snap({ host: { name: 'mac', freeMb: 8000 }, models: [cur, three, { ...four, here: false }], work }));
  const g = f.card('models:loop:q3');
  assert.ok(g, 'no smallest-step loop card');
  assert.match(g.why, /fetched first/);
});

// 19.11.2026 (Fable verdict 1, DO 1): the real path: the eye's guard (clean) carries work.loops to the
// models branch, so its loop card reaches the eye's cards at weight 3, and × hides it
test('an eye whose look carries a loop of the loaded model shows the models:loop card at weight 3; dismiss hides it', () => {
  const cur = model({ id: 'q2', name: 'Qwen3.5 2B', file: 'q2.gguf', size: 1.3e9, needMb: 2000 });
  const four = model({ id: 'q4', name: 'Qwen3.5 4B', file: 'q4.gguf', size: 2.7e9, needMb: 3500 });
  const clock = { at: AT };
  const look = () => snap({ at: clock.at, host: { name: 'mac', freeMb: 8000 }, models: [cur, four], work: { loaded: loaded('here', cur, [local]), loops: { n: 1, at: AT, model: 'q2' } } });
  const quiet = Object.fromEntries(BRANCH_IDS.filter((id: string) => id !== 'models').map((id: string) => [id, () => ({ id, observe() {}, view: () => ({ ...dark(), built: true, stat: 'x' }) })]));
  const eye = new GodsEye({ snapshot: look, dir: path.join(HOME, 'eye'), now: () => clock.at, makers: quiet } as any);
  const loopCards = () => eye.view().cards.filter((c: any) => c.id.startsWith('models:loop'));
  for (let i = 0; i < 4; i++) { clock.at += 5000; eye.tick(); }
  const c = loopCards();
  assert.deepEqual(c.map((x: any) => x.id), ['models:loop:q4'], 'the guard let the loop through');
  assert.equal(c[0].weight, 3);
  assert.equal(c[0].kind, 'suggest');
  assert.equal(eye.dismiss('models:loop:q4'), true);
  clock.at += 5000; eye.tick();
  assert.deepEqual(loopCards(), [], 'gone after dismiss');
});

test('a loop card and a bigger card never offer the same load: the loop card says it', () => {
  const cur = model({ id: 'q2', name: 'Qwen3.5 2B', file: 'q2.gguf', size: 1.3e9, needMb: 2000 });
  const q4 = model({ id: 'q4', name: 'Qwen3.5 4B', file: 'q4.gguf', size: 2.7e9, needMb: 3500 });
  const q9 = model({ id: 'q9', name: 'Qwen3.5 9B', file: 'q9.gguf', size: 6e9, needMb: 7000 });
  const loops = { n: 1, at: AT + 1000, model: 'q2' };
  const one = branch();
  for (let i = 0; i < 4; i++) one.look(snap({ host: { name: 'mac', freeMb: 5000 }, models: [cur, q4], work: { loaded: loaded('here', cur, [local]), loops } }));
  assert.ok(one.card('models:loop:q4'), 'no loop card');
  assert.equal(one.card('models:bigger:q4'), undefined, 'the same load twice');
  // a second, larger fit: its bigger card stays
  const two = branch();
  for (let i = 0; i < 4; i++) two.look(snap({ host: { name: 'mac', freeMb: 12000 }, models: [cur, q4, q9], work: { loaded: loaded('here', cur, [local]), loops } }));
  assert.ok(two.card('models:loop:q4'), 'no loop card');
  assert.ok(two.card('models:bigger:q9'), 'the larger bigger card went too');
});

// 19.11.2026 (ruminate.ts, DECISION-rumination DO 8): the answer being written now goes in circles
// while thinking: a weight-3 warning with a stop, in a split too, live (no SHOW / HIDE looks)
test('a split whose answer goes in circles: the circling card shows on the first look and goes on the next one without the record', () => {
  const cur = model({ id: 'q4', name: 'Qwen3.5 4B', file: 'q4.gguf', size: 2.7e9, needMb: 3500 });
  const phone = { id: 'p1', name: 'pixel', local: false, busy: true, tps: null, done: 0 };
  const parts = [{ id: 'local', name: 'mac', local: true, mb: 1500, layers: 15 }, { id: 'p1', name: 'pixel', local: false, mb: 1700, layers: 17 }];
  const split = { ...loaded('split', cur, [local, phone]), parts };
  const since = AT - 600_000;
  const answering = { since, model: 'q4', thinkWords: 700, thinkMs: 9.6 * 60_000, reuse: 0.31, circling: true };
  const { look, card, b } = branch();
  const circling = () => b.view().suggestions.filter((c: any) => c.id.startsWith('models:circling'));
  look(snap({ devices: [dev()], models: [cur], work: { loaded: split, chatting: 1, answering: { ...answering, circling: false } } }));
  assert.deepEqual(circling(), [], 'thinking, not in circles: no card');
  look(snap({ devices: [dev()], models: [cur], work: { loaded: split, chatting: 1, answering } }));
  const c = card('models:circling:q4');
  assert.ok(c, `no circling card on the first look: ${b.view().suggestions.map((x: any) => x.id)}`);
  assert.equal(c.kind, 'warn');
  assert.equal(c.weight, 3);
  assert.equal(c.label, 'stop');
  assert.deepEqual(c.action, { do: 'stop', answer: since });
  assert.equal(c.title, 'Qwen3.5 4B is going in circles while thinking');
  assert.equal(c.why, 'it has thought for 10 minutes, 700 words, and about 31% of its last 300 words repeat what it already thought. stop and ask again, or let it go on: it may still answer.');
  // the answer ended (or was stopped): the next look has no record, and the card is gone at once
  look(snap({ devices: [dev()], models: [cur], work: { loaded: split, chatting: 0, answering: null } }));
  assert.deepEqual(circling(), [], 'gone on the first look without it');
  look(snap({ devices: [dev()], models: [cur], work: { loaded: split, chatting: 1, answering } }));
  assert.ok(card('models:circling:q4'), 'back on the first look again');
  look(snap({ devices: [dev()], models: [cur], work: { loaded: split, chatting: 1 } }));
  assert.deepEqual(circling(), [], 'gone when the engine does not say it at all');
  // the exact-loop card is unchanged: still not in a split (a separate job)
  look(snap({ devices: [dev()], models: [cur], work: { loaded: split, loops: { n: 1, at: AT, model: 'q4' } } }));
  assert.deepEqual(b.view().suggestions.filter((x: any) => x.id.startsWith('models:loop')), []);
});

test('a photo model is no step up for a chat model, however big; in place of another photo model it is', () => {
  const chat = model({ id: 'chat', name: 'Chat', file: 'c.gguf', needMb: 1700 });
  const eye = model({ id: 'eye', name: 'Eye', file: 'e.gguf', needMb: 2700, vision: true });
  const eyeSmall = model({ id: 'eye-s', name: 'EyeS', file: 'es.gguf', needMb: 1500, vision: true });
  const on = (m: any) => ({ loaded: loaded('here', m, [local]) });
  const a = branch();
  for (let i = 0; i < 4; i++) a.look(snap({ models: [chat, eye], work: on(chat) }));
  assert.equal(a.card('models:bigger:eye'), undefined);
  assert.equal(a.card('models:fetch:eye'), undefined);
  const b = branch();
  for (let i = 0; i < 4; i++) b.look(snap({ models: [eyeSmall, eye], work: on(eyeSmall) }));
  assert.ok(b.card('models:bigger:eye'), 'the test itself can see a bigger card');
});

// ---- better, not bigger (B2, 1.1.2027). The rows are the real catalog's: size, score (lineup.ts
// SCORE) and kula's own questions (EXAM, 31.12.2026).
const { SCORE, EXAM } = await import('../src/ui/lineup.ts');
const real = (id: string, needMb: number, o: Record<string, unknown> = {}) => model({ id, name: id, file: `${id}.gguf`, needMb, size: needMb * 0.8 * 1048576, here: false, score: SCORE[id], ...(EXAM[id] ? { exam: EXAM[id] } : {}), ...o });
const byId = (ms: any[], o: { tps?: Record<string, number> } = {}) => models.bestOf(models.ranked(ms), (m: any) => o.tps?.[m.id] ?? null)?.id;
const biggest = (ms: any[]) => [...ms].sort((a, b) => b.needMb - a.needMb)[0].id;

test('the old choice and the new one side by side: where they differ, the new one scores higher or did better in kula’s own questions', () => {
  const rooms: [string, any[], string, string][] = [
    // what fits, the old choice (the biggest), the new one
    ['2.6 GB', [real('qwen3-1.7b-q8', 2500), real('qwen3.5-2b', 2000), real('qwen3.5-0.8b', 1000), real('qwen3-0.6b-q8', 1200)], 'qwen3-1.7b-q8', 'qwen3.5-2b'],
    ['5.5 GB', [real('mistral-7b-v0.3', 5300), real('llama3.1-8b', 5400), real('qwen3.5-4b', 3600), real('qwen3-4b-q4', 3300)], 'llama3.1-8b', 'qwen3.5-4b'],
    ['1.3 GB', [real('qwen3-0.6b-q8', 1100), real('qwen3.5-0.8b', 1150), real('llama3.2-1b-q4', 1250)], 'llama3.2-1b-q4', 'qwen3-0.6b-q8'],
  ];
  for (const [room, ms, was, now] of rooms) {
    assert.equal(biggest(ms), was, room);
    assert.equal(byId(ms), now, room);
  }
  // 0.8B and 0.6B: near scores (16, 11), 17 against 20 right; the questions decide
  assert.ok(EXAM['qwen3-0.6b-q8'].right >= EXAM['qwen3.5-0.8b'].right + models.EXAM_GAP);
  // 2B and 1.7B: 21 against 23 is noise, the score stays
  assert.ok(EXAM['qwen3-1.7b-q8'].right - EXAM['qwen3.5-2b'].right < models.EXAM_GAP);
});

test('a model known to crawl is offered only when nothing quicker fits; an unknown speed is not held against one', () => {
  const ms = [real('qwen3.5-9b', 7000), real('qwen3.5-4b', 3600)];
  assert.equal(byId(ms, { tps: { 'qwen3.5-9b': 2.5, 'qwen3.5-4b': 8 } }), 'qwen3.5-4b');
  assert.equal(byId(ms, { tps: { 'qwen3.5-9b': 2.5, 'qwen3.5-4b': 1 } }), 'qwen3.5-9b');
  assert.equal(byId(ms), 'qwen3.5-9b');
});

test('without scores the order is the size, as before; a file of one’s own stands beside the scored ones by its size', () => {
  const plain = [model({ id: 'a', needMb: 10 }), model({ id: 'b', needMb: 30 }), model({ id: 'c', needMb: 20 })];
  assert.deepEqual(models.ranked(plain).map((m: any) => m.id), ['b', 'c', 'a']);
  const own = model({ id: 'own', needMb: 3000, catalog: false });
  assert.deepEqual(models.ranked([real('qwen3.5-0.8b', 1000), own, real('qwen3.5-4b', 3600), real('qwen3.5-2b', 2000)]).map((m: any) => m.id), ['qwen3.5-4b', 'own', 'qwen3.5-2b', 'qwen3.5-0.8b']);
});

test('a step up: a smaller model can be one, a bigger one that did no better is none', () => {
  const r = (id: string, mb: number) => real(id, mb);
  assert.equal(models.stepUp(r('llama3.1-8b', 5400), r('qwen3.5-4b', 3600)), true);
  assert.equal(models.stepUp(r('qwen3.5-4b', 3600), r('llama3.1-8b', 5400)), false);
  // 34 against 25, but 21 right against 23
  assert.equal(models.stepUp(r('qwen3-1.7b-q8', 2500), r('qwen3.5-2b', 2000)), false);
  assert.equal(models.stepUp(model({ needMb: 1000 }), model({ needMb: 1300 })), true);
  assert.equal(models.stepUp(model({ needMb: 1000 }), model({ needMb: 1200 })), false);
});

test('the cards say what a model is judged by, and that kula has not tried it when it has not', () => {
  const four = real('qwen3.5-4b', 3600), eight = real('llama3.1-8b', 5400);
  const { look, card } = branch();
  for (let i = 0; i < 4; i++) look(snap({ host: { name: 'mac', freeMb: 9000 }, models: [four, eight] }));
  const pick = card('models:pick:qwen3.5-4b');
  assert.ok(pick, 'no pick card for the 4B');
  assert.match(pick.title, /best model that fits/);
  assert.match(pick.why, /47 of 100 in kula's reading of public tests, 26 of 30 in kula's own questions/);
  const two = branch();
  for (let i = 0; i < 4; i++) two.look(snap({ host: { name: 'mac', freeMb: 9000 }, models: [eight] }));
  assert.match(two.card('models:pick:llama3.1-8b').why, /kula has not tried it itself/);
});

test('no card offers a download the disk here has no room for; one already here is still offered (2.1.2027)', async () => {
  const { KEEP_FREE_BYTES } = await import('../src/policy.ts');
  assert.equal(models.KEEP_DISK_MB * 1048576, KEEP_FREE_BYTES);   // the download's own rule
  const cur = model({ id: 'cur', name: 'Cur', needMb: 1500, size: 1e9 });
  const away = model({ id: 'away', name: 'Away', needMb: 3000, size: 3000 * 1048576, here: false });
  const near = (over: number | null, work = {}, ms = [cur, away], devices: any[] = []) =>
    snap({ host: { name: 'mac', freeMb: 9000, diskFreeMb: over == null ? null : 3000 + 512 + over }, models: ms, devices, work });
  const ids = (...looks: any[]) => { const b = branch(); for (const s of looks) for (let i = 0; i < 4; i++) b.look(s()); return b.b.view().suggestions.map((c: any) => c.id); };
  const on = { loaded: loaded('here', cur, [local]) };
  // nothing loaded
  assert.ok(ids(() => near(0)).includes('models:pick:away'));
  assert.ok(ids(() => near(null)).includes('models:pick:away'));   // a disk nobody could read stops nothing
  assert.deepEqual(ids(() => near(-1)), ['models:pick:cur']);
  // loaded here
  assert.ok(ids(() => near(0, on)).includes('models:bigger:away'));
  assert.deepEqual(ids(() => near(-1, on)), []);
  assert.ok(ids(() => near(-1, on, [cur, { ...away, here: true }])).includes('models:bigger:away'));
  // loaded on a phone only: it fetches onto its own disk
  const phone = { loaded: loaded('apart', cur, [{ id: 'p1', name: 'pixel', local: false, busy: false, tps: null, done: 0 }]) };
  assert.ok(ids(() => near(-1, phone, [cur, away], [dev()])).includes('models:bigger:away'));
  // photos came, nothing here sees them
  const eye = model({ id: 'eye', name: 'Eye', vision: true, here: false, size: 3000 * 1048576 });
  const photos = (n: number) => ({ photos: { n, unseen: n, at: AT } });
  assert.ok(ids(() => near(0, photos(1), [cur, eye])).includes('models:vision:eye'));
  assert.ok(!ids(() => near(-1, photos(1), [cur, eye])).includes('models:vision:eye'));
});

test('a download card that shows stays while the free disk wobbles a little under the line', () => {
  const away = model({ id: 'away', name: 'Away', needMb: 3000, size: 3000 * 1048576, here: false });
  const { look, card } = branch();
  const at = (free: number) => snap({ host: { name: 'mac', freeMb: 9000, diskFreeMb: free }, models: [away] });
  for (let i = 0; i < 4; i++) look(at(3512));
  for (let i = 0; i < 8; i++) look(at(3450));
  assert.ok(card('models:pick:away'), 'within SLACK it stays');
  for (let i = 0; i < 8; i++) look(at(3000));
  assert.equal(card('models:pick:away'), undefined);
});

test('unused: with the disk nearly full, the biggest model not used for a month; never one still needed (2.1.2027)', () => {
  const DAY = 86_400_000;
  const NOW = 100 * DAY;
  const old = (days: number) => NOW - days * DAY;
  const a = model({ id: 'a', name: 'A', file: 'a.gguf', size: 2e9, unusedSince: old(45) });
  const b = model({ id: 'b', name: 'B', file: 'b.gguf', size: 1e9, unusedSince: old(40) });
  const c = model({ id: 'c', name: 'C', file: 'c.gguf', size: 3e9, unusedSince: old(3) });
  const got = (o: Record<string, any> = {}, ms = [a, b, c]) => {
    let t = NOW;
    const br = models.create({ now: () => t, load: <T,>(f: T): T => f, save: () => {}, emit: () => {}, peek: () => null } as any);
    for (let i = 0; i < 4; i++) { t += 5000; const s = snap({ host: { name: 'mac', freeMb: 8000, diskFreeMb: 4000 }, models: ms, ...o }); s.at = t; br.observe(s, null); }
    return br.view().suggestions.filter((x: any) => x.id.startsWith('models:unused:'));
  };
  const [card, more] = got();
  assert.equal(card.id, 'models:unused:a');
  assert.equal(more, undefined);
  assert.deepEqual(card.action, { do: 'open', panel: 'models' });   // it opens the list, it never deletes
  assert.match(card.title, /^A takes 1\.9 GB and was not used for 45 days$/);
  const id = (o?: any, ms?: any) => got(o, ms)[0]?.id;
  assert.equal(id({ host: { name: 'mac', freeMb: 8000, diskFreeMb: 9000 } }), undefined);   // room enough
  assert.equal(id({ host: { name: 'mac', freeMb: 8000, diskFreeMb: null } }), undefined);   // nobody could say
  assert.equal(id({ work: { loaded: loaded('here', a, [local]) } }), 'models:unused:b');
  assert.equal(id({ projects: [{ id: 'p', state: 'waiting', model: 'a', peers: [] }] }), 'models:unused:b');
  assert.equal(id({ projects: [{ id: 'p', state: 'done', model: 'a', peers: [] }] }), 'models:unused:a');
  assert.equal(id({}, [{ ...a, unusedSince: null }, c]), undefined);      // kula cannot say
  assert.equal(id({}, [{ ...a, catalog: false }, c]), undefined);         // the person's own file: not to be had again
  assert.equal(id({}, [a]), undefined);                                   // the only one here
});
