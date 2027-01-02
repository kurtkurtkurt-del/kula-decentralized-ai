// The connect sheet as one question at a time: which way the phone is connected (a usb cable
// or the same wi-fi), the steps of that way, then the model, how it runs, and the load. Pure:
// no DOM and no fetch, so app.js draws what these say and test/wizard.test.ts walks them.
//
//   how ─┬─ cable-plug ── cable-share ── cable-code ──┬─ connected ── model ── mode ── pick ── load ── done
//                                         (pick: which devices, for every mode but "this computer")
//        └─ wifi-share ── wifi-list ─┬─ wifi-code ────┤
//                                    └─ wifi-check ───┘
//                    wifi-code / wifi-check ── wifi-apart ─┬─ cable-plug   (use the cable instead)
//                                                          └─ hotspot ── wifi-list
//
// The cable steps follow what GET cable says (adb, the phone's state, the "use" job); the
// others move on events from the page. A walk with `flow: 'where'` (start a chat) has its own
// graph at the end of this file and reuses these steps for adding a device nearby.

export const STAGES = ['how', 'connect', 'pair', 'model', 'mode', 'devices', 'load'];
const STAGE_OF = {
  how: 0,
  'cable-plug': 1, 'wifi-share': 1, 'wifi-list': 1,
  'cable-share': 2, 'cable-code': 2, 'wifi-code': 2, 'wifi-check': 2, 'wifi-apart': 2, hotspot: 2, connected: 2,
  model: 3, mode: 4, pick: 5, load: 6, done: 6,
};
export const stageOf = (step) => STAGE_OF[step] ?? 0;
const CABLE_STEPS = new Set(['cable-plug', 'cable-share', 'cable-code']);

export function initial(way = null) {
  return { step: 'how', way, serial: null, used: [], found: null, typed: false, peerId: null, error: null, model: null, mode: null, picked: null, returning: false };
}

// Where the sheet starts. A load running: its progress. A model loaded: no sheet at all when
// the page opens by itself, the model question when someone opened it. A paired device that
// answered the probe: the model question. Else the first question.
export function startStep({ peers = [], status = null, explicit = false } = {}) {
  if (status?.loading) return 'load';
  if (status?.loaded) return explicit ? 'model' : 'done';
  if (peers.some((p) => p.reach?.ok)) return 'model';
  return 'how';
}

// The phone the model step is about: the one just connected, else the one picked last time
// if it answers, else the first that answers.
export function choosePhone(peers = [], prefer = []) {
  for (const id of prefer) { const p = peers.find((x) => x.id === id && x.reach?.ok); if (p) return p; }
  for (const id of prefer) { const p = peers.find((x) => x.id === id && !x.reach); if (p) return p; }
  return peers.find((p) => p.reach?.ok) ?? null;
}

// What GET cable means for the cable steps. `serial`: the phone this walk is about (the first
// ready one otherwise); `used`: serials this walk already pressed "use" on, so an old error
// from before is tried again once by itself and a new one waits for "try again".
export function cableState(view, serial = null, used = []) {
  if (!view) return { step: 'cable-plug', problem: 'looking' };
  if (!view.adb) return { step: 'cable-plug', problem: 'no-adb', help: view.help ?? null };
  const live = (view.devices || []).filter((d) => d.state !== 'unplugged');
  const d = live.find((x) => x.serial === serial) ?? live.find((x) => x.state === 'device') ?? live[0];
  if (!d) return { step: 'cable-plug', problem: view.error ? 'adb-error' : 'none', error: view.error ?? null };
  const base = { serial: d.serial, name: d.name, lines: d.job?.lines ?? [] };
  if (d.state === 'unauthorized') return { ...base, step: 'cable-plug', problem: 'unauthorized', help: d.help };
  if (d.state !== 'device') return { ...base, step: 'cable-plug', problem: 'offline', help: d.help };
  if (d.installed === false) return { ...base, step: 'cable-plug', problem: 'not-installed', help: d.help };
  const j = d.job;
  if (!j) return { ...base, step: 'cable-share', use: true };
  if (j.step === 'paired' && j.peerId) return { ...base, step: 'connected', peerId: j.peerId };
  if (j.step === 'code' || j.step === 'pairing') return { ...base, step: 'cable-code', busy: !!j.busy, error: j.error ?? null };
  if (j.step === 'error') return used.includes(d.serial) || j.busy ? { ...base, step: 'cable-share', error: j.error, retry: true } : { ...base, step: 'cable-share', use: true };
  return { ...base, step: 'cable-share', busy: true };
}

// A failed pairing or probe over wi-fi: "isolated" when the phone cannot be reached at all
// (the network keeps devices apart, or it is another network), "closed" when nothing listens
// (sharing is off), "code" for a wrong or used code, else "other".
export function pairError(message) {
  const m = String(message ?? '');
  if (/EHOSTUNREACH|ENETUNREACH|EHOSTDOWN|ETIMEDOUT|connect timeout|tls timeout|timed out|timeout/i.test(m)) return 'isolated';
  if (/ECONNREFUSED|ECONNRESET|closed|socket hang up/i.test(m)) return 'closed';
  if (/code|pin|proof|not paired|certificate/i.test(m)) return 'code';
  return 'other';
}

export function back(w) {
  return w?.flow === 'where' ? whereBack(w) : backOld(w);
}

function backOld(w) {
  switch (w.step) {
    case 'cable-plug': case 'cable-share': case 'cable-code': case 'wifi-share': return 'how';
    case 'wifi-list': return 'wifi-share';
    case 'wifi-code': case 'wifi-check': return 'wifi-list';
    case 'wifi-apart': return w.found?.paired ? 'wifi-list' : 'wifi-code';
    case 'hotspot': return 'wifi-apart';
    case 'connected': return w.way === 'cable' ? 'how' : 'wifi-list';
    // start a chat asks how it runs first, then the model (modeFirst, 19.11.2026)
    case 'model': return w.modeFirst ? 'mode' : w.chat ? null : w.peerId ? 'connected' : 'how';
    case 'mode': return w.modeFirst ? (w.chat ? null : w.peerId ? 'connected' : 'how') : 'model';
    case 'pick': return w.modeFirst ? 'model' : 'mode';
    case 'load': return w.vision ? 'model' : w.picked && PICK_MODES.has(w.mode) ? 'pick' : w.modeFirst ? 'model' : 'mode'; // the "+": model, then the load
    default: return null;
  }
}

// One step on: the walk `w` and what happened. Returns a new walk (the old one is not changed).
// A walk with `flow: 'where'` is the start-a-chat flow of docs/BAGLANTI.md (below); every other
// walk moves exactly as it always has.
export function next(w, ev) {
  return w?.flow === 'where' ? nextWhere(w, ev) : nextOld(w, ev);
}

function nextOld(w, ev) {
  const to = (step, more = {}) => ({ ...w, error: null, ...more, step });
  switch (ev.type) {
    case 'back': { const b = back(w); return b ? to(b) : w; }
    // one more device (6.11.2026): back to the first question; a phone already used on a cable is skipped
    case 'another': return { ...initial(w.way), returning: false, used: w.serial && !w.used.includes(w.serial) ? [...w.used, w.serial] : w.used };
    case 'way':
      return { ...initial(ev.way), way: ev.way, step: ev.way === 'cable' ? 'cable-plug' : 'wifi-share' };
    case 'cable': {
      if (!CABLE_STEPS.has(w.step)) return w;
      const c = cableState(ev.view, w.serial, w.used);
      return { ...w, step: c.step, serial: c.serial ?? w.serial, peerId: c.peerId ?? w.peerId, error: c.error ?? null };
    }
    case 'used': return { ...w, used: w.used.includes(ev.serial) ? w.used : [...w.used, ev.serial] };
    case 'share-on': return w.step === 'wifi-share' ? to('wifi-list') : w;
    case 'pick':
      if (w.step !== 'wifi-list' || !ev.found) return w;
      return to(ev.found.paired ? 'wifi-check' : 'wifi-code', { found: ev.found, typed: false });
    case 'type-address': return w.step === 'wifi-list' ? to('wifi-code', { found: null, typed: true }) : w;
    case 'reached': case 'paired': return to('connected', { peerId: ev.peerId });
    case 'pair-failed': {
      const kind = pairError(ev.error);
      if (kind === 'isolated') return to('wifi-apart', { error: ev.error });
      // a paired phone that no longer knows this computer: pair again with a new code
      if (w.step === 'wifi-check') return to('wifi-code', { found: { ...w.found, paired: null }, error: ev.error });
      return { ...w, error: ev.error };
    }
    case 'use-cable': return { ...initial('cable'), step: 'cable-plug' };
    case 'hotspot': return w.step === 'wifi-apart' ? to('hotspot') : w;
    case 'on-hotspot': return w.step === 'hotspot' ? to('wifi-list') : w;
    case 'continue': return w.step === 'connected' ? to('model') : w;
    // how it runs first (modeFirst, 19.11.2026): the mode, then the model, then the devices. A model
    // given before the mode (an old chat's, the best that fits) turns the walk back to model first.
    case 'model':
      if (w.modeFirst && w.mode && w.step === 'model') return PICK_MODES.has(w.mode) ? to('pick', { model: ev.id, picked: null }) : to('load', { model: ev.id, picked: null });
      return to('mode', { model: ev.id, modeFirst: false });
    // every mode that uses devices asks which ones (8.11.2026); "this computer" goes straight to the load
    case 'mode':
      if (w.modeFirst) return to('model', { mode: ev.mode, model: null, picked: null });
      return PICK_MODES.has(ev.mode) ? to('pick', { mode: ev.mode, picked: null }) : to('load', { mode: ev.mode, picked: null });
    case 'picked': return w.step === 'pick' && ev.ids?.length && (w.mode !== 'phone' || ev.ids.length === 1) ? to('load', { picked: ev.ids }) : w;
    case 'loaded': return to('done');
    case 'load-failed': return { ...w, error: ev.error };
    default: return w;
  }
}

// ---- the model and the mode

export function fitFor(m, p) {
  if (!p?.ram) return null;
  if (m.needMb <= p.ram * 0.8) return ['yes', `fits on ${p.name}`];
  if (m.needMb <= p.ram) return ['tight', `tight on ${p.name}`];
  return ['no', `too big for ${p.name}`];
}

// The models in the order the question shows them: what the phone has loaded first, then the
// catalog (phones can fetch those), then files only on this computer.
export function modelRows(models = [], phone = null) {
  const rank = (m) => (phone?.holds && m.file === phone.holds ? 0 : m.catalog ? 1 : 2);
  return models
    .map((m, i) => ({ ...m, onPhone: !!phone?.holds && m.file === phone.holds, fit: fitFor(m, phone), i }))
    .sort((a, b) => rank(a) - rank(b) || a.i - b.i)
    .map(({ i, ...m }) => m);
}

// Whether a model fits the way it is to run (19.11.2026), for the model list once the mode is
// picked: here = this computer alone; phone = the one phone; apart = every device holds a whole
// copy, so it is about each device; split = the parts together. Memory in MB, usable shares:
// `here` {max, now} (this computer's, max with other programs closed), `devices` [{name, mb}] (the
// counted devices besides this computer), `phone` {name, mb} or null. A file only on this computer
// cannot go to phones. Returns { off, tight }: off greys the model out, tight is a warning.
export function modeFit(mode, needMb, { here = { max: 0, now: 0 }, devices = [], phone = null, localOnly = false, llama = true } = {}) {
  const gbs = (mb) => (mb / 1024).toFixed(1);
  const need = `needs about ${gbs(needMb)} GB`;
  const fetchNote = 'only on this computer: phones fetch models from the internet';
  if (mode === 'here') {
    if (needMb > here.max) return { off: `${need}; this computer has about ${gbs(here.max)} GB for a model`, tight: null };
    return { off: null, tight: needMb > here.now ? `more than this computer has free right now (about ${gbs(here.now)} GB): close other programs` : null };
  }
  if (mode === 'phone') {
    if (localOnly) return { off: fetchNote, tight: null };
    if (!phone) return { off: null, tight: null };
    if (needMb > phone.mb) return { off: `${need}; ${phone.name} has about ${gbs(phone.mb)} GB for a model`, tight: null };
    return { off: null, tight: needMb > phone.mb * 0.85 ? `tight on ${phone.name}: close other apps on it` : null };
  }
  if (mode === 'apart') {
    if (localOnly) return { off: fetchNote, tight: null };
    const all = [...(llama ? [{ name: 'this computer', mb: here.now }] : []), ...devices];
    const fits = all.filter((d) => needMb <= d.mb);
    if (!fits.length) return { off: `${need}; apart, every device holds the whole model, and none has that much free`, tight: null };
    if (fits.length === all.length) return { off: null, tight: null };
    const small = all.filter((d) => needMb > d.mb).map((d) => d.name);
    return { off: null, tight: fits.length === 1
      ? `only ${fits[0].name} can hold it whole: apart, the others (${small.join(', ')}) cannot answer`
      : `${small.join(', ')} ${small.length === 1 ? 'is' : 'are'} too small for a whole copy: only ${fits.map((d) => d.name).join(', ')} answer` };
  }
  // split, and no mode yet: the devices together
  const max = here.max + devices.reduce((n, d) => n + d.mb, 0), now = here.now + devices.reduce((n, d) => n + d.mb, 0);
  if (needMb > max) return { off: `${need}; this computer and your devices have about ${gbs(max)} GB together`, tight: null };
  return { off: null, tight: needMb > now ? `more than is free right now (about ${gbs(now)} GB together): close other programs or add a device` : null };
}

// The four ways to run it as cards; a card that cannot work says why.
export function modeCards({ model = null, phone = null, peers = [], llama = false } = {}) {
  const localOnly = !!model && !model.catalog;
  const fetchNote = 'this file is only on this computer: phones fetch models from the internet';
  const setup = 'this computer is not ready to run models yet';
  const reachable = peers.filter((p) => p.reach?.ok);
  const cards = [
    { mode: 'phone', title: phone?.kind === 'pc' ? 'on the other computer' : 'on the phone', sub: phone ? `${phone.name} runs it; this computer only carries the words` : 'one phone runs it', recommended: true,
      why: !phone ? 'connect a phone first' : localOnly ? fetchNote : null },
    { mode: 'here', title: 'this computer', sub: 'only this computer runs it; no phone needed',
      why: !llama ? setup : null },
    { mode: 'apart', title: 'both, apart', sub: 'each its own copy; the fastest free one answers',
      why: !phone ? 'connect a phone first' : localOnly ? fetchNote : !llama && reachable.length < 2 ? `${setup}, or connect a second phone` : null },
    { mode: 'split', title: 'split', sub: 'one model spread over this computer and your devices',
      why: !llama ? setup : !phone ? 'connect a phone first' : phone.far ? 'split needs the phone nearby, not through a relay' : null },
  ];
  return cards.map((c) => ({ ...c, disabled: !!c.why }));
}

// ---- the devices step (8.11.2026): after the model and the mode, every mode that uses devices
// (phone, apart, split) asks which ones. The ones ready right now come ticked; nothing forces
// using all of them. "phone" takes exactly one; split's every ticked device holds a part; apart
// sends prompts only to the ticked ones.

export const PICK_MODES = new Set(['phone', 'apart', 'split']);

const nameKey = (name) => String(name || '').toLowerCase().replace(/samsung|galaxy/g, '').replace(/[^a-z0-9]/g, '');
const BUSY = /busy|in use|another computer|already serving/i;

// How one peer row is reached: its routes when the row carries them (one row per device with
// both a cable and a wi-fi route), else what the row itself is.
function routesOf(p) {
  // a road that is no cable and no relay: this wi-fi, the internet, or an anchor (engine.ts PeerRow)
  const net = p.via === 'anchor' ? 'anchor' : p.reachedBy === 'ipv6' || p.reachedBy === 'mapped' ? 'internet' : 'wi-fi';
  if (Array.isArray(p.routes) && p.routes.some((r) => r && typeof r === 'object')) return p.routes.filter((r) => r && typeof r === 'object').map((r) => ({ via: r.via === 'cable' ? 'cable' : r.via === 'relay' ? 'relay' : net, reach: r.reach ?? null, id: r.id ?? p.id }));
  // what the server sends: routes are the ids of the device's records, ways each way it is reached
  const w = p.ways ?? {};
  const ways = [['cable', w.cable], ['wifi', w.wifi], ['relay', w.relay]].filter(([, x]) => x);
  if (ways.length) return ways.map(([k, x]) => ({ via: k === 'cable' ? 'cable' : k === 'relay' ? 'relay' : net, reach: typeof x.ok === 'boolean' ? { ok: x.ok, ms: x.ms ?? undefined, reason: x.reason ?? undefined } : null, id: x.id ?? p.id }));
  return [{ via: p.cable ? 'cable' : p.far ? 'relay' : net, reach: p.reach ?? null, id: p.id }];
}

// A probe's error in plain words.
export function reasonWords(reason) {
  if (!reason) return null;
  if (/unplugged/i.test(reason)) return 'the cable is unplugged';
  if (BUSY.test(reason)) return reason;
  const k = pairError(reason);
  if (k === 'isolated') return 'cannot be reached from here: is it on this network?';
  if (k === 'closed') return 'nothing answers: is share this phone on?';
  return reason;
}

function stateOf(reach, p) {
  if (p?.busy || (reach && !reach.ok && BUSY.test(reach.reason ?? ''))) return 'busy';
  if (reach?.ok) return 'ready';
  if (reach) return 'off';
  return 'unknown';
}

// Each physical device once. A row that carries routes is one device already; otherwise a cable
// row and a wi-fi row of the same name are the same phone paired twice (the devices bubble groups
// them the same way). The id a load sends is the route that answers, the cable first.
export function deviceEntries(peers = []) {
  const groups = [];
  for (const p of peers) {
    const routes = routesOf(p);
    const key = nameKey(p.name);
    const cableRow = !p.routes && !!p.cable;
    const twin = !p.routes && key && groups.find((g) => !g.routed && g.key === key && g.rows.length === 1 && !!g.rows[0].cable !== cableRow);
    if (twin) { twin.rows.push(p); twin.routes.push(...routes); continue; }
    groups.push({ key, routed: !!p.routes, rows: [p], routes: [...routes] });
  }
  return groups.map((g) => {
    const order = (r) => (r.reach?.ok ? 0 : 2) + (r.via === 'cable' ? 0 : 1);
    const routes = [...g.routes].sort((a, b) => order(a) - order(b));
    const best = routes[0];
    const head = g.rows.find((r) => r.id === best.id) ?? g.rows[0];
    const ram = Math.max(0, ...g.rows.map((r) => r.ram ?? 0)) || null;
    const ms = routes.filter((r) => r.reach?.ok && r.reach.ms).map((r) => r.reach.ms);
    const states = g.rows.map((r) => stateOf(routes.find((x) => x.id === r.id)?.reach ?? r.reach, r));
    const state = routes.some((r) => r.reach?.ok) ? 'ready' : states.includes('busy') ? 'busy' : states.includes('off') ? 'off' : 'unknown';
    return {
      id: best.id,                                    // what the load sends
      ids: [...new Set([...g.rows.map((r) => r.id), ...routes.map((r) => r.id), ...g.rows.flatMap((r) => (r.routes ?? []).filter((x) => typeof x === 'string'))])],
      name: (g.rows.find((r) => r.cable) ?? head).name,
      local: false,
      state,
      reason: state === 'ready' ? null : reasonWords(routes.map((r) => r.reach?.reason).find(Boolean) ?? null),
      via: [...new Set(routes.map((r) => r.via))],
      far: routes.every((r) => r.via === 'relay'),
      away: routes.every((r) => r.via === 'relay' || r.via === 'internet' || r.via === 'anchor'),   // not on this wi-fi or a cable
      ram,
      ms: ms.length ? Math.min(...ms) : null,
      holds: g.rows.map((r) => r.holds).find(Boolean) ?? null,
    };
  });
}

// This computer as an entry: always in a split (the words go in and come out here); in apart it
// runs its own copy when llama.cpp is here and the model's file is too.
export function hereEntry({ mode, model = null, llama = false, freeMb = null } = {}) {
  const why = !llama ? 'not ready to run models yet'
    : mode === 'apart' && model && !model.here ? 'the model file is not on this computer (load it once with "this computer" to fetch it)' : null;
  return { id: 'here', ids: ['here'], name: 'this computer', local: true, fixed: mode === 'split', state: why ? 'off' : 'ready', reason: why, via: ['main device'], far: false, ram: freeMb, ms: null, holds: null };
}

// The rows the step shows for a mode: this computer first (not for "phone"), then the devices.
// Split cannot use a device behind a relay: it is shown, off, with why.
export function pickRows({ mode, peers = [], model = null, llama = false, freeMb = null } = {}) {
  const devs = deviceEntries(peers).map((e) => (mode === 'split' && e.far ? { ...e, state: 'off', reason: 'split needs it nearby, not through a relay', blocked: true } : e));
  const rank = { ready: 0, busy: 1, unknown: 2, off: 3 };
  devs.sort((a, b) => rank[a.state] - rank[b.state]);
  return mode === 'phone' ? devs : [hereEntry({ mode, model, llama, freeMb }), ...devs];
}

// What fits where. Phone and apart: each ticked device runs the whole model. Split: the parts
// together (this computer's free memory × 0.7 and every device's × 0.75, the planner's shares).
export function fitOf(mode, model, e) {
  if (!model?.needMb || !e?.ram) return null;
  if (mode === 'split') return null;
  return fitFor(model, e);
}

// Which rows start ticked. `last` is what this browser remembers for the mode: { skip: ids the
// user unticked while they were ready, here: false when this computer was unticked in apart,
// id: the phone picked last }. Readiness is checked every time: only ready rows are ticked.
export function preselect(mode, rows = [], model = null, last = {}, prefer = []) {
  const ready = rows.filter((r) => r.state === 'ready' && !r.blocked);
  if (mode === 'phone') {
    // the one just connected, else the last one, else where the model fits best
    const room = { yes: 0, tight: 2, no: 3 };
    const score = (r) => room[fitOf(mode, model, r)?.[0]] ?? 1;
    const want = [...prefer, last.id].filter(Boolean);
    const pick = want.map((id) => ready.find((r) => r.ids.includes(id))).find(Boolean)
      ?? [...ready].sort((x, y) => score(x) - score(y))[0] ?? null;
    return pick ? [pick.id] : [];
  }
  const skip = new Set(last.skip ?? []);
  return ready.filter((r) => {
    if (r.fixed) return true;
    if (r.local) return last.here !== false;
    if (r.ids.some((id) => skip.has(id))) return false;
    return mode === 'split' || fitOf(mode, model, r)?.[0] !== 'no';
  }).map((r) => r.id);
}

// One tick or untick. "phone" keeps exactly one; this computer in a split cannot be unticked.
export function toggle(mode, picked = [], row) {
  if (row.fixed || row.blocked) return picked;
  if (mode === 'phone') return [row.id];
  return picked.includes(row.id) ? picked.filter((id) => id !== row.id) : [...picked, row.id];
}

// What to remember after the step: the ready rows left unticked, and this computer in apart.
export function remember(mode, rows = [], picked = []) {
  if (mode === 'phone') return { id: picked[0] ?? null };
  const out = { skip: rows.filter((r) => !r.local && r.state === 'ready' && !picked.includes(r.id)).flatMap((r) => r.ids) };
  if (mode === 'apart') out.here = picked.includes('here');
  return out;
}

const gbs = (mb) => `${(mb / 1024).toFixed(1)} GB`;

// Before the load: whether it can go, and the words for what will not work. `block`: the button
// waits; `warn`: said plainly, the load can still go (a device may answer by then).
export function pickCheck({ mode, model = null, rows = [], picked = [], hereFreeMb = null } = {}) {
  const on = rows.filter((r) => picked.includes(r.id));
  const devs = on.filter((r) => !r.local);
  const warn = [];
  let block = null;
  if (mode === 'phone' && on.length !== 1) block = 'pick the one device that runs it';
  if (mode === 'apart' && !on.length) block = 'pick at least one device';
  if (mode === 'split' && !devs.length) block = 'pick at least one device besides this computer (or go back and pick "this computer")';
  for (const r of on) {
    if (r.local && r.state !== 'ready') warn.push(`this computer cannot join: ${r.reason}.`);
    else if (r.state === 'off') warn.push(`${r.name} does not answer${r.reason ? ` (${r.reason})` : ''}: ${mode === 'phone' ? 'the load will fail unless it answers by then' : 'it will be left out unless it answers by then'}.`);
    else if (r.state === 'busy') warn.push(`${r.name} is busy${r.reason ? ` (${r.reason})` : ''}: it may refuse.`);
    else if (r.state === 'unknown') warn.push(`${r.name} has not been checked yet: the load tries it.`);
    const f = fitOf(mode, model, r);
    if (f?.[0] === 'no') warn.push(`${model.name} is too big for ${r.name}: it has about ${gbs(r.ram)} free, the model needs about ${gbs(model.needMb)}.`);
    else if (f?.[0] === 'tight') warn.push(`${model.name} is tight on ${r.name} (about ${gbs(r.ram)} free for ${gbs(model.needMb)}): close other apps on it.`);
  }
  if (mode === 'split' && model?.needMb) {
    const here = on.find((r) => r.local);
    const offer = Math.round(((here?.ram ?? hereFreeMb ?? 0) * 0.7) + devs.reduce((n, r) => n + (r.ram ?? 0) * 0.75, 0));
    if (offer && offer < model.needMb) warn.push(`${model.name} needs about ${gbs(model.needMb)}; the ticked devices offer about ${gbs(offer)} together: tick more, or pick a smaller model.`);
  }
  if (mode === 'apart' && on.length && on.every((r) => r.local)) warn.push('only this computer is ticked: no phone takes prompts.');
  return { ok: !block, block, warn };
}

// The load body's devices: exactly the ticked ones. `all` tells the engine to use these and no
// others (and, in a split, to give every one a part); `here` says whether this computer runs its
// own copy in apart.
export function pickBody(mode, picked = []) {
  if (mode === 'here') return { peers: [] };
  const peers = picked.filter((id) => id !== 'here');
  if (mode === 'phone') return { peers: peers.slice(0, 1), all: true };
  if (mode === 'apart') return { peers, all: true, here: picked.includes('here') };
  return { peers, all: true };
}

// Who could read the chat, said before the load. Not only a device that runs the whole model: one
// that holds a part of a split can work the words back out of what it is sent, however deep its
// part sits (measured 1.1.2027, docs/SECURITY.md "a device in a split can read the chat").
export function readersLine(mode, rows = [], picked = []) {
  if (!PICK_MODES.has(mode)) return null;
  const names = rows.filter((r) => !r.local && picked.includes(r.id)).map((r) => r.name);
  if (!names.length) return null;
  const who = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return `whoever controls ${who} could read this chat${mode === 'split' ? ', even with only a part of the model on it' : ''}. use devices of people you would show it to.`;
}

// What the button says.
export function pickGo(mode, picked = []) {
  const n = picked.length;
  if (mode === 'phone') return n === 1 ? 'load on it' : 'pick one';
  if (mode === 'split') return n > 1 ? `split over ${n} devices` : 'pick at least one';
  return n ? `load on ${n} device${n === 1 ? '' : 's'}` : 'pick at least one';
}

// Which devices a load asks for (the advanced sheet and old callers).
export function loadPeers(mode, phone, peers = []) {
  if (mode === 'here') return [];
  if (mode === 'phone') return phone ? [phone.id] : [];
  const ids = peers.filter((p) => p.reach?.ok && (mode !== 'split' || !p.far)).map((p) => p.id);
  if (phone && !ids.includes(phone.id)) ids.unshift(phone.id);
  return ids;
}

// ---- start a chat: where first, then with whom, the model last (docs/BAGLANTI.md, A1-A6)
//
//   where ─┬─ here ──────────────────────────────────────────► model ── load ── done
//          └─ net ── range (local | far) ── devices ── model ── plan ── load ── done
//                                             │                  └─ change ── mode ── pick ── load
//                                             └─ add ─┬─ how / cable / wi-fi steps (local) ─┐
//                                                     └─ invite (far) ──────────────────────┴─ devices (the new one ticked)
//
// Only a walk with `flow: 'where'` moves this way. Nobody picks a mode: once the model is known,
// choose() says which devices and which mode, in one sentence, and "change" opens the old mode
// and devices questions for whoever wants to.

export const WHERE_STAGES = ['where', 'devices', 'model', 'plan', 'load'];
const WHERE_STAGE_OF = {
  where: 0,
  range: 1, devices: 1, invite: 1, how: 1, connected: 1,
  'cable-plug': 1, 'cable-share': 1, 'cable-code': 1, 'wifi-share': 1, 'wifi-list': 1, 'wifi-code': 1, 'wifi-check': 1, 'wifi-apart': 1, hotspot: 1,
  model: 2, plan: 3, mode: 3, pick: 3, load: 4, done: 4,
};
export const whereStageOf = (step) => WHERE_STAGE_OF[step] ?? 0;
// the dots of a walk: this computer alone has no devices and no plan to show
export const whereDots = (w) => (w?.where === 'here' ? WHERE_STAGES.filter((s) => s !== 'devices' && s !== 'plan') : WHERE_STAGES);

// A new start-a-chat walk (`kind`: chat or code). A load running: its progress.
export function startWhere({ kind = 'chat', status = null } = {}) {
  return { ...initial(), flow: 'where', chat: true, kind, step: status?.loading ? 'load' : 'where', where: null, range: null, ticked: [], adding: false, plan: null, changed: false };
}

// The devices step's rows: every device trusted once (each physical device once), the ones that
// answer now first (A3). range 'local': only those on this wi-fi or a cable. In these rows `far` is
// any road off this network; `relay` one that carries words only, never a part of a split.
export function whereRows(peers = [], range = null) {
  const rank = { ready: 0, busy: 1, unknown: 2, off: 3 };
  return deviceEntries(Array.isArray(peers) ? peers : []).map(({ away, ...e }) => ({ ...e, far: away, relay: e.far })).filter((e) => range !== 'local' || !e.far).sort((a, b) => (rank[a.state] ?? 3) - (rank[b.state] ?? 3));
}

// Which come ticked: every trusted device that answers now (A3). The person may untick any.
export function whereTicked(rows = []) {
  return (Array.isArray(rows) ? rows : []).filter((r) => r && !r.local && r.state === 'ready').map((r) => r.id);
}

// The rows with `ticked` set from the walk's ticked ids (any id of a device ticks it): what choose() reads.
export function tickRows(rows = [], ticked = []) {
  const on = new Set(Array.isArray(ticked) ? ticked : []);
  return (Array.isArray(rows) ? rows : []).map((r) => ({ ...r, ticked: on.has(r.id) || (r.ids ?? []).some((id) => on.has(id)) }));
}

const SHARE_HERE = 0.7;
const SHARE_DEVICE = 0.75;
const names = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`);

// What the system picks once the model is known (A6, decision 10). Pure.
//   model: { id, name, needMb, catalog }   (needMb in MB; catalog: phones can fetch it)
//   rows:  device rows (whereRows, then tickRows): { id, name, state, ram (MB free), far, ms, ticked }
//   here:  { freeMb, llama } for this computer, or null when not known
// Returns { mode, picked, why }: mode 'here' | 'phone' | 'split' (never 'apart'), or null when
// nothing can run it; picked: the ids the load sends ('here' for this computer); why: one plain
// sentence that says which devices, which mode and why.
export function choose({ model = null, rows = [], here = null } = {}) {
  if (!model) return { mode: null, picked: [], why: 'Pick a model first.' };
  const name = model.name ?? model.id ?? 'this model';
  const need = Number(model.needMb) > 0 ? Number(model.needMb) : null;
  const hereOk = here?.llama !== false;
  const hereShare = Number(here?.freeMb) > 0 ? Math.round(Number(here.freeMb) * SHARE_HERE) : 0;
  const share = (r) => (Number(r.ram) > 0 ? Math.round(Number(r.ram) * SHARE_DEVICE) : 0);
  const ready = (Array.isArray(rows) ? rows : []).filter((r) => r && !r.local && r.ticked === true && r.state === 'ready');
  const best = (a, b) => (a.far ? 1 : 0) - (b.far ? 1 : 0) || share(b) - share(a) || (a.ms ?? 1e9) - (b.ms ?? 1e9);
  const onPhone = (r, lead) => ({ mode: 'phone', picked: [r.id], why: `${lead}, so ${r.name} runs ${name} by itself and this computer only passes the words back and forth.` });
  const noLlama = 'this computer is not ready to run models yet';

  if (need === null) {
    if (hereOk) return { mode: 'here', picked: ['here'], why: `The size of ${name} is not known, so this computer runs it alone and no other device is used.` };
    const r = model.catalog ? [...ready].sort(best)[0] : null;
    if (r) return onPhone(r, `The size of ${name} is not known and ${noLlama}`);
    return { mode: null, picked: [], why: `${name} cannot run: ${noLlama}, and no ticked device that answers can take it.` };
  }
  if (hereOk && need <= hereShare) {
    return { mode: 'here', picked: ['here'], why: `This computer has about ${gbs(hereShare)} free for a model, enough for ${name} (about ${gbs(need)}), so it runs here alone and no other device is used.` };
  }
  const hereWords = !hereOk ? `${noLlama[0].toUpperCase()}${noLlama.slice(1)}`
    : hereShare ? `This computer has about ${gbs(hereShare)} free for a model, not enough for ${name} (about ${gbs(need)})`
    : `How much memory this computer has free is not known`;
  if (model.catalog) {
    const whole = ready.filter((r) => share(r) >= need).sort(best)[0];
    if (whole) return onPhone(whole, `${hereWords}; it fits whole on ${whole.name}`);
  }
  if (!hereOk) return { mode: null, picked: [], why: `${hereWords}, and no ticked device that answers can hold ${name} (about ${gbs(need)}) whole, so it cannot run: set up this computer, add a device or pick a smaller model.` };
  // split: this computer plus the fewest devices that cover it, the nearby ones before the far ones
  const lan = ready.filter((r) => !r.far && !r.relay).sort((a, b) => share(b) - share(a));
  const far = ready.filter((r) => r.far && !r.relay).sort((a, b) => share(b) - share(a));
  const used = [];
  let sum = hereShare;
  for (const r of [...lan, ...far]) { if (sum >= need) break; used.push(r); sum += share(r); }
  if (!used.length) return { mode: null, picked: [], why: `${hereWords}, and no ticked device answers right now to share it with, so it cannot run: add a device or pick a smaller model.` };
  const who = names(['this computer', ...used.map((r) => r.name)]);
  const farWords = used.some((r) => r.far) ? ` (${names(used.filter((r) => r.far).map((r) => r.name))} through the internet, which is slower)` : '';
  const why = sum >= need
    ? `${hereWords}, so it is split between ${who}${farWords}: together they have about ${gbs(sum)} for it.`
    : `${hereWords}, so it is split between ${who}${farWords}, but together they have only about ${gbs(sum)} for it and it may not load: tick more devices or pick a smaller model.`;
  return { mode: 'split', picked: ['here', ...used.map((r) => r.id)], why };
}

const WHERE_KEEP = ['flow', 'chat', 'kind', 'where', 'range', 'ticked', 'adding'];
const keepWhere = (w) => Object.fromEntries(WHERE_KEEP.map((k) => [k, w[k]]));
const tickOne = (ticked = [], id) => (id && !ticked.includes(id) ? [...ticked, id] : ticked);

function whereBack(w) {
  switch (w.step) {
    case 'where': return null;
    case 'range': return 'where';
    case 'devices': return 'range';
    case 'how': return w.adding ? 'devices' : null;
    case 'invite': return 'devices';
    case 'model': return w.where === 'here' ? 'where' : 'devices';
    case 'plan': return 'model';
    case 'mode': return 'plan';
    case 'pick': return 'mode';
    case 'load':
      if (w.changed) return w.picked && PICK_MODES.has(w.mode) ? 'pick' : 'mode';
      return w.where === 'here' ? 'model' : 'plan';
    default: return backOld(w);
  }
}

function nextWhere(w, ev) {
  const to = (step, more = {}) => ({ ...w, error: null, ...more, step });
  const ticked = Array.isArray(w.ticked) ? w.ticked : [];
  switch (ev?.type) {
    case 'back': {
      const b = whereBack(w);
      return b ? to(b, b === 'plan' ? { changed: false, mode: w.plan?.mode ?? null, picked: w.plan?.picked ?? null } : {}) : w;
    }
    case 'where':
      if (w.step !== 'where') return w;
      if (ev.where === 'here') return to('model', { where: 'here', range: null, mode: 'here', picked: ['here'], plan: null, changed: false });
      if (ev.where === 'net') return to('range', { where: 'net' });
      return w;
    // the ones that answer now come ticked (A3), when the page passes the rows
    case 'range':
      if (w.step !== 'range' || (ev.range !== 'local' && ev.range !== 'far')) return w;
      return to('devices', { range: ev.range, ticked: Array.isArray(ev.rows) ? whereTicked(ev.rows) : ticked });
    case 'ticked': return w.step === 'devices' && Array.isArray(ev.ids) ? { ...w, ticked: [...ev.ids] } : w;
    case 'tick': {
      if (w.step !== 'devices' || !ev.id) return w;
      const ids = Array.isArray(ev.ids) && ev.ids.length ? ev.ids : [ev.id];
      const on = ids.some((id) => ticked.includes(id));
      return { ...w, ticked: on ? ticked.filter((id) => !ids.includes(id)) : [...ticked, ev.id] };
    }
    case 'add':
      if (w.step !== 'devices') return w;
      if (w.range === 'far') return to('invite', { adding: true });
      return to('how', { adding: true, way: null, serial: null, found: null, typed: false, peerId: null });
    case 'joined': case 'paired': case 'reached':
      if (w.step === 'invite') return ev.peerId ? to('devices', { adding: false, peerId: ev.peerId, ticked: tickOne(ticked, ev.peerId) }) : w;
      if (ev.type === 'joined') return w;
      break;
    case 'continue':
      if (w.step === 'connected' && w.adding) return to('devices', { adding: false, ticked: tickOne(ticked, w.peerId) });
      if (w.step === 'devices') return to('model', { plan: null, changed: false });
      break;
    case 'model':
      if (w.step !== 'model' || !ev.id) return w;
      if (w.where === 'here') return to('load', { model: ev.id, mode: 'here', picked: ['here'], plan: null });
      return to('plan', { model: ev.id, plan: ev.plan ?? null, mode: ev.plan?.mode ?? null, picked: ev.plan?.picked ?? null, changed: false });
    case 'planned':
      return w.step === 'plan' && ev.plan ? { ...w, plan: ev.plan, mode: ev.plan.mode ?? null, picked: ev.plan.picked ?? null } : w;
    case 'go':
      if (w.step !== 'plan' || !w.plan?.mode || w.plan.mode === 'apart') return w;
      return to('load', { mode: w.plan.mode, picked: w.plan.picked ?? null, changed: false });
    case 'change': return w.step === 'plan' ? to('mode', { changed: true }) : w;
    case 'mode':
      if (w.step !== 'mode' || !ev.mode) return w;
      return PICK_MODES.has(ev.mode) ? to('pick', { mode: ev.mode, picked: null }) : to('load', { mode: ev.mode, picked: null });
    default: break;
  }
  // the cable and wi-fi steps, the devices question and the load move as they always have;
  // a reset among them (another way, the cable instead) keeps this walk's own fields
  const r = nextOld(w, ev ?? {});
  return r !== w && r.flow !== 'where' ? { ...r, ...keepWhere(w) } : r;
}

// The one-tap suggestions on top of "which model?" (2.1.2027). `list`: what can run, best score first,
// each { score, exam, here, size, needMb, tight }. The brain's own measure (godseye/branches/models.ts,
// bestOf and diskFor; a test holds the two together): the top score, unless one within 10 points did at
// least 3 better in kula's own questions; and never a download the disk has no room for (diskMb null:
// not asked). Not its speed: the page does not know it before a load. `better`: one clearly above that
// needs up to closeMb, so other programs closed (null: not offered). noDisk: the disk ruled one out.
export function startPicks(list, { diskMb = null, closeMb = null } = {}) {
  const room = (m) => m.here || diskMb == null || (m.size ?? 0) / 1048576 + 512 <= diskMb;
  const can = list.filter(room);
  const fits = can.filter((m) => !m.tight);
  const top = fits[0] ?? null;
  const rival = top?.exam ? fits.filter((m) => m.exam && m.exam.of === top.exam.of && m.score >= top.score - 10 && m.exam.right >= top.exam.right + 3).sort((a, b) => b.exam.right - a.exam.right)[0] : null;
  const good = rival ?? top;
  const behind = (m) => !!(good?.exam && m.exam && m.exam.of === good.exam.of && m.exam.right <= good.exam.right);
  const better = closeMb == null ? null : can.find((m) => m.tight && m.needMb <= closeMb && m.score >= (good?.score ?? 0) + 10 && !behind(m)) ?? null;
  return { good, better, noDisk: list.some((m) => !room(m) && (!m.tight || (closeMb != null && m.needMb <= closeMb)) && m.score > (good?.score ?? 0)) };
}
