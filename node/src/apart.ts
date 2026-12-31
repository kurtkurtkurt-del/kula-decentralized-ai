// Apart mode from the computer: every device runs the whole model by itself
// and prompts go to the fastest device that is free. Devices are this
// computer's own llama-server (optional) and each peer's api channel, reached
// through a local tunnel (gate client on 127.0.0.1). The wire is the worker
// api: POST /load (sse) once, then POST /chat (sse) per prompt.
import { apiAuth } from './api.js';
import { Tunnel } from './gate.js';
import { RelayTunnel } from './relay.js';
import { probePeers, reachable, peerTls, dialOf, type Peer } from './peers.js';
import type { GateIdentity } from './tls.js';
import { roadContext, roadDialer, type RoadContext } from './road.js';
import { freePort, startChild, exited } from './children.js';
import type { LlamaBinaries } from './llama.js';

export interface Message { role: 'system' | 'user' | 'assistant'; content: string }
// A message as it goes to a llama-server: text, or text and photos as OpenAI content parts
// (ui/vision.ts; only this computer's own llama-server with --mmproj gets photos).
export type ChatPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
export interface WireMessage { role: Message['role']; content: string | ChatPart[] }

export interface Reply {
  text: string;
  tokens: number;
  ms: number;
  firstMs: number;
  tps: number;
  device: string;
  promptTokens?: number;   // only when the device reported it (none does yet); the counts estimate it otherwise
}

export interface Device {
  id: string;
  name: string;
  local: boolean;
  apiPort: number;     // 127.0.0.1 port that speaks the worker api
  bw: number;          // GB/s, the order prompts are handed out in
  busy: boolean;
  tps: number | null;  // last measured
  done: number;        // replies so far
  close(): Promise<void>;
}

export interface ModelRef { url: string; sha256: string; size: number; name: string; ctx: number }

type Log = (s: string) => void;

// Reads an sse answer line by line, calling `onEvent` for every data object.
export async function readSse(res: Response, onEvent: (o: any) => void): Promise<void> {
  if (!res.ok && res.headers.get('content-type')?.includes('json')) {
    const o = await res.json().catch(() => ({ error: `http ${res.status}` }));
    throw new Error(o.error ?? `http ${res.status}`);
  }
  if (!res.ok || !res.body) throw new Error(`http ${res.status}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      try { onEvent(JSON.parse(line.slice(5).trim())); } catch {}
    }
  }
}

export async function apiLoad(apiPort: number, model: ModelRef, onProgress?: (state: string, got: number, total: number) => void, signal?: AbortSignal): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${apiPort}/load`, {
    // this process's own api wants its key; a tunnel to another device does not (gate.ts viaGate)
    method: 'POST', headers: { 'content-type': 'application/json', ...apiAuth(apiPort) }, signal,
    body: JSON.stringify({ url: model.url, sha256: model.sha256, size: model.size, name: model.name, ctx: model.ctx }),
  });
  let last: any = null;
  await readSse(res, (o) => {
    last = o;
    if (o.state && onProgress) onProgress(o.state, o.got ?? 0, o.total ?? 0);
    if (o.error) throw new Error(o.error);
  });
  if (!last) throw new Error('peer did not answer');
  if (last.error) throw new Error(last.error);
  if (!last.done) throw new Error('load ended without done');
}

export function apiChat(dev: Device, messages: WireMessage[], onToken: (t: string) => void, opts: { maxTokens: number; temperature: number; reset?: boolean; think?: boolean }): Promise<Reply> & { stop: () => void } {
  const ac = new AbortController();
  const p = (async (): Promise<Reply> => {
    const res = await fetch(`http://127.0.0.1:${dev.apiPort}/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...apiAuth(dev.apiPort) }, signal: ac.signal,
      body: JSON.stringify({ messages, maxTokens: opts.maxTokens, temperature: opts.temperature, reset: !!opts.reset, ...(typeof opts.think === 'boolean' ? { think: opts.think } : {}) }),
    });
    let text = '';
    let last: any = null;
    let error: string | null = null;
    await readSse(res, (o) => {
      if (typeof o.t === 'string') { text += o.t; onToken(o.t); }
      if (o.error) error = o.error;
      if (o.done) last = o;
    });
    if (error) throw new Error(error);
    if (!last) throw new Error('peer gone');
    return { text, tokens: last.tokens ?? 0, ms: last.ms ?? 0, firstMs: last.firstMs ?? 0, tps: last.tps ?? 0, device: dev.name, ...(Number(last.promptTokens) > 0 ? { promptTokens: Math.round(Number(last.promptTokens)) } : {}) };
  })() as Promise<Reply> & { stop: () => void };
  p.stop = () => {
    fetch(`http://127.0.0.1:${dev.apiPort}/stop`, { method: 'POST', headers: apiAuth(dev.apiPort) }).catch(() => {});
    ac.abort();
  };
  return p;
}

// A peer as a device: a tunnel to its api channel along its road (road.ts: its lan address, an
// internet address, or through an anchor of the circle) or, for a peer behind the hosted relay,
// through that relay. `who` is this computer's certificate for v3 peers, or with it its own
// anchor and the anchors it is registered with (RoadContext).
export async function openPeerDevice(peer: Peer, who?: GateIdentity | RoadContext): Promise<Device> {
  const ctx = who ? roadContext(who) : null;
  const identity = ctx?.identity;
  const tls = identity ? peerTls(peer, identity) : null;
  if (peer.relay) {
    if (!tls) throw new Error('a relayed peer needs this computer\'s certificate');
    const tunnel = new RelayTunnel(peer.relay, 'api', tls);
    const port = await tunnel.listen();
    return { id: peer.id, name: peer.name, local: false, apiPort: port, bw: peer.bw ?? 4, busy: false, tps: null, done: 0, close: () => tunnel.close() };
  }
  // the road its pinned certificate last answered on (lan, ipv6, a router's port, an anchor); a
  // road that stops working is picked again before the next connection
  const d = dialOf(peer);
  const tunnel = ctx ? Tunnel.over(roadDialer(peer, ctx), peer.secret, 'api', tls) : new Tunnel(d.host, d.port, peer.secret, 'api', tls);
  const port = await tunnel.listen();
  return { id: peer.id, name: peer.name, local: false, apiPort: port, bw: peer.bw ?? 4, busy: false, tps: null, done: 0, close: () => tunnel.close() };
}

export type StartBackend = (file: string, ctx: number, o?: { mmproj?: string | null }) => Promise<{ port: number; stop(): Promise<void> }>;

// This computer's llama-server on 127.0.0.1 with a gguf (and a vision model's image encoder,
// --mmproj), once its /health answers: the port opens before the model is in memory.
export async function startLlamaServer(llama: LlamaBinaries | null, file: string, ctx: number, log: Log, o: { mmproj?: string | null; extra?: string[] } = {}): Promise<{ port: number; stop(): Promise<void>; proc: import('node:child_process').ChildProcess }> {
  if (!llama) throw new Error('llama.cpp is not set up here (run: kula-node setup), or pass --no-local to use the peers only');
  const port = await freePort();
  const args = ['--host', '127.0.0.1', '--port', String(port), '-m', file, '-c', String(ctx), '-ngl', '999', '--no-webui', ...(o.mmproj ? ['--mmproj', o.mmproj] : []), ...(o.extra ?? [])];
  const child = await startChild('llama-server', llama.llamaServer, args, port, log, 180000);
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) break; } catch {}
    if (exited(child.proc)) throw new Error('llama-server exited while loading');
    if (Date.now() - t0 > 600000) { await child.stop(); throw new Error('llama-server took too long to load the model'); }
    await new Promise((r) => setTimeout(r, 300));
  }
  return child;
}

// This computer as a device: its own llama-server on 127.0.0.1 with the gguf,
// reached through the same tiny api so the scheduler sees one kind of thing.
// `startBackend` is what tests replace with a fake; `mmproj` (a vision model's image
// encoder) lets it take photos.
export async function openLocalDevice(opts: { llama: LlamaBinaries | null; modelFile: string; ctx: number; bw: number; log: Log; startBackend?: StartBackend; mmproj?: string | null }): Promise<Device> {
  const { startApiServer } = await import('./api.js');
  const start: StartBackend = opts.startBackend ?? ((file, ctx, o) => startLlamaServer(opts.llama, file, ctx, opts.log, o));
  const startBackend = (file: string, ctx: number) => start(file, ctx, opts.mmproj ? { mmproj: opts.mmproj } : undefined);
  // the local api keeps no copy: it is told the file it already has
  const path = await import('node:path');
  const api = await startApiServer({ models: path.dirname(opts.modelFile), llama: opts.llama, log: opts.log, startBackend, defaultCtx: opts.ctx });
  return { id: 'local', name: 'this computer', local: true, apiPort: api.port, bw: opts.bw, busy: false, tps: null, done: 0, close: () => api.close() };
}

export interface ApartOptions {
  model: ModelRef;        // what the peers fetch
  localModelFile?: string | null; // when set, this computer joins with its own llama-server
  localMmproj?: string | null;    // and with this image encoder next to it (a vision model, mode "here")
  localBw?: number;
  llama?: LlamaBinaries | null;
  peers: Peer[];
  probeMs?: number;
  log?: Log;
  startBackend?: StartBackend;
  probe?: typeof probePeers;
  identity?: GateIdentity;  // this computer's certificate: v3 and relayed peers need it
  roads?: RoadContext;      // with it: this computer's anchor and the anchors it is registered with
  measuredTps?: Record<string, number | null | undefined>; // by device id ('local' for this computer), from kula-node bench
  // every load event of every device (download bytes on a phone, checking, loading): for a page with a bar
  onProgress?: (device: string, state: string, got: number, total: number) => void;
  signal?: AbortSignal;     // cancels the loads (a phone mid-download stops when its stream closes)
}

export interface Cluster {
  devices: Device[];
  skipped: { peer: Peer; why: string }[];
  // the peers as the probe left them (last_ok, a learned fingerprint, a spent pin): for the peer book
  stamped: Peer[];
  // `signal`: aborting it asks the device to stop (POST /stop) and keeps what came so far;
  // a device that does not end its stream within a few seconds is cut off
  chat(messages: WireMessage[], onToken: (t: string) => void, opts?: { maxTokens?: number; temperature?: number; reset?: boolean; think?: boolean; device?: string; signal?: AbortSignal }): Promise<Reply & { stopped?: boolean }>;
  batch(prompts: string[], opts?: { maxTokens?: number; temperature?: number; onReply?: (i: number, r: Reply) => void }): Promise<Reply[]>;
  close(): Promise<void>;
}

// Probes, tunnels, loads the model everywhere (in parallel), returns the
// scheduler. A peer that fails to load is dropped, not fatal, as long as one
// device is left.
export async function openApart(opts: ApartOptions): Promise<Cluster> {
  const log = opts.log ?? (() => {});
  const who = opts.roads ?? opts.identity;
  const probed = await (opts.probe ?? probePeers)(opts.peers, opts.probeMs ?? 2000, ['api'], undefined, who);
  const skipped: { peer: Peer; why: string }[] = [];
  const live: Peer[] = [];
  for (const r of probed) {
    if (r.api.ok || reachable(r.api)) live.push(r.peer);
    else { skipped.push({ peer: r.peer, why: (r.api as { reason: string }).reason }); log(`${r.peer.name}: skipped, ${(r.api as { reason: string }).reason}`); }
  }
  const devices: Device[] = [];
  if (opts.localModelFile) {
    const dev = await openLocalDevice({ llama: opts.llama ?? null, modelFile: opts.localModelFile, ctx: opts.model.ctx, bw: opts.localBw ?? 4, log, startBackend: opts.startBackend, mmproj: opts.localMmproj ?? null });
    devices.push(dev);
  }
  for (const p of live) {
    try { devices.push(await openPeerDevice(p, who)); } catch (e) { skipped.push({ peer: p, why: (e as Error).message }); }
  }
  if (!devices.length) throw new Error('no device: every peer was unreachable and this computer did not join');

  // load everywhere at once; the local api is told the file it already holds
  const pathMod = await import('node:path');
  const failures: string[] = [];
  const loads = devices.map(async (dev) => {
    const ref: ModelRef = dev.local && opts.localModelFile
      ? { ...opts.model, url: 'file://' + opts.localModelFile, name: pathMod.basename(opts.localModelFile) }
      : opts.model;
    let lastState = '';
    try {
      await apiLoad(dev.apiPort, ref, (state, got, total) => {
        opts.onProgress?.(dev.name, state, got, total);
        if (state !== lastState) { lastState = state; log(`${dev.name}: ${state}${total ? ` (${(total / 1e6).toFixed(0)} MB)` : ''}`); }
      }, opts.signal);
      log(`${dev.name}: ready`);
      return true;
    } catch (e) {
      log(`${dev.name}: load failed, ${(e as Error).message}`);
      failures.push(`${dev.name}: ${(e as Error).message}`);
      return false;
    }
  });
  const ok = await Promise.all(loads);
  const ready = devices.filter((_, i) => ok[i]);
  for (const [i, dev] of devices.entries()) if (!ok[i]) { await dev.close().catch(() => {}); if (!dev.local) skipped.push({ peer: opts.peers.find((p) => p.id === dev.id)!, why: 'load failed' }); }
  if (!ready.length) throw new Error(opts.signal?.aborted ? 'stopped' : `no device loaded the model${failures.length ? ` (${failures.join('; ')})` : ''}`);
  // a measured speed (kula-node bench) orders the devices before their first reply does
  for (const d of ready) d.tps = d.tps ?? opts.measuredTps?.[d.id] ?? null;

  // the scheduler: a queue of waiters; the fastest free device (by measured
  // tok/s once known, by advertised bandwidth before) takes the next prompt
  const waiters: (() => void)[] = [];
  const pick = (name?: string): Device | null => {
    const free = ready.filter((d) => !d.busy && (!name || d.name === name || d.id === name));
    if (!free.length) return null;
    return free.sort((a, b) => (b.tps ?? b.bw * 1000) - (a.tps ?? a.bw * 1000))[0];
  };
  const acquire = async (name?: string): Promise<Device> => {
    for (;;) {
      const d = pick(name);
      if (d) { d.busy = true; return d; }
      await new Promise<void>((r) => waiters.push(r));
    }
  };
  const release = (d: Device) => { d.busy = false; const w = waiters.shift(); w?.(); };

  const chat: Cluster['chat'] = async (messages, onToken, o = {}) => {
    const dev = await acquire(o.device);
    let text = '';
    const t0 = Date.now();
    let firstMs = 0;
    let n = 0;
    let cut: NodeJS.Timeout | null = null;
    try {
      if (o.signal?.aborted) return { text: '', tokens: 0, ms: 0, firstMs: 0, tps: 0, device: dev.name, stopped: true };
      const p = apiChat(dev, messages, (t) => { if (!firstMs) firstMs = Date.now() - t0; n++; text += t; onToken(t); }, { maxTokens: o.maxTokens ?? 256, temperature: o.temperature ?? 0.7, reset: o.reset, think: o.think });
      const onAbort = () => {
        fetch(`http://127.0.0.1:${dev.apiPort}/stop`, { method: 'POST', headers: apiAuth(dev.apiPort) }).catch(() => {});
        cut = setTimeout(() => p.stop(), 4000);
      };
      o.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const r = await p;
        if (r.tps && !o.signal?.aborted) dev.tps = r.tps;
        dev.done++;
        return o.signal?.aborted ? { ...r, stopped: true } : r;
      } catch (e) {
        if (!o.signal?.aborted) throw e;
        const ms = Date.now() - t0;
        return { text, tokens: n, ms, firstMs, tps: n ? Math.round((n / Math.max(1, ms - firstMs)) * 10000) / 10 : 0, device: dev.name, stopped: true };
      } finally { o.signal?.removeEventListener('abort', onAbort); }
    } finally { if (cut) clearTimeout(cut); release(dev); }
  };
  const batch: Cluster['batch'] = async (prompts, o = {}) => {
    const out: Reply[] = new Array(prompts.length);
    await Promise.all(prompts.map(async (p, i) => {
      out[i] = await chat([{ role: 'user', content: p }], () => {}, { maxTokens: o.maxTokens, temperature: o.temperature, reset: true });
      o.onReply?.(i, out[i]);
    }));
    return out;
  };
  return {
    devices: ready,
    skipped,
    stamped: probed.map((r) => r.peer),
    chat,
    batch,
    close: async () => { for (const d of ready) await d.close().catch(() => {}); },
  };
}

// Per device: how many prompts, mean tok/s. For the --batch report.
export function batchReport(replies: Reply[]): { device: string; prompts: number; tokens: number; tps: number }[] {
  const by = new Map<string, { prompts: number; tokens: number; genMs: number }>();
  for (const r of replies) {
    const row = by.get(r.device) ?? { prompts: 0, tokens: 0, genMs: 0 };
    row.prompts++;
    row.tokens += r.tokens;
    row.genMs += Math.max(1, r.ms - r.firstMs);
    by.set(r.device, row);
  }
  return [...by].map(([device, r]) => ({ device, prompts: r.prompts, tokens: r.tokens, tps: Math.round((r.tokens / r.genMs) * 1000 * 10) / 10 })).sort((a, b) => b.tps - a.tps);
}
