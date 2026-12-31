// The gate: the one port a kula device opens. Two protocols share it and the
// server tells them apart by the first byte: a TLS ClientHello starts with 0x16,
// a v1 hello with 'K'. v1 is a line based handshake that proves both sides know
// the cluster secret; v2 is TLS 1.3 between two self-signed certificates (pinned
// by fingerprint, paired once with a one-time code) with a short hello inside.
// Either way the connection is then piped raw to a local target (the rpc server
// or the api server). This must stay byte for byte identical to the Kotlin gate
// in app/modules/kula-llama (Gate.kt); docs/GATE.md describes both protocols.
import net from 'node:net';
import tls from 'node:tls';
import { Duplex, type Transform } from 'node:stream';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ReplayCheck, clockCheck } from './audit/checks.js';
import { fingerprint, type GateIdentity, type Paired } from './tls.js';
import { isLoopback, isPrivateAddress, plainIp } from './policy.js';
import { RpcGuard } from './rpcguard.js';
import { RpcHashProxy, newRewriteStats, rewriteAllowed, KILL_SWITCH, type RewriteStats } from './rpchash.js';
import type { AnchorHub, AnchorEvent } from './anchor.js';

export type Channel = 'rpc' | 'api';
export const CHANNELS: Channel[] = ['rpc', 'api'];
export const HANDSHAKE_MS = 5000;
// a whole handshake (every stage) and how many one address may hold at once (security review 1.2)
export const HANDSHAKE_TOTAL_MS = 20_000;
export const MAX_HANDSHAKES_PER_ADDRESS = 8;
export const FP_MISMATCH = 'fingerprint mismatch';
// Connections allowed to sit in a handshake at once; the next one is told "NO overloaded"
// and dropped at once, so a flood of half-open connections cannot pin memory or threads.
export const MAX_HANDSHAKES = 32;
// Of those, internet addresses together hold at most half; the rest stay for the lan and
// loopback (relayed and anchor streams), so a flood from outside cannot lock the home out (D4 #2).
export const MAX_INTERNET_HANDSHAKES = MAX_HANDSHAKES / 2;
// What a gate's own reader may hold while no line is awaited: a client that pours bytes before
// its OK, or a member that pours them while the anchor waits for the target's accept, is cut (D4 #5).
export const MAX_HELD_BYTES = 64 * 1024;
// A pairing code lives this long after it was made (shown in a qr); then "NO pin expired"
// and a fresh one is made, so a photographed qr stops working in minutes, not days.
export const PIN_TTL_MS = 10 * 60_000;

// v: which protocol the connection spoke; fp: the client's certificate fingerprint (v2).
export type GateEvent =
  | { type: 'open'; channel: Channel; peer: string; at: number; v: 1 | 2; fp?: string }
  | { type: 'close'; channel: Channel; peer: string; at: number; ms: number; bytesIn: number; bytesOut: number; v: 1 | 2; fp?: string }
  | { type: 'reject'; channel: Channel | null; peer: string; at: number; reason: string; v: 1 | 2; fp?: string }
  | { type: 'pair'; channel: Channel; peer: string; at: number; v: 2; fp: string };

// The worker's side of v2: its identity, the clients it already trusts and the
// current one-time pairing code (null: none open). The code is spent by the first
// client that proves it; onPinUsed is where share() makes the next one.
export interface TlsServer {
  identity: GateIdentity;
  paired: Paired;
  pin: string | null;
  // when `pin` stops working (unix ms); unset: no expiry (tests, dev-gate)
  pinExpiresAt?: number | null;
  onPinUsed?: () => void;
  // more one-time codes beside `pin` (join.ts OneTimeCodes, docs/ANCHOR.md "join"): an anchor's
  // invite code, a member's pair-back code. `open` lists the codes open for this certificate now,
  // `recent` the ones that were used or ran out a short while ago (for the plain refusal), `take`
  // spends one (false: it is no longer open)
  codes?: ExtraCodes;
}

export interface ExtraCodes {
  open(fp: string): string[];
  recent?(fp: string): { pin: string; why: string }[];
  take(pin: string, fp: string): boolean;
}

// The master's side of v2: its identity, the worker's fingerprint from the qr
// and, until paired, the pairing code. An empty fp means "learn it": the peer was
// added by a relay code alone, so the first connection takes whatever certificate
// the worker shows and the pin proof, which covers both fingerprints, decides whether
// that certificate really is the worker's (a relay in the middle fails it). The
// caller pins the learned fp (handshake returns it) for every later connection.
export interface TlsClient {
  identity: GateIdentity;
  fp: string;
  pin?: string | null;
  // while learning (fp ''): the start of the certificate fingerprint the person typed from the
  // device's screen; checked at TLS, and with 16 hex or more it is identity enough to accept
  // a gate that already knows us ("paired") without a pin proof
  fpPrefix?: string | null;
}

export const FP_PREFIX_MIN = 16;

export function nonce(): string {
  return randomBytes(16).toString('hex');
}

export function isNonce(s: string): boolean {
  return /^[0-9a-f]{32}$/.test(s);
}

function hmac(secret: string, message: string): string {
  return createHmac('sha256', Buffer.from(secret, 'utf8')).update(message, 'utf8').digest('hex');
}

// What the client must send: HMAC(secret, nonce_c|nonce_s|channel).
export function clientProof(secret: string, nonceC: string, nonceS: string, channel: string): string {
  return hmac(secret, `${nonceC}|${nonceS}|${channel}`);
}

// What the server answers with: HMAC(secret, nonce_s|nonce_c|channel).
export function serverProof(secret: string, nonceC: string, nonceS: string, channel: string): string {
  return hmac(secret, `${nonceS}|${nonceC}|${channel}`);
}

// v2 pairing proofs, both ways: fp_s is the worker's fingerprint, fp_c the client's.
export function pinProofClient(pin: string, nonceC: string, nonceS: string, channel: string, fpS: string, fpC: string): string {
  return hmac(pin, `${nonceC}|${nonceS}|${channel}|${fpS}|${fpC}`);
}

export function pinProofServer(pin: string, nonceC: string, nonceS: string, channel: string, fpS: string, fpC: string): string {
  return hmac(pin, `${nonceS}|${nonceC}|${channel}|${fpS}|${fpC}`);
}

export function sameHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

// --- handshake slots (D4 #2) -----------------------------------------------------------

// The eight 16-bit words of an ipv6 address, null when it is not one.
function ipv6Words(ip: string): number[] | null {
  let s = ip.split('%')[0].toLowerCase();
  if (!net.isIPv6(s)) return null;
  const v4 = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (v4) {
    const [a, b, c, d] = v4.slice(2).map(Number);
    s = `${v4[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split('::');
  const part = (h: string) => (h ? h.split(':') : []);
  const head = part(halves[0]);
  const tail = halves.length === 2 ? part(halves[1]) : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const words = [...head, ...Array<string>(fill).fill('0'), ...tail].map((w) => parseInt(w, 16));
  return words.length === 8 && words.every((w) => Number.isInteger(w) && w >= 0 && w <= 0xffff) ? words : null;
}

// Does this peer come from the internet (neither loopback nor a private, link-local or lan range)?
export function fromInternet(peer: string): boolean {
  const p = plainIp(peer);
  return !isLoopback(p) && !isPrivateAddress(p.split('%')[0]);
}

// The bucket a peer's handshakes count in: null for loopback (every relayed or anchor stream
// arrives from 127.0.0.1, many devices at once); an internet ipv6 address by its /56, since one
// home or one rented host is handed a whole prefix; any other address as itself.
export function handshakeKey(peer: string): string | null {
  const p = plainIp(peer);
  if (isLoopback(p)) return null;
  if (fromInternet(p)) {
    const w = ipv6Words(p);
    if (w) return `${w[0].toString(16)}:${w[1].toString(16)}:${w[2].toString(16)}:${(w[3] & 0xff00).toString(16)}::/56`;
  }
  return p;
}

export interface HandshakeCounts { total: number; internet: number; byKey: Map<string, number> }

// The slot rule, without sockets: MAX_HANDSHAKES in all, MAX_INTERNET_HANDSHAKES of them for
// internet addresses together, MAX_HANDSHAKES_PER_ADDRESS per bucket (handshakeKey).
export function mayHandshake(c: HandshakeCounts, peer: string): boolean {
  if (c.total >= MAX_HANDSHAKES) return false;
  if (fromInternet(peer) && c.internet >= MAX_INTERNET_HANDSHAKES) return false;
  const k = handshakeKey(peer);
  return k === null || (c.byKey.get(k) ?? 0) < MAX_HANDSHAKES_PER_ADDRESS;
}

// The counts the gate keeps: take() gives a release function, or null ("NO overloaded").
export class HandshakeSlots implements HandshakeCounts {
  total = 0;
  internet = 0;
  byKey = new Map<string, number>();

  take(peer: string): (() => void) | null {
    if (!mayHandshake(this, peer)) return null;
    const k = handshakeKey(peer);
    const far = fromInternet(peer);
    this.total++;
    if (far) this.internet++;
    if (k !== null) this.byKey.set(k, (this.byKey.get(k) ?? 0) + 1);
    let given = false;
    return () => {
      if (given) return;
      given = true;
      this.total--;
      if (far) this.internet--;
      if (k !== null) { const n = (this.byKey.get(k) ?? 1) - 1; if (n > 0) this.byKey.set(k, n); else this.byKey.delete(k); }
    };
  }
}

// Reads "\n" terminated lines from a socket while keeping whatever came after
// the last line, so the raw pipe that follows loses nothing. With `maxHeld` (the gate's own
// readers: MAX_HELD_BYTES) a socket whose unread bytes pass it while no line is awaited is
// destroyed and the bytes dropped; a line awaited is limited to 4096 bytes either way.
export class LineReader {
  private buf: Buffer = Buffer.alloc(0);
  private waiting: { resolve: (line: string) => void; reject: (e: Error) => void } | null = null;
  private closed: Error | null = null;
  private over = false;
  private readonly onData = (chunk: Buffer) => {
    if (this.over) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    this.flush();
    if (this.maxHeld !== null && !this.waiting && this.buf.length > this.maxHeld) {
      this.over = true;
      this.buf = Buffer.alloc(0);
      this.closed = new Error('too much unread');
      this.socket.destroy();
    }
  };
  private readonly onEnd = () => {
    this.closed = new Error('connection closed');
    this.flush();
  };
  private readonly onError = (e: Error) => {
    this.closed = e;
    this.flush();
  };

  constructor(private readonly socket: Duplex, private readonly maxHeld: number | null = null) {
    socket.on('data', this.onData);
    socket.on('end', this.onEnd);
    socket.on('close', this.onEnd);
    socket.on('error', this.onError);
  }

  // Bytes that were read before this reader existed (the protocol sniff).
  feed(chunk: Buffer) { this.onData(chunk); }

  // how many unread bytes it holds now
  get held(): number { return this.buf.length; }

  private flush() {
    if (!this.waiting) return;
    const i = this.buf.indexOf(10);
    if (i >= 0) {
      const line = this.buf.subarray(0, i).toString('utf8');
      this.buf = this.buf.subarray(i + 1);
      const w = this.waiting;
      this.waiting = null;
      w.resolve(line);
    } else if (this.closed) {
      const w = this.waiting;
      this.waiting = null;
      w.reject(this.closed);
    } else if (this.buf.length > 4096) {
      const w = this.waiting;
      this.waiting = null;
      w.reject(new Error('line too long'));
    }
  }

  line(timeoutMs: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiting) {
          this.waiting = null;
          reject(new Error('timeout'));
        }
      }, timeoutMs);
      this.waiting = {
        resolve: (l) => { clearTimeout(timer); resolve(l); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
      this.flush();
    });
  }

  // Stops reading lines and hands back the bytes that arrived after the last one.
  release(): Buffer {
    this.socket.off('data', this.onData);
    this.socket.off('end', this.onEnd);
    this.socket.off('close', this.onEnd);
    this.socket.off('error', this.onError);
    const rest = this.buf;
    this.buf = Buffer.alloc(0);
    return rest;
  }
}

function writeLine(socket: Duplex, line: string) {
  socket.write(line + '\n');
}

// Pipes a <-> b after the handshake. `fromA` is what the line reader on `a`
// had already buffered: it goes to b first. Resolves with byte counts when
// either side closes. `guard` (the rpc guard) sits between a and b: what a sends passes
// through it, and its error closes both sides.
export function pipeBoth(a: Duplex, b: Duplex, fromA: Buffer, fromB: Buffer = Buffer.alloc(0), guard?: Transform): Promise<{ aToB: number; bToA: number }> {
  return new Promise((resolve) => {
    let aToB = fromA.length;
    let bToA = fromB.length;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      a.destroy();
      b.destroy();
      resolve({ aToB, bToA });
    };
    a.on('data', (c: Buffer) => { aToB += c.length; });
    b.on('data', (c: Buffer) => { bToA += c.length; });
    a.on('error', finish);
    b.on('error', finish);
    a.on('close', finish);
    b.on('close', finish);
    const into: NodeJS.WritableStream = guard ?? b;
    if (guard) {
      guard.on('error', finish);
      guard.pipe(b);
    }
    if (fromA.length) into.write(fromA);
    if (fromB.length) a.write(fromB);
    a.pipe(into);
    b.pipe(a);
  });
}

export type Targets = (channel: Channel) => number | null | Promise<number | null>;

// Who is behind an api connection: the gate pipes it to 127.0.0.1, so the api server only
// sees itself. For the life of each pipe the gate keeps "local port of its leg to the api
// -> the peer's address"; api.ts looks up req.socket.remotePort to know which master sent a
// /load (policy.ts urlProblem). A peer on loopback (a relayed stream, this computer) is not
// kept: it gets no exception.
const apiPeers = new Map<number, string>();
export function apiPeerOf(localPort: number | undefined): string | null {
  return localPort === undefined ? null : apiPeers.get(localPort) ?? null;
}
// Every api connection the gate pipes, a relayed one too: it came from another device, not from
// this computer's own engine (security review 2.1: such a request may not replace a file here).
const gateLegs = new Set<number>();
// the client certificate's fingerprint behind such a connection (none for a v1 client)
const apiFps = new Map<number, string>();
export function apiFpOf(localPort: number | undefined): string | null {
  return localPort === undefined ? null : apiFps.get(localPort) ?? null;
}
export function viaGate(localPort: number | undefined): boolean {
  return localPort !== undefined && gateLegs.has(localPort);
}

// Would a v1 hello be taken right now? Only with a secret, and only while nothing is paired:
// v1 proves no identity, so once one certificate is trusted it is off for everyone.
export function v1Open(secret: string | null, t?: TlsServer | null): boolean {
  return secret !== null && !(t && t.paired.size > 0);
}

// Called with every well formed hello before the server answers. The fourth
// hello field, the client's clock in unix ms, is null when it was not sent.
// A string refuses the connection with that reason (replay, clock).
export type Admit = (peer: string, nonceC: string, unixMs: number | null) => string | null;

export interface GateServerOptions {
  port: number;
  // one address to listen on; without it the gate listens on every interface: dual-stack
  // ('::', ipv6 and ipv4 on one socket) unless dualStack is false, then 0.0.0.0 (ipv4 only)
  host?: string;
  dualStack?: boolean;
  // the v1 secret; null turns v1 off: a plain hello is told "NO no v1" (a v2 worker that
  // never handed out a secret has no reason to take the unauthenticated-tls path). With
  // tls, v1 also goes off as soon as one certificate is paired (v1Open).
  secret: string | null;
  targets: Targets;
  onEvent?: (e: GateEvent) => void;
  admit?: Admit;
  // with this the port also speaks v2 (tls); without it a tls client is told "NO no tls"
  tls?: TlsServer;
  // read what a remote client sends on the rpc channel and cut it before a graph with a code
  // op reaches ggml-rpc-server (rpcguard.ts); kula-node share turns it on
  rpcGuard?: boolean;
  // the third channel, `anchor` (docs/ANCHOR.md): v2 only, members only, no pin path; without
  // it an anchor hello is told "NO bad channel" as before. Its events come on onAnchor, apart
  // from GateEvent.
  anchor?: AnchorHub;
  onAnchor?: (e: AnchorEvent) => void;
  // whether a client certificate is a friend's device (ring circle or world on this computer);
  // false or absent: the person's own (ring home, the default). Only decides the rpc seat (D4 #10).
  friend?: (fp: string) => boolean;
  // the clock for the rpc seat's idle time (tests); default Date.now
  now?: () => number;
}

// The rpc seat: one remote master at a time, with every rpc connection it holds and when a
// byte last passed on any of them.
interface SeatConn { socket: Duplex; target: net.Socket | null }
interface Seat { who: string; fp: string | undefined; last: number; conns: Set<SeatConn> }

// How long a friend's device may hold the rpc seat with nothing passing before one of the
// person's own devices may take it (D4 #10).
export const SEAT_IDLE_MS = 60_000;

// May an arriving rpc connection take the seat from its holder? Only an own device from a
// friend's one idle for SEAT_IDLE_MS; never a friend from an own device, never two of a kind.
export function maySeatBeTaken(holderIsFriend: boolean, arrivingIsFriend: boolean, idleMs: number): boolean {
  return holderIsFriend && !arrivingIsFriend && idleMs >= SEAT_IDLE_MS;
}

// A duplex over a socket whose first bytes were already read: the TLS wrapper
// takes over a net.Socket's handle and would lose what the sniff consumed, so it
// gets this stream instead.
function prefixed(sock: net.Socket, first: Buffer): Duplex {
  const d = new Duplex({
    read() { sock.resume(); },
    write(chunk, _enc, cb) { sock.write(chunk, cb); },
    final(cb) { sock.end(cb); },
    destroy(err, cb) { sock.destroy(); cb(err); },
  });
  d.push(first);
  sock.on('data', (c: Buffer) => { if (!d.push(c)) sock.pause(); });
  sock.on('end', () => d.push(null));
  sock.on('error', (e) => d.destroy(e));
  sock.on('close', () => d.destroy());
  return d;
}

function waitFirstChunk(socket: net.Socket, timeoutMs: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const t = setTimeout(() => { socket.off('data', on); resolve(null); }, timeoutMs);
    const done = () => { clearTimeout(t); socket.off('data', on); resolve(null); };
    const on = (c: Buffer) => { clearTimeout(t); socket.off('end', done); socket.off('close', done); resolve(c); };
    socket.once('data', on);
    socket.once('end', done);
    socket.once('close', done);
  });
}

// Fingerprint of the certificate the other side showed, null when it showed none.
export function peerFingerprint(socket: tls.TLSSocket): string | null {
  const cert = socket.getPeerCertificate();
  return cert && cert.raw ? fingerprint(cert.raw) : null;
}

export interface GateServer {
  port: number;
  bound: string;       // the address it listens on: '::' (dual-stack), '0.0.0.0' or the host asked for
  dualStack: boolean;  // ipv6 and ipv4 on one socket
  server: net.Server;
  close(): Promise<void>;
  // Ends every open pipe of the client certificate `fp` (its access was just removed);
  // returns how many there were. Their close events still come.
  drop(fp: string): number;
}

function connectLocal(port: number, timeoutMs = 3000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true });
    const t = setTimeout(() => { s.destroy(); reject(new Error('timeout')); }, timeoutMs);
    s.once('connect', () => { clearTimeout(t); resolve(s); });
    s.once('error', (e) => { clearTimeout(t); reject(e); });
  });
}

export async function startGateServer(opts: GateServerOptions): Promise<GateServer> {
  const emit = opts.onEvent ?? (() => {});
  // The rpc channel is one remote master at a time: who holds it and how many of its
  // connections are open. Who = the client certificate in v2, the ip in v1: streams through
  // an anchor or a relay all arrive from 127.0.0.1, so two far masters would share an ip.
  // A friend's device that sat on it idle for SEAT_IDLE_MS gives it up to one of the person's own
  // devices (D4 #10, the person's decision 17 Nov): its rpc connections end, with them its model.
  let seat: Seat | null = null;
  const now = opts.now ?? Date.now;
  // friend or own, by the client certificate's ring; a v1 client (no certificate) is own. When the
  // hook fails, nobody gives up a seat: the holder counts as own and the newcomer as a friend.
  const friendOf = (fp: string | undefined, onError: boolean): boolean => {
    if (!fp || !opts.friend) return false;
    try { return opts.friend(fp); } catch { return onError; }
  };
  const unAnchor = opts.anchor && opts.onAnchor ? opts.anchor.on(opts.onAnchor) : null;
  // v2 checks replays and clocks itself when no admit hook does
  const ring = new ReplayCheck();
  const secureContext = opts.tls ? tls.createSecureContext({ key: opts.tls.identity.keyPem, cert: opts.tls.identity.certPem, minVersion: 'TLSv1.3' }) : null;
  // open v2 pipes by client certificate, so a removed device can be cut off (drop)
  const live = new Map<Duplex, { fp: string; target: net.Socket }>();
  const drop = (fp: string): number => {
    let n = 0;
    for (const [s, v] of [...live]) {
      if (v.fp !== fp) continue;
      live.delete(s);
      v.target.destroy();
      s.destroy();
      n++;
    }
    // its anchor connections too, unless it is still a member another way (the peer book)
    return n + (opts.anchor?.drop(fp) ?? 0);
  };

  // After the proof: find the target, say OK, pipe until either side closes. `handshakeDone`
  // gives the handshake slot back once the connection is piped.
  const admitted = async (socket: Duplex, peer: string, channel: Channel, okLine: string, rest: Buffer, v: 1 | 2, fp: string | undefined, refuse: (reason: string) => void, handshakeDone: () => void) => {
    let targetPort: number | null = null;
    try { targetPort = await opts.targets(channel); } catch { targetPort = null; }
    if (targetPort == null) return refuse('channel closed');
    const who = fp ?? peer;
    const conn: SeatConn = { socket, target: null };
    let mine: Seat | null = null;
    if (channel === 'rpc') {
      if (seat && seat.who !== who && seat.conns.size > 0) {
        if (!maySeatBeTaken(friendOf(seat.fp, false), friendOf(fp, true), now() - seat.last)) return refuse('busy');
        // the friend's device sat idle: its rpc connections end and this own device gets the seat
        const old = seat;
        seat = null;
        for (const c of old.conns) { c.target?.destroy(); c.socket.destroy(); }
        old.conns.clear();
      }
      // the rpc seat is taken before the (async) connect, so two peers arriving together cannot both get it
      if (!seat) seat = { who, fp, last: now(), conns: new Set() };
      mine = seat;
      mine.conns.add(conn);
    }
    const letGo = () => { if (mine) { mine.conns.delete(conn); if (mine.conns.size === 0 && seat === mine) seat = null; } };
    let target: net.Socket;
    try { target = await connectLocal(targetPort); } catch { letGo(); return refuse('target down'); }
    // its seat was taken while it connected: it was ended already
    if (mine && !mine.conns.has(conn)) { target.destroy(); socket.destroy(); return; }
    conn.target = target;
    target.setNoDelay(true);
    const leg = target.localPort;
    const kept = channel === 'api' && leg !== undefined && !isLoopback(peer);
    if (kept) apiPeers.set(leg!, plainIp(peer));
    if (channel === 'api' && leg !== undefined) { gateLegs.add(leg); if (fp) apiFps.set(leg, fp); else apiFps.delete(leg); }
    writeLine(socket, okLine);
    const at = Date.now();
    handshakeDone();
    emit({ type: 'open', channel, peer, at, v, fp });
    if (fp) {
      live.set(socket, { fp, target });
      // removed between its handshake and here: the drop for it may already have run
      if (opts.tls && !opts.tls.paired.has(fp)) drop(fp);
    }
    const guard = channel === 'rpc' && opts.rpcGuard ? new RpcGuard((why) => emit({ type: 'reject', channel, peer, at: Date.now(), reason: `rpc guard: ${why}`, v, fp })) : undefined;
    if (mine) {
      // a byte either way on any of the seat's connections: not idle
      const touch = () => { mine!.last = now(); };
      socket.on('data', touch);
      target.on('data', touch);
    }
    const counts = await pipeBoth(socket, target, rest, Buffer.alloc(0), guard);
    live.delete(socket);
    if (kept && apiPeers.get(leg!) === plainIp(peer)) apiPeers.delete(leg!);
    if (channel === 'api' && leg !== undefined) { gateLegs.delete(leg); apiFps.delete(leg); }
    letGo();
    emit({ type: 'close', channel, peer, at: Date.now(), ms: Date.now() - at, bytesIn: counts.aToB, bytesOut: counts.bToA, v, fp });
  };

  const servePlain = async (socket: net.Socket, peer: string, first: Buffer, handshakeDone: () => void) => {
    const reader = new LineReader(socket, MAX_HELD_BYTES);
    reader.feed(first);
    let channel: Channel | null = null;
    const refuse = (reason: string) => {
      emit({ type: 'reject', channel, peer, at: Date.now(), reason, v: 1 });
      try { writeLine(socket, `NO ${reason}`); } catch {}
      socket.end();
      setTimeout(() => socket.destroy(), 200);
    };
    if (!v1Open(opts.secret, opts.tls)) return refuse('no v1');
    const secret = opts.secret!;
    let hello: string;
    try { hello = await reader.line(HANDSHAKE_MS); } catch { return refuse('no hello'); }
    // the phone ends its lines in \r\n
    const parts = hello.trim().split(' ');
    if ((parts.length !== 3 && parts.length !== 4) || parts[0] !== 'KULA1') return refuse('bad hello');
    if (!CHANNELS.includes(parts[1] as Channel)) return refuse('bad channel');
    channel = parts[1] as Channel;
    const nonceC = parts[2];
    if (!isNonce(nonceC)) return refuse('bad nonce');
    let unixMs: number | null = null;
    if (parts.length === 4) {
      if (!/^\d{1,16}$/.test(parts[3])) return refuse('bad hello');
      unixMs = Number(parts[3]);
    }
    if (opts.admit) {
      const why = opts.admit(peer, nonceC, unixMs);
      if (why) return refuse(why);
    }
    const nonceS = nonce();
    writeLine(socket, nonceS);
    let proof: string;
    try { proof = await reader.line(HANDSHAKE_MS); } catch { return refuse('no proof'); }
    if (!sameHex(proof.trim(), clientProof(secret, nonceC, nonceS, channel))) return refuse('wrong secret');
    socket.setTimeout(0);
    await admitted(socket, peer, channel, `OK ${serverProof(secret, nonceC, nonceS, channel)}`, reader.release(), 1, undefined, refuse, handshakeDone);
  };

  const serveTls = async (raw: net.Socket, peer: string, first: Buffer, t: TlsServer, handshakeDone: () => void) => {
    const socket = new tls.TLSSocket(prefixed(raw, first), { isServer: true, secureContext: secureContext!, requestCert: true, rejectUnauthorized: false });
    socket.on('error', () => {});
    const secure = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), HANDSHAKE_MS);
      socket.once('secure', () => { clearTimeout(timer); resolve(true); });
      socket.once('error', () => { clearTimeout(timer); resolve(false); });
      socket.once('close', () => { clearTimeout(timer); resolve(false); });
    });
    if (!secure) {
      emit({ type: 'reject', channel: null, peer, at: Date.now(), reason: 'tls', v: 2 });
      socket.destroy();
      return;
    }
    const fpC = peerFingerprint(socket) ?? undefined;
    // the anchor hub keeps this reader while a dial waits for its accept (anchor.ts run)
    const reader = new LineReader(socket, MAX_HELD_BYTES);
    let channel: Channel | null = null;
    const refuse = (reason: string) => {
      emit({ type: 'reject', channel, peer, at: Date.now(), reason, v: 2, fp: fpC });
      try { writeLine(socket, `NO ${reason}`); } catch {}
      socket.end();
      setTimeout(() => socket.destroy(), 200);
    };
    let hello: string;
    try { hello = await reader.line(HANDSHAKE_MS); } catch { return refuse('no hello'); }
    const parts = hello.trim().split(' ');
    if (parts.length !== 4 || parts[0] !== 'KULA2') return refuse('bad hello');
    const hub = parts[1] === 'anchor' ? opts.anchor : undefined;
    if (!hub && !CHANNELS.includes(parts[1] as Channel)) return refuse('bad channel');
    if (!hub) channel = parts[1] as Channel;
    const nonceC = parts[2];
    if (!isNonce(nonceC)) return refuse('bad nonce');
    if (!/^\d{1,16}$/.test(parts[3])) return refuse('bad hello');
    const unixMs = Number(parts[3]);
    const why = opts.admit ? opts.admit(peer, nonceC, unixMs) : (ring.check(peer, nonceC) ?? clockCheck(unixMs, Date.now()));
    if (why) return refuse(why);
    if (!fpC) return refuse('no client cert');
    if (hub) {
      // the anchor channel (docs/ANCHOR.md): members only, and never a pin: a stranger hears
      // "not paired" even while a pairing code is open, so nobody pairs through this door. Being
      // a member gives nothing on rpc or api: those stay with the paired set below.
      const no = (reason: string) => {
        hub.refused(peer, fpC, reason);
        try { writeLine(socket, `NO ${reason}`); } catch {}
        socket.end();
        setTimeout(() => socket.destroy(), 200);
      };
      if (!hub.isMember(fpC)) return no('not paired');
      writeLine(socket, `${nonce()} paired`);
      let proof: string;
      try { proof = await reader.line(HANDSHAKE_MS); } catch { return no('no proof'); }
      if (proof.trim() !== '-') return no('bad proof');
      writeLine(socket, 'OK -');
      // no idle cut on anchor legs (an rpc stream sits idle between chats): tcp keepalive finds dead ones
      raw.setKeepAlive(true, 30_000);
      return hub.serve(socket, reader, { fp: fpC, peer }, handshakeDone);
    }
    const ch = parts[1] as Channel;
    const paired = t.paired.has(fpC);
    let pin = t.pin;
    // the other one-time codes open for this certificate (an invite, a pair-back), and the ones
    // just used or run out, so a late try hears why
    const extra = paired ? [] : t.codes?.open(fpC) ?? [];
    const gone = paired ? [] : t.codes?.recent?.(fpC) ?? [];
    if (!paired && pin !== null && t.pinExpiresAt != null && Date.now() > t.pinExpiresAt) {
      // the code is spent by time: the next qr shows a new one
      t.pin = null; pin = null;
      t.onPinUsed?.();
      if (!extra.length && !gone.length) return refuse('pin expired');
    }
    if (!paired && pin === null && !extra.length && !gone.length) return refuse('not paired');
    const nonceS = nonce();
    writeLine(socket, `${nonceS} ${paired ? 'paired' : 'pin'}`);
    let proof: string;
    try { proof = await reader.line(HANDSHAKE_MS); } catch { return refuse('no proof'); }
    proof = proof.trim();
    const fpS = t.identity.fp;
    let okLine: string;
    if (paired) {
      if (proof !== '-') return refuse('bad proof');
      okLine = 'OK -';
    } else {
      const proves = (c: string) => sameHex(proof, pinProofClient(c, nonceC, nonceS, ch, fpS, fpC));
      if (pin !== null && proves(pin)) {
        // the code must still be the open one now: a second handshake that waited with the same
        // code while the first paired (or the code ran out or was replaced) is refused (review 1.5)
        if (t.pin !== pin || (t.pinExpiresAt != null && Date.now() > t.pinExpiresAt)) return refuse('pin used');
        // the first connection with the right code pairs the client and spends the code
        t.paired.add(fpC);
        t.pin = null;
        emit({ type: 'pair', channel: ch, peer, at: Date.now(), v: 2, fp: fpC });
        t.onPinUsed?.();
        okLine = `OK ${pinProofServer(pin, nonceC, nonceS, ch, fpS, fpC)}`;
      } else {
        const hit = extra.find(proves);
        if (!hit) return refuse(gone.find((g) => proves(g.pin))?.why ?? 'wrong pin');
        // single use as well: whoever took it first (it may have run out meanwhile)
        if (!t.codes!.take(hit, fpC)) return refuse('pin used');
        t.paired.add(fpC);
        emit({ type: 'pair', channel: ch, peer, at: Date.now(), v: 2, fp: fpC });
        okLine = `OK ${pinProofServer(hit, nonceC, nonceS, ch, fpS, fpC)}`;
      }
    }
    await admitted(socket, peer, ch, okLine, reader.release(), 2, fpC, refuse, handshakeDone);
  };

  // Half-open on every leg: a peer that sends its FIN after the request still gets the
  // answer (llama.cpp's tunnels and the phone's Tunnel shut their write side first). The
  // open sockets are kept so close() can end them; net.Server.close() only stops listening.
  const open = new Set<net.Socket>();
  // connections between accept and the end of their handshake: in all, from the internet, per
  // address bucket (handshakeKey)
  const slots = new HandshakeSlots();
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    open.add(socket);
    socket.once('close', () => open.delete(socket));
    socket.setNoDelay(true);
    // one form for every peer: a dual-stack socket shows an ipv4 client as "::ffff:10.0.0.5",
    // the ledger, the busy check and the events keep seeing "10.0.0.5"
    const peer = plainIp(socket.remoteAddress ?? '?');
    socket.on('error', () => {});
    // per address bucket, except loopback; internet addresses together at most half (D4 #2)
    const release = slots.take(peer);
    if (!release) {
      emit({ type: 'reject', channel: null, peer, at: Date.now(), reason: 'overloaded', v: 1 });
      // read and drop the hello: closing with unread input sends a reset, and the
      // client would see "connection reset" instead of the reason (Gate.kt b60c257)
      socket.resume();
      try { socket.end('NO overloaded\n'); } catch {}
      setTimeout(() => socket.destroy(), 200);
      return;
    }
    let counted = true;
    // a handshake has HANDSHAKE_TOTAL_MS in all, however its bytes trickle in (review 1.2)
    const deadline = setTimeout(() => { if (counted) socket.destroy(); }, HANDSHAKE_TOTAL_MS);
    const uncount = () => {
      if (!counted) return;
      counted = false; clearTimeout(deadline);
      release();
    };
    // the slot is given back when the pipe starts (open event) or the socket is gone
    socket.once('close', uncount);
    (async () => {
      const first = await waitFirstChunk(socket, HANDSHAKE_MS);
      if (!first) {
        emit({ type: 'reject', channel: null, peer, at: Date.now(), reason: 'no hello', v: 1 });
        try { socket.end('NO no hello\n'); } catch {}
        // ended is not closed on an allowHalfOpen server: a silent peer kept its slot for good (1.2)
        setTimeout(() => socket.destroy(), 200);
        return;
      }
      if (first[0] === 0x16) {
        if (!opts.tls) {
          emit({ type: 'reject', channel: null, peer, at: Date.now(), reason: 'no tls', v: 2 });
          socket.end('NO no tls\n');
          setTimeout(() => socket.destroy(), 200);
          return;
        }
        return serveTls(socket, peer, first, opts.tls, uncount);
      }
      return servePlain(socket, peer, first, uncount);
    })().catch(() => socket.destroy());
  });

  const listen = (host: string, ipv6Only?: boolean) => new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port: opts.port, host, ...(ipv6Only === undefined ? {} : { ipv6Only }) }, () => { server.off('error', reject); resolve(); });
  });
  let bound: string;
  if (opts.host) await listen(bound = opts.host);
  else if (opts.dualStack === false) await listen(bound = '0.0.0.0');
  else {
    // a system without ipv6 (turned off, a container) cannot open '::': ipv4 only then
    try { await listen(bound = '::', false); }
    catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EAFNOSUPPORT' && code !== 'EADDRNOTAVAIL' && code !== 'EINVAL') throw e;
      await listen(bound = '0.0.0.0');
    }
  }
  const addr = server.address() as net.AddressInfo;
  return {
    port: addr.port,
    bound,
    dualStack: bound === '::',
    server,
    drop,
    close: () => new Promise<void>((resolve) => {
      unAnchor?.();
      server.close(() => resolve());
      for (const s of open) s.destroy();
    }),
  };
}

export class GateRefused extends Error {
  constructor(public readonly reason: string) {
    super(`NO ${reason}`);
  }
}

// Wraps an open socket in TLS 1.3 with our certificate, trusting only the pinned
// fingerprint; no hostname check, peers are ip addresses. Rejects with
// FP_MISMATCH when the worker shows another certificate.
export function wrapClient(socket: Duplex, t: TlsClient, timeoutMs = HANDSHAKE_MS): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ socket, key: t.identity.keyPem, cert: t.identity.certPem, rejectUnauthorized: false, minVersion: 'TLSv1.3', checkServerIdentity: () => undefined });
    const timer = setTimeout(() => { s.destroy(); reject(new Error('tls timeout')); }, timeoutMs);
    s.once('secureConnect', () => {
      clearTimeout(timer);
      const fp = peerFingerprint(s);
      if (!fp) { s.destroy(); return reject(new Error(FP_MISMATCH)); }
      if (t.fp && !sameHex(fp, t.fp)) { s.destroy(); return reject(new Error(FP_MISMATCH)); }
      if (!t.fp && t.fpPrefix && !fp.toLowerCase().startsWith(t.fpPrefix.toLowerCase())) { s.destroy(); return reject(new Error(FP_MISMATCH)); }
      if (!t.fp && !t.pin) { s.destroy(); return reject(new GateRefused('not paired')); }
      resolve(s);
    });
    s.once('error', (e) => { clearTimeout(timer); reject(new Error(`tls ${e.message}`)); });
  });
}

// Client side. On success `socket` is ready for raw traffic (the TLS socket in
// v2, the one given in v1); `rest` is what the server already sent after its OK
// line (normally nothing); `fp` is the worker's certificate fingerprint in v2 (the
// pinned one, or the learned one when tlsOpts.fp was empty). With `tls` the v2
// handshake runs, else v1. The socket may be any duplex stream: a tcp socket on
// the lan, a relayed stream from far away (relay.ts), a stream through an anchor (anchor.ts).
// 'anchor' is the anchor's own channel (v2 only; the anchor never asks for a pin there).
export async function handshake(socket: Duplex, secret: string, channel: Channel | 'anchor', timeoutMs = HANDSHAKE_MS, clockMs?: number, tlsOpts?: TlsClient | null): Promise<{ rest: Buffer; socket: Duplex; fp: string | null }> {
  if (tlsOpts) {
    const s = await wrapClient(socket, tlsOpts, timeoutMs);
    const reader = new LineReader(s);
    try {
      const fpS = peerFingerprint(s)!;
      const nonceC = nonce();
      writeLine(s, `KULA2 ${channel} ${nonceC} ${clockMs ?? Date.now()}`);
      const first = await reader.line(timeoutMs);
      if (first.startsWith('NO ')) throw new GateRefused(first.slice(3));
      const [nonceS, state] = first.split(' ');
      if (!isNonce(nonceS) || (state !== 'paired' && state !== 'pin')) throw new Error(`bad server nonce: ${JSON.stringify(first)}`);
      const pairing = state === 'pin';
      if (pairing && !tlsOpts.pin) throw new GateRefused('not paired');
      // learning (no pinned fingerprint): only the pin proof below says who this is, so a gate
      // that answers "paired" instead is refused, never pinned on its word (security review 1.1,
      // 15.11.2026; Gate.kt:462 has done the same on the phone)
      if (!pairing && !tlsOpts.fp && (tlsOpts.fpPrefix ?? '').length < FP_PREFIX_MIN) throw new GateRefused('not paired');
      const fpC = tlsOpts.identity.fp;
      writeLine(s, pairing ? pinProofClient(tlsOpts.pin!, nonceC, nonceS, channel, fpS, fpC) : '-');
      const answer = await reader.line(timeoutMs);
      if (answer.startsWith('NO ')) throw new GateRefused(answer.slice(3));
      if (!answer.startsWith('OK ')) throw new Error(`bad server answer: ${JSON.stringify(answer)}`);
      if (pairing && !sameHex(answer.slice(3), pinProofServer(tlsOpts.pin!, nonceC, nonceS, channel, fpS, fpC))) throw new Error('server failed its proof');
      return { rest: reader.release(), socket: s, fp: fpS };
    } catch (e) {
      reader.release();
      s.destroy();
      throw e;
    }
  }
  const reader = new LineReader(socket);
  try {
    const nonceC = nonce();
    writeLine(socket, clockMs === undefined ? `KULA1 ${channel} ${nonceC}` : `KULA1 ${channel} ${nonceC} ${clockMs}`);
    const nonceS = await reader.line(timeoutMs);
    if (nonceS.startsWith('NO ')) throw new GateRefused(nonceS.slice(3));
    if (!isNonce(nonceS)) throw new Error(`bad server nonce: ${JSON.stringify(nonceS)}`);
    writeLine(socket, clientProof(secret, nonceC, nonceS, channel));
    const answer = await reader.line(timeoutMs);
    if (answer.startsWith('NO ')) throw new GateRefused(answer.slice(3));
    if (!answer.startsWith('OK ')) throw new Error(`bad server answer: ${JSON.stringify(answer)}`);
    if (!sameHex(answer.slice(3), serverProof(secret, nonceC, nonceS, channel))) throw new Error('server failed its proof');
    return { rest: reader.release(), socket, fp: null };
  } catch (e) {
    reader.release();
    throw e;
  }
}

export function connectRemote(host: string, port: number, timeoutMs = 3000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port, allowHalfOpen: true });
    const t = setTimeout(() => { s.destroy(); reject(new Error('connect timeout')); }, timeoutMs);
    s.once('connect', () => { clearTimeout(t); resolve(s); });
    s.once('error', (e) => { clearTimeout(t); reject(e); });
  });
}

export type ProbeResult = { ok: true; ms: number } | { ok: false; reason: string };

// One way to a gate, opened fresh for every connection: a tcp connect to an address, or a stream
// through an anchor (road.ts openRoad). It resolves with a duplex ready for the gate handshake.
// `failed` hears that a connection on it did not get through (Tunnel), so the next one may
// look for another way first.
export type Dialer = (() => Promise<Duplex>) & { failed?: (e: Error) => void };

// Does one handshake and hangs up. `reason` is the server's NO reason or the
// local error.
export async function probe(host: string, port: number, secret: string, channel: Channel, timeoutMs = 2000, tlsOpts?: TlsClient | null): Promise<ProbeResult> {
  return probeOver(() => connectRemote(host, port, timeoutMs), secret, channel, timeoutMs, tlsOpts);
}

// The same over any way in (a road through an anchor).
export async function probeOver(dial: () => Promise<Duplex>, secret: string, channel: Channel, timeoutMs = 2000, tlsOpts?: TlsClient | null): Promise<ProbeResult> {
  const t0 = Date.now();
  let socket: Duplex | null = null;
  try {
    socket = await dial();
    const h = await handshake(socket, secret, channel, timeoutMs, undefined, tlsOpts);
    h.socket.destroy();
    return { ok: true, ms: Date.now() - t0 };
  } catch (e) {
    if (e instanceof GateRefused) return { ok: false, reason: e.reason };
    return { ok: false, reason: (e as Error).message };
  } finally {
    socket?.destroy();
  }
}

// Is a v2 gate there, and what would it say to us? TLS with our certificate, the hello on
// the api channel, the server's first line, then hang up before any proof: "paired" (it
// already trusts this certificate), "pin" (a pairing code is open: the code on the phone's
// share screen will pair us), or "refused" with its NO reason. `up` is false when the tls
// never completes: nothing listens there (an adb forward to a phone that is not sharing
// accepts the tcp connection and closes it at once). `fp` is the certificate it showed;
// nothing is pinned or learned here, the caller decides.
export type GatePeek = { up: false; reason: string } | { up: true; fp: string; state: 'paired' | 'pin' | 'refused'; reason?: string };
export async function peekGate(host: string, port: number, identity: TlsClient['identity'], timeoutMs = 2000): Promise<GatePeek> {
  return peekOver(() => connectRemote(host, port, timeoutMs), identity, timeoutMs);
}

// The same over any way in (a road through an anchor: the anchor pipes it to the device's gate).
export async function peekOver(dial: () => Promise<Duplex>, identity: TlsClient['identity'], timeoutMs = 2000): Promise<GatePeek> {
  let socket: Duplex | null = null;
  let s: tls.TLSSocket | null = null;
  try {
    socket = await dial();
    const raw = socket;
    const t = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const c = tls.connect({ socket: raw, key: identity.keyPem, cert: identity.certPem, rejectUnauthorized: false, minVersion: 'TLSv1.3', checkServerIdentity: () => undefined });
      const timer = setTimeout(() => { c.destroy(); reject(new Error('tls timeout')); }, timeoutMs);
      c.once('secureConnect', () => { clearTimeout(timer); resolve(c); });
      c.once('error', (e) => { clearTimeout(timer); reject(e); });
      c.once('close', () => { clearTimeout(timer); reject(new Error('closed')); });
    });
    s = t;
    const fp = peerFingerprint(t);
    if (!fp) return { up: false, reason: 'no certificate' };
    const reader = new LineReader(t);
    try {
      writeLine(t, `KULA2 api ${nonce()} ${Date.now()}`);
      const first = (await reader.line(timeoutMs)).trim();
      if (first.startsWith('NO ')) return { up: true, fp, state: 'refused', reason: first.slice(3) };
      const state = first.split(' ')[1];
      if (state === 'paired' || state === 'pin') return { up: true, fp, state };
      return { up: true, fp, state: 'refused', reason: `bad answer: ${first.slice(0, 40)}` };
    } finally { reader.release(); }
  } catch (e) {
    return { up: false, reason: (e as Error).message };
  } finally {
    s?.destroy();
    socket?.destroy();
  }
}

// A local door to a remote channel: listens on 127.0.0.1 and pipes every
// accepted connection through a freshly handshaken connection to the gate. The gate is reached
// at host:port, or along a Dialer (a road: an address or an anchor, road.ts); then gatePort is
// not used, and a connection that does not get through is told to the dialer (`failed`), which
// may look for another road before the next one.
// An anchor that refuses a dial with TOO_MANY_DIALS (a friend's device over its dial bucket,
// anchor.ts) is waited for: the local leg stays open and the dial is tried again after
// TUNNEL_WAIT_FIRST_MS, doubling up to TUNNEL_WAIT_MAX_MS, for TUNNEL_WAIT_MS in all, while the
// local leg lives. llama.cpp aborts the whole server on one dropped rpc connection, and a far
// split opens ~13 of them per worker at once.
export const TOO_MANY_DIALS = 'too many dials';
export const TUNNEL_WAIT_FIRST_MS = 250;
export const TUNNEL_WAIT_MAX_MS = 4000;
export const TUNNEL_WAIT_MS = 60_000;
const tooManyDials = (e: unknown): boolean => e instanceof Error && (e as { reason?: unknown }).reason === TOO_MANY_DIALS;
// Waits ms on the local leg; true when it is still there. It is gone when it closes or ends (the
// program hung up: allowHalfOpen keeps the socket open, and a paused socket would not show its
// end). Whatever it sent meanwhile is held and put back for the pipe.
const waitOnLocal = (s: net.Socket, ms: number): Promise<boolean> => new Promise((resolve) => {
  const held: Buffer[] = [];
  let ended = false;
  const onData = (c: Buffer) => { held.push(c); };
  const onEnd = () => { ended = true; done(); };
  const done = () => {
    clearTimeout(t);
    s.off('data', onData); s.off('end', onEnd); s.off('close', done);
    s.pause();
    if (!ended && !s.destroyed && held.length) s.unshift(Buffer.concat(held));
    resolve(!ended && !s.destroyed);
  };
  const t = setTimeout(done, ms);
  s.on('data', onData); s.once('end', onEnd); s.once('close', done);
  // a 'data' listener does not restart a socket the last wait paused
  s.resume();
});

// rewrite: on the rpc channel, ask the worker by hash for the SET_TENSORs of SMALL_MIN..10 MB
// (rpchash.ts); only for a worker whose /prepare answered small: true
export interface TunnelOptions { rewrite?: boolean }

export class Tunnel {
  private server: net.Server | null = null;
  private readonly open = new Set<net.Socket>();
  port = 0;
  // one line per wait for the anchor; tests catch it
  log: (line: string) => void = (line) => console.log(line);
  // how many times a connection waited for the anchor (too many dials): a speed timed through
  // this tunnel while it waited counts the wait as transfer time (link.ts measureLink)
  waits = 0;
  // the bytes of the local legs that closed: what they sent in (bytesRead) and got back (bytesWritten)
  private closedRead = 0;
  private closedWritten = 0;
  // rewriting (rpchash.ts): on for an rpc tunnel asked with { rewrite: true } unless
  // KULA_RPC_REWRITE=0; each open connection's proxy, for the bytes it wrote to the remote side
  readonly rewrite: boolean;
  private readonly stats: RewriteStats = newRewriteStats();
  private readonly proxies = new Map<net.Socket, RpcHashProxy>();

  constructor(
    readonly host: string | Dialer,
    readonly gatePort: number,
    readonly secret: string,
    readonly channel: Channel,
    readonly tls: TlsClient | null = null,
    opts: TunnelOptions = {},
  ) {
    const asked = opts.rewrite === true && channel === 'rpc';
    this.rewrite = asked && rewriteAllowed();
    if (!asked) this.stats.off = 'not asked';
    else if (!this.rewrite) this.stats.off = `${KILL_SWITCH}=0`;
  }

  // a tunnel along a road
  static over(dial: Dialer, secret: string, channel: Channel, tls: TlsClient | null = null, opts: TunnelOptions = {}): Tunnel {
    return new Tunnel(dial, 0, secret, channel, tls, opts);
  }

  // Bytes through this tunnel so far, over its open and its closed connections. Without rewriting
  // they are counted on the local leg (the socket's own counters; no data listener): sent() what
  // the local program sent toward the gate, received() what reached it back. With rewriting,
  // sent() is the bytes written to the remote side (the frames a hit dropped are not in it, the
  // questions are). The tls and handshake bytes are not in them.
  sent(): number {
    let n = this.closedRead;
    for (const s of this.open) n += this.rewrite ? (this.proxies.get(s)?.written ?? 0) : s.bytesRead;
    return n;
  }

  // the short way's counts over every connection: questions, hits, misses, and why it is off
  rewriteStats(): RewriteStats {
    return { ...this.stats };
  }
  received(): number {
    let n = this.closedWritten;
    for (const s of this.open) n += s.bytesWritten;
    return n;
  }

  async listen(localPort = 0): Promise<number> {
    const server = net.createServer({ allowHalfOpen: true }, async (local) => {
      // llama.cpp may reset the local leg while the remote handshake is still going; without
      // a listener that error would take the process down
      local.on('error', () => {});
      this.open.add(local);
      local.once('close', () => {
        if (this.open.delete(local)) {
          this.closedRead += this.rewrite ? (this.proxies.get(local)?.written ?? 0) : local.bytesRead;
          this.closedWritten += local.bytesWritten;
        }
        this.proxies.delete(local);
      });
      local.setNoDelay(true);
      const dial = typeof this.host === 'function' ? this.host : null;
      const started = Date.now();
      let pause = TUNNEL_WAIT_FIRST_MS;
      for (;;) {
        let remote: Duplex | null = null;
        try {
          remote = dial ? await dial() : await connectRemote(this.host as string, this.gatePort);
          if (remote instanceof net.Socket) remote.setNoDelay(true);
          const { rest, socket } = await handshake(remote, this.secret, this.channel, HANDSHAKE_MS, undefined, this.tls);
          if (this.rewrite && !local.destroyed) {
            const proxy = new RpcHashProxy(local, socket, { stats: this.stats, log: this.log });
            this.proxies.set(local, proxy);
            await proxy.run(rest);
          } else {
            await pipeBoth(socket, local, rest);
          }
          return;
        } catch (e) {
          remote?.destroy();
          const left = TUNNEL_WAIT_MS - (Date.now() - started);
          if (tooManyDials(e) && !local.destroyed && left > 0) {
            const ms = Math.min(pause, left);
            this.waits++;
            this.log(`waiting for the anchor: too many dials, retrying in ${ms} ms`);
            pause = Math.min(pause * 2, TUNNEL_WAIT_MAX_MS);
            if (await waitOnLocal(local, ms)) continue;
          }
          local.destroy();
          // the gate's own refusal ("busy", "not paired") is an answer, not a broken road
          if (dial && !(e instanceof GateRefused)) dial.failed?.(e as Error);
          return;
        }
      }
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(localPort, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    this.server = server;
    this.port = (server.address() as net.AddressInfo).port;
    return this.port;
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      for (const s of this.open) s.destroy();
      this.server = null;
    });
  }
}
