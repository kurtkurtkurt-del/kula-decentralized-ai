// `kula-node ui`: a chat page on this computer for a model that runs on a phone (or on several
// devices, or here). Served like the dashboard (dashboard/server.ts): bound to 127.0.0.1 and
// nothing else, every page route under a random path prefix, a foreign Host header (dns
// rebinding) refused, a POST only from this very origin. Next to it, outside the prefix, an
// OpenAI-compatible endpoint (/v1/models, /v1/chat/completions) for editors and tools; it wants
// the bearer token printed at start. Peer secrets and pins never leave the process: peers go
// out as `peerRow`s. The /v1 token is the one value the page is given (its settings show it);
// this computer's pairing code leaves only inside its qr image (GET hostpair.svg).
//
// Invite mode (off by default; `--lan` or the page's toggle): a second listener on this
// computer's lan address, same port, for guests who scanned the invite qr (invite.ts). Who is
// who is decided by the listener a request came in on: 127.0.0.1 is the owner, the lan address
// is a guest and needs the session cookie. Guests chat with whatever is loaded and see their
// own chats (a folder per session); peers, loading, settings, the /v1 token and everybody
// else's chats are the owner's. /v1 is never on the lan listener. The lan leg is plain http:
// anyone on that wi-fi who listens can read the chat text; the page says so next to the toggle.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { packageRoot, home } from '../paths.js';
import { version } from '../build.js';
import { TAG } from '../llama.js';
import { BASE_HEADERS, Sse } from '../dashboard/server.js';
import type { Message } from '../apart.js';
import { Engine, hostLabel, type LoadEvent } from './engine.js';
import { ChatStore, ID_RE } from './store.js';
import { ProjectRunner } from './projects.js';
import { GodsEye } from '../godseye/index.js';
import { sameAction, sameDismissal } from '../godseye/eye.js';
import { canUndo, needsConfirm } from '../godseye/change.js';
import type { SuggestAction, UndoAction } from '../godseye/types.js';
import { kulaSnapshot } from './godseye-feed.js';
import { openBox } from '../godseye/box.js';
import { replayBox } from '../godseye/replay.js';
import { Invite, INVITE_TTL_MS, type Guest } from './invite.js';
import { qrSvg } from '../dashboard/qr.js';
import { ShareHere, joinedWithoutLink } from './sharehere.js';
import { lanIPv4 } from '../sysinfo.js';
import { splitPhotos, PHOTO_MAX_CHARS } from './vision.js';

export const UI_PORT = 50590;

export interface UiOptions {
  port: number;            // 0: any free port (tests)
  engine: Engine;
  store?: ChatStore;
  token?: string;          // the /v1 bearer token; default: ~/.kula-node/ui-token
  prefix?: string;         // the page's path prefix; default: a fresh random one (kula-node ui passes ~/.kula-node/ui-prefix)
  log?: (s: string) => void;
  staticDir?: string;
  lan?: boolean;               // start with invites on
  lanHost?: string | null;     // the address guests reach; default: this computer's lan ipv4
  inviteTtlMs?: number;        // an invite (and the sessions it made) lasts this long; 8 h
  onInvite?: (url: string | null) => void; // told every new invite url (null: invites off)
  projects?: ProjectRunner;    // night projects; kula-node ui starts one that watches the clock
  eye?: GodsEye | false;       // god's eye (src/godseye), the brain; default: one that looks every 5 s, false: none
  share?: ShareHere;           // "share this computer" (a worker for other devices); default: a real one on port 50551
  rootRedirect?: boolean;      // GET / answers 302 to the page (only for a kula.app installed before KULA_LAUNCHER=2); default false
}

export interface InviteInfo { on: boolean; url: string | null; host: string | null; expiresAt: number | null; guests: number; error?: string }

export interface UiServer {
  port: number;
  prefix: string;
  url: string;
  token: string;
  openaiBase: string;
  invite: { set(on: boolean): Promise<InviteInfo>; rotate(): Promise<InviteInfo>; info(): InviteInfo };
  close(): Promise<void>;
}

type Via = 'loop' | 'lan';
type Who = { role: 'owner' } | { role: 'guest'; guest: Guest; store: ChatStore };

const hostPort = (h: string, port: number) => `${h.includes(':') ? `[${h}]` : h}:${port}`;

const GONE_PAGE = (why: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>kula chat</title></head><body><p>${why.replace(/[&<>"']/g, '')}</p><p>ask whoever runs kula on that computer for a new qr code.</p></body></html>`;

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
export const UI_STATIC = ['index.html', 'app.js', 'app.css', 'fonts.css', 'markdown.js', 'wizard.js', 'chatmodel.js', 'skills.js', 'learn.js', 'brainmap.js', 'replay.js', 'replay.css'];
// tools/pack.mjs bakes these in: a packed executable has no static folder next to it
declare const __KULA_UI_STATIC__: Record<string, string> | undefined;

export function uiStaticDir(): string {
  return path.join(packageRoot(), 'src', 'ui', 'static');
}

// The page may use the camera (to read the phone's qr) and nothing from anywhere else.
const PAGE_HEADERS = {
  ...BASE_HEADERS,
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src data:; media-src 'self' blob:; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  'permissions-policy': 'camera=(self), microphone=(), geolocation=()',
};

function send(res: http.ServerResponse, code: number, body: string | Buffer, type = 'text/plain; charset=utf-8', extra: Record<string, string> = {}) {
  res.writeHead(code, { ...PAGE_HEADERS, 'content-type': type, 'content-length': Buffer.byteLength(body), ...extra });
  res.end(body);
}
const json = (res: http.ServerResponse, code: number, body: unknown) => send(res, code, JSON.stringify(body), 'application/json; charset=utf-8');

// The /v1 token: kept in ~/.kula-node/ui-token (600) so an editor's config survives a restart.
export function loadOrCreateToken(rotate = false): string {
  const file = path.join(home(), 'ui-token');
  if (!rotate) {
    try { const t = fs.readFileSync(file, 'utf8').trim(); if (/^kula-[0-9a-f]{40}$/.test(t)) return t; } catch {}
  }
  const t = `kula-${randomBytes(20).toString('hex')}`;
  fs.writeFileSync(file, t + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  return t;
}

// The page's path prefix: kept in ~/.kula-node/ui-prefix (600) so the address stays the same
// across restarts and can be bookmarked; --new-prefix makes a new one.
export const PREFIX_RE = /^[0-9a-f]{24}$/;
// the kept prefix, or null when there is none (yet) or it is not one; never writes (finding E3:
// `/` no longer hands the prefix out, the cli and the mac launcher read it from this 600 file)
export function readPrefix(): string | null {
  try { const t = fs.readFileSync(path.join(home(), 'ui-prefix'), 'utf8').trim(); return PREFIX_RE.test(t) ? t : null; } catch { return null; }
}
export function loadOrCreatePrefix(rotate = false): string {
  const file = path.join(home(), 'ui-prefix');
  if (!rotate) {
    try { const t = fs.readFileSync(file, 'utf8').trim(); if (PREFIX_RE.test(t)) return t; } catch {}
  }
  const t = randomBytes(12).toString('hex');
  fs.writeFileSync(file, t + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  return t;
}

const ROOT_404 = "kula's page has its own address on this computer: run kula-node ui";

const sameSecret = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

// OpenAI messages to kula's: text parts joined; developer counts as system, tool as user.
export function fromOpenAi(list: unknown): Message[] {
  if (!Array.isArray(list)) return [];
  return list.map((m: any) => {
    const role = m?.role === 'assistant' ? 'assistant' : m?.role === 'system' || m?.role === 'developer' ? 'system' : 'user';
    const c = m?.content;
    const content = typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: any) => (typeof p === 'string' ? p : p?.type === 'text' || typeof p?.text === 'string' ? String(p.text ?? '') : '')).join('') : '';
    return { role, content } as Message;
  });
}

// The same with each message's photos (OpenAI image_url parts: a url string or { url }), for
// splitPhotos: only the newest user message's are looked at, and only data: urls are taken.
export function fromOpenAiPhotos(list: unknown): { role: Message['role']; content: string; photos?: unknown[] }[] {
  if (!Array.isArray(list)) return [];
  const text = fromOpenAi(list);
  return list.map((m: any, i) => {
    const c = m?.content;
    const photos = Array.isArray(c) ? c.filter((p: any) => p?.type === 'image_url').map((p: any) => (typeof p.image_url === 'string' ? p.image_url : p.image_url?.url)) : [];
    return photos.length ? { ...text[i], photos } : text[i];
  });
}

// Bodies: a chat carries at most three shrunk photos (ui/vision.ts: 1 MB each at most) next to
// its text; a stored chat its photos (6 MB at most) and text; the rest is small.
const CHAT_BODY = 4 << 20;
const CHATS_BODY = 8 << 20;

// A JSON body of at most `limit` bytes. One that is bigger is read to its end without being
// kept (up to twice the limit, then the connection is cut), so the answer can say why.
export function readJson(req: http.IncomingMessage, limit: number): Promise<any> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let n = 0;
    req.on('data', (d: Buffer) => {
      n += d.length;
      if (n > limit * 2) req.destroy();
      else if (n <= limit) parts.push(d);
    });
    req.on('end', () => {
      if (n > limit) return reject(new Error('body too large'));
      const text = Buffer.concat(parts).toString('utf8');
      if (!text.trim()) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
    req.on('close', () => { if (n > limit) reject(new Error('body too large')); });
  });
}

const posNum = (v: unknown, d: number, max: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : d; };

/** a brain card's action that cannot run as the card says: with the http answer's code (409: the
 *  state moved since the card was drawn, 500: kula could not do it) */
class Refused extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

export async function startUi(opts: UiOptions): Promise<UiServer> {
  const log = opts.log ?? (() => {});
  const engine = opts.engine;
  const store = opts.store ?? new ChatStore();
  // night projects: without one given (tests) the routes answer but nothing watches the clock
  const projects = opts.projects ?? new ProjectRunner(engine, store, undefined, { awake: false });
  // god's eye, the brain: watches from above, fed copies only (godseye/types.ts, godseye-feed.ts)
  const eye = opts.eye === false ? null : opts.eye ?? new GodsEye({ snapshot: () => kulaSnapshot(engine, projects), dir: path.join(home(), 'godseye'), log, box: { dir: path.join(home(), 'godseye', 'box') } });
  eye?.start();
  const shareHere = opts.share ?? new ShareHere({ log });
  // a device registered with this computer's anchor (sharing with the anchor on) is one hop away
  if (typeof engine.attachAnchor === 'function') engine.attachAnchor(() => (typeof shareHere.anchorHub === 'function' ? shareHere.anchorHub() : null));
  // joined an anchor: this computer registers there through its share (started when off)
  if (typeof engine.attachJoin === 'function') engine.attachJoin(() => { if (typeof shareHere.joined === 'function') void shareHere.joined().catch(() => {}); });
  // the anchor was on when kula last ran: it is on again (docs/ANCHOR.md)
  if (typeof shareHere.resume === 'function') void shareHere.resume().catch((e) => log(`anchor: ${(e as Error).message}`));
  // the share view with the joined anchors even while not sharing (then nothing registers there)
  const shareView = () => {
    const v = shareHere.view();
    if (v.joined?.length || typeof engine.joinedAnchors !== 'function') return v;
    return { ...v, joined: engine.joinedAnchors().map((a) => joinedWithoutLink(a.name, v)) };
  };

  // the brain's cards (11.11.2026; accept, reject and undo 17.11.2026, DECISIONS 5): the one way a
  // card's action, or the undo of the last accept, reaches kula's engine. Each kind first checks that
  // the state is still what the card saw (else a Refused 409 and nothing runs), then does exactly what
  // the person's own button does. noop: the state already was what the action asks (nothing written).
  const runAction = async (a: SuggestAction | UndoAction, id: string): Promise<{ word: string; noop?: true }> => {
    switch (a.do) {
      case 'load': {
        if (engine.status().loading) throw new Error('already loading: wait, or stop it');
        // in the background like the person's own load; the page follows it in status
        // here:false (apart only, finding C1): the card leaves this computer out, as it says
        // finding E1: a card's device list is exact, as the page's picked devices are (all: true);
        // [] is "this computer alone", never "every paired device"
        // finding D2: the card is hidden by the caller before the load has run; a load that fails
        // shows it again at the next view (only the person's next tap loads, nothing here retries)
        engine.load({ model: a.model, mode: a.mode, peers: a.devices, ctx: a.ctx, all: true, here: a.here }, () => {}, { by: 'card' })
          .catch((e) => {
            log(`brain card ${id}: ${(e as Error)?.message ?? String(e)}`);
            eye?.unhide(id, `the load failed: ${(e as Error)?.message ?? String(e)}`, a);
          });
        return { word: `loading ${a.model} (${a.mode})` };
      }
      case 'unload': await engine.unload(); return { word: 'unloaded' };
      case 'fetch': {
        const r = engine.fetchModel(a.model);
        if (!r.started) throw new Error(r.why ?? 'not started');
        return { word: `fetching ${a.model}` };
      }
      case 'probe': await engine.probe(a.devices); return { word: 'looked again' };
      case 'open': return { word: 'opened' };   // only moves the page
      // a friend's daily limit through this anchor: only from the cap the card saw (finite, > 0 by cleanAction)
      case 'cap': {
        let now: number | null = null;
        try { now = engine.anchor().capDay; } catch {}
        if (now === null) throw new Refused(409, 'this computer is not an anchor now: look again');
        if (now === Math.round(a.gb * 1e9)) return { word: `already ${a.gb} GB a day`, noop: true };
        if (now !== Math.round(a.from * 1e9)) throw new Refused(409, 'the daily limit changed since you saw it: look again');
        shareHere.setFriendCap(a.gb);
        return { word: `a friend's device may pass ${a.gb} GB a day` };
      }
      // the anchor switch, as share/anchor turns it. On: a share that cannot start is a 500 and the
      // switch goes back to what it was, so a failed accept leaves nothing turned on (the card was
      // never hidden: the caller hides it only after this returns). A share that ran before the
      // accept runs again after a failed one (verdict B1): the restart took it down.
      case 'anchor': {
        const was = shareHere.view();
        const before = was.anchor;
        if (a.on) {
          if (before.live) throw new Refused(409, 'this computer is an anchor already');
          const v = await shareHere.setAnchor(true);
          if (v.error || !v.anchor.live) {
            if (!before.on) await shareHere.setAnchor(false).catch(() => {});
            if (was.on && !shareHere.view().on) await shareHere.start().catch(() => {});
            throw new Refused(500, v.error ?? 'the anchor did not start');
          }
          return { word: 'this computer is an anchor now' };
        }
        if (!before.on) throw new Refused(409, 'the anchor is off already');
        const v = await shareHere.setAnchor(false);
        if (v.error) throw new Refused(500, v.error);
        return { word: 'the anchor is off' };
      }
      // a night project, only while it still waits (cancelled, running, done or missed: stale)
      case 'cancel': {
        const p = projects.get(a.project);
        if (!p || p.state !== 'waiting') throw new Refused(409, 'that night project is no longer waiting: look again');
        projects.cancel(p.id);
        return { word: 'cancelled the night project' };  // never its title: the person's own request text goes to the feed and box
      }
      // the answer being written now (ruminate.ts): only while it still runs
      case 'stop': {
        if (typeof engine.stopAnswer !== 'function' || !engine.stopAnswer(a.answer)) throw new Refused(409, 'that answer is over already');
        return { word: 'stopped the answer' };
      }
    }
  };

  // what undoes an accept, captured before the change runs (DECISIONS 5 §4): the cap back to what the
  // card saw, the anchor off, the model as it was loaded (or unloaded). fetch and cancel have none.
  const undoOf = (a: SuggestAction): UndoAction | null => {
    if (!canUndo(a)) return null;
    if (a.do === 'cap') return { do: 'cap', gb: a.from, from: a.gb };
    if (a.do === 'anchor') return { do: 'anchor', on: false };
    if (a.do !== 'load' && a.do !== 'unload') return null;
    const l = engine.status().loaded;
    if (!l) return { do: 'unload' };
    const devices = l.devices.filter((d) => !d.local).map((d) => d.id);
    const here = l.mode === 'apart' && devices.length > 0 && !l.devices.some((d) => d.local) ? { here: false as const } : {};
    return { do: 'load', model: l.model.id, mode: l.mode, devices, ctx: l.ctx, ...here };
  };

  // the last accept of a change card (the eye keeps its undo; this is what it changed), for the undo's
  // check that nothing moved since: another model loaded, a load running. cap and anchor: runAction checks.
  // sharing: whether this computer shared before the accept, so an anchor's undo puts it back (verdict B1)
  let accepted: { id: string; a: SuggestAction; sharing: boolean } | null = null;
  const movedSince = (a: SuggestAction): string | null => {
    if (a.do !== 'load' && a.do !== 'unload') return null;
    const st = engine.status();
    if (st.loading) return 'a load is running: wait, or stop it';
    const l = st.loaded;
    if (a.do === 'unload') return l ? 'a model was loaded since' : null;
    return l && (l.model.id === a.model || l.model.file === a.model) && l.mode === a.mode ? null : 'another model was loaded since';
  };
  const token = opts.token ?? loadOrCreateToken();
  if (opts.prefix !== undefined && !PREFIX_RE.test(opts.prefix)) throw new Error('the prefix must be 24 hex characters');
  const prefix = opts.prefix ?? randomBytes(12).toString('hex');
  const dir = opts.staticDir ?? uiStaticDir();
  const baked = !opts.staticDir && typeof __KULA_UI_STATIC__ === 'object' ? __KULA_UI_STATIC__ : null;
  const files = new Map<string, Buffer>();
  for (const f of UI_STATIC) files.set(f, baked ? Buffer.from(baked[f], 'utf8') : fs.readFileSync(path.join(dir, f)));
  const open = new Set<http.ServerResponse>();
  const guestOpen = new Map<string, Set<http.ServerResponse>>();
  let port = 0;
  const invite = new Invite(opts.inviteTtlMs ?? INVITE_TTL_MS);
  let lan: http.Server | null = null;
  let lanHost: string | null = null;
  invite.onDrop = (ids) => {
    for (const id of ids) { for (const r of guestOpen.get(id) ?? []) r.destroy(); guestOpen.delete(id); }
  };

  // the loopback listener answers to its own names only; the lan one to the lan address only
  const hostOk = (req: http.IncomingMessage, via: Via) => {
    const h = req.headers.host ?? '';
    if (via === 'lan') return !!lanHost && h === hostPort(lanHost, port);
    return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === `[::1]:${port}`;
  };
  const sameOrigin = (req: http.IncomingMessage) => {
    const o = req.headers.origin;
    if (typeof o !== 'string') return false;
    const sfs = req.headers['sec-fetch-site'];
    if (typeof sfs === 'string' && sfs !== 'same-origin') return false;
    return o === `http://${req.headers.host}`;
  };
  const openaiBase = () => `http://127.0.0.1:${port}/v1`;
  const inviteUrl = () => (invite.on && lanHost ? `http://${hostPort(lanHost, port)}/${prefix}/join?k=${invite.token}` : null);
  const inviteInfo = (error?: string): InviteInfo => ({ on: invite.on && !!lan, url: lan ? inviteUrl() : null, host: lan ? lanHost : null, expiresAt: invite.on ? invite.expiresAt : null, guests: invite.guests.size, ...(error ? { error } : {}) });

  // ---- the openai-compatible endpoint

  const oaError = (res: http.ServerResponse, code: number, message: string, type = 'invalid_request_error') => json(res, code, { error: { message, type, code: null } });

  async function openai(req: http.IncomingMessage, res: http.ServerResponse, p: string) {
    const auth = String(req.headers.authorization ?? '');
    const given = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    if (!given || !sameSecret(given, token)) return oaError(res, 401, 'missing or wrong bearer token (kula-node ui prints it; the chat page shows it under settings)', 'authentication_error');
    // a browser page elsewhere has no business here even with the token
    const o = req.headers.origin;
    if (typeof o === 'string' && o !== `http://${req.headers.host}`) return oaError(res, 403, 'no cross-origin requests', 'permission_error');
    const loaded = engine.loadedModel();
    if (req.method === 'GET' && (p === '/v1/models' || p === '/v1/models/')) {
      const created = Math.floor((loaded?.since ?? Date.now()) / 1000);
      const data = [{ id: 'kula', object: 'model', created, owned_by: 'kula' }];
      if (loaded) data.push({ id: loaded.model.id, object: 'model', created, owned_by: 'kula' });
      return json(res, 200, { object: 'list', data });
    }
    if (req.method === 'POST' && p === '/v1/chat/completions') {
      let body: any;
      try { body = await readJson(req, CHAT_BODY); } catch (e) { return oaError(res, (e as Error).message === 'body too large' ? 413 : 400, (e as Error).message === 'body too large' ? `too big: at most ${CHAT_BODY >> 20} MB, with at most 3 photos of ${PHOTO_MAX_CHARS / 1000} KB each` : (e as Error).message); }
      let messages: Message[];
      let photos: string[];
      try { ({ messages, photos } = splitPhotos(fromOpenAiPhotos(body?.messages))); } catch (e) { return oaError(res, 400, (e as Error).message); }
      if (!messages.length) return oaError(res, 400, 'need messages');
      if (!loaded) return oaError(res, 503, 'no model loaded: open the kula chat page and load one', 'server_error');
      const maxTokens = posNum(body.max_completion_tokens ?? body.max_tokens, 1024, 32768);
      const temperature = Number.isFinite(Number(body.temperature)) ? Math.max(0, Math.min(2, Number(body.temperature))) : 0.7;
      const id = `chatcmpl-${randomBytes(12).toString('hex')}`;
      const created = Math.floor(Date.now() / 1000);
      const model = typeof body.model === 'string' && body.model ? body.model : loaded.model.id;
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableFinished) ac.abort(); });
      if (body.stream === true) {
        res.writeHead(200, { ...BASE_HEADERS, 'content-type': 'text/event-stream', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        res.flushHeaders();
        open.add(res);
        const chunk = (delta: Record<string, unknown>, finish: string | null, extra: Record<string, unknown> = {}) =>
          res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
        chunk({ role: 'assistant', content: '' }, null);
        try {
          const r = await engine.chat(messages, (t) => chunk({ content: t }, null), { maxTokens, temperature, signal: ac.signal, use: 'api', photos });
          chunk({}, r.tokens >= maxTokens ? 'length' : 'stop');
          if (body.stream_options?.include_usage) res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: { prompt_tokens: 0, completion_tokens: r.tokens, total_tokens: r.tokens } })}\n\n`);
        } catch (e) {
          res.write(`data: ${JSON.stringify({ error: { message: (e as Error).message, type: 'server_error' } })}\n\n`);
        }
        res.end('data: [DONE]\n\n');
        open.delete(res);
        return;
      }
      try {
        const r = await engine.chat(messages, () => {}, { maxTokens, temperature, signal: ac.signal, use: 'api', photos });
        return json(res, 200, {
          id, object: 'chat.completion', created, model,
          choices: [{ index: 0, message: { role: 'assistant', content: r.text }, finish_reason: r.tokens >= maxTokens ? 'length' : 'stop' }],
          usage: { prompt_tokens: 0, completion_tokens: r.tokens, total_tokens: r.tokens },
          // how the photos were seen: straight by the model, or read by a vision model first
          ...(r.photos ? { kula: { photos: { how: r.photos.how, by: r.photos.by, n: r.photos.n } } } : {}),
        });
      } catch (e) { return oaError(res, /^no model on this computer sees photos|^reading photos needs/.test((e as Error).message) ? 400 : 500, (e as Error).message, 'server_error'); }
    }
    return oaError(res, 404, 'not found');
  }

  // ---- the page's api

  async function api(req: http.IncomingMessage, res: http.ServerResponse, route: string, query: URLSearchParams, who: Who) {
    const guest = who.role === 'guest' ? who : null;
    const chats = guest ? guest.store : store;
    const isChats = route === 'chats' || route.startsWith('chats/');
    if (route === 'me' && req.method === 'GET') return json(res, 200, { role: who.role });
    // the owner's page is open: the engine keeps listening on mdns for devices (engine.touch)
    if (who.role === 'owner') engine.touch();
    // a guest chats and keeps its own chats; everything else is the owner's
    if (guest && !(isChats || route === 'chat' || (route === 'status' && req.method === 'GET'))) return json(res, 403, { error: 'only the owner of this computer can do that' });
    if (req.method === 'GET') {
      if (route === 'status') {
        const st = engine.status();
        return json(res, 200, guest ? { loaded: st.loaded, loading: st.loading, chatting: st.chatting, plan: st.plan, decisions: [], llama: st.llama } : st);
      }
      if (route === 'invite') return json(res, 200, inviteInfo());
      if (route === 'invite.svg') { const u = inviteUrl(); return u && lan ? send(res, 200, qrSvg(u), TYPES['.svg']) : send(res, 404, 'no invite'); }
      if (route === 'peers') return json(res, 200, engine.peers());
      if (route === 'cable') return json(res, 200, await engine.cable());
      if (route === 'discover') return json(res, 200, await engine.discover());
      // what the background look heard, and this computer's qr (a phone pairs by scanning it)
      if (route === 'nearby') return json(res, 200, engine.nearby());
      if (route === 'hostpair') return json(res, 200, engine.hostPair());
      // "share this computer": its state and code, and the qr another device scans (no-store: the code changes)
      if (route === 'share') return json(res, 200, shareView());
      if (route === 'share.svg') { const t = shareHere.qr(); return t ? send(res, 200, qrSvg(t), TYPES['.svg'], { 'cache-control': 'no-store' }) : send(res, 404, 'not sharing'); }
      // the anchor's open invite as a qr (the text itself comes with POST share/invite and GET share)
      if (route === 'share/invite.svg') { const t = shareHere.inviteText(); return t ? send(res, 200, qrSvg(t), TYPES['.svg'], { 'cache-control': 'no-store' }) : send(res, 404, 'no invite open'); }
      if (route === 'hostpair.svg') { const t = engine.hostPairPayload(); return t ? send(res, 200, qrSvg(t), TYPES['.svg'], { 'cache-control': 'no-store' }) : send(res, 404, 'no qr open'); }
      if (route === 'models') return json(res, 200, engine.models());
      if (route === 'lineup') return json(res, 200, engine.lineup());
      if (route === 'settings') {
        const h = home();
        return json(res, 200, {
          openai: { base: openaiBase(), token }, host: hostLabel(), relay: process.env.KULA_RELAY ?? null,
          version: version(packageRoot()), llamaTag: TAG, llama: !!engine.status().llama, node: process.versions.node,
          paths: { home: h, chats: store.dir, models: path.join(h, 'models'), brain: path.join(h, 'godseye'), usage: engine.usage.file(), token: path.join(h, 'ui-token') },
          chats: store.list().length,
          // the vision model is the computer's (/v1 and guests use it too), not this browser's
          vision: engine.visionView(),
        });
      }
      if (route === 'usage') return json(res, 200, engine.usage.view(30));
      // every chat of this computer's owner, as one json file (guests' chats stay out)
      if (route === 'data/export') {
        const all = store.list().map((r) => store.get(r.id)).filter(Boolean);
        const day = new Date().toISOString().slice(0, 10);
        return send(res, 200, JSON.stringify({ kula: 'chats', exported: Date.now(), count: all.length, chats: all }, null, 2), 'application/json; charset=utf-8', { 'content-disposition': `attachment; filename="kula-chats-${day}.json"` });
      }
      if (route === 'chats') return json(res, 200, chats.list(query.get('q') ?? undefined));
      if (route === 'projects') return json(res, 200, projects.list());
      if (route === 'brain') return json(res, 200, eye ? eye.view() : { at: 0, branches: [], events: [] });
      // the night replay (11.11.2026): the black box read back, opened for reading only (godseye/replay.ts)
      if (route === 'brain/replay') {
        const q = (k: string): number | undefined => { const v = query.get(k); const n = v === null || v === '' ? NaN : Number(v); return Number.isFinite(n) ? n : undefined; };
        const dir = path.join(home(), 'godseye', 'box');
        if (!fs.existsSync(dir)) return json(res, 404, { error: 'no black box yet: the brain writes it while this page runs' });
        return json(res, 200, replayBox(openBox({ dir, readOnly: true }), { from: q('from'), to: q('to'), fromN: q('fromN'), toN: q('toN'), frames: q('frames') }));
      }
      const m = /^chats\/([0-9a-f]+)$/.exec(route);
      if (m && ID_RE.test(m[1])) { const c = chats.get(m[1]); return c ? json(res, 200, c) : json(res, 404, { error: 'no such chat' }); }
      return json(res, 404, { error: 'not found' });
    }
    if (req.method !== 'POST') return send(res, 405, 'method not allowed');
    if (!sameOrigin(req)) return send(res, 403, 'same origin only');
    let body: any;
    const limit = route === 'chat' ? CHAT_BODY : /^chats\/[0-9a-f]+$/.test(route) ? CHATS_BODY : 4 << 20;
    try { body = await readJson(req, limit); } catch (e) { return json(res, (e as Error).message === 'body too large' ? 413 : 400, { error: (e as Error).message === 'body too large' ? `too big: a message takes at most 3 photos, shrunk (${route === 'chat' ? CHAT_BODY >> 20 : limit >> 20} MB in all)` : (e as Error).message }); }
    const fail = (e: unknown, code = 400) => json(res, code, { error: (e as Error).message });
    // a brain card's action that did not run: its own code (a 409 with the fresh view), else 400
    const refused = (e: unknown) => (e instanceof Refused
      ? json(res, e.code, { error: e.message, ...(e.code === 409 && eye ? { view: eye.view() } : {}) })
      : fail(e));

    if (route === 'invite') return json(res, 200, await setInvite(body?.on === true));
    // data controls: each wants the word typed back, so a stray post cannot wipe anything
    if (route === 'usage/reset') {
      if (body?.confirm !== 'reset') return json(res, 400, { error: 'confirm with "reset"' });
      engine.usage.reset();
      return json(res, 200, engine.usage.view(30));
    }
    if (route === 'data/delete-chats') {
      if (body?.confirm !== 'delete') return json(res, 400, { error: 'confirm with "delete"' });
      let n = 0;
      for (const r of store.list()) if (store.remove(r.id)) n++;
      // guests' chats too: they live in a folder per session under the chats folder
      try { fs.rmSync(path.join(store.dir, 'guests'), { recursive: true, force: true }); } catch {}
      log(`deleted ${n} chat${n === 1 ? '' : 's'} (the page's data controls)`);
      return json(res, 200, { deleted: n });
    }
    if (route === 'models/delete') {
      if (typeof body?.id !== 'string') return json(res, 400, { error: 'which model?' });
      try { return json(res, 200, { deleted: engine.deleteModel(body.id), models: engine.models() }); } catch (e) { return fail(e, 409); }
    }
    if (route === 'data/forget-brain') {
      if (body?.confirm !== 'forget') return json(res, 400, { error: 'confirm with "forget"' });
      const n = eye ? eye.forget() : 0;
      log(`god's eye forgot its notes (${n} file${n === 1 ? '' : 's'})`);
      return json(res, 200, { forgot: n });
    }
    // a decision on a branch's page (the trust report: "I cleared it" on a device's ledger)
    if (route === 'brain/act') {
      if (!eye) return json(res, 404, { error: 'no brain here' });
      if (body?.branch !== 'trust' || typeof body?.action !== 'string' || typeof body?.arg !== 'string') return json(res, 400, { error: 'bad act' });
      const word = eye.act('trust', body.action, body.arg);
      if (word) log(`god's eye trust: ${body.action} ${body.arg}`);
      return json(res, word ? 200 : 409, word ? { ok: true, view: eye.view() } : { error: 'nothing to do' });
    }
    // the brain's cards (11.11.2026): the eye only suggests; this is the person's tap, and kula's
    // engine does the work exactly as the person's own buttons would. Owner only, like every post here.
    if (route === 'brain/dismiss') {
      if (!eye) return json(res, 404, { error: 'no brain here' });
      return eye.dismiss(String(body?.id ?? '')) ? json(res, 200, { ok: true, view: eye.view() }) : json(res, 404, { error: 'that card is gone' });
    }
    if (route === 'brain/apply') {
      if (!eye) return json(res, 404, { error: 'no brain here' });
      const card = eye.card(String(body?.id ?? ''));
      if (!card) return json(res, 404, { error: 'that card is gone' });
      const a = card.action;
      if (!a) return json(res, 400, { error: 'this card has nothing to apply' });
      // finding A5: the id leaves out the devices, so the page sends the action it drew; anything but
      // `open` runs only while the card still says exactly that, else the fresh view and nothing run
      if (a.do !== 'open' && !sameAction(body?.action, a)) {
        return json(res, 409, { error: 'this card changed since you saw it: look again', view: eye.view() });
      }
      // anchor (it faces the internet) and cancel (no undo) take a second tap: the page sends its kind back
      if (needsConfirm(a) && body?.confirm !== a.do) return json(res, 400, { error: `confirm first: send confirm "${a.do}"` });
      const undo = card.change ? undoOf(a) : null;   // before the change, or it would undo to itself
      const sharing = shareHere.view().on;
      let ran: { word: string; noop?: true };
      try { ran = await runAction(a, card.id); } catch (e) { return refused(e); }
      if (card.change) accepted = { id: card.id, a, sharing };
      eye.applied(card.id, ran.word, ran.noop ? null : undo, card);
      log(`brain card applied: ${card.id}: ${ran.word}`);
      return json(res, 200, { ok: true, word: ran.word, view: eye.view() });
    }
    // reject: only a card that changes something; it stays hidden (7 days, 30 from the second time, a
    // warning 24 hours) even when it goes and comes back. × (dismiss) is the quiet hide of any card.
    if (route === 'brain/reject') {
      if (!eye) return json(res, 404, { error: 'no brain here' });
      const card = eye.card(String(body?.id ?? ''));
      if (!card) return json(res, 404, { error: 'that card is gone' });
      if (!card.change || !card.action) return json(res, 400, { error: 'this card changes nothing to reject: × hides it' });
      // the kind of change the person turned down (do, model, mode) is the one the card says now
      if (!sameDismissal(body?.action, card.action)) return json(res, 409, { error: 'this card changed since you saw it: look again', view: eye.view() });
      if (!eye.reject(card.id)) return json(res, 404, { error: 'that card is gone' });
      log(`brain card rejected: ${card.id}`);
      return json(res, 200, { ok: true, view: eye.view() });
    }
    // undo: the last accept, for ten minutes, while nothing moved since (else 409 and nothing runs);
    // it counts as a reject, so the card does not come straight back
    if (route === 'brain/undo') {
      if (!eye) return json(res, 404, { error: 'no brain here' });
      const u = eye.pendingUndo();
      if (!u || !accepted || accepted.id !== u.id) return json(res, 404, { error: 'nothing to undo' });
      if (String(body?.id ?? '') !== u.id) return json(res, 409, { error: 'the last accept is another card: look again', view: eye.view() });
      const moved = movedSince(accepted.a);
      if (moved) return json(res, 409, { error: `${moved}: the undo would undo that too`, view: eye.view() });
      let ran: { word: string; noop?: true };
      try { ran = await runAction(u.action, u.id); } catch (e) { return refused(e); }
      // the anchor off restarts sharing without it: a computer that did not share before stops again
      if (u.action.do === 'anchor' && !accepted.sharing) {
        await shareHere.stop().catch((e) => log(`brain card undo: sharing did not stop: ${(e as Error).message}`));
      }
      eye.undone(ran.word);
      accepted = null;
      log(`brain card undone: ${u.id}: ${ran.word}`);
      return json(res, 200, { ok: true, word: ran.word, view: eye.view() });
    }
    if (route === 'invite/new') return json(res, 200, await rotateInvite());
    // settings › model › vision model: which model reads photos (null: the smallest here), and fetching one
    if (route === 'settings/vision') { try { return json(res, 200, engine.setVision(body?.id ?? null)); } catch (e) { return fail(e); } }
    // llama.cpp on this computer, once (ready.ts); how far it is comes with status
    if (route === 'ready') return json(res, 200, engine.getReady(body?.yes === true));
    if (route === 'vision/fetch') {
      const sse = new Sse(res);
      open.add(res);
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableFinished) ac.abort(); });
      try { await engine.fetchVision(body?.id, (e) => { if (!res.writableEnded) sse.send(e); }, ac.signal); } catch (e) { if (!res.writableEnded) sse.send({ error: (e as Error).message }); }
      open.delete(res);
      if (!res.writableEnded) sse.end();
      return;
    }
    if (route === 'peers/add') {
      try {
        // whose: for an anchor's invite, the person's answer, my computer or a friend's (the engine refuses a join without it)
        const whose = typeof body?.whose === 'string' ? body.whose : undefined;
        if (typeof body?.address === 'string') return json(res, 200, await engine.pairByHand({ address: body.address, pin: body.pin, fp: body.fp, name: body.name, anchor: body.anchor === true, whose }));
        if (typeof body?.text !== 'string' || !body.text.trim()) return json(res, 400, { error: 'paste the code from the phone' });
        return json(res, 200, await engine.addPeer(body.text, { name: typeof body.name === 'string' ? body.name : undefined, relay: typeof body.relay === 'string' ? body.relay : undefined, whose }));
      } catch (e) { return fail(e); }
    }
    // phones on a usb cable: "use" starts and returns at once (GET cable shows the steps);
    // "pair" takes the code from the phone's share screen. The code never comes back.
    if (route === 'cable/use') { try { return json(res, 200, engine.useCable(body?.serial)); } catch (e) { return fail(e); } }
    if (route === 'cable/pair') { try { return json(res, 200, await engine.pairCable(body?.serial, body?.code)); } catch (e) { return fail(e); } }
    if (route === 'share/start') { const v = await shareHere.start(); return json(res, v.error ? 500 : 200, v); }
    // the person's stop: the anchor goes off with it (it needs sharing)
    if (route === 'share/stop') return json(res, 200, await shareHere.stop(true));
    // "make this computer an anchor": the switch (kept as a setting), and an invite for a far device
    // body: on (the switch) and/or capGb (what a friend's device may pass a day; the person's own: no limit)
    if (route === 'share/anchor') {
      const hasCap = body?.capGb !== undefined;
      if (typeof body?.on !== 'boolean' && !hasCap) return json(res, 400, { error: 'on: true or false, or capGb' });
      if (hasCap) { try { shareHere.setFriendCap(Number(body.capGb)); } catch (e) { return fail(e); } }
      const v = typeof body?.on === 'boolean' ? await shareHere.setAnchor(body.on) : shareHere.view();
      return json(res, v.error ? 500 : 200, v);
    }
    // an invite asks whose device it is for: mine (never byte-capped) or a friend's (capped)
    if (route === 'share/invite') {
      const whose = body?.whose ?? 'friend';
      if (whose !== 'mine' && whose !== 'friend') return json(res, 400, { error: 'whose: mine or friend' });
      try { return json(res, 200, shareHere.invite(whose)); } catch (e) { return fail(e, 409); }
    }
    if (route === 'hostpair/new') return json(res, 200, engine.openHostPair());
    if (route === 'hostpair/close') return json(res, 200, engine.closeHostPair());
    if (route === 'nearby/look') { try { return json(res, 200, await engine.look()); } catch (e) { return fail(e, 500); } }
    if (route === 'nearby/pair') { try { return json(res, 200, await engine.pairNearby(body ?? {})); } catch (e) { return fail(e); } }
    if (route === 'peers/rename') {
      try { return engine.renamePeer(String(body?.id ?? ''), String(body?.name ?? '')) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'no such device' }); } catch (e) { return fail(e, 400); }
    }
    if (route === 'peers/ring') {
      try { return engine.setRing(String(body?.id ?? ''), String(body?.ring ?? '')) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'no such device' }); } catch (e) { return fail(e, 400); }
    }
    // the person's answer to a "mine" invite (17.11.2026): only a device with a claim, the owner only
    // (like peers/ring: a guest is refused above, a POST from another origin before that)
    if (route === 'peers/mine') {
      const id = String(body?.id ?? '');
      const yes = body?.yes === true;
      const r = engine.confirmMine(id, yes);
      if (r === null) return json(res, 404, { error: 'no such device' });
      if (!r) return json(res, 409, { error: 'nothing to answer: its invite did not say it is yours, or it was answered already' });
      return json(res, 200, { ok: true, ring: engine.peers().find((p) => p.id === id || (p.routes ?? []).includes(id))?.ring ?? (yes ? 'home' : 'circle') });
    }
    if (route === 'projects/new') { try { return json(res, 200, projects.create(body)); } catch (e) { return fail(e); } }
    if (route === 'projects/cancel') { const p = projects.cancel(String(body?.id ?? '')); return p ? json(res, 200, p) : json(res, 404, { error: 'no such project' }); }
    if (route === 'peers/remove') return engine.removePeer(String(body?.id ?? '')) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'no such device' });
    // the other direction: the device may no longer use this computer (its own gate, kula-node share)
    if (route === 'peers/unpair') return engine.unpairPeer(String(body?.id ?? '')) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'that device cannot use this computer' });
    if (route === 'peers/measure') { try { return json(res, 200, await engine.measure(String(body?.id ?? ''))); } catch (e) { return fail(e); } }
    if (route === 'peers/probe') {
      try { return json(res, 200, await engine.probe(Array.isArray(body?.ids) ? body.ids.map(String) : undefined)); } catch (e) { return fail(e, 500); }
    }
    if (route === 'load') {
      const sse = new Sse(res);
      open.add(res);
      // closing the page mid-load does not stop it: a phone halfway through a download keeps
      // going, and the page sees the result in status when it comes back; "stop" stops it
      try {
        await engine.load(body ?? {}, (e: LoadEvent) => { if (!res.writableEnded) sse.send(e); });
      } catch (e) { if (!res.writableEnded) sse.send({ error: (e as Error).message }); }
      open.delete(res);
      if (!res.writableEnded) sse.end();
      return;
    }
    // D1 and D4 before a load (24.11.2026): the same body as load; the checks, the decisions and
    // which of them still need a yes, for the page's cards. Nothing loads.
    if (route === 'preflight') {
      try { return json(res, 200, await engine.preflight(body ?? {})); } catch (e) { return fail(e); }
    }
    if (route === 'unload') { await engine.unload(); return json(res, 200, engine.status()); }
    if (route === 'stop') return json(res, 200, { stopped: engine.stop() });
    if (route === 'chat') {
      if (!Array.isArray(body?.messages) || !body.messages.length) return json(res, 400, { error: 'need messages' });
      // each message with its photos (and, for earlier ones, the reading kept with it): only the
      // newest user message's photos are looked at, the rest become notes (ui/vision.ts)
      let messages: Message[];
      let photos: string[];
      try {
        ({ messages, photos } = splitPhotos(body.messages.map((m: any) => ({ role: m?.role === 'assistant' || m?.role === 'system' ? m.role : 'user', content: String(m?.content ?? ''), photos: m?.photos, seen: m?.seen }))));
      } catch (e) { return fail(e); }
      if (guest) {
        const why = invite.chatAllowed(guest.guest);
        if (why) return json(res, 429, { error: why });
        const g = guest.guest;
        g.active++;
        const set = guestOpen.get(g.id) ?? new Set<http.ServerResponse>();
        set.add(res);
        guestOpen.set(g.id, set);
        res.on('close', () => { g.active = Math.max(0, g.active - 1); set.delete(res); });
      }
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableFinished) ac.abort(); });
      const sse = new Sse(res);
      open.add(res);
      try {
        const r = await engine.chat(messages, (t) => sse.send({ t }), {
          maxTokens: posNum(body.maxTokens, 1024, 32768), temperature: Number.isFinite(Number(body.temperature)) ? Math.max(0, Math.min(2, Number(body.temperature))) : 0.7, ...(typeof body.think === 'boolean' ? { think: body.think } : {}), signal: ac.signal, use: guest ? 'guest' : 'chat',
          photos, onReading: (x) => sse.send({ reading: x.by, n: x.n, tight: x.tight }),
          // thinking in circles (ruminate.ts): numbers only, for the line under the thinking box
          onCircle: (x) => { if (!res.writableEnded) sse.send({ rum: { words: x.words, reuse: x.reuse } }); },
        });
        sse.end({ done: true, tokens: r.tokens, ms: r.ms, firstMs: r.firstMs, tps: r.tps, device: r.device, stopped: r.stopped === true, ...(r.looped ? { looped: true } : {}), ...(r.circled ? { circled: true } : {}), ...(r.photos ? { photos: r.photos } : {}) });
      } catch (e) { sse.end({ error: (e as Error).message }); }
      open.delete(res);
      return;
    }
    const m = /^chats\/([0-9a-f]+)(?:\/(rename|delete))?$/.exec(route);
    if (m && ID_RE.test(m[1])) {
      if (m[2] === 'delete') return chats.remove(m[1]) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'no such chat' });
      if (m[2] === 'rename') { const c = chats.rename(m[1], String(body?.title ?? '')); return c ? json(res, 200, c) : json(res, 404, { error: 'no such chat' }); }
      try { return json(res, 200, chats.put(m[1], body)); } catch (e) { return fail(e); }
    }
    return json(res, 404, { error: 'not found' });
  }

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse, via: Via) => {
    if (!hostOk(req, via)) return send(res, 400, 'bad host');
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    const p = url.pathname;
    let who: Who = { role: 'owner' };
    if (via === 'lan') {
      // the lan leg: /join swaps the token for a cookie; everything else needs the cookie
      if (p === `/${prefix}/join` && req.method === 'GET') {
        const r = invite.join(url.searchParams.get('k') ?? '', req.socket.remoteAddress ?? '?');
        if ('error' in r) return send(res, r.code, GONE_PAGE(r.error), 'text/html; charset=utf-8');
        log(`a guest joined from ${req.socket.remoteAddress} (${invite.guests.size} now)`);
        return send(res, 302, '', 'text/plain', { location: `/${prefix}/`, 'set-cookie': invite.cookie(r.guest, prefix) });
      }
      const g = invite.guestOf(req.headers.cookie);
      if (!g) return send(res, 401, GONE_PAGE(invite.on ? 'this page needs an invite: scan the qr code again.' : 'invites are off on this computer.'), 'text/html; charset=utf-8');
      if (p === '/v1' || p.startsWith('/v1/') || !p.startsWith(`/${prefix}/`)) return send(res, 404, 'not found');
      who = { role: 'guest', guest: g, store: new ChatStore(path.join(store.dir, 'guests', g.id)) };
    }
    if (p === '/v1' || p.startsWith('/v1/')) return openai(req, res, p);
    // finding E3: the prefix is the page's only secret against a local process, so `/` never puts it
    // in a Location; only a kula.app installed before KULA_LAUNCHER=2 gets the old 302 (rootRedirect)
    if (p === '/' && req.method === 'GET') {
      if (opts.rootRedirect === true) return send(res, 302, '', 'text/plain', { location: `/${prefix}/` });
      return send(res, 404, ROOT_404);
    }
    if (!p.startsWith(`/${prefix}/`)) return send(res, 404, 'not found');
    const route = p.slice(prefix.length + 2) || 'index.html';
    // "is kula's page here?": for a second kula-node ui and the mac launcher; nothing secret
    if (route === 'health' && req.method === 'GET') return json(res, 200, { kula: 'ui' });
    if (route.startsWith('api/')) return api(req, res, route.slice(4), url.searchParams, who);
    if ((req.method === 'GET' || req.method === 'HEAD') && files.has(route)) return send(res, 200, files.get(route)!, TYPES[path.extname(route)]);
    return send(res, 404, 'not found');
  };

  const serve = (via: Via) => {
    const s = http.createServer((req, res) => {
      handle(req, res, via).catch((e) => { log(`ui: ${(e as Error).message}`); if (!res.headersSent) send(res, 500, 'error'); else res.end(); });
    });
    s.keepAliveTimeout = 5000;
    return s;
  };
  const shut = (s: http.Server) => new Promise<void>((resolve) => { s.closeIdleConnections?.(); s.close(() => resolve()); s.closeAllConnections?.(); });

  // invites on: the lan listener up (same port), a fresh token; off: listener down, guests out
  async function setInvite(on: boolean): Promise<InviteInfo> {
    if (!on) {
      invite.off();
      if (lan) { const s = lan; lan = null; await shut(s); log('invites off'); opts.onInvite?.(null); }
      return inviteInfo();
    }
    if (lan && invite.on) return inviteInfo();
    const host = opts.lanHost !== undefined ? opts.lanHost : lanIPv4();
    if (!host) return inviteInfo('no wi-fi or lan address on this computer');
    if (!lan) {
      const s = serve('lan');
      try {
        await new Promise<void>((resolve, reject) => { s.once('error', reject); s.listen(port, host, () => { s.off('error', reject); resolve(); }); });
      } catch (e) { return inviteInfo(`cannot listen on ${host}:${port}: ${(e as Error).message}`); }
      lan = s;
      lanHost = host;
    }
    invite.rotate();
    log(`invites on: devices on this network can join at ${hostPort(host, port)} with the qr code`);
    opts.onInvite?.(inviteUrl());
    return inviteInfo();
  }
  async function rotateInvite(): Promise<InviteInfo> {
    if (!lan) return setInvite(true);
    invite.rotate();
    log('a new invite: the old qr code and every guest are out');
    opts.onInvite?.(inviteUrl());
    return inviteInfo();
  }

  const server = serve('loop');
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/${prefix}/`;
  if (opts.lan) await setInvite(true);
  return {
    port, prefix, url, token, openaiBase: openaiBase(),
    invite: { set: setInvite, rotate: rotateInvite, info: () => inviteInfo() },
    close: async () => {
      eye?.stop();
      await shareHere.stop().catch(() => {});
      projects.stop();
      for (const s of open) s.destroy();
      open.clear();
      invite.off();
      if (lan) { const s = lan; lan = null; await shut(s); }
      await shut(server);
    },
  };
}
