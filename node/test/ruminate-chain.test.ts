// Thinking in circles, the whole way (19.11.2026, DECISION-rumination ACCEPTANCE): the page's chat
// server (startUi) with the real GodsEye and its real branches, an engine whose split cluster is a
// fake streaming a synthetic rumination (test/fixtures/ruminate-text.ts, never a person's chat).
// The stream says `rum`; GET brain has the models:circling card at weight 3; brain/apply stops the
// answer (200), which ends as a stop with no error; the card is gone at the next look; and neither
// the brain's JSON nor the snapshot holds a word of the text.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'kula-ruminate-'));
process.env.KULA_NODE_HOME = HOME;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const { startUi } = await import('../src/ui/server.ts');
const { Engine } = await import('../src/ui/engine.ts');
const { ChatStore } = await import('../src/ui/store.ts');
const { ShareHere } = await import('../src/ui/sharehere.ts');
const { ProjectRunner, ProjectStore } = await import('../src/ui/projects.ts');
const { kulaSnapshot } = await import('../src/ui/godseye-feed.ts');
const { GodsEye } = await import('../src/godseye/index.ts');
const { createIdentity } = await import('../src/tls.ts');
const { rumination, pieces } = await import('./fixtures/ruminate-text.ts');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));
const tmp = () => fs.mkdtempSync(path.join(HOME, 'x-'));
const origin = (port: number) => ({ origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' });

const MODEL = { id: 'q4', name: 'Qwen3.5 4B', file: 'q4.gguf', size: 2.7e9 };
const MARK = 'Quorvexil';   // a made-up word in the question: it must never reach the brain

/** an engine with a split "loaded" whose cluster streams `text` slowly until it is stopped; on a stop
 *  it throws (throwOnStop: the device answered the stop with an error) or returns what came */
function engineStreaming(text: string, throwOnStop: boolean) {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'models'));
  const engine = new Engine({ peersFile: path.join(dir, 'peers.json'), modelDirs: [path.join(dir, 'models')], identity: createIdentity('mac'), llama: null, probeMs: 1500 });
  const devices = [
    { id: 'local', name: 'mac', local: true, busy: true, tps: null, done: 0 },
    { id: 'p1', name: 'pixel', local: false, busy: true, tps: null, done: 0 },
  ];
  const seen = { stopped: false };
  const cluster = {
    devices, skipped: [], stamped: [],
    async chat(_wire: unknown, onToken: (t: string) => void, o: { signal?: AbortSignal } = {}) {
      const t0 = Date.now();
      let n = 0, out = '';
      for (const p of pieces(text, 6)) {
        if (o.signal?.aborted) {
          seen.stopped = true;
          if (throwOnStop) throw new Error('the split stopped: stream closed');
          return { text: out, tokens: n, ms: Date.now() - t0, firstMs: 1, tps: 0, device: 'mac', stopped: true };
        }
        onToken(p); out += p; n++;
        // fast up to well before the 600-word floor, then slowly, so a tap can land mid-answer
        if (n < 400) await tick(); else await sleep(2);
      }
      return { text: out, tokens: n, ms: Date.now() - t0, firstMs: 1, tps: 10, device: 'mac' };
    },
    async batch() { return []; },
    async close() {},
  };
  const e = engine as any;
  e.cluster = cluster;
  e.loaded = { mode: 'split', model: { ...MODEL }, ctx: 4096, devices, since: Date.now(), parts: [{ id: 'local', name: 'mac', local: true, mb: 1500, layers: 15 }, { id: 'p1', name: 'pixel', local: false, mb: 1700, layers: 17 }] };
  return { engine, seen };
}

/** the SSE events of a response, one by one */
async function* events(res: Response): AsyncGenerator<any> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (line.startsWith('data: ')) yield JSON.parse(line.slice(6));
    }
  }
}

test('a split answer going in circles: rum on the stream, a weight-3 card, apply stops it as a stop, the card goes, no word reaches the brain', async () => {
  const names: string[] = [];
  const text = `<think>${rumination(4000, 11, names)}</think>The answer.`;
  const { engine, seen } = engineStreaming(text, true);
  const store = new ChatStore(path.join(tmp(), 'chats'));
  const projects = new ProjectRunner(engine, store, new ProjectStore(path.join(tmp(), 'projects.json')), { awake: false });
  const eye = new GodsEye({ snapshot: () => kulaSnapshot(engine, projects), dir: tmp(), everyMs: 3_600_000 } as any);
  const share = new ShareHere({ port: 50996, settingFile: path.join(tmp(), 'anchor.json'), start: async () => { throw new Error('no sharing in this test'); }, awake: () => ({ how: 'test', stop() {} }) as any, netCategories: async () => null });
  const ui = await startUi({ port: 0, engine, eye, projects, share, store, token: 'kula-' + 'ab'.repeat(20) } as any);
  const api = (r: string) => `${ui.url}api/${r}`;
  const words = [MARK, ...names].map((w) => w.toLowerCase());
  const leaks = (s: string) => { const l = s.toLowerCase(); return words.filter((w) => l.includes(w)); };
  try {
    const res = await fetch(api('chat'), { method: 'POST', headers: { 'content-type': 'application/json', ...origin(ui.port) }, body: JSON.stringify({ messages: [{ role: 'user', content: `how tall is ${MARK}?` }], maxTokens: 16000 }) });
    assert.equal(res.status, 200);
    let rum: any = null, done: any = null, applied = false, before: any = null;
    for await (const ev of events(res)) {
      if (ev.error) assert.fail(`the chat failed: ${ev.error}`);
      if (ev.rum && !rum) {
        rum = ev.rum;
        assert.deepEqual(Object.keys(ev.rum).sort(), ['reuse', 'words'], 'numbers only on the stream');
        assert.ok(rum.words >= 600 && rum.reuse >= 0.2, JSON.stringify(rum));
        // the brain's next look: the card, at weight 3, in a split
        eye.tick();
        const raw = await (await fetch(api('brain'), { headers: origin(ui.port) })).text();
        assert.deepEqual(leaks(raw), [], 'a word of the text in GET brain');
        const snapJson = JSON.stringify(kulaSnapshot(engine, projects));
        assert.deepEqual(leaks(snapJson), [], 'a word of the text in the snapshot');
        const snap = JSON.parse(snapJson);
        assert.equal(snap.work.answering.circling, true);
        assert.equal(snap.work.answering.model, 'q4');
        assert.equal(snap.work.loaded.mode, 'split');
        const card = JSON.parse(raw).cards.find((c: any) => c.id === 'models:circling:q4');
        assert.ok(card, `no circling card: ${JSON.parse(raw).cards.map((c: any) => c.id)}`);
        assert.equal(card.weight, 3);
        assert.equal(card.kind, 'warn');
        assert.equal(card.change, true);
        assert.equal(card.confirm, false);
        assert.equal(card.does, 'Stops the answer being written now; what it wrote stays on the page; no undo: ask again.');
        assert.deepEqual(card.action, { do: 'stop', answer: snap.work.answering.since });
        before = card;
        const r = await fetch(api('brain/apply'), { method: 'POST', headers: { 'content-type': 'application/json', ...origin(ui.port) }, body: JSON.stringify({ id: card.id, action: card.action }) });
        const body = await r.json();
        assert.equal(r.status, 200, JSON.stringify(body));
        assert.deepEqual(leaks(JSON.stringify(body)), []);
        applied = true;
      }
      if (ev.done) done = ev;
    }
    assert.ok(rum, 'no rum event on the stream');
    assert.ok(applied && before);
    assert.ok(done, 'no done event');
    assert.equal(done.stopped, true);
    assert.equal(done.circled, true);
    assert.equal('looped' in done, false, 'a stop, not a loop');
    assert.ok(seen.stopped, 'the cluster was asked to stop');
    assert.equal(engine.loops().n, 0, 'not counted as a loop');
    // the next look: no answer, no card (and not only hidden: the branch no longer says it)
    eye.tick();
    const v = await (await fetch(api('brain'), { headers: origin(ui.port) })).json();
    assert.equal(v.cards.some((c: any) => c.id.startsWith('models:circling')), false, 'the card is still there');
    const branch = v.branches.find((b: any) => b.id === 'models');
    assert.equal((branch.suggestions ?? []).some((c: any) => c.id.startsWith('models:circling')), false);
    assert.equal(kulaSnapshot(engine, projects).work.answering, null);
    assert.deepEqual(leaks(JSON.stringify(v)), []);
    // a second stop of the same answer: it is over already
    const again = await fetch(api('brain/apply'), { method: 'POST', headers: { 'content-type': 'application/json', ...origin(ui.port) }, body: JSON.stringify({ id: before.id, action: before.action }) });
    assert.equal(again.status, 404, 'the card is gone');
  } finally { await ui.close(); eye.stop(); await engine.close(); }
});

test('the engine: stopAnswer ends only that answer, as a stop with what came; a device that returns on the stop is the same; other uses are not "answering"', async () => {
  const names: string[] = [];
  const text = `<think>${rumination(4000, 13, names)}</think>The answer.`;
  const { engine } = engineStreaming(text, false);
  try {
    assert.equal(engine.answering(), null);
    assert.equal(engine.stopAnswer(123), false, 'no such answer');
    let circles = 0, got = '';
    const p = engine.chat([{ role: 'user', content: 'q' }], (t) => { got += t; }, { use: 'chat', onCircle: (r) => { circles++; assert.ok(r.circling && r.thinking); } });
    while (!circles) await sleep(5);
    const a = engine.answering()!;
    assert.ok(a && a.circling && a.thinkWords >= 600 && a.reuse >= 0.2, JSON.stringify(a));
    assert.deepEqual(Object.keys(a).sort(), ['circling', 'model', 'reuse', 'since', 'thinkMs', 'thinkWords']);
    assert.equal(engine.stopAnswer(a.since + 1), false, 'another start time: not this one');
    assert.equal(engine.stopAnswer(a.since), true);
    const r = await p;
    assert.equal(r.stopped, true);
    assert.equal(r.circled, true);
    assert.equal(r.looped, undefined);
    assert.ok(r.text.length > 0 && text.startsWith(r.text), 'what came so far');
    assert.equal(engine.answering(), null);
    assert.equal(engine.loops().n, 0);
    // an answer for /v1 (use 'api') thinks too, but the brain's stop is the page's only
    let apiCircles = 0;
    const q = engine.chat([{ role: 'user', content: 'q' }], () => {}, { use: 'api', onCircle: () => { apiCircles++; } });
    while (!apiCircles) await sleep(5);
    assert.equal(engine.answering(), null, 'an api answer is not the page\'s');
    const ac = (engine as any).live as Map<AbortController, unknown>;
    for (const c of ac.keys()) c.abort();
    const rq = await q;
    assert.equal(rq.stopped, true);
  } finally { await engine.close(); }
});

// verdict 19.11.2026: a split that loses a device mid-answer goes on in a nested chat; the attempt
// before it must leave `live` then, or answering() names its frozen guard and stopAnswer aborts
// only that dead attempt while the nested one keeps writing
test('the engine: after a split lost a device mid-answer, answering() and stopAnswer are the going-on answer\'s', async () => {
  const names: string[] = [];
  const text = `<think>${rumination(4000, 17, names)}</think>The answer.`;
  const all = pieces(text, 6);
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'models'));
  const engine = new Engine({ peersFile: path.join(dir, 'peers.json'), modelDirs: [path.join(dir, 'models')], identity: createIdentity('mac'), llama: null, probeMs: 1500 });
  const devices = [
    { id: 'local', name: 'mac', local: true, busy: true, tps: null, done: 0 },
    { id: 'p1', name: 'pixel', local: false, busy: true, tps: null, done: 0 },
  ];
  let calls = 0;
  let drop!: () => void;
  const dropped = new Promise<void>((r) => { drop = r; });
  const cluster = {
    devices, skipped: [], stamped: [],
    async chat(_wire: unknown, onToken: (t: string) => void, o: { signal?: AbortSignal } = {}) {
      const call = ++calls;
      const t0 = Date.now();
      let n = 0, out = '';
      // the going-on attempt streams the prefill once more first, as llama.cpp b11157 does
      for (const p of all) {
        if (o.signal?.aborted) return { text: out, tokens: n, ms: Date.now() - t0, firstMs: 1, tps: 0, device: 'mac', stopped: true };
        onToken(p); out += p; n++;
        // the first attempt: 60 pieces of thinking, then the phone drops out (not an abort)
        if (call === 1 && n === 60) { await dropped; throw new Error('rpc: connection reset by the phone'); }
        if (n < 400) await tick(); else await sleep(2);
      }
      return { text: out, tokens: n, ms: Date.now() - t0, firstMs: 1, tps: 10, device: 'mac' };
    },
    async batch() { return []; },
    async close() {},
  };
  const e = engine as any;
  e.cluster = cluster;
  e.loaded = { mode: 'split', model: { ...MODEL }, ctx: 4096, devices, since: Date.now(), parts: [{ id: 'local', name: 'mac', local: true, mb: 1500, layers: 15 }, { id: 'p1', name: 'pixel', local: false, mb: 1700, layers: 17 }] };
  e.recoverSplit = async () => 'pixel';   // the phone is gone; the model stays loaded on what is left
  try {
    let got = '';
    const p = engine.chat([{ role: 'user', content: 'q' }], (t) => { got += t; }, { use: 'chat' });
    while (calls < 1 || !engine.answering()) await sleep(2);
    const outer = engine.answering()!.since;
    await sleep(5);   // the going-on answer starts later, so its since differs
    drop();
    while (calls < 2) await sleep(2);
    let a = engine.answering();
    while (!a || a.since === outer) {
      // the bug: the first attempt stays "thinking" forever, so this would never change
      if (Date.now() - outer > 5000) assert.fail(`answering() still names the dropped attempt: ${JSON.stringify(a)}`);
      await sleep(2); a = engine.answering();
    }
    assert.ok(a.since > outer, 'the going-on answer started after the dropped attempt');
    assert.equal(engine.stopAnswer(outer), false, 'the dropped attempt is over: nothing of it to stop');
    assert.equal(engine.stopAnswer(a.since), true);
    const r = await p;
    assert.equal(r.stopped, true, 'the going-on answer ended as a stop');
    assert.ok(r.text.length > 0 && text.startsWith(r.text), 'what came so far, prefill once');
    assert.equal(got, r.text, 'the page saw the same text, the prefill not twice');
    assert.ok(r.text.length < text.length, 'stopped before the end');
    assert.equal(engine.answering(), null);
    assert.equal((engine as any).live.size, 0, 'nothing left in live');
  } finally { await engine.close(); }
});
