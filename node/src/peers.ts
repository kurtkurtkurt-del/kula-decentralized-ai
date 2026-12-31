// The peer book of a computer that runs a cluster: who the workers are, how to
// reach them and the secret each gate wants. Kept in ~/.kula-node/peers.json
// with mode 600, because the secrets are in it. Also: finding workers that
// announce themselves over mdns (_kula._tcp) and a short tcp + handshake probe.
import type { Link } from './link.js';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Bonjour } from 'bonjour-service';
import { probe, probeOver, type Channel, type ProbeResult, type TlsClient } from './gate.js';
import { pickRoute, roads, isAnchorRoad, cleanAnchors, openRoad, roadContext, roadWords, type Road, type PeerAnchor, type RoadContext, type PeekFn } from './road.js';
import { probeRelay, CODE_RE, normalizeRelayUrl, type RelayRef } from './relay.js';
import type { GateIdentity } from './tls.js';
import { home } from './paths.js';
import { groupOf, groupPeers } from './ui/devices.js';
import { cleanName } from './godseye/branches/guard.js';
import { tidyBook, writeBookFile } from './peerbook.js';

export type PeerKind = 'phone' | 'tablet' | 'pc';

// One way to a device's gate (docs/INTERNET.md): its lan address, a global ipv6 address, or the
// port its router mapped (share --map-port). Only a hint: the pinned certificate decides
// whether whoever answers there is the device.
export type AddrVia = 'lan' | 'ipv6' | 'mapped';
export interface PeerAddr { host: string; port: number; via: AddrVia }
export const ADDR_VIAS: AddrVia[] = ['lan', 'ipv6', 'mapped'];
export const MAX_ADDRS = 8;
// How far the person trusts a device (11.11.2026): home is their own (everything may go there,
// a private chat included), circle a friend's (work they trust them with), world a stranger's
// (only pieces with nothing private: a stranger's phone sees the prompt in plain text while it
// runs). Every device paired so far is home; the person says otherwise (`peers ring`).
export type Ring = 'home' | 'circle' | 'world';
export const RINGS: Ring[] = ['home', 'circle', 'world'];
export const isRing = (v: unknown): v is Ring => v === 'home' || v === 'circle' || v === 'world';
export const ringOf = (p: Pick<Peer, 'ring'>): Ring => (isRing(p.ring) ? p.ring : 'home');
/** a device's ring over all its records: the widest one, so a record added later cannot narrow it */
export const widestRing = (list: Pick<Peer, 'ring'>[]): Ring => list.map(ringOf).reduce((a, b) => (RINGS.indexOf(b) > RINGS.indexOf(a) ? b : a), 'home' as Ring);

export interface Peer {
  id: string;
  name: string;
  named?: boolean;       // the person gave this name (rename): never replaced by the public name
  host: string;
  port: number;
  secret: string;        // protocol v1 (qr v2); '' for a v3 peer
  fp?: string | null;    // protocol v2 (qr v3): the worker's certificate fingerprint, pinned from the qr or learned through the pin proof
  pin?: string | null;   // the one-time pairing code from that qr; cleared once paired
  paired_at?: string | null;
  // far away, behind nat: reached through this relay with this code (docs/RELAY.md).
  // only the api channel crosses a relay; split mode needs the lan.
  relay?: RelayRef | null;
  // more ways to the same gate, in the order the worker gave them (qr v3 `addrs`); host/port
  // stay the first way (the lan)
  addrs?: PeerAddr[] | null;
  // the anchors of the circle it registers with (docs/ANCHOR.md): the last ways to try
  anchors?: PeerAnchor[] | null;
  // it offers the anchor role itself (its code said so)
  anchor?: boolean;
  // an anchor's invite (join.ts): the second one-time code, the one the anchor pairs back with.
  // Only while joining: never kept in the peer book
  hpin?: string | null;
  // the road it answered on at the last probe when that was not host/port (null: host/port did):
  // an address, or through an anchor (road.ts); both channels, api and rpc, follow it
  route?: Road | null;
  kind: PeerKind;
  ram: number | null; // MB free when it advertised
  bw: number | null;  // GB/s
  gpu?: string | null;
  vram?: number | null;
  // the last measured link to it from this computer (link.ts): MB/s and delay
  link?: Link | null;
  passport?: Record<string, unknown> | null;
  // on a usb cable: reached through an adb forward to this phone (ui/cable.ts). host is
  // 127.0.0.1 and port is the forward's local port, made again on every connect.
  cable?: { serial: string } | null;
  // the phone's worker id (its mdns `id`), learned once a handshake proved this certificate:
  // the cable record and the wi-fi record of one phone share it (ui/devices.ts)
  wid?: string | null;
  added_at: string;
  last_ok?: string | null;
  ring?: Ring;           // absent: home
  // its anchor's invite said "mine" (17.11.2026, the person's decision): it is circle (capped) until
  // the person answers on this computer's page (engine.confirmMine). When it paired back and the
  // address it registered from. Written only by the pair-back; any ring change answers it.
  claim?: { at: string; from: string } | null;
  // the ids of exact duplicate roads merged into this record (peerbook.ts tidyBook): a lookup by
  // one of them still finds this record
  aka?: string[] | null;
}

export function peersFile(): string {
  return path.join(home(), 'peers.json');
}

export function readPeers(file = peersFile()): Peer[] {
  try {
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(list) ? (list as Peer[]) : [];
  } catch {
    return [];
  }
}

// Written to a temp file first, then renamed; mode 600 on both. Every write keeps the book's
// invariants (peerbook.ts tidyBook: one device's records agree on its ring, name, claim, worker
// id and paired_at; an exact duplicate road merges into the oldest record).
export function writePeers(list: Peer[], file = peersFile()): void {
  writeBookFile(tidyBook(list), file);
}

const HEX = /^[0-9a-f]{16,128}$/i;
const FP = /^[0-9a-f]{64}$/i;
const PIN = /^[0-9a-f]{8,64}$/i;

export const isRemote = (p: Pick<Peer, 'relay'>): boolean => !!p.relay;

// What kind of address a bare host is: a global ipv6 literal is 'ipv6', anything else 'lan'.
export function addrKind(host: string): AddrVia {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return net.isIPv6(h) && /^[23][0-9a-f]{0,3}:/.test(h) ? 'ipv6' : 'lan';
}

// The addrs of a qr, kept only where each entry is an ip literal, a port and a known kind;
// a bad entry is dropped, not the peer. Names are not taken: no lookup goes out for a hint.
export function cleanAddrs(x: unknown): PeerAddr[] {
  if (!Array.isArray(x)) return [];
  const out: PeerAddr[] = [];
  for (const a of x.slice(0, MAX_ADDRS * 2)) {
    if (!a || typeof a !== 'object') continue;
    const host = typeof a.host === 'string' ? a.host.replace(/^\[|\]$/g, '').toLowerCase() : '';
    const port = Number(a.port);
    if (!net.isIP(host) || !Number.isInteger(port) || port < 1 || port > 65535 || !ADDR_VIAS.includes(a.via)) continue;
    if (out.some((o) => o.host === host && o.port === port)) continue;
    out.push({ host, port, via: a.via });
    if (out.length >= MAX_ADDRS) break;
  }
  return out;
}

// Every way to try, in order: host/port first (the lan, which mdns keeps current), then the
// qr's addrs. A cable or a relay peer has one way only.
export function candidates(p: Pick<Peer, 'host' | 'port' | 'addrs' | 'cable' | 'relay'>): PeerAddr[] {
  const out: PeerAddr[] = [];
  const add = (a: PeerAddr) => { if (a.host && a.port && !out.some((o) => o.host === a.host && o.port === a.port)) out.push(a); };
  add({ host: p.host, port: p.port, via: addrKind(p.host) });
  if (!p.cable && !p.relay) for (const a of p.addrs ?? []) add(a);
  return out;
}

// The address a road by address dials: the one that answered last, else host/port (a road
// through an anchor has no address of its own: road.ts openRoad).
export function dialOf(p: Pick<Peer, 'host' | 'port' | 'route'>): { host: string; port: number } {
  return p.route && !isAnchorRoad(p.route) ? { host: p.route.host, port: p.route.port } : { host: p.host, port: p.port };
}

// How the device was reached at the last probe: the kind of the address that answered; null
// through an anchor (the engine row says which anchor).
export const reachedBy = (p: Pick<Peer, 'host' | 'route'>): AddrVia | null => (isAnchorRoad(p.route) ? null : p.route?.via ?? addrKind(p.host));

// the road choice lives in road.ts (staggered tries, anchors last)
export { pickRoute, type PeekFn };

// Accepts what a worker shows: the QR json (`{"k":"kula-peer","v":2,...}` with the
// secret, or v3 with the certificate fingerprint, the pairing code and, for a worker
// far away, `relay: {url, code}`), the same json as a base64url code (one pasteable
// line), the short form `host:port:secret` for a worker whose QR is out of reach, or
// a relay code read out over the phone: six digits, optionally followed by the
// pairing code (`123456 0123456789abcdef`); `relayUrl` says which relay then.
export function parsePeerText(text: string, relayUrl?: string): Peer {
  const raw = text.trim();
  if (!raw) throw new Error('empty peer');
  let obj: any = null;
  const code = /^(\d{6})(?:[\s-]+([0-9a-fA-F]{8,64}))?$/.exec(raw);
  if (code) {
    if (!relayUrl) throw new Error('a relay code needs the relay: --relay wss://…');
    const url = normalizeRelayUrl(relayUrl);
    return {
      id: `relay:${code[1]}`, name: `code ${code[1]}`, host: '', port: 0, secret: '', fp: null, pin: code[2]?.toLowerCase() ?? null, paired_at: null,
      relay: { url, code: code[1] }, kind: 'phone', ram: null, bw: null, passport: null, added_at: new Date().toISOString(), last_ok: null,
    };
  }
  if (raw.startsWith('{')) {
    try { obj = JSON.parse(raw); } catch { throw new Error('bad peer json'); }
  } else if (/^[A-Za-z0-9_-]+=*$/.test(raw) && raw.length > 40) {
    try { obj = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')); } catch { throw new Error('bad peer code'); }
  } else {
    const m = /^(\[[^\]]+\]|[^:\s]+):(\d{1,5}):([0-9a-fA-F]+)$/.exec(raw);
    if (!m) throw new Error('peer must be the qr json, its base64url code, or host:port:secret');
    const host = m[1].replace(/^\[|\]$/g, '');
    obj = { k: 'kula-peer', v: 2, id: `${host}:${m[2]}`, name: host, host, port: Number(m[2]), secret: m[3], kind: 'pc' };
  }
  if (!obj || obj.k !== 'kula-peer') throw new Error('not a kula peer (k != kula-peer)');
  if (obj.v !== 2 && obj.v !== 3) throw new Error(`unsupported peer version ${obj.v}`);
  let relay: RelayRef | null = null;
  if (obj.relay && typeof obj.relay === 'object') {
    if (typeof obj.relay.url !== 'string' || !CODE_RE.test(String(obj.relay.code ?? ''))) throw new Error('peer has a bad relay');
    relay = { url: normalizeRelayUrl(obj.relay.url), code: String(obj.relay.code) };
  }
  const addrs = obj.v === 3 ? cleanAddrs(obj.addrs) : [];
  // the anchors it registers with: v3 only (a stream through an anchor needs a pinned certificate)
  const anchors = obj.v === 3 ? cleanAnchors(obj.anchors) : [];
  // a qr with addrs only: the first one is host/port
  if (addrs.length && (typeof obj.host !== 'string' || !obj.host)) { obj.host = addrs[0].host; obj.port = addrs[0].port; }
  const port = Number(obj.port);
  // a relayed peer may carry no reachable address at all
  if (!relay && (typeof obj.host !== 'string' || !obj.host)) throw new Error('peer has no host');
  if (!relay && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('peer has a bad port');
  let secret = '';
  let fp: string | null = null;
  let pin: string | null = null;
  if (obj.v === 3) {
    if (typeof obj.fp !== 'string' || !FP.test(obj.fp)) throw new Error('peer has a bad fingerprint');
    fp = obj.fp.toLowerCase();
    pin = typeof obj.pin === 'string' && PIN.test(obj.pin) ? obj.pin.toLowerCase() : null;
    if (typeof obj.secret === 'string' && HEX.test(obj.secret)) secret = obj.secret.toLowerCase();
  } else {
    if (typeof obj.secret !== 'string' || !HEX.test(obj.secret)) throw new Error('peer has a bad secret');
    secret = obj.secret.toLowerCase();
    if (relay) throw new Error('a relayed peer needs protocol v2 (a v3 code): the relay must not see the handshake');
  }
  const host = typeof obj.host === 'string' ? obj.host : '';
  const kind: PeerKind = obj.kind === 'phone' || obj.kind === 'tablet' || obj.kind === 'pc' ? obj.kind : 'phone';
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    id: typeof obj.id === 'string' && obj.id ? obj.id : relay ? `relay:${relay.code}` : `${host}:${port}`,
    name: cleanName(typeof obj.name === 'string' ? obj.name : '').slice(0, 80) || host || `code ${relay?.code}`,
    host,
    port: Number.isInteger(port) ? port : 0,
    secret,
    fp,
    pin,
    paired_at: null,
    relay,
    ...(addrs.length ? { addrs } : {}),
    ...(anchors.length ? { anchors } : {}),
    ...(obj.v === 3 && obj.anchor === true ? { anchor: true } : {}),
    ...(obj.v === 3 && obj.anchor === true && typeof obj.hpin === 'string' && PIN.test(obj.hpin) ? { hpin: obj.hpin.toLowerCase() } : {}),
    kind,
    ram: num(obj.ram),
    bw: num(obj.bw),
    gpu: typeof obj.gpu === 'string' ? obj.gpu : null,
    vram: num(obj.vram),
    passport: obj.passport && typeof obj.passport === 'object' ? obj.passport : null,
    added_at: new Date().toISOString(),
    last_ok: null,
  };
}

// The base64url code of a peer, for `peers add <code>` on another computer.
export function peerCode(p: Peer): string {
  const { id, name, host, port, secret, kind, ram, bw } = p;
  const o = p.fp
    ? { k: 'kula-peer', v: 3, id, name, host, port, ...(p.addrs?.length ? { addrs: p.addrs } : {}), ...(p.anchors?.length ? { anchors: p.anchors } : {}), ...(p.anchor ? { anchor: true } : {}), fp: p.fp, pin: p.pin ?? undefined, ...(p.anchor && p.hpin ? { hpin: p.hpin } : {}), relay: p.relay ?? undefined, kind, ram, bw }
    : { k: 'kula-peer', v: 2, id, name, host, port, secret, kind, ram, bw };
  return Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
}

// How to speak to a peer: protocol v2 (tls) for a v3 peer, with the pin until paired and
// an empty fp to be learned for a code-only peer; null for a v2 peer (the secret).
export function peerTls(p: Pick<Peer, 'fp' | 'pin' | 'relay'>, identity: GateIdentity): TlsClient | null {
  if (p.fp || p.relay) return { identity, fp: p.fp ?? '', pin: p.pin ?? null };
  return null;
}

// What a successful v2 handshake teaches: the fingerprint (a code-only peer had none)
// and that the pin is spent.
export function afterPaired(p: Peer, fp: string | null): Peer {
  if (!fp) return p;
  return { ...p, fp, pin: null, paired_at: p.paired_at ?? new Date().toISOString() };
}

// "code 123456 via relay.example" for the peer book rows.
export function whereIs(p: Peer): string {
  if (p.cable) return 'usb cable';
  if (p.relay) return `relay ${p.relay.code} via ${p.relay.url.replace(/^wss?:\/\//, '')}`;
  // through an anchor: no address of its own to show (a device reached directly keeps its address)
  if (isAnchorRoad(p.route)) return roadWords(p);
  const d = dialOf(p);
  const hp = `${d.host.includes(':') ? `[${d.host}]` : d.host}:${d.port}`;
  return p.route && p.route.via !== 'lan' ? `${hp} (${p.route.via === 'mapped' ? 'router port' : 'ipv6'}, over the internet)` : hp;
}

// Adds or replaces (same id) a peer. Returns the list and whether it was new.
//
// K3 (docs/BAGLANTI.md): trust is given once. A certificate this book already holds as paired,
// reached at a new address or added again (a qr, a code, the cable, mdns, an invite, the address
// book), is a new road of that device: it is paired at once and its paired_at is the device's first
// one, never reset. A fresh one-time code that comes along is kept: the gate asks for it only when
// that device has removed this computer since, and then it is the only way back in; the first
// handshake that works clears it (learned). K4: only the same certificate carries that; another
// certificate at a known address or under a known id gets nothing from the old record.
export function upsertPeer(list: Peer[], p: Peer): { list: Peer[]; added: boolean } {
  const fp = typeof p.fp === 'string' ? p.fp.toLowerCase() : '';
  const i = list.findIndex((x) => x.id === p.id);
  let q = p;
  if (fp) {
    const paired = [p.paired_at, ...list.filter((x) => typeof x.fp === 'string' && x.fp.toLowerCase() === fp && x.paired_at).map((x) => x.paired_at)]
      .filter((x): x is string => typeof x === 'string' && x !== '').sort()[0];
    if (paired) q = { ...p, pin: p.pin ?? null, paired_at: paired };
  }
  if (i < 0) return { list: [...list, q], added: true };
  const next = [...list];
  next[i] = { ...list[i], ...q, added_at: list[i].added_at };
  return { list: next, added: false };
}

// Removes by id, or by a unique prefix of the id, or by name.
export function removePeer(list: Peer[], ref: string): { list: Peer[]; removed: Peer | null } {
  const hit = findPeer(list, ref);
  if (!hit) return { list, removed: null };
  return { list: list.filter((p) => p !== hit), removed: hit };
}

// Sets the ring of a device: the record found by ref and every other record of the same device
// (the same certificate or the same worker id: its cable and its wi-fi). Null when none is found.
// strangers' devices take no part: the person decided (11.11.2026) that only their own and their
// friends' devices do. The world ring stays in the code (review, the brain-to-brain study) but no
// device can be put in it.
export const WORLD_CLOSED = 'strangers\' devices are off: only your own (home) and your friends\' (circle) devices take part';

export function setRing(list: Peer[], ref: string, ring: Ring): { list: Peer[]; peers: Peer[] } | null {
  if (!isRing(ring)) throw new Error('a ring is home, circle or world');
  if (ring === 'world') throw new Error(WORLD_CLOSED);
  const hit = findPeer(list, ref);
  if (!hit) return null;
  const group = new Set(groupOf(groupPeers(list), hit.id) ?? [hit]);
  // a ring the person set answers a "mine" claim too
  const next = list.map((p) => { if (!group.has(p)) return p; const { claim: _, ...rest } = p; return { ...rest, ring }; });
  return { list: next, peers: next.filter((_, i) => group.has(list[i])) };
}

export function findPeer(list: Peer[], ref: string): Peer | null {
  const exact = list.find((p) => p.id === ref || p.name === ref);
  if (exact) return exact;
  // an id merged away into another record (peerbook.ts)
  const merged = list.find((p) => Array.isArray(p.aka) && p.aka.includes(ref));
  if (merged) return merged;
  const pre = list.filter((p) => p.id.startsWith(ref));
  return pre.length === 1 ? pre[0] : null;
}

// Secrets never go to the terminal: 4 chars so two peers can be told apart. A v3
// peer has a certificate instead.
export function maskSecret(secret: string): string {
  return secret ? `${secret.slice(0, 4)}…` : '-';
}

export interface Found {
  id: string | null;
  name: string;
  host: string;
  port: number;
  kind: string | null;
  ram: number | null;
  bw: number | null;
  gpu?: string | null;   // a computer's graphics card, when its record says
  vram?: number | null;  // MB
  v: string | null;
}

// Listens for _kula._tcp for `ms` and returns every distinct host:port seen.
// The secret is never in the record: a found worker still needs `peers add`
// with its qr or code. `bonjour` is injectable so tests can hand in a fake.
export function discover(ms = 3000, bonjour: { find: Bonjour['find']; destroy: Bonjour['destroy'] } = new Bonjour()): Promise<Found[]> {
  return new Promise((resolve) => {
    const seen = new Map<string, Found>();
    const browser = bonjour.find({ type: 'kula', protocol: 'tcp' });
    const onUp = (s: { name: string; port: number; txt?: any; addresses?: string[]; host?: string }) => {
      const host = (s.addresses ?? []).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) ?? s.addresses?.[0] ?? s.host ?? '';
      if (!host) return;
      const txt = s.txt ?? {};
      const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && v !== undefined && v !== '' ? n : null; };
      const key = `${host}:${s.port}`;
      const old = seen.get(key);
      // the same worker may be heard twice with a thinner txt: keep what is known
      seen.set(key, {
        id: typeof txt.id === 'string' ? txt.id : old?.id ?? null,
        name: typeof txt.name === 'string' ? txt.name : old?.name ?? s.name,
        host,
        port: s.port,
        kind: typeof txt.kind === 'string' ? txt.kind : old?.kind ?? null,
        ram: num(txt.ram) ?? old?.ram ?? null,
        bw: num(txt.bw) ?? old?.bw ?? null,
        gpu: typeof txt.gpu === 'string' && txt.gpu ? txt.gpu.slice(0, 60) : old?.gpu ?? null,
        vram: num(txt.vram) ?? old?.vram ?? null,
        v: typeof txt.v === 'string' ? txt.v : old?.v ?? null,
      });
    };
    browser.on('up', onUp);
    for (const s of browser.services ?? []) onUp(s);
    // not unref'd: whoever awaits this needs the process alive until it answers (an unref'd
    // timer let node end a test run with the promise still pending, on GitHub's runners)
    setTimeout(() => {
      try { browser.stop(); } catch {}
      bonjour.destroy();
      resolve([...seen.values()]);
    }, ms);
  });
}

export interface PeerProbe {
  peer: Peer;
  rpc: ProbeResult;
  api: ProbeResult;
}

export const REMOTE_NO_SPLIT = 'remote peer: split mode needs the lan';

// The tcp + handshake probe on both channels, 2 s each by default. Workers
// that answer get their last_ok stamped in the returned copy of the peer; a v3
// peer that paired gets its pin cleared and its fingerprint pinned (code-only
// peers learn it here). `identity` is this computer's certificate, needed for v3
// peers; a relayed peer is probed through its relay on the api channel only.
//
// A v3 peer with more than one road (qr addrs, anchors: road.ts) is first asked, road by road
// (staggered, in order), whether its pinned certificate answers there (pickRoute); the first that
// does is kept as its route and both channels are probed along it: far split is allowed, the
// planner decides whether it is worth it. `who` is this computer's identity, or with it its own
// anchor and the anchors it is registered with (RoadContext).
export async function probePeers(list: Peer[], timeoutMs = 2000, channels: Channel[] = ['rpc', 'api'], probeFn = probe, who?: GateIdentity | RoadContext, peek?: PeekFn): Promise<PeerProbe[]> {
  const ctx = who ? roadContext(who) : null;
  const identity = ctx?.identity;
  return Promise.all(list.map(async (peer0) => {
    let peer = peer0;
    if (ctx && peer.fp && !peer.relay && !peer.cable && roads(peer, ctx).length > 1) {
      const a = await pickRoute(peer, ctx, timeoutMs, peek);
      const first = candidates(peer)[0];
      // nobody answered: the old route is kept, the probe below says why
      if (a) peer = { ...peer, route: !isAnchorRoad(a) && a.host === first.host && a.port === first.port ? null : a };
    }
    let learned: string | null = null;
    let name: string | null = null;
    const one = async (c: Channel): Promise<ProbeResult> => {
      const tls = identity ? peerTls(peer, identity) : null;
      if (peer.relay) {
        if (c === 'rpc') return { ok: false, reason: REMOTE_NO_SPLIT };
        if (!tls) return { ok: false, reason: 'no identity for tls' };
        const r = await probeRelay(peer.relay, c, tls, Math.max(timeoutMs, 8000));
        if (r.ok) { learned = r.fp; name = r.worker.name || null; return { ok: true, ms: r.ms }; }
        return r;
      }
      if (peer.fp && !tls) return { ok: false, reason: 'no identity for tls' };
      const road = peer.route;
      let r: ProbeResult;
      if (isAnchorRoad(road)) {
        if (!ctx) return { ok: false, reason: 'no identity for an anchor' };
        const at = peer;
        r = await probeOver(() => openRoad(road, at, ctx, timeoutMs), peer.secret, c, timeoutMs, tls);
      } else {
        const d = dialOf(peer);
        r = await probeFn(d.host, d.port, peer.secret, c, timeoutMs, tls);
      }
      if (r.ok && tls) learned = peer.fp || learned;
      return r;
    };
    const results = await Promise.all(channels.map(async (c) => [c, await one(c)] as const));
    const by = new Map<Channel, ProbeResult>(results);
    const rpc = by.get('rpc') ?? { ok: false, reason: 'not probed' };
    const api = by.get('api') ?? { ok: false, reason: 'not probed' };
    let stamped = rpc.ok || api.ok ? { ...peer, last_ok: new Date().toISOString() } : peer;
    if ((rpc.ok || api.ok) && (peer.fp || peer.relay)) stamped = afterPaired(stamped, learned ?? peer.fp ?? null);
    if (name && stamped.name.startsWith('code ')) stamped = { ...stamped, name };
    return { peer: stamped, rpc, api };
  }));
}

// `channel closed` is the gate's answer when the worker itself is up but the
// channel's program is not: still a live peer for the other mode.
export const reachable = (r: ProbeResult): boolean => r.ok || (r as { reason?: string }).reason === 'channel closed';
