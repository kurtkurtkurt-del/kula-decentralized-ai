// The connect sheet's questions (src/ui/static/wizard.js, the same module the page imports):
// where it starts, the cable way driven by what GET cable says, the wi-fi way with its error
// branches (unreachable → "this network keeps devices apart" → cable or hotspot), the model
// order and the mode cards. Then the engine's discover (what GET discover answers) with a
// fake mdns browser: names and addresses, never a secret.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import net from 'node:net';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'kula-wiz-home-'));
process.env.KULA_NODE_HOME = HOME;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const brain = await import('../src/godseye/branches/models.ts');
const wiz = await import('../src/ui/static/wizard.js');
const { Engine } = await import('../src/ui/engine.ts');
const { writePeers, readPeers } = await import('../src/peers.ts');
const { startGateServer } = await import('../src/gate.ts');

const SERIAL = 'R3CY10FLZLB';
const dev = (o: Record<string, unknown> = {}) => ({ serial: SERIAL, name: 'SM S936B', model: 'SM S936B', state: 'device', help: null, installed: true, peer: null, job: null, ...o });
const view = (devices: unknown[], o: Record<string, unknown> = {}) => ({ adb: true, help: null, error: null, devices, ...o });
const job = (step: string, o: Record<string, unknown> = {}) => ({ step, lines: ['forwarding a port on this computer to the phone'], error: null, peerId: null, needCode: step === 'code', busy: !['code', 'paired', 'error'].includes(step), ...o });

// ---------- where it starts

test('start: a load running, a model loaded (by itself or opened), a phone that answers, else the first question', () => {
  const phone = { id: 'p', name: 'pixel', reach: { ok: true } };
  assert.equal(wiz.startStep({ peers: [], status: null }), 'how');
  assert.equal(wiz.startStep({ peers: [{ ...phone, reach: { ok: false, reason: 'connect timeout' } }], status: null }), 'how');
  assert.equal(wiz.startStep({ peers: [{ ...phone, reach: null }], status: null }), 'how');
  assert.equal(wiz.startStep({ peers: [phone], status: { loaded: null, loading: null } }), 'model');
  assert.equal(wiz.startStep({ peers: [phone], status: { loaded: { mode: 'phone' }, loading: null } }), 'done');
  assert.equal(wiz.startStep({ peers: [phone], status: { loaded: { mode: 'phone' }, loading: null }, explicit: true }), 'model');
  assert.equal(wiz.startStep({ peers: [], status: { loaded: null, loading: { model: 'x' } } }), 'load');
  // the last way is remembered and shown, the walk still starts at the question
  const w = wiz.initial('wifi');
  assert.equal(w.step, 'how');
  assert.equal(w.way, 'wifi');
});

test('dots: seven stages, every step sits in one', () => {
  assert.equal(wiz.STAGES.length, 7);
  for (const [step, stage] of [['how', 0], ['cable-plug', 1], ['wifi-list', 1], ['cable-code', 2], ['wifi-apart', 2], ['connected', 2], ['model', 3], ['mode', 4], ['pick', 5], ['load', 6]] as const) assert.equal(wiz.stageOf(step), stage, step);
});

// ---------- the cable

test('cable: no adb, nothing plugged, unauthorized, not installed, offline: all on "plug the phone in" with the reason', () => {
  assert.deepEqual(wiz.cableState(null), { step: 'cable-plug', problem: 'looking' });
  assert.equal(wiz.cableState({ adb: false, help: 'get adb', devices: [] }).problem, 'no-adb');
  assert.equal(wiz.cableState(view([])).problem, 'none');
  assert.equal(wiz.cableState(view([], { error: 'adb devices: boom' })).problem, 'adb-error');
  const un = wiz.cableState(view([dev({ state: 'unauthorized', help: 'allow USB debugging' })]));
  assert.equal(un.step, 'cable-plug');
  assert.equal(un.problem, 'unauthorized');
  assert.equal(wiz.cableState(view([dev({ installed: false })])).problem, 'not-installed');
  assert.equal(wiz.cableState(view([dev({ state: 'offline' })])).problem, 'offline');
  // a paired phone that is unplugged is no phone on the cable
  assert.equal(wiz.cableState(view([dev({ state: 'unplugged', peer: { id: 'cable:x', name: 'x' } })])).problem, 'none');
});

test('cable: plugged in → use by itself → sharing → the code → connected; unplugged on the way goes back', () => {
  let w = wiz.next(wiz.initial(), { type: 'way', way: 'cable' });
  assert.equal(w.step, 'cable-plug');
  assert.equal(w.way, 'cable');
  w = wiz.next(w, { type: 'cable', view: view([]) });
  assert.equal(w.step, 'cable-plug');
  w = wiz.next(w, { type: 'cable', view: view([dev({ state: 'unauthorized' })]) });
  assert.equal(w.step, 'cable-plug');
  // allowed: a ready phone with no job yet → the page presses "use" itself
  const ready = view([dev()]);
  assert.equal(wiz.cableState(ready).use, true);
  w = wiz.next(w, { type: 'cable', view: ready });
  assert.equal(w.step, 'cable-share');
  assert.equal(w.serial, SERIAL);
  w = wiz.next(w, { type: 'used', serial: SERIAL });
  assert.deepEqual(w.used, [SERIAL]);
  w = wiz.next(w, { type: 'cable', view: view([dev({ job: job('waiting') })]) });
  assert.equal(w.step, 'cable-share');
  assert.equal(wiz.cableState(view([dev({ job: job('waiting') })]), SERIAL, w.used).busy, true);
  w = wiz.next(w, { type: 'cable', view: view([dev({ job: job('code') })]) });
  assert.equal(w.step, 'cable-code');
  // a wrong code: still the code step, with the error
  w = wiz.next(w, { type: 'cable', view: view([dev({ job: job('code', { error: 'the phone said no: bad proof' }) })]) });
  assert.equal(w.step, 'cable-code');
  assert.match(w.error, /bad proof/);
  // pairing, then paired
  assert.equal(wiz.cableState(view([dev({ job: job('pairing', { busy: true }) })]), SERIAL, w.used).step, 'cable-code');
  w = wiz.next(w, { type: 'cable', view: view([dev({ job: job('paired', { peerId: `cable:${SERIAL}` }) })]) });
  assert.equal(w.step, 'connected');
  assert.equal(w.peerId, `cable:${SERIAL}`);
  // once connected, adb's news no longer moves the walk
  assert.equal(wiz.next(w, { type: 'cable', view: view([]) }).step, 'connected');
  w = wiz.next(w, { type: 'continue' });
  assert.equal(w.step, 'model');
  assert.equal(wiz.back(w), 'connected');

  // unplugged while it was sharing: back to "plug the phone in"
  let u = wiz.next(wiz.initial(), { type: 'way', way: 'cable' });
  u = wiz.next(u, { type: 'cable', view: view([dev({ job: job('waiting') })]) });
  assert.equal(u.step, 'cable-share');
  u = wiz.next(u, { type: 'cable', view: view([]) });
  assert.equal(u.step, 'cable-plug');
});

test('cable: an old error is tried again once by itself; a new one waits for "try again"; a phone that knew us connects at once', () => {
  const failed = view([dev({ job: job('error', { error: 'the phone did not start sharing within a minute' }) })]);
  assert.equal(wiz.cableState(failed, SERIAL, []).use, true);
  const s = wiz.cableState(failed, SERIAL, [SERIAL]);
  assert.equal(s.step, 'cable-share');
  assert.equal(s.retry, true);
  assert.match(s.error, /within a minute/);
  const known = wiz.next(wiz.next(wiz.initial(), { type: 'way', way: 'cable' }), { type: 'cable', view: view([dev({ job: job('paired', { peerId: 'cable:R3' }) })]) });
  assert.equal(known.step, 'connected');
  // the phone this walk is about wins over another one plugged in later
  const two = view([dev({ serial: 'A1', state: 'unauthorized' }), dev({ serial: 'B2' })]);
  assert.equal(wiz.cableState(two).serial, 'B2');
  assert.equal(wiz.cableState(two, 'A1').problem, 'unauthorized');
  // back from any cable step is the first question
  for (const step of ['cable-plug', 'cable-share', 'cable-code']) assert.equal(wiz.back({ ...wiz.initial(), step }), 'how');
});

test('the "+" for a photo (W.vision): model, then the load on this computer; back from the load is the model', () => {
  let w = { ...wiz.initial(), chat: true, vision: true, step: 'model' };
  w = wiz.next(w, { type: 'model', id: 'smolvlm-500m' });
  w = wiz.next(w, { type: 'mode', mode: 'here' });
  assert.equal(w.step, 'load');
  assert.equal(w.mode, 'here');
  assert.equal(wiz.back(w), 'model');
  assert.equal(wiz.back({ ...w, vision: false }), 'mode');
});

// ---------- wi-fi

const FOUND = { name: 'pixel', host: '192.168.1.33', port: 50551, kind: 'phone', v: 'rpc7', paired: null };

test('wi-fi: share on → phones on this network → one picked → the code → connected', () => {
  let w = wiz.next(wiz.initial(), { type: 'way', way: 'wifi' });
  assert.equal(w.step, 'wifi-share');
  assert.equal(wiz.next(w, { type: 'pick', found: FOUND }).step, 'wifi-share'); // not before "it's on"
  w = wiz.next(w, { type: 'share-on' });
  assert.equal(w.step, 'wifi-list');
  w = wiz.next(w, { type: 'pick', found: FOUND });
  assert.equal(w.step, 'wifi-code');
  assert.deepEqual(w.found, FOUND);
  assert.equal(wiz.back(w), 'wifi-list');
  // a wrong code stays on the code step and says why
  w = wiz.next(w, { type: 'pair-failed', error: 'the phone said no: bad pin proof' });
  assert.equal(w.step, 'wifi-code');
  assert.match(w.error, /bad pin/);
  w = wiz.next(w, { type: 'paired', peerId: '192.168.1.33:50551' });
  assert.equal(w.step, 'connected');
  assert.equal(w.error, null);
  assert.equal(wiz.back(w), 'wifi-list');
  // not in the list: the address typed by hand
  const t = wiz.next({ ...wiz.initial('wifi'), step: 'wifi-list' }, { type: 'type-address' });
  assert.equal(t.step, 'wifi-code');
  assert.equal(t.found, null);
  assert.equal(t.typed, true);
});

test('wi-fi: unreachable → "this network keeps devices apart" → the cable, or the hotspot and back to the list', () => {
  for (const error of ['cannot reach 192.168.1.33:50551: connect EHOSTUNREACH 192.168.1.33:50551', 'cannot reach 10.0.0.5:50551: connect timeout', 'connect ETIMEDOUT', 'connect ENETUNREACH']) {
    assert.equal(wiz.pairError(error), 'isolated', error);
    const w = wiz.next({ ...wiz.initial('wifi'), step: 'wifi-code', found: FOUND }, { type: 'pair-failed', error });
    assert.equal(w.step, 'wifi-apart', error);
    assert.equal(wiz.back(w), 'wifi-code');
  }
  assert.equal(wiz.pairError('cannot reach 192.168.1.33:50551: connect ECONNREFUSED 192.168.1.33:50551'), 'closed');
  assert.equal(wiz.pairError('the code is the 16 letters and digits after "code" on the phone'), 'code');
  assert.equal(wiz.pairError('the certificate does not match what the phone shows: not pairing'), 'code');
  assert.equal(wiz.pairError('something else'), 'other');
  const apart = { ...wiz.initial('wifi'), step: 'wifi-apart', found: FOUND };
  const cable = wiz.next(apart, { type: 'use-cable' });
  assert.equal(cable.step, 'cable-plug');
  assert.equal(cable.way, 'cable');
  let h = wiz.next(apart, { type: 'hotspot' });
  assert.equal(h.step, 'hotspot');
  assert.equal(wiz.back(h), 'wifi-apart');
  h = wiz.next(h, { type: 'on-hotspot' });
  assert.equal(h.step, 'wifi-list');
});

test('wi-fi: a phone paired before is checked, not asked for a code; gone → apart, forgot us → a new code', () => {
  const paired = { ...FOUND, paired: 'w1' };
  let w = wiz.next({ ...wiz.initial('wifi'), step: 'wifi-list' }, { type: 'pick', found: paired });
  assert.equal(w.step, 'wifi-check');
  assert.equal(wiz.next(w, { type: 'reached', peerId: 'w1' }).step, 'connected');
  assert.equal(wiz.next(w, { type: 'pair-failed', error: 'connect EHOSTUNREACH' }).step, 'wifi-apart');
  const again = wiz.next(w, { type: 'pair-failed', error: 'not paired' });
  assert.equal(again.step, 'wifi-code');
  assert.equal(again.found.paired, null);
  assert.equal(wiz.back(w), 'wifi-list');
});

test('back and "connect another device" from the model, mode and load steps', () => {
  const returning = { ...wiz.initial('cable'), step: 'model' };
  assert.equal(wiz.back(returning), 'how');
  let w = wiz.next(returning, { type: 'model', id: 'qwen3-0.6b' });
  assert.equal(w.step, 'mode');
  assert.equal(w.model, 'qwen3-0.6b');
  assert.equal(wiz.back(w), 'model');
  w = wiz.next(w, { type: 'mode', mode: 'phone' });
  assert.equal(w.step, 'pick');
  assert.equal(w.mode, 'phone');
  assert.equal(wiz.back(w), 'mode');
  // phone takes exactly one device
  assert.equal(wiz.next(w, { type: 'picked', ids: [] }).step, 'pick');
  assert.equal(wiz.next(w, { type: 'picked', ids: ['p', 'q'] }).step, 'pick');
  w = wiz.next(w, { type: 'picked', ids: ['p'] });
  assert.equal(w.step, 'load');
  assert.deepEqual(w.picked, ['p']);
  assert.equal(wiz.back(w), 'pick');
  // "this computer" asks for no devices
  const here = wiz.next({ ...w, step: 'mode' }, { type: 'mode', mode: 'here' });
  assert.equal(here.step, 'load');
  assert.equal(wiz.back(here), 'mode');
  for (const m of ['apart', 'split']) assert.equal(wiz.next({ ...w, step: 'mode' }, { type: 'mode', mode: m }).step, 'pick', m);
  assert.equal(wiz.next(w, { type: 'load-failed', error: 'too big' }).step, 'load');
  assert.equal(wiz.next(w, { type: 'loaded' }).step, 'done');
  const again = wiz.next(w, { type: 'another' });
  assert.equal(again.step, 'how');
  assert.equal(again.way, 'cable');
  assert.equal(again.model, null);
  assert.equal(wiz.back({ ...wiz.initial(), step: 'how' }), null);
  assert.equal(wiz.next({ ...wiz.initial(), step: 'how' }, { type: 'back' }).step, 'how');
});

// ---------- model and mode

const MODELS = [
  { id: 'a', name: 'A', file: 'a.gguf', size: 4e8, catalog: true, here: false, needMb: 900 },
  { id: 'b', name: 'B', file: 'b.gguf', size: 2e9, catalog: true, here: true, needMb: 2600 },
  { id: 'local:c.gguf', name: 'c', file: 'c.gguf', size: 1e9, catalog: false, here: true, needMb: 1400 },
  { id: 'd', name: 'D', file: 'd.gguf', size: 9e9, catalog: true, here: false, needMb: 9800 },
];

test('models: what the phone has loaded first, then the catalog, then files only here; fits on the phone', () => {
  const phone = { id: 'p', name: 'pixel', ram: 3000, holds: 'b.gguf', reach: { ok: true } };
  const rows = wiz.modelRows(MODELS, phone);
  assert.deepEqual(rows.map((m: any) => m.id), ['b', 'a', 'd', 'local:c.gguf']);
  assert.equal(rows[0].onPhone, true);
  assert.deepEqual(rows[0].fit, ['tight', 'tight on pixel']);
  assert.deepEqual(rows[1].fit, ['yes', 'fits on pixel']);
  assert.deepEqual(rows[2].fit, ['no', 'too big for pixel']);
  assert.ok(!('i' in rows[0]));
  // a phone that said nothing: no fit, the catalog order
  assert.deepEqual(wiz.modelRows(MODELS, { id: 'p', name: 'p', ram: null, holds: null }).map((m: any) => [m.id, m.fit, m.onPhone]), [['a', null, false], ['b', null, false], ['d', null, false], ['local:c.gguf', null, false]]);
});

test('modes: on the phone first and recommended; each card that cannot work says why', () => {
  const phone = { id: 'p', name: 'pixel', reach: { ok: true }, far: false };
  const by = (cards: any[]) => Object.fromEntries(cards.map((c) => [c.mode, c]));
  let c = by(wiz.modeCards({ model: MODELS[0], phone, peers: [phone], llama: true }));
  assert.deepEqual(wiz.modeCards({ model: MODELS[0], phone, peers: [phone], llama: true }).map((x: any) => x.mode), ['phone', 'here', 'apart', 'split']);
  assert.ok(c.phone.recommended && !c.phone.disabled && !c.here.disabled && !c.apart.disabled && !c.split.disabled);
  c = by(wiz.modeCards({ model: MODELS[0], phone, peers: [phone], llama: false }));
  assert.match(c.here.why, /not ready to run models yet/);
  assert.match(c.split.why, /not ready to run models yet/);
  assert.match(c.apart.why, /second phone/);
  assert.equal(c.phone.disabled, false);
  c = by(wiz.modeCards({ model: MODELS[2], phone, peers: [phone], llama: true }));
  assert.match(c.phone.why, /only on this computer/);
  assert.match(c.apart.why, /only on this computer/);
  assert.equal(c.here.disabled, false);
  c = by(wiz.modeCards({ model: MODELS[0], phone: null, peers: [], llama: true }));
  assert.match(c.phone.why, /connect a phone/);
  assert.match(c.split.why, /connect a phone/);
  c = by(wiz.modeCards({ model: MODELS[0], phone: { ...phone, far: true }, peers: [phone], llama: true }));
  assert.match(c.split.why, /relay/);
  // which devices a load asks for
  const other = { id: 'q', name: 'tab', reach: { ok: true }, far: true };
  const off = { id: 'r', name: 'old', reach: { ok: false } };
  assert.deepEqual(wiz.loadPeers('phone', phone, [phone, other, off]), ['p']);
  assert.deepEqual(wiz.loadPeers('here', phone, [phone]), []);
  assert.deepEqual(wiz.loadPeers('apart', phone, [phone, other, off]), ['p', 'q']);
  assert.deepEqual(wiz.loadPeers('split', phone, [other, off, phone]), ['p']);
  // the phone: the one just connected, the one from last time, else the first that answers
  assert.equal(wiz.choosePhone([off, other, phone], ['p']).id, 'p');
  assert.equal(wiz.choosePhone([off, other, phone], ['r']).id, 'q');
  assert.equal(wiz.choosePhone([off], []), null);
});

// ---------- the devices step

const READY = (ms = 40) => ({ ok: true, ms });
const P = {
  pixel: { id: 'p1', name: 'pixel 8', far: false, cable: null, ram: 3000, reach: READY(30), holds: null },
  tabW: { id: 't-wifi', name: 'Galaxy Tab S9', far: false, cable: null, ram: 6000, reach: { ok: false, reason: 'connect timeout' }, holds: null },
  tabC: { id: 't-cable', name: 'SAMSUNG Galaxy Tab S9', far: false, cable: { serial: 'X', plugged: true }, ram: 6000, reach: READY(8), holds: 'a.gguf' },
  old: { id: 'o1', name: 'old phone', far: false, cable: null, ram: 500, reach: READY(90), holds: null },
  far: { id: 'f1', name: 'far phone', far: true, cable: null, ram: 8000, reach: READY(200), holds: null },
  busy: { id: 'b1', name: 'busy phone', far: false, cable: null, ram: 8000, reach: { ok: false, reason: 'busy: in use by another computer' }, holds: null },
  never: { id: 'n1', name: 'never checked', far: false, cable: null, ram: null, reach: null, holds: null },
};
const ALL = Object.values(P);

test('devices: one entry per physical device; the cable and wi-fi rows of one tablet are one, sent by the route that answers', () => {
  const e = wiz.deviceEntries(ALL);
  assert.equal(e.length, 6);
  const tab = e.find((x: any) => x.ids.includes('t-wifi'));
  assert.deepEqual(tab.ids.sort(), ['t-cable', 't-wifi']);
  assert.equal(tab.id, 't-cable');                        // the cable answers: the load uses it
  assert.deepEqual(tab.via, ['cable', 'wi-fi']);
  assert.equal(tab.state, 'ready');
  assert.equal(tab.holds, 'a.gguf');
  assert.equal(tab.ms, 8);
  // the cable unplugged, the wi-fi answers: the wi-fi id
  const t2 = wiz.deviceEntries([{ ...P.tabC, reach: { ok: false, reason: 'unplugged: plug the cable in' } }, { ...P.tabW, reach: READY(50) }])[0];
  assert.equal(t2.id, 't-wifi');
  assert.equal(t2.state, 'ready');
  // neither answers: not answering, with the reason
  const t3 = wiz.deviceEntries([{ ...P.tabC, reach: { ok: false, reason: 'unplugged: plug the cable in' } }, P.tabW])[0];
  assert.equal(t3.state, 'off');
  assert.equal(t3.reason, 'the cable is unplugged');
  assert.equal(wiz.reasonWords('connect ECONNREFUSED 127.0.0.1:9'), 'nothing answers: is share this phone on?');
  assert.match(wiz.reasonWords('connect timeout'), /cannot be reached/);
  // two wi-fi rows of the same name stay two devices
  assert.equal(wiz.deviceEntries([P.pixel, { ...P.pixel, id: 'p2' }]).length, 2);
  // a row that already carries its routes (one row per device) is one entry as it is
  const routed = wiz.deviceEntries([{ id: 'd1', name: 'pixel 9', far: false, cable: null, ram: 4000, reach: READY(9), routes: [{ via: 'wifi', reach: { ok: false, reason: 'timeout' } }, { via: 'cable', reach: READY(9) }] }]);
  assert.equal(routed.length, 1);
  assert.deepEqual(routed[0].via, ['cable', 'wi-fi']);
  assert.equal(routed[0].id, 'd1');
  // states
  const by = Object.fromEntries(e.map((x: any) => [x.name, x.state]));
  assert.equal(by['busy phone'], 'busy');
  assert.equal(by['never checked'], 'unknown');
  assert.equal(by['pixel 8'], 'ready');
});

test('devices: this computer first (never for "phone"), ready ones first; split cannot use a relay; apart needs the file here', () => {
  const rows = wiz.pickRows({ mode: 'split', peers: ALL, model: MODELS[1], llama: true, freeMb: 8000 });
  assert.equal(rows[0].id, 'here');
  assert.equal(rows[0].fixed, true);
  assert.equal(rows[0].state, 'ready');
  const far = rows.find((r: any) => r.id === 'f1');
  assert.equal(far.state, 'off');
  assert.equal(far.blocked, true);
  assert.match(far.reason, /relay/);
  assert.deepEqual(rows.slice(1).map((r: any) => r.state), ['ready', 'ready', 'ready', 'busy', 'unknown', 'off']);
  assert.ok(!wiz.pickRows({ mode: 'phone', peers: ALL }).some((r: any) => r.local));
  const ap = wiz.pickRows({ mode: 'apart', peers: [], model: MODELS[0], llama: true });   // a.gguf is not here
  assert.equal(ap[0].state, 'off');
  assert.match(ap[0].reason, /not on this computer/);
  assert.equal(wiz.pickRows({ mode: 'apart', peers: [], model: MODELS[1], llama: true })[0].state, 'ready');
  assert.match(wiz.pickRows({ mode: 'apart', peers: [], model: MODELS[1], llama: false })[0].reason, /not ready to run models yet/);
});

test('devices: the ready ones come ticked, the rest not; apart leaves out what does not fit; the last unticks are kept', () => {
  const ids = (mode: string, model: any, last = {}, prefer: string[] = [], llama = true) => wiz.preselect(mode, wiz.pickRows({ mode, peers: ALL, model, llama, freeMb: 8000 }), model, last, prefer).sort();
  // split: this computer and every ready nearby device; not the busy, the unchecked, the relay
  assert.deepEqual(ids('split', MODELS[1]), ['here', 'o1', 'p1', 't-cable']);
  // apart with B (2.6 GB): the old phone (0.5 GB free) does not fit, so it starts unticked; the relay one may answer
  assert.deepEqual(ids('apart', MODELS[1]), ['f1', 'here', 'p1', 't-cable']);
  // apart, this computer cannot (llama.cpp missing): not ticked
  assert.deepEqual(ids('apart', MODELS[1], {}, [], false), ['f1', 'p1', 't-cable']);
  // remembered: the pixel unticked last time stays unticked while it answers; this computer left out
  assert.deepEqual(ids('apart', MODELS[1], { skip: ['p1'], here: false }), ['f1', 't-cable']);
  // a remembered untick of the tablet's wi-fi id covers the whole tablet
  assert.deepEqual(ids('split', MODELS[1], { skip: ['t-wifi'] }), ['here', 'o1', 'p1']);
  // phone: exactly one; the one just connected, else the last, else the first ready that fits
  assert.deepEqual(ids('phone', MODELS[1], {}, ['p1']), ['p1']);
  assert.deepEqual(ids('phone', MODELS[1], { id: 't-wifi' }), ['t-cable']);
  assert.deepEqual(ids('phone', MODELS[1], { id: 'b1' }).length, 1);         // the last one is busy: another ready one
  assert.deepEqual(wiz.preselect('phone', wiz.pickRows({ mode: 'phone', peers: [P.old, P.pixel], model: MODELS[1] }), MODELS[1], {}), ['p1']);
  // nothing remembered: where it fits best (the tablet's 6 GB over the pixel's tight 3 GB)
  assert.deepEqual(wiz.preselect('phone', wiz.pickRows({ mode: 'phone', peers: [P.pixel, P.old, P.tabC] }), MODELS[1], {}), ['t-cable']);
  assert.deepEqual(wiz.preselect('phone', wiz.pickRows({ mode: 'phone', peers: [P.tabW, P.never] }), MODELS[1], {}), []);
  // remember: ready rows left unticked (all their ids), this computer for apart, the phone
  const rows = wiz.pickRows({ mode: 'apart', peers: ALL, model: MODELS[1], llama: true });
  assert.deepEqual(wiz.remember('apart', rows, ['p1']), { skip: ['t-wifi', 't-cable', 'o1', 'f1'], here: false });
  assert.deepEqual(wiz.remember('phone', rows, ['p1']), { id: 'p1' });
});

test('devices: phone keeps exactly one tick, this computer stays in a split, a relay cannot be ticked for split', () => {
  const rows = wiz.pickRows({ mode: 'split', peers: ALL, model: MODELS[1], llama: true });
  const r = (id: string) => rows.find((x: any) => x.id === id);
  assert.deepEqual(wiz.toggle('phone', ['p1'], r('o1')), ['o1']);
  assert.deepEqual(wiz.toggle('phone', ['p1'], r('p1')), ['p1']);
  assert.deepEqual(wiz.toggle('split', ['here', 'p1'], r('here')), ['here', 'p1']);
  assert.deepEqual(wiz.toggle('split', ['here', 'p1'], r('f1')), ['here', 'p1']);
  assert.deepEqual(wiz.toggle('split', ['here', 'p1'], r('p1')), ['here']);
  assert.deepEqual(wiz.toggle('apart', ['p1'], r('n1')), ['p1', 'n1']);   // not checked yet: can still be ticked
});

test('devices: plain words before the load when a ticked device does not fit or does not answer; what the load sends', () => {
  const rows = wiz.pickRows({ mode: 'apart', peers: ALL, model: MODELS[1], llama: true, freeMb: 8000 });
  let c = wiz.pickCheck({ mode: 'apart', model: MODELS[1], rows, picked: ['o1', 't-cable', 'n1', 'b1'] });
  assert.equal(c.ok, true);
  assert.ok(c.warn.some((t: string) => /B is too big for old phone: it has about 0\.5 GB free, the model needs about 2\.5 GB/.test(t)), c.warn.join('\n'));
  assert.ok(c.warn.some((t: string) => /never checked has not been checked yet/.test(t)));
  assert.ok(c.warn.some((t: string) => /busy phone is busy/.test(t)));
  const offRows = wiz.pickRows({ mode: 'apart', peers: [P.tabW], model: MODELS[1], llama: true });
  c = wiz.pickCheck({ mode: 'apart', model: MODELS[1], rows: offRows, picked: ['t-wifi'] });
  assert.match(c.warn[0], /Galaxy Tab S9 does not answer \(cannot be reached from here: is it on this network\?\): it will be left out/);
  assert.deepEqual(wiz.pickCheck({ mode: 'apart', model: MODELS[1], rows, picked: [] }), { ok: false, block: 'pick at least one device', warn: [] });
  // the tablet with 6 GB and B (2.6 GB): fits, no words; with 3 GB: tight
  assert.deepEqual(wiz.pickCheck({ mode: 'apart', model: MODELS[1], rows, picked: ['t-cable'] }).warn, []);
  assert.match(wiz.pickCheck({ mode: 'phone', model: MODELS[1], rows: wiz.pickRows({ mode: 'phone', peers: [P.pixel] }), picked: ['p1'] }).warn[0], /tight on pixel 8/);
  // phone: exactly one
  const ph = wiz.pickRows({ mode: 'phone', peers: ALL });
  assert.equal(wiz.pickCheck({ mode: 'phone', model: MODELS[0], rows: ph, picked: [] }).ok, false);
  assert.equal(wiz.pickCheck({ mode: 'phone', model: MODELS[0], rows: ph, picked: ['p1'] }).ok, true);
  // split: this computer alone is not a split; too little memory together is said
  const sp = wiz.pickRows({ mode: 'split', peers: ALL, model: MODELS[3], llama: true, freeMb: 4000 });
  assert.equal(wiz.pickCheck({ mode: 'split', model: MODELS[3], rows: sp, picked: ['here'] }).ok, false);
  c = wiz.pickCheck({ mode: 'split', model: MODELS[3], rows: sp, picked: ['here', 'p1'], hereFreeMb: 4000 });
  assert.equal(c.ok, true);
  assert.ok(c.warn.some((t: string) => /D needs about 9\.6 GB; the ticked devices offer about 4\.9 GB together/.test(t)), c.warn.join('\n'));
  // the body: exactly these, nothing guessed
  assert.deepEqual(wiz.pickBody('split', ['here', 'p1', 't-cable']), { peers: ['p1', 't-cable'], all: true });
  assert.deepEqual(wiz.pickBody('apart', ['p1']), { peers: ['p1'], all: true, here: false });
  assert.deepEqual(wiz.pickBody('apart', ['here']), { peers: [], all: true, here: true });
  assert.deepEqual(wiz.pickBody('phone', ['t-cable']), { peers: ['t-cable'], all: true });
  assert.equal(wiz.pickGo('split', ['here', 'p1']), 'split over 2 devices');
  assert.equal(wiz.pickGo('apart', ['p1']), 'load on 1 device');
  assert.equal(wiz.pickGo('phone', []), 'pick one');
});

test('before a load on other devices the page names who could read the chat', () => {
  const rows = [{ id: 'here', name: 'this computer', local: true }, { id: 'p1', name: 'Ada' }, { id: 'p2', name: 'Bora' }, { id: 'p3', name: 'Cem' }];
  const one = wiz.readersLine('split', rows, ['here', 'p1'])!;
  assert.match(one, /whoever controls Ada could read this chat, even with only a part of the model/);
  assert.doesNotMatch(one, /this computer|Bora/);
  assert.match(wiz.readersLine('split', rows, ['here', 'p1', 'p2', 'p3'])!, /Ada, Bora and Cem/);
  assert.match(wiz.readersLine('phone', rows, ['p2'])!, /^whoever controls Bora could read this chat\./);
  // alone here nobody else can
  assert.equal(wiz.readersLine('here', rows, ['here']), null);
  assert.equal(wiz.readersLine('apart', rows, ['here']), null);
  assert.equal(wiz.readersLine('split', rows, []), null);
});

// ---------- the old walk, step for step (recorded before the start-a-chat flow was added)

test('old flow: without flow "where" every event moves the walk exactly as before, the new events included', () => {
  const v = (j: unknown) => ({ adb: true, help: null, error: null, devices: [{ serial: 'S1', name: 'n', state: 'device', installed: true, job: j }] });
  const evs = [
    { type: 'where', where: 'net' }, { type: 'range', range: 'local' }, { type: 'add' }, { type: 'tick', id: 'p' }, { type: 'go' }, { type: 'change' }, { type: 'joined', peerId: 'x' },
    { type: 'way', way: 'cable' }, { type: 'cable', view: v(null) }, { type: 'used', serial: 'S1' }, { type: 'cable', view: v({ step: 'code' }) }, { type: 'cable', view: v({ step: 'paired', peerId: 'cable:S1' }) },
    { type: 'back' }, { type: 'way', way: 'wifi' }, { type: 'pick', found: FOUND }, { type: 'share-on' }, { type: 'pick', found: FOUND }, { type: 'pair-failed', error: 'connect timeout' }, { type: 'back' }, { type: 'pair-failed', error: 'ETIMEDOUT' }, { type: 'hotspot' }, { type: 'back' }, { type: 'hotspot' }, { type: 'on-hotspot' }, { type: 'type-address' }, { type: 'paired', peerId: 'w1' },
    { type: 'continue' }, { type: 'model', id: 'm1' }, { type: 'mode', mode: 'split' }, { type: 'picked', ids: ['here', 'w1'] }, { type: 'back' }, { type: 'back' }, { type: 'mode', mode: 'here' }, { type: 'back' }, { type: 'mode', mode: 'phone' }, { type: 'picked', ids: ['w1'] }, { type: 'load-failed', error: 'x' }, { type: 'loaded' }, { type: 'another' }, { type: 'use-cable' }, { type: 'back' },
  ];
  let w: any = wiz.initial('cable');
  const out: unknown[] = [];
  for (const e of evs) { w = wiz.next(w, e); out.push([w.step, wiz.back(w), w.mode ?? null, w.picked ?? null, w.error ?? null]); }
  assert.deepEqual(out, [['how', null, null, null, null], ['how', null, null, null, null], ['how', null, null, null, null], ['how', null, null, null, null], ['how', null, null, null, null], ['how', null, null, null, null], ['how', null, null, null, null], ['cable-plug', 'how', null, null, null], ['cable-share', 'how', null, null, null], ['cable-share', 'how', null, null, null], ['cable-code', 'how', null, null, null], ['connected', 'how', null, null, null], ['how', null, null, null, null], ['wifi-share', 'how', null, null, null], ['wifi-share', 'how', null, null, null], ['wifi-list', 'wifi-share', null, null, null], ['wifi-code', 'wifi-list', null, null, null], ['wifi-apart', 'wifi-code', null, null, 'connect timeout'], ['wifi-code', 'wifi-list', null, null, null], ['wifi-apart', 'wifi-code', null, null, 'ETIMEDOUT'], ['hotspot', 'wifi-apart', null, null, null], ['wifi-apart', 'wifi-code', null, null, null], ['hotspot', 'wifi-apart', null, null, null], ['wifi-list', 'wifi-share', null, null, null], ['wifi-code', 'wifi-list', null, null, null], ['connected', 'wifi-list', null, null, null], ['model', 'connected', null, null, null], ['mode', 'model', null, null, null], ['pick', 'mode', 'split', null, null], ['load', 'pick', 'split', ['here', 'w1'], null], ['pick', 'mode', 'split', ['here', 'w1'], null], ['mode', 'model', 'split', ['here', 'w1'], null], ['load', 'mode', 'here', null, null], ['mode', 'model', 'here', null, null], ['pick', 'mode', 'phone', null, null], ['load', 'pick', 'phone', ['w1'], null], ['load', 'pick', 'phone', ['w1'], 'x'], ['done', null, 'phone', ['w1'], null], ['how', null, null, null, null], ['cable-plug', 'how', null, null, null], ['how', null, null, null, null]]);
  assert.ok(!('flow' in w));
  // the mode-first chat walk too
  let m: any = { ...wiz.initial(), chat: true, modeFirst: true, step: 'mode' };
  const o2: unknown[] = [];
  for (const e of [{ type: 'mode', mode: 'split' }, { type: 'model', id: 'm' }, { type: 'back' }, { type: 'back' }, { type: 'mode', mode: 'here' }, { type: 'model', id: 'm' }, { type: 'back' }]) { m = wiz.next(m, e); o2.push([m.step, wiz.back(m), m.mode ?? null, m.model ?? null]); }
  assert.deepEqual(o2, [['model', 'mode', 'split', null], ['pick', 'model', 'split', 'm'], ['model', 'mode', 'split', 'm'], ['mode', null, 'split', 'm'], ['model', 'mode', 'here', null], ['load', 'model', 'here', 'm'], ['model', 'mode', 'here', 'm']]);
});

// ---------- start a chat: where, with whom, the model last (flow "where")

const HERE_BIG = { freeMb: 8000, llama: true };    // 5.6 GB for a model
const HERE_SMALL = { freeMb: 1000, llama: true };  // 0.7 GB for a model
const row = (id: string, ram: number | null, o: Record<string, unknown> = {}) => ({ id, ids: [id], name: id, local: false, state: 'ready', ram, far: false, ms: 20, ticked: true, ...o });
const M = (needMb: number | null, catalog = true) => ({ id: `m${needMb ?? 'x'}`, name: `Model ${needMb ?? 'x'}`, needMb, catalog });

test('where: this device goes straight to the model, then the load on this computer', () => {
  let w: any = wiz.startWhere({ kind: 'chat' });
  assert.equal(w.flow, 'where');
  assert.equal(w.step, 'where');
  assert.equal(wiz.back(w), null);
  assert.equal(wiz.startWhere({ status: { loading: { model: 'x' } } }).step, 'load');
  w = wiz.next(w, { type: 'where', where: 'here' });
  assert.equal(w.step, 'model');
  assert.equal(wiz.back(w), 'where');
  assert.equal(wiz.next(w, { type: 'back' }).step, 'where');
  w = wiz.next(w, { type: 'model', id: 'qwen3-0.6b' });
  assert.equal(w.step, 'load');
  assert.equal(w.mode, 'here');
  assert.deepEqual(w.picked, ['here']);
  assert.deepEqual(wiz.pickBody(w.mode, w.picked), { peers: [] });
  assert.equal(wiz.back(w), 'model');
  w = wiz.next(w, { type: 'loaded' });
  assert.equal(w.step, 'done');
  assert.equal(w.flow, 'where');
  for (const [step, stage] of [['where', 0], ['devices', 1], ['invite', 1], ['cable-code', 1], ['model', 2], ['plan', 3], ['pick', 3], ['load', 4]] as const) assert.equal(wiz.whereStageOf(step), stage, step);
  assert.equal(wiz.STAGES.length, 7);
});

test('where: a network → local → the devices (trusted ones that answer come ticked) → the model → the plan → the load', () => {
  let w: any = wiz.next(wiz.startWhere(), { type: 'where', where: 'net' });
  assert.equal(w.step, 'range');
  assert.equal(wiz.back(w), 'where');
  assert.equal(wiz.next(w, { type: 'range', range: 'moon' }).step, 'range');
  const rows = wiz.whereRows(ALL);
  assert.deepEqual(rows.map((r: any) => r.state), ['ready', 'ready', 'ready', 'ready', 'busy', 'unknown']);
  w = wiz.next(w, { type: 'range', range: 'local', rows });
  assert.equal(w.step, 'devices');
  assert.equal(w.range, 'local');
  assert.equal(wiz.back(w), 'range');
  assert.deepEqual([...w.ticked].sort(), ['f1', 'o1', 'p1', 't-cable']);     // A3: ready ones ticked, not the busy or unchecked
  // the person unticks the far phone; a tick by any id of the tablet unticks the whole tablet
  w = wiz.next(w, { type: 'tick', id: 'f1' });
  w = wiz.next(w, { type: 'tick', id: 't-cable', ids: ['t-cable', 't-wifi'] });
  assert.deepEqual([...w.ticked].sort(), ['o1', 'p1']);
  w = wiz.next(w, { type: 'tick', id: 't-cable', ids: ['t-cable', 't-wifi'] });
  assert.deepEqual([...w.ticked].sort(), ['o1', 'p1', 't-cable']);
  w = wiz.next(w, { type: 'continue' });
  assert.equal(w.step, 'model');
  assert.equal(wiz.back(w), 'devices');
  // the system picks: B (2.6 GB) is too big for this computer's 0.7 GB, fits whole on the tablet
  const plan = wiz.choose({ model: MODELS[1], rows: wiz.tickRows(rows, w.ticked), here: HERE_SMALL });
  assert.equal(plan.mode, 'phone');
  assert.deepEqual(plan.picked, ['t-cable']);
  w = wiz.next(w, { type: 'model', id: 'b', plan });
  assert.equal(w.step, 'plan');
  assert.equal(w.mode, 'phone');
  assert.equal(wiz.back(w), 'model');
  w = wiz.next(w, { type: 'go' });
  assert.equal(w.step, 'load');
  assert.deepEqual(w.picked, ['t-cable']);
  assert.deepEqual(wiz.pickBody(w.mode, w.picked), { peers: ['t-cable'], all: true });
  assert.equal(wiz.back(w), 'plan');
  assert.equal(wiz.next(w, { type: 'load-failed', error: 'no' }).error, 'no');
  w = wiz.next(w, { type: 'loaded' });
  assert.equal(w.step, 'done');
  // a plan given after the model (the page works it out a moment later)
  let p: any = wiz.next({ ...w, step: 'model' }, { type: 'model', id: 'b' });
  assert.equal(p.plan, null);
  assert.equal(wiz.next(p, { type: 'go' }).step, 'plan');                    // nothing to go on yet
  p = wiz.next(p, { type: 'planned', plan: { mode: 'split', picked: ['here', 'p1'], why: 'x' } });
  assert.equal(wiz.next(p, { type: 'go' }).mode, 'split');
  assert.equal(wiz.next({ ...p, plan: { mode: 'apart', picked: ['p1'], why: 'x' } }, { type: 'go' }).step, 'plan');
});

test('where: a network → far away → the devices → the model → the plan; a model given off the model step does nothing', () => {
  let w: any = wiz.next(wiz.next(wiz.startWhere({ kind: 'code' }), { type: 'where', where: 'net' }), { type: 'range', range: 'far', rows: wiz.whereRows([{ ...P.far, far: false, reachedBy: 'mapped' }, P.tabW]) });
  assert.equal(w.step, 'devices');
  assert.equal(w.kind, 'code');
  assert.deepEqual(w.ticked, ['f1']);
  assert.equal(wiz.next(w, { type: 'model', id: 'b' }).step, 'devices');
  w = wiz.next(w, { type: 'continue' });
  w = wiz.next(w, { type: 'model', id: 'd', plan: wiz.choose({ model: MODELS[3], rows: wiz.tickRows(wiz.whereRows([{ ...P.far, far: false, reachedBy: 'mapped' }, P.tabW]), w.ticked), here: HERE_BIG }) });
  assert.equal(w.step, 'plan');
  assert.equal(w.mode, 'split');
  assert.deepEqual(w.picked, ['here', 'f1']);
  assert.match(w.plan.why, /through the internet/);
  assert.equal(wiz.next(w, { type: 'go' }).step, 'load');
});

test('where: add near → the cable or wi-fi steps → back to the devices with the new one ticked', () => {
  const at: any = wiz.next(wiz.next(wiz.startWhere(), { type: 'where', where: 'net' }), { type: 'range', range: 'local', rows: wiz.whereRows([P.pixel]) });
  assert.deepEqual(at.ticked, ['p1']);
  let w: any = wiz.next(at, { type: 'add' });
  assert.equal(w.step, 'how');
  assert.equal(w.adding, true);
  assert.equal(wiz.back(w), 'devices');
  // the cable
  const v = (j: unknown) => view([dev({ job: j })]);
  let c: any = wiz.next(w, { type: 'way', way: 'cable' });
  assert.equal(c.step, 'cable-plug');
  assert.equal(c.flow, 'where');
  assert.equal(c.adding, true);
  assert.deepEqual(c.ticked, ['p1']);
  assert.equal(wiz.back(c), 'how');
  c = wiz.next(c, { type: 'cable', view: v(null) });
  c = wiz.next(c, { type: 'cable', view: v(job('code')) });
  c = wiz.next(c, { type: 'cable', view: v(job('paired', { peerId: `cable:${SERIAL}` })) });
  assert.equal(c.step, 'connected');
  c = wiz.next(c, { type: 'continue' });
  assert.equal(c.step, 'devices');
  assert.equal(c.adding, false);
  assert.deepEqual(c.ticked, ['p1', `cable:${SERIAL}`]);
  // the wi-fi
  let f: any = wiz.next(w, { type: 'way', way: 'wifi' });
  f = wiz.next(f, { type: 'share-on' });
  f = wiz.next(f, { type: 'pick', found: FOUND });
  assert.equal(f.step, 'wifi-code');
  f = wiz.next(f, { type: 'paired', peerId: '192.168.1.33:50551' });
  assert.equal(f.step, 'connected');
  assert.equal(wiz.back(f), 'wifi-list');
  f = wiz.next(f, { type: 'continue' });
  assert.equal(f.step, 'devices');
  assert.deepEqual(f.ticked, ['p1', '192.168.1.33:50551']);
  // the wi-fi apart → use the cable keeps the walk's own fields
  const u: any = wiz.next({ ...f, step: 'wifi-apart', adding: true }, { type: 'use-cable' });
  assert.equal(u.step, 'cable-plug');
  assert.equal(u.flow, 'where');
  assert.equal(u.adding, true);
  // already ticked: not twice
  assert.deepEqual(wiz.next({ ...c, step: 'connected', adding: true, peerId: 'p1', ticked: ['p1'] }, { type: 'continue' }).ticked, ['p1']);
});

test('where: add far → invite → back to the devices with the new one ticked', () => {
  const at: any = wiz.next(wiz.next(wiz.startWhere(), { type: 'where', where: 'net' }), { type: 'range', range: 'far', rows: wiz.whereRows([P.far]) });
  let w: any = wiz.next(at, { type: 'add' });
  assert.equal(w.step, 'invite');
  assert.equal(wiz.back(w), 'devices');
  assert.equal(wiz.next(w, { type: 'joined' }).step, 'invite');            // no id: nothing to tick yet
  w = wiz.next(w, { type: 'joined', peerId: 'anchor-friend' });
  assert.equal(w.step, 'devices');
  assert.equal(w.adding, false);
  assert.deepEqual(w.ticked, ['f1', 'anchor-friend']);
  // a pairing that lands while on the invite step does the same
  assert.deepEqual(wiz.next({ ...at, step: 'invite', adding: true }, { type: 'paired', peerId: 'x' }).ticked, ['f1', 'x']);
  // "joined" off the invite step does nothing
  assert.equal(wiz.next(at, { type: 'joined', peerId: 'y' }), at);
});

test('where: plan → change → the old mode question → pick → load; back walks it the other way', () => {
  const plan = { mode: 'phone', picked: ['p1'], why: 'x' };
  let w: any = { ...wiz.startWhere(), where: 'net', range: 'local', ticked: ['p1'], step: 'model' };
  w = wiz.next(w, { type: 'model', id: 'b', plan });
  w = wiz.next(w, { type: 'change' });
  assert.equal(w.step, 'mode');
  assert.equal(w.changed, true);
  assert.equal(wiz.back(w), 'plan');
  // back to the plan puts the plan's own mode back
  const b: any = wiz.next({ ...w, mode: 'split' }, { type: 'back' });
  assert.equal(b.step, 'plan');
  assert.equal(b.changed, false);
  assert.equal(b.mode, 'phone');
  w = wiz.next(w, { type: 'mode', mode: 'split' });
  assert.equal(w.step, 'pick');
  assert.equal(wiz.back(w), 'mode');
  w = wiz.next(w, { type: 'picked', ids: ['here', 'p1', 'o1'] });
  assert.equal(w.step, 'load');
  assert.deepEqual(w.picked, ['here', 'p1', 'o1']);
  assert.equal(wiz.back(w), 'pick');
  const h: any = wiz.next({ ...w, step: 'mode' }, { type: 'mode', mode: 'here' });
  assert.equal(h.step, 'load');
  assert.equal(wiz.back(h), 'mode');
  assert.equal(wiz.next({ ...w, step: 'devices' }, { type: 'change' }).step, 'devices');
});

test('choose: fits here now → this computer alone', () => {
  const c = wiz.choose({ model: M(2000), rows: [row('p', 9000)], here: HERE_BIG });
  assert.deepEqual([c.mode, c.picked], ['here', ['here']]);
  assert.match(c.why, /^This computer has about 5\.5 GB free for a model, enough for Model 2000 \(about 2\.0 GB\), so it runs here alone/);
});

test('choose: not here, whole on one ticked device that answers and a catalog model → that phone, the best one, near before far', () => {
  const rows = [row('pixel', 3000), row('tab', 6000), row('big-off', 20000, { state: 'off' }), row('big-unticked', 20000, { ticked: false }), row('far', 9000, { far: true })];
  const c = wiz.choose({ model: M(2000), rows, here: HERE_SMALL });
  assert.deepEqual([c.mode, c.picked], ['phone', ['tab']]);
  assert.match(c.why, /not enough for Model 2000.*fits whole on tab, so tab runs Model 2000 by itself/);
  // only the far one can hold it whole: the far one
  assert.deepEqual(wiz.choose({ model: M(5000), rows, here: HERE_SMALL }).picked, ['far']);
  // a file only on this computer never goes to a phone: split instead
  const s = wiz.choose({ model: M(2000, false), rows, here: HERE_SMALL });
  assert.equal(s.mode, 'split');
  assert.deepEqual(s.picked, ['here', 'tab']);
  // this computer's own row in the rows is not a device
  assert.equal(wiz.choose({ model: M(2000), rows: [{ ...row('here', 99999), local: true }], here: HERE_SMALL }).mode, null);
});

test('choose: split over this computer and the fewest ticked devices that cover it, near before far', () => {
  const rows = [row('a', 3000), row('b', 6000), row('c', 2000), row('f', 20000, { far: true })];
  // 9 GB: here 2.8 + b 4.5 + a 2.25 = 9.55 GB, c and the far one left out
  const c = wiz.choose({ model: M(9000, false), rows, here: { freeMb: 4000, llama: true } });
  assert.equal(c.mode, 'split');
  assert.deepEqual(c.picked, ['here', 'b', 'a']);
  assert.match(c.why, /split between this computer, b and a: together they have about 9\.3 GB for it\.$/);
  // the near ones are not enough: the far one joins last, and the sentence says so
  // (a catalog model of 12 GB would fit whole on the far one: a phone; a file only here cannot)
  assert.deepEqual(wiz.choose({ model: M(12000), rows, here: { freeMb: 4000, llama: true } }).picked, ['f']);
  const f = wiz.choose({ model: M(12000, false), rows, here: { freeMb: 4000, llama: true } });
  assert.deepEqual(f.picked, ['here', 'b', 'a', 'c', 'f']);
  assert.match(f.why, /\(f through the internet, which is slower\)/);
  // not enough together: every ticked one, and it says it may not load
  const s = wiz.choose({ model: M(90000), rows, here: { freeMb: 4000, llama: true } });
  assert.equal(s.mode, 'split');
  assert.equal(s.picked.length, 5);
  assert.match(s.why, /may not load: tick more devices or pick a smaller model/);
});

test('choose: never apart, whatever it is given', () => {
  const pool = [row('a', 3000), row('b', 6000, { far: true }), row('c', null), row('d', 1000, { state: 'busy' }), row('e', 12000, { ticked: false })];
  for (const need of [null, 0, 500, 2000, 5000, 9000, 50000]) for (const catalog of [true, false]) for (const here of [null, HERE_SMALL, HERE_BIG, { freeMb: 4000, llama: false }]) for (let n = 0; n <= pool.length; n++) {
    const c = wiz.choose({ model: M(need, catalog), rows: pool.slice(0, n), here });
    assert.notEqual(c.mode, 'apart');
    assert.ok([null, 'here', 'phone', 'split'].includes(c.mode), String(c.mode));
    assert.equal(typeof c.why, 'string');
    assert.ok(c.why.length > 10 && !/undefined|NaN|null/.test(c.why), c.why);
    assert.ok(Array.isArray(c.picked));
  }
});

test('null paths: no peers, peers that do not answer, a model with no size, this computer unknown: nothing throws', () => {
  // no peers at all
  assert.deepEqual(wiz.whereRows([]), []);
  assert.deepEqual(wiz.whereRows(null), []);
  assert.deepEqual(wiz.whereTicked(null), []);
  assert.deepEqual(wiz.tickRows(null, null), []);
  let w: any = wiz.next(wiz.next(wiz.startWhere(), { type: 'where', where: 'net' }), { type: 'range', range: 'local', rows: wiz.whereRows([]) });
  assert.deepEqual(w.ticked, []);
  assert.deepEqual(wiz.next(wiz.next(wiz.startWhere(), { type: 'where', where: 'net' }), { type: 'range', range: 'local' }).ticked, []);
  assert.equal(wiz.next(w, { type: 'continue' }).step, 'model');
  const none = wiz.choose({ model: M(9000), rows: [], here: HERE_SMALL });
  assert.equal(none.mode, null);
  assert.match(none.why, /no ticked device answers right now/);
  // peers that do not answer: listed, none ticked, none used
  const quiet = wiz.whereRows([P.tabW, P.busy, P.never]);
  assert.equal(quiet.length, 3);
  assert.deepEqual(wiz.whereTicked(quiet), []);
  assert.equal(wiz.choose({ model: M(9000), rows: wiz.tickRows(quiet, quiet.map((r: any) => r.id)), here: HERE_SMALL }).mode, null);
  // a model with no size: this computer, or a phone when this computer cannot run models
  assert.equal(wiz.choose({ model: M(null), rows: [], here: null }).mode, 'here');
  assert.match(wiz.choose({ model: { id: 'x' }, rows: [], here: HERE_SMALL }).why, /size of x is not known/);
  assert.deepEqual(wiz.choose({ model: M(null), rows: [row('p', 3000)], here: { freeMb: 8000, llama: false } }).picked, ['p']);
  assert.equal(wiz.choose({ model: M(null, false), rows: [row('p', 3000)], here: { freeMb: 8000, llama: false } }).mode, null);
  // this computer unknown: a phone if one holds it whole, else a split with what the devices have
  assert.equal(wiz.choose({ model: M(2000), rows: [row('p', 6000)], here: null }).mode, 'phone');
  const u = wiz.choose({ model: M(2000, false), rows: [row('p', 6000)], here: undefined });
  assert.equal(u.mode, 'split');
  assert.match(u.why, /^How much memory this computer has free is not known/);
  // llama.cpp missing: never here or split
  assert.equal(wiz.choose({ model: M(2000, false), rows: [row('p', 6000)], here: { freeMb: 8000, llama: false } }).mode, null);
  // nothing at all
  assert.deepEqual(wiz.choose(), { mode: null, picked: [], why: 'Pick a model first.' });
  assert.equal(wiz.choose({ model: M(2000), rows: null as any, here: null }).mode, null);
  // odd events do not throw and do not move the walk
  const s: any = wiz.startWhere();
  for (const e of [{ type: 'where' }, { type: 'tick' }, { type: 'ticked' }, { type: 'add' }, { type: 'go' }, { type: 'planned' }, { type: 'mode' }, { type: 'nope' }]) assert.equal(wiz.next(s, e).step, 'where', e.type);
  assert.equal(wiz.next(s, undefined as any).step, 'where');
});

// ---------- GET discover

test('discover: kula devices on this network from a (fake) mdns browser: name, host, port, kind, the peer it already is; no secret', async () => {
  writePeers([{ id: '192.168.1.40:50551', name: 'old pixel', host: '192.168.1.40', port: 50551, secret: '', fp: 'ab'.repeat(32), pin: null, relay: null, kind: 'phone', ram: null, bw: null, added_at: new Date().toISOString() }], path.join(HOME, 'peers.json'));
  let finds = 0;
  let destroyed = 0;
  const fake = () => {
    const browser = Object.assign(new EventEmitter(), { services: [] as any[], stop() {}, start() {} });
    setTimeout(() => {
      browser.emit('up', { name: 'kula pixel 7f1c0a2e', port: 50551, addresses: ['fe80::1', '192.168.1.33'], txt: { id: '7f1c0a2e-1', name: 'pixel', ram: '7600', kind: 'phone', v: 'rpc7', secret: 'deadbeefdeadbeefdeadbeefdeadbeef', pin: '0123456789abcdef' } });
      browser.emit('up', { name: 'kula old', port: 50551, addresses: ['192.168.1.40'], txt: { name: 'old pixel', kind: 'phone' } });
    }, 10);
    return { find: (o: any) => { finds++; assert.deepEqual(o, { type: 'kula', protocol: 'tcp' }); return browser as any; }, destroy: () => { destroyed++; } };
  };
  const engine = new Engine({ peersFile: path.join(HOME, 'peers.json'), bonjour: fake as any, discoverMs: 120 });
  // two asking at once share one look
  const [a, b] = await Promise.all([engine.discover(), engine.discover()]);
  assert.equal(finds, 1);
  assert.equal(destroyed, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(a, [
    { name: 'pixel', host: '192.168.1.33', port: 50551, kind: 'phone', v: 'rpc7', paired: null },
    { name: 'old pixel', host: '192.168.1.40', port: 50551, kind: 'phone', v: null, paired: '192.168.1.40:50551' },
  ]);
  const text = JSON.stringify(a);
  assert.ok(!/secret|pin|deadbeef|0123456789abcdef|abab/.test(text), text);
  // and once more: a new look
  await engine.discover();
  assert.equal(finds, 2);
  // peers carry `holds` (null until a probe asked the phone) and no secret either
  const rows = engine.peers();
  assert.equal(rows[0].holds, null);
  assert.ok(!/secret|"pin"|abab/.test(JSON.stringify(rows)));
  await engine.close();
});

// ---------- a paired phone on a new address

test('probe: a paired wi-fi phone mdns heard at a new address is kept there once its handshake passes; an impostor at the heard address is not', async () => {
  const sink = net.createServer((s) => s.on('error', () => {}));
  await new Promise<void>((r) => sink.listen(0, '127.0.0.1', () => r()));
  const sinkPort = (sink.address() as net.AddressInfo).port;
  const gate = (secret: string) => startGateServer({ port: 0, host: '127.0.0.1', secret, targets: (ch) => (ch === 'api' ? sinkPort : null) });
  const phone = await gate('aa'.repeat(16));
  const impostor = await gate('bb'.repeat(16));
  const gone = net.createServer();
  await new Promise<void>((r) => gone.listen(0, '127.0.0.1', () => r()));
  const oldPort = (gone.address() as net.AddressInfo).port;
  await new Promise<void>((r) => gone.close(() => r()));

  const run = async (heardPort: number) => {
    const file = path.join(HOME, `moved-${heardPort}.json`);
    writePeers([{ id: 'phone-1', name: 'pixel', host: '127.0.0.1', port: oldPort, secret: 'aa'.repeat(16), fp: '', pin: null, relay: null, kind: 'phone', ram: null, bw: null, added_at: new Date().toISOString() }], file);
    const fake = () => {
      const browser = Object.assign(new EventEmitter(), { services: [] as any[], stop() {}, start() {} });
      setTimeout(() => browser.emit('up', { name: 'kula pixel', port: heardPort, addresses: ['127.0.0.1'], txt: { id: 'phone-1', name: 'pixel', kind: 'phone', v: 'rpc7' } }), 10);
      return { find: () => browser as any, destroy: () => {} };
    };
    const engine = new Engine({ peersFile: file, bonjour: fake as any, discoverMs: 80, probeMs: 1500 });
    const found = await engine.discover();
    assert.equal(found[0].paired, 'phone-1');
    const [row] = await engine.probe(['phone-1']);
    const saved = readPeers(file)[0];
    await engine.close();
    return { row, saved };
  };

  const good = await run(phone.port);
  assert.equal(good.row.reach?.ok, true);
  assert.equal(good.saved.port, phone.port);
  assert.ok(good.saved.last_ok);

  const bad = await run(impostor.port);
  assert.equal(bad.row.reach?.ok, false);
  assert.equal(bad.saved.port, oldPort);

  await phone.close();
  await impostor.close();
  sink.close();
});

test('where rows: far is any road off this network; a relay carries words only and never holds a part; the local network leaves the far ones out', () => {
  const net = (id: string, o: Record<string, unknown>) => ({ ...P.pixel, id, name: id, ...o });
  const peers = [net('wifi', {}), net('door', { reachedBy: 'ipv6' }), net('hop', { via: 'anchor' }), { ...P.far, name: 'relayed' }];
  const rows = wiz.whereRows(peers);
  assert.deepEqual(Object.fromEntries(rows.map((r: any) => [r.name, [r.far, r.relay, r.via[0]]])), { wifi: [false, false, 'wi-fi'], door: [true, false, 'internet'], hop: [true, false, 'anchor'], relayed: [true, true, 'relay'] });
  assert.deepEqual(wiz.whereRows(peers, 'local').map((r: any) => r.name), ['wifi']);
  assert.equal(wiz.whereRows(peers, 'far').length, 4);
  const only = wiz.tickRows(wiz.whereRows([peers[3]]), ['f1']);
  assert.equal(wiz.choose({ model: M(7000), rows: only, here: HERE_SMALL }).mode, null, 'no split over a relay');
  assert.deepEqual(wiz.whereDots({ where: 'here' }), ['where', 'model', 'load']);
  assert.equal(wiz.whereDots({ where: 'net' }).length, 5);
});

test('the rows the server really sends (engine.peers): ready with its ways, ticked; every record id ticks it', async () => {
  const os = await import('node:os'); const fs = await import('node:fs'); const path = await import('node:path');
  const { Engine } = await import('../src/ui/engine.ts');
  const { writePeers } = await import('../src/peers.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kula-wiz-'));
  const rec = (o: object) => ({ name: 'pixel', named: true, host: '10.0.0.5', port: 50551, secret: '', fp: 'a'.repeat(64), pin: null, paired_at: '2026-11-01T00:00:00.000Z', kind: 'phone', ram: 4000, bw: 10, added_at: '2026-11-01T00:00:00.000Z', ...o });
  const file = path.join(dir, 'peers.json');
  writePeers([rec({ id: 'w1' }), rec({ id: 'cable:S', host: '127.0.0.1', cable: { serial: 'S' } })] as any, file);
  const engine: any = new Engine({ peersFile: file, llama: null, modelDirs: [dir] } as any);
  try {
    engine.reach.set('w1', { r: { ok: true, ms: 7 }, at: Date.now() });
    const peers = engine.peers();
    assert.equal(peers.length, 1);
    const [row] = wiz.whereRows(peers);
    assert.equal(row.state, 'ready');
    assert.equal(row.ms, 7);
    assert.equal(row.id, 'w1');
    assert.deepEqual([...row.ids].sort(), ['cable:S', 'w1']);
    assert.deepEqual([...row.via].sort(), ['cable', 'wi-fi']);
    assert.deepEqual(wiz.whereTicked([row]), ['w1']);
    assert.deepEqual(wiz.tickRows([row], ['cable:S']).map((r: any) => r.ticked), [true]);
  } finally { await engine.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the first suggestion and the brain choose the same model, over the real catalog and every memory and disk (2.1.2027)', async () => {
  const { lineupView } = await import('../src/ui/lineup.ts');
  const view = lineupView(8000, 16000, 50_000);
  assert.equal(view.hereDiskMb, 50_000);
  const all = view.makers.flatMap((k) => k.series.flatMap((s) => s.models)).filter((m) => m.score != null && !m.why && m.size)
    .map((m, i) => ({ ...m, size: m.size!, needMb: Math.round((m.size! / 1048576) * 1.1 + 400), catalog: true, here: i % 4 === 0, file: m.id, quant: null }));
  assert.ok(all.length > 20 && all.some((m) => m.exam));
  let some = 0;
  for (let mem = 500; mem <= 40_000; mem += 250) for (const disk of [null, 600, 2000, 6000]) {
    const s: any = { host: { diskFreeMb: disk }, models: all };
    const list = [...brain.ranked(all as any)].map((m: any) => ({ ...m, tight: m.needMb > mem }));
    const want = brain.bestOf(list.filter((m) => !m.tight && brain.diskFor(s, m)), () => null);
    const got = wiz.startPicks(list, { diskMb: disk }).good;
    assert.equal(got?.id ?? null, want?.id ?? null, `memory ${mem}, disk ${disk}`);
    if (got) some++;
  }
  assert.ok(some > 100);
});

test('first suggestions: kula\'s own questions decide near scores, a full disk rules a download out and says so', () => {
  const m = (id: string, score: number, right: number | null, o = {}) => ({ id, score, exam: right == null ? null : { right, of: 30 }, here: false, size: 2048 * 1048576, needMb: 2000, tight: false, ...o });
  const list = [m('a', 40, 20), m('b', 33, 23), m('c', 20, 30)];
  assert.equal(wiz.startPicks(list).good.id, 'b');   // near in score, 3 more right; c is too far below
  assert.deepEqual(wiz.startPicks(list, { diskMb: 2000 }), { good: null, better: null, noDisk: true });
  assert.equal(wiz.startPicks([m('a', 40, 20), m('b', 33, 23, { here: true })], { diskMb: 2000 }).good.id, 'b');
  const big = m('big', 60, null, { tight: true, needMb: 5000 });
  assert.equal(wiz.startPicks([big, ...list], { closeMb: 6000 }).better.id, 'big');
  assert.equal(wiz.startPicks([big, ...list], { closeMb: 4000 }).better, null);
  assert.equal(wiz.startPicks([m('big', 60, 22, { tight: true, needMb: 5000 }), ...list], { closeMb: 6000 }).better, null);   // behind in kula's questions
});
