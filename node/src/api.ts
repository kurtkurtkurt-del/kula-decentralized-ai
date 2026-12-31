// The api channel: the same tiny http api a phone offers in "apart" mode.
// GET /status, POST /load, POST /chat, POST /stop, GET /blob?mb=N, GET /trust. Streams
// are server sent events, one JSON object per `data:` line. Behind it runs llama-server.
// /blob is the bench's tunnel speed test: N MB (1024²) of zeros, N capped at 64
// (BLOB_MAX_MB), the same bytes and headers as ApiServer.kt on a phone.
import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { download, sha256Of } from './download.js';
import { SHA256_RE, sizeProblem, urlProblem } from './policy.js';
import { freePort, startChild, type Child } from './children.js';
import { TAG, type LlamaBinaries } from './llama.js';
import { fillCache, lookCache, predictWire, sha256Cached, rememberSha256, blockHintProblem, freeBytesOf, cacheRoot, type BlockHint } from './rpccache.js';
import { blobMb } from './benchcore.js';
import { apiPeerOf, viaGate } from './gate.js';
import { readGguf } from './gguf.js';
import { trustBody, SINCE_RE, type TrustSource } from './trust.js';
import { CHALLENGE_RE } from './attest.js';

export interface ApiStatus {
  loaded: boolean;
  model: string | null;
  sha256: string | null;
  tokensUsed: number;
  ctx: number;
  busy: boolean;
}

export interface Backend {
  port: number;
  stop(): Promise<void>;
}

export interface ApiOptions {
  models: string;
  llama: LlamaBinaries | null;
  log?: (s: string) => void;
  // how llama-server is started; tests swap in a fake
  startBackend?: (modelFile: string, ctx: number) => Promise<Backend>;
  defaultCtx?: number;
  // told about every /load: the sha256 asked for and the one on disk (null when nothing usable arrived)
  onLoad?: (name: string, wantSha256: string, gotSha256: string | null) => void;
  // tests serve their files from 127.0.0.1; a worker never takes a private url, except
  // the address of the master that sent the /load (policy.ts urlProblem)
  allowPrivateUrls?: boolean;
  // which master is behind a request, by the remote port of its socket; default: the gate's record
  masterOf?: (remotePort: number | undefined) => string | null;
  // whether a request came through the gate from another device (gate.ts viaGate); tests hand one in
  fromGate?: (remotePort: number | undefined) => boolean;
  // what GET /trust tells (trust.ts); without it /trust is not found
  trust?: TrustSource;
  // what this device is, for GET /status (16.11.2026): a computer paired by its typed address
  // was never heard on mdns, so its master learns its memory and graphics card here
  device?: DeviceFacts;
  // the rpc cache folder POST /prepare fills (rpccache.ts); default <home>/rpc-cache
  cacheRoot?: string;
  // May this request put the pieces of the model with this sha256 in the rpc cache? llama.cpp answers
  // from a piece by a 64-bit hash that can be forged, for every master and every model, so a friend's
  // device may not choose what goes in. Asked only for what came through the gate; without it: no.
  mayFill?: (sha256: string, remotePort: number | undefined) => boolean;
  // the free bytes of a folder's disk, for /prepare (tests hand in a disk); default rpccache freeBytesOf
  freeBytes?: (dir: string) => number | null;
}

// the same facts a sharing computer puts in its mdns record and qr
export const NOT_FILLED = "this model is not in kula's list and this device is not marked as the same person's: its pieces are not kept, they cross the network";

export interface DeviceFacts { kind: 'pc'; name: string; ram: number; bw: number; gpu: string | null; vram: number | null }

export interface ApiServer {
  port: number;
  status(): ApiStatus;
  close(): Promise<void>;
}

function readJson(req: http.IncomingMessage, limit = 1 << 20): Promise<any> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let n = 0;
    req.on('data', (d: Buffer) => { n += d.length; if (n > limit) { reject(new Error('body too large')); req.destroy(); } else parts.push(d); });
    req.on('end', () => {
      const text = Buffer.concat(parts).toString('utf8');
      if (!text.trim()) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

function json(res: http.ServerResponse, code: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

class Sse {
  constructor(private readonly res: http.ServerResponse) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.flushHeaders();
  }
  send(obj: unknown) { this.res.write(`data: ${JSON.stringify(obj)}\n\n`); }
  end(obj?: unknown) { if (obj !== undefined) this.send(obj); this.res.end(); }
}

// N MB of zeros in 64 KB writes, honouring backpressure; no compression, a fixed length.
function blob(q: string | null, res: http.ServerResponse) {
  const mb = blobMb(q);
  if (mb === null) return json(res, 400, { error: 'need mb' });
  const total = mb * 1024 * 1024;
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': total, 'cache-control': 'no-store' });
  const chunk = Buffer.alloc(64 * 1024);
  let sent = 0;
  const pump = () => {
    while (sent < total) {
      const n = Math.min(chunk.length, total - sent);
      sent += n;
      if (!res.write(n === chunk.length ? chunk : chunk.subarray(0, n))) { res.once('drain', pump); return; }
    }
    res.end();
  };
  res.on('close', () => { sent = total; });
  pump();
}

function safeName(name: string): string {
  const base = path.basename(String(name)).replace(/[^A-Za-z0-9._-]/g, '_');
  if (!base || base === '.' || base === '..') throw new Error('bad name');
  return base;
}

// Half downloads older than a day are not coming back: they go, so they cannot pile up (2.5)
export const PART_MAX_AGE_MS = 24 * 3600_000;
export function cleanStaleParts(dir: string, now = Date.now()): string[] {
  const gone: string[] = [];
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return gone; }
  for (const n of names) {
    if (!n.endsWith('.part')) continue;
    const f = path.join(dir, n);
    try { if (now - fs.statSync(f).mtimeMs > PART_MAX_AGE_MS) { fs.rmSync(f, { force: true }); gone.push(n); } } catch {}
  }
  return gone;
}

// The keys of the worker apis this process runs, by port: code here that talks to its own api
// (the owner's own device in apart mode, the worker's dashboard) adds apiAuth(port) to its request.
const keys = new Map<number, string>();
export function apiAuth(port: number): Record<string, string> {
  const k = keys.get(port);
  return k ? { authorization: `Bearer ${k}` } : {};
}
function keyOk(header: string | undefined, key: string): boolean {
  const got = /^Bearer ([0-9a-f]{48})$/.exec(header ?? '')?.[1];
  return !!got && timingSafeEqual(Buffer.from(got), Buffer.from(key));
}

export async function startApiServer(opts: ApiOptions): Promise<ApiServer> {
  const log = opts.log ?? (() => {});
  fs.mkdirSync(opts.models, { recursive: true });
  const state: ApiStatus = { loaded: false, model: null, sha256: null, tokensUsed: 0, ctx: 0, busy: false };
  let backend: Backend | null = null;
  let current: AbortController | null = null;

  const startBackend = opts.startBackend ?? (async (modelFile: string, ctx: number): Promise<Backend> => {
    if (!opts.llama) throw new Error('llama.cpp is not set up (run: kula-node setup)');
    const port = await freePort();
    const child: Child = await startChild('llama-server', opts.llama.llamaServer,
      ['--host', '127.0.0.1', '--port', String(port), '-m', modelFile, '-c', String(ctx), '-ngl', '999', '--no-webui'],
      port, log, 180000);
    // the port opens before the model is in memory: wait for /health
    const t0 = Date.now();
    for (;;) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`);
        if (r.ok) break;
      } catch {}
      if (child.proc.exitCode !== null) throw new Error('llama-server exited while loading');
      if (Date.now() - t0 > 600000) { await child.stop(); throw new Error('llama-server took too long to load the model'); }
      await new Promise((r) => setTimeout(r, 300));
    }
    return child;
  });

  async function unload() {
    if (backend) { const b = backend; backend = null; await b.stop(); }
    state.loaded = false; state.model = null; state.sha256 = null; state.ctx = 0;
  }

  async function handleLoad(body: any, res: http.ServerResponse, masterIp: string | null, fromGate = false) {
    if (state.busy) return json(res, 409, { error: 'busy' });
    const { url, sha256, size, name } = body ?? {};
    if (typeof url !== 'string' || typeof sha256 !== 'string' || typeof name !== 'string') return json(res, 400, { error: 'need url, sha256, size, name' });
    const want = sha256.toLowerCase();
    if (!SHA256_RE.test(want)) return json(res, 400, { error: 'sha256 must be 64 hex characters' });
    const sizeWhy = sizeProblem(size);
    if (sizeWhy) return json(res, 400, { error: sizeWhy });
    const ctx = Number(body.ctx) > 0 ? Math.min(Math.floor(Number(body.ctx)), 1 << 20) : (opts.defaultCtx ?? 4096);
    let file: string;
    try { file = path.join(opts.models, safeName(name)); } catch (e) { return json(res, 400, { error: (e as Error).message }); }
    // the url is only fetched when the file is not here yet, so only then must it pass the
    // policy (as ApiServer.kt does): this computer's own api is told file://<the model it has>
    if (!fs.existsSync(file)) {
      const urlWhy = urlProblem(url, opts.allowPrivateUrls, masterIp);
      if (urlWhy) return json(res, 400, { error: urlWhy });
    }
    state.busy = true;
    const sse = new Sse(res);
    const ac = new AbortController();
    current = ac;
    // a phone that drops off wi-fi mid-load: stop the work, free busy; otherwise every later
    // /load and /chat from it would be 409 until the download and start ran their course
    res.on('close', () => { if (!res.writableFinished) ac.abort(); });
    try {
      cleanStaleParts(opts.models);
      await unload();
      let have = fs.existsSync(file);
      if (have) {
        sse.send({ state: 'checking', got: 0, total: size ?? 0 });
        const sum = await sha256Of(file, (got, total) => sse.send({ state: 'checking', got, total }));
        if (sum !== want) {
          // another device may not delete or replace a model on this computer (security review 2.1):
          // only this computer's own engine replaces a file that differs (a broken download, say)
          if (fromGate) throw new Error(`a different ${name} is already on this computer; it is not replaced (remove it there first)`);
          log(`${name}: on disk but wrong sha256, fetching again`); fs.rmSync(file); have = false;
        }
        else opts.onLoad?.(name, want, sum);
      }
      if (!have) {
        log(`downloading ${name} from ${url}`);
        sse.send({ state: 'running', got: 0, total: size ?? 0 });
        try {
          await download(url, file, (got, total) => sse.send({ state: 'running', got, total: total || size || 0 }), ac.signal, { size: Number(size), allowPrivate: opts.allowPrivateUrls, masterIp });
        } catch (e) {
          // a dropped connection keeps its .part to resume; any other failure (no space, too big,
          // wrong size) removes it, so a device cannot leave the disk full (security review 2.5)
          if (!ac.signal.aborted) fs.rmSync(`${file}.part`, { force: true });
          throw e;
        }
        sse.send({ state: 'checking', got: 0, total: size ?? 0 });
        const sum = await sha256Of(file, (got, total) => sse.send({ state: 'checking', got, total }));
        opts.onLoad?.(name, want, sum);
        if (sum !== want) { fs.rmSync(file); throw new Error('checksum mismatch; file deleted, load again'); }
      }
      if (ac.signal.aborted) throw new Error('stopped');
      sse.send({ state: 'loading', got: 0, total: 0 });
      log(`loading ${name} (ctx ${ctx})`);
      backend = await startBackend(file, ctx);
      state.loaded = true; state.model = name; state.sha256 = want; state.ctx = ctx;
      sse.end({ done: true, ctx, sha256: want });
      log(`${name} ready`);
    } catch (e) {
      log(`load failed: ${(e as Error).message}`);
      sse.end({ error: (e as Error).message });
    } finally {
      state.busy = false;
      current = null;
    }
  }

  // POST /prepare {name, sha256, size, url, fetch?, blocks?} (docs/BAGLANTI.md D2, W1): gets this
  // worker's rpc cache ready for a split before the master loads, from the gguf this computer has
  // (or, with fetch, downloads now through the same download and url policy as /load). It never
  // starts or stops the backend. Events, one per `data:` line:
  //   {state:'checking', got, total}   the file's sha256 (remembered by size and mtime, so once)
  //   {state:'running', got, total}    the download (fetch only)
  //   {state:'filling', got, total}    the cache pieces being written (bytes)
  // and one of these last:
  //   {state:'ready', pieces, bytes, tensors, written, kept, unsized, ms, note, small: true, wire}  the
  //      file is the one asked for; pieces of tensors (at least 64 KB, in blocks ±1) are in the cache;
  //      note says why not all; wire: the bytes predicted to cross for the hinted part
  //   {state:'missing', free}          the file is not here and fetch was not asked; free disk bytes (null: unknown)
  //   {state:'different', why}         a different file of that name is here; it is not replaced
  //   {error}                          a download or check failed, or 'stopped'
  // With look: true (a master asking before the person said yes) nothing is fetched and no piece is
  // written: ready then carries look: true, what is there now, toWrite and the wire as it would be
  // after a fill; the load asks again without it.
  async function handlePrepare(body: any, res: http.ServerResponse, masterIp: string | null, mayFill: (sha256: string) => boolean) {
    if (state.busy) return json(res, 409, { error: 'busy' });
    const { url, sha256, size, name } = body ?? {};
    if (typeof url !== 'string' || typeof sha256 !== 'string' || typeof name !== 'string') return json(res, 400, { error: 'need url, sha256, size, name' });
    const want = sha256.toLowerCase();
    if (!SHA256_RE.test(want)) return json(res, 400, { error: 'sha256 must be 64 hex characters' });
    const sizeWhy = sizeProblem(size);
    if (sizeWhy) return json(res, 400, { error: sizeWhy });
    const blocksWhy = blockHintProblem(body.blocks);
    if (blocksWhy) return json(res, 400, { error: blocksWhy });
    const blocks = (body.blocks ?? null) as BlockHint | null;
    const look = body.look === true;
    const fetchToo = body.fetch === true && !look;
    let file: string;
    try { file = path.join(opts.models, safeName(name)); } catch (e) { return json(res, 400, { error: (e as Error).message }); }
    if (fetchToo && !fs.existsSync(file)) {
      const urlWhy = urlProblem(url, opts.allowPrivateUrls, masterIp);
      if (urlWhy) return json(res, 400, { error: urlWhy });
    }
    state.busy = true;
    const sse = new Sse(res);
    const ac = new AbortController();
    current = ac;
    res.on('close', () => { if (!res.writableFinished) ac.abort(); });
    let root: string | undefined;
    try { root = opts.cacheRoot ?? cacheRoot(); } catch {}
    try {
      if (fs.existsSync(file)) {
        sse.send({ state: 'checking', got: 0, total: Number(size) || 0 });
        const sum = await sha256Cached(file, { root, signal: ac.signal, onProgress: (got, total) => sse.send({ state: 'checking', got, total }) });
        if (ac.signal.aborted) throw new Error('stopped');
        // the same words as /load from another device: a file that differs is never replaced here
        if (sum !== want) return sse.end({ state: 'different', why: `a different ${name} is already on this computer; it is not replaced (remove it there first)` });
      } else if (!fetchToo) {
        return sse.end({ state: 'missing', free: (opts.freeBytes ?? freeBytesOf)(opts.models) });
      } else {
        cleanStaleParts(opts.models);
        log(`downloading ${name} from ${url} (prepare)`);
        sse.send({ state: 'running', got: 0, total: Number(size) || 0 });
        try {
          await download(url, file, (got, total) => sse.send({ state: 'running', got, total: total || size || 0 }), ac.signal, { size: Number(size), allowPrivate: opts.allowPrivateUrls, masterIp });
        } catch (e) {
          if (!ac.signal.aborted) fs.rmSync(`${file}.part`, { force: true });
          throw e;
        }
        sse.send({ state: 'checking', got: 0, total: Number(size) || 0 });
        const sum = await sha256Of(file, (got, total) => sse.send({ state: 'checking', got, total }), ac.signal);
        if (sum !== want) { fs.rmSync(file); throw new Error('checksum mismatch; file deleted, prepare again'); }
        if (root) await rememberSha256(file, sum, root).catch(() => {});
      }
      if (ac.signal.aborted) throw new Error('stopped');
      if (!mayFill(want)) {
        // the file is here and is the one asked for; its tensors cross the network as before
        let wire = 0;
        try { wire = predictWire(readGguf(file).tensors, blocks, new Set()); } catch {}
        log(`${name}: rpc cache not filled: not a model kula lists, and not asked by a device of yours`);
        return sse.end({ state: 'ready', pieces: 0, bytes: 0, tensors: 0, written: 0, kept: 0, unsized: 0, ms: 0, note: NOT_FILLED, small: false, wire });
      }
      if (look) {
        const l = lookCache(file, want, blocks, { root, freeBytes: opts.freeBytes });
        return sse.end({ state: 'ready', look: true, pieces: l.pieces, tensors: l.tensors, unsized: l.unsized, toWrite: l.toWrite, note: l.message, small: true, wire: l.wire });
      }
      sse.send({ state: 'filling', got: 0, total: 0 });
      let last = 0;
      const r = await fillCache(file, want, blocks, {
        root, signal: ac.signal, log, freeBytes: opts.freeBytes,
        onProgress: (got, total) => { const now = Date.now(); if (now - last > 200 || got === total) { last = now; sse.send({ state: 'filling', got, total }); } },
      });
      if (ac.signal.aborted) throw new Error('stopped');
      log(`${name}: rpc cache ${r.pieces} of ${r.tensors} pieces (${r.written} written) in ${r.ms} ms${r.message ? ': ' + r.message : ''}`);
      // small: this worker's cache holds the pieces of SMALL_MIN..10 MB too, so the master's tunnel
      // may ask for them by hash (rpchash.ts); wire: the bytes predicted to cross (predictWire)
      sse.end({ state: 'ready', pieces: r.pieces, bytes: r.bytes, tensors: r.tensors, written: r.written, kept: r.kept, unsized: r.unsized, ms: r.ms, note: r.message, small: true, wire: r.wire });
    } catch (e) {
      const why = ac.signal.aborted ? 'stopped' : (e as Error).message;
      log(`prepare failed: ${why}`);
      sse.end({ error: why });
    } finally {
      state.busy = false;
      current = null;
    }
  }

  async function handleChat(body: any, res: http.ServerResponse) {
    // 409 like ApiServer.kt (the phone's worker), not 400
    if (!state.loaded || !backend) return json(res, 409, { error: 'no model loaded' });
    if (state.busy) return json(res, 409, { error: 'busy' });
    if (!Array.isArray(body?.messages)) return json(res, 400, { error: 'need messages' });
    state.busy = true;
    const sse = new Sse(res);
    const ac = new AbortController();
    current = ac;
    // the client went away mid-stream: abort llama-server's request and free busy
    res.on('close', () => { if (!res.writableFinished) ac.abort(); });
    const t0 = Date.now();
    let firstMs = 0;
    let tokens = 0;
    try {
      const upstream = await fetch(`http://127.0.0.1:${backend.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: ac.signal,
        body: JSON.stringify({
          messages: body.messages,
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: Number(body.maxTokens) > 0 ? Number(body.maxTokens) : 512,
          temperature: body.temperature ?? 0.7,
          top_p: body.topP ?? 0.95,
          // the same guard against repeating as the phone's worker (KulaLlamaModule.kt: top_k 40,
          // min_p 0.05, repeat_penalty 1.1); llama-server's own defaults leave repetition unchecked
          top_k: 40,
          min_p: 0.05,
          repeat_penalty: 1.1,
          cache_prompt: !body.reset,
          // whether a model with that switch thinks before it answers; not said: as the model does; others ignore it
          ...(typeof body.think === 'boolean' ? { chat_template_kwargs: { enable_thinking: body.think } } : {}),
        }),
      });
      if (!upstream.ok || !upstream.body) throw new Error(`llama-server: ${upstream.status} ${await upstream.text().catch(() => '')}`);
      const reader = upstream.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let usageTokens = 0;
      let thinking = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') continue;
          let obj: any;
          try { obj = JSON.parse(data); } catch { continue; }
          // llama-server hands a thinking model's reasoning over apart (reasoning_content); the
          // phone's worker streams it inline as <think>…</think>, so this one does too
          const delta = obj?.choices?.[0]?.delta;
          const reason = delta?.reasoning_content;
          if (typeof reason === 'string' && reason.length) {
            if (!firstMs) firstMs = Date.now() - t0;
            tokens++;
            sse.send({ t: thinking ? reason : `<think>${reason}` });
            thinking = true;
          }
          const piece = delta?.content;
          if (typeof piece === 'string' && piece.length) {
            if (!firstMs) firstMs = Date.now() - t0;
            tokens++;
            sse.send({ t: thinking ? `</think>\n\n${piece}` : piece });
            thinking = false;
          }
          if (obj?.usage?.completion_tokens) usageTokens = obj.usage.completion_tokens;
          if (obj?.timings?.predicted_n) usageTokens = obj.timings.predicted_n;
        }
      }
      if (thinking) sse.send({ t: '</think>' });
      if (usageTokens) tokens = usageTokens;
      const ms = Date.now() - t0;
      const gen = Math.max(1, ms - firstMs);
      state.tokensUsed += tokens;
      sse.end({ done: true, tokens, ms, firstMs, tps: Math.round((tokens / gen) * 1000 * 10) / 10 });
    } catch (e) {
      const stopped = ac.signal.aborted;
      const ms = Date.now() - t0;
      state.tokensUsed += tokens;
      if (stopped) sse.end({ done: true, tokens, ms, firstMs, tps: 0, stopped: true });
      else sse.end({ error: (e as Error).message });
    } finally {
      state.busy = false;
      current = null;
    }
  }

  const masterOf = opts.masterOf ?? apiPeerOf;
  const isFromGate = opts.fromGate ?? viaGate;
  const key = randomBytes(24).toString('hex');
  const server = http.createServer(async (req, res) => {
    const url = (req.url ?? '/').split('?')[0];
    // 127.0.0.1 is not a boundary: any process or user on this machine, or a web page, reaches it.
    // Only what came through the gate (a paired device) or carries this server's key (code in this
    // process) is served (security review 2.6/1.4)
    if (!isFromGate(req.socket.remotePort) && !keyOk(req.headers.authorization, key)) return json(res, 401, { error: 'not through the gate' });
    try {
      // llama: the llama.cpp tag this worker runs (only when it has llama.cpp): a split needs one tag on every device
      if (req.method === 'GET' && url === '/status') return json(res, 200, { ...state, ...(opts.llama ? { llama: TAG } : {}), ...(opts.device ? { device: opts.device } : {}) });
      if (req.method === 'GET' && url === '/trust' && opts.trust) {
        const q = new URLSearchParams((req.url ?? '').split('?')[1] ?? '');
        const since = q.get('since');
        if (since !== null && !SINCE_RE.test(since)) return json(res, 400, { error: 'bad since' });
        const challenge = q.get('challenge');
        if (challenge !== null && !CHALLENGE_RE.test(challenge)) return json(res, 400, { error: 'bad challenge' });
        return json(res, 200, trustBody(opts.trust, since, challenge));
      }
      if (req.method === 'GET' && url === '/blob') return blob(new URLSearchParams((req.url ?? '').split('?')[1] ?? '').get('mb'), res);
      if (req.method === 'POST' && url === '/prepare') {
        const port = req.socket.remotePort;
        const gated = isFromGate(port);
        return handlePrepare(await readJson(req), res, masterOf(port), (sha) => !gated || opts.mayFill?.(sha, port) === true);
      }
      if (req.method === 'POST' && url === '/load') return handleLoad(await readJson(req), res, masterOf(req.socket.remotePort), isFromGate(req.socket.remotePort));
      // a chat may carry up to three shrunk photos (ui/vision.ts) for this computer's own llama-server
      if (req.method === 'POST' && url === '/chat') return handleChat(await readJson(req, 4 << 20), res);
      if (req.method === 'POST' && url === '/stop') { current?.abort(); return json(res, 200, { ok: true, wasBusy: state.busy }); }
      if (req.method === 'POST' && url === '/unload') { if (state.busy) return json(res, 409, { error: 'busy' }); await unload(); return json(res, 200, { ok: true }); }
      return json(res, 404, { error: 'not found' });
    } catch (e) {
      if (!res.headersSent) json(res, 400, { error: (e as Error).message });
      else res.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const port = (server.address() as { port: number }).port;
  keys.set(port, key);
  return {
    port,
    status: () => state,
    close: async () => {
      current?.abort();
      await unload();
      keys.delete(port);
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
