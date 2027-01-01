// The load chain of a split (24.11.2026, docs/BAGLANTI.md D1-D4, H1, K2-K3), through the real
// engine, real tls gates on 127.0.0.1, the real worker api (POST /prepare, GET /status) and a fake
// llama-server (a node script: it answers --list-devices, sends a fixed number of bytes down each
// --rpc tunnel to the worker's rpc stand in, then answers /health and chats). Nothing real loads.
//
//   - preflight refuses on each failing check (file, same, engine, road), naming the device;
//   - a decision (download) refuses the load until `agreed` covers it, and nothing is fetched before;
//   - /prepare goes to each worker with its blocks; fetch only where the download was agreed;
//   - a worker without /prepare (the phone app) goes the old way, with its line;
//   - a file only this computer has and a far worker: refused;
//   - status: parts[].wireMb, parts[].road, check; the retry without the rewrite and its plan line;
//   - the test question never reaches a chat, the usage or the brain's snapshot;
//   - migrateBook runs once at start; the person's shape of book keeps two rows and their ids.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { createHash } from 'node:crypto';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'kula-loadchain-'));
process.env.KULA_NODE_HOME = HOME;

const { Engine, partBytes, thinkSwitch, OLD_APP_LINE, REFUSED_ASK, REFUSED_CHECKS, farFileLine } = await import('../src/ui/engine.ts');
const { startUi } = await import('../src/ui/server.ts');
const { ChatStore } = await import('../src/ui/store.ts');
const { Usage } = await import('../src/ui/usage.ts');
const { kulaSnapshot } = await import('../src/ui/godseye-feed.ts');
const { groupPeers } = await import('../src/ui/devices.ts');
const { startApiServer } = await import('../src/api.ts');
const { startGateServer } = await import('../src/gate.ts');
const { createIdentity, Paired } = await import('../src/tls.ts');
const { readPeers, writePeers } = await import('../src/peers.ts');
const { gateTunnel } = await import('../src/split.ts');
type Peer = import('../src/peers.ts').Peer;
type MakeTunnel = import('../src/split.ts').MakeTunnel;

after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const MAC = createIdentity('mac');
const BYTES = 300_000;            // what the fake llama-server sends down each rpc tunnel
const T0 = '2026-11-01T00:00:00.000Z';

// ---------- a tiny gguf: 4 blocks, f32 tensors with exact sizes
const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const u64 = (v: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
const pad32 = (n: number) => Math.ceil(n / 32) * 32;
function toyGguf(): Buffer {
  const tensors: [string, number[]][] = [['token_embd.weight', [64, 16]]];
  // a block is about 1 MB: more than twice what the fake llama-server sends (D2's "did not load
  // from its own disk" stays out)
  for (let i = 0; i < 4; i++) tensors.push([`blk.${i}.attn_q.weight`, [64, 64]], [`blk.${i}.ffn_up.weight`, [64, 4096]]);
  tensors.push(['output_norm.weight', [64]], ['output.weight', [64, 16]]);
  const kvs = [
    Buffer.concat([str('general.architecture'), u32(8), str('toy')]),
    Buffer.concat([str('toy.block_count'), u32(4), u32(4)]),
    Buffer.concat([str('toy.embedding_length'), u32(4), u32(64)]),
    Buffer.concat([str('toy.attention.head_count'), u32(4), u32(1)]),
    Buffer.concat([str('toy.vocab_size'), u32(4), u32(16)]),
    // a big kv cache (64 MB per 1k tokens): the planner has something to spread over the workers
    Buffer.concat([str('toy.attention.head_count_kv'), u32(4), u32(4)]),
    Buffer.concat([str('toy.attention.key_length'), u32(4), u32(1024)]),
    Buffer.concat([str('toy.attention.value_length'), u32(4), u32(1024)]),
  ];
  let off = 0;
  const infos = tensors.map(([name, dims]) => {
    const b = Buffer.concat([str(name), u32(dims.length), ...dims.map(u64), u32(0), u64(off)]);
    off += pad32(4 * dims.reduce((a, x) => a * x, 1));
    return b;
  });
  const head = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(tensors.length), u64(kvs.length), ...kvs, ...infos]);
  const data = Buffer.alloc(off);
  for (let i = 0; i < off; i++) data[i] = (i * 31 + 7) & 0xff;
  return Buffer.concat([head, Buffer.alloc(pad32(head.length) - head.length), data]);
}
const MODEL = toyGguf();
const SHA = createHash('sha256').update(MODEL).digest('hex');
const FILE = 'toy-f32.gguf';
const OTHER = Buffer.concat([MODEL.subarray(0, MODEL.length - 1), Buffer.from([1])]);  // same name, another file

// ---------- stand ins

function fileServer(body: Buffer): Promise<{ port: number; hits: number; close: () => void }> {
  return new Promise((resolve) => {
    const out = { port: 0, hits: 0, close: () => s.close() };
    const s = http.createServer((_req, res) => { out.hits++; res.writeHead(200, { 'content-length': body.length }); res.end(body); });
    s.listen(0, '127.0.0.1', () => { out.port = (s.address() as net.AddressInfo).port; resolve(out); });
  });
}

// a worker's ggml-rpc-server stand in: takes what crosses, says "k" once it has BYTES
function rpcSink(): Promise<{ port: number; got: number; close: () => void }> {
  return new Promise((resolve) => {
    const open = new Set<net.Socket>();
    const out = { port: 0, got: 0, close: () => { for (const c of open) c.destroy(); s.close(); } };
    const s = net.createServer((c) => {
      open.add(c);
      let n = 0, acked = false;
      c.on('error', () => {});
      c.on('close', () => open.delete(c));
      c.on('data', (d) => { n += d.length; out.got += d.length; if (n >= BYTES && !acked) { acked = true; c.write('k'); } });
    });
    s.listen(0, '127.0.0.1', () => { out.port = (s.address() as net.AddressInfo).port; resolve(out); });
  });
}

// the fake llama-server binary (split.test.ts's way): a node script behind a shell wrapper
function fakeLlama(): { bins: { rpcServer: string; llamaServer: string; where: string }; asked: () => any[]; runs: () => string[][] } {
  const dir = fs.mkdtempSync(path.join(HOME, 'fake-llama-'));
  const script = path.join(dir, 'llama-server.cjs');
  fs.writeFileSync(script, `
    const fs = require('fs'), http = require('http'), net = require('net'), path = require('path');
    const args = process.argv.slice(2);
    if (args.includes('--list-devices')) { console.log('Available devices:\\n  MTL0: Fake GPU (1000 MiB, 1000 MiB free)'); process.exit(0); }
    fs.appendFileSync(path.join(__dirname, 'runs.log'), JSON.stringify(args) + '\\n');
    const port = Number(args[args.indexOf('--port') + 1]);
    const rpc = args.includes('--rpc') ? args[args.indexOf('--rpc') + 1].split(',') : [];
    const send = (addr) => new Promise((resolve, reject) => {
      const i = addr.lastIndexOf(':');
      const c = net.connect({ host: addr.slice(0, i), port: Number(addr.slice(i + 1)) });
      let acked = false;
      c.on('error', reject);
      c.on('close', () => { if (!acked) reject(new Error('rpc closed')); });
      c.on('data', () => { acked = true; resolve(c); });
      c.on('connect', () => c.write(Buffer.alloc(${BYTES}, 7)));
      setTimeout(() => reject(new Error('rpc timeout')), 10000);
    });
    Promise.all(rpc.map(send)).then(() => {
      http.createServer((req, res) => {
        if (req.url === '/health') return res.end('{"status":"ok"}');
        let body = '';
        req.on('data', (d) => { body += d; });
        req.on('end', () => {
          let text = 'hello there';
          try {
            const o = JSON.parse(body);
            const last = String(o.messages[o.messages.length - 1].content);
            fs.appendFileSync(path.join(__dirname, 'asked.log'), JSON.stringify({ last, temperature: o.temperature, cache_prompt: o.cache_prompt }) + '\\n');
            const i = last.lastIndexOf(': ');
            if (last.startsWith('Repeat these three words') && i >= 0) text = last.slice(i + 2);
          } catch {}
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\\n\\n');
          res.end('data: ' + JSON.stringify({ choices: [{ delta: {} }], usage: { completion_tokens: 3 } }) + '\\n\\ndata: [DONE]\\n\\n');
        });
      }).listen(port, '127.0.0.1');
    }, (e) => { console.error('fake llama-server: ' + e.message); process.exit(1); });
  `);
  const bin = path.join(dir, 'llama-server');
  fs.writeFileSync(bin, `#!/bin/sh\nexec node "${script}" "$@"\n`);
  fs.chmodSync(bin, 0o755);
  const lines = (f: string) => { try { return fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  return { bins: { rpcServer: bin, llamaServer: bin, where: dir }, asked: () => lines('asked.log'), runs: () => lines('runs.log') };
}

// in front of a worker's api: records each /prepare body; `inject` changes its answer (F1b's
// contract: small: true), `dropFetch` cuts a fetching /prepare (the worker went away), `silent`
// starts the answer and never ends it, and without a target it is the phone app (no /prepare)
function apiSpy(target: number | null, o: { inject?: (e: any) => any; dropFetch?: boolean; silent?: boolean } = {}): Promise<{ port: number; prepares: any[]; close: () => void }> {
  return new Promise((resolve) => {
    const prepares: any[] = [];
    const open = new Set<net.Socket>();
    const s = http.createServer(async (req, res) => {
      let body = '';
      for await (const d of req) body += d;
      const isPrepare = req.method === 'POST' && req.url === '/prepare';
      if (isPrepare) { try { prepares.push(JSON.parse(body)); } catch { prepares.push(null); } }
      if (target === null) {
        if (req.url === '/status') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ busy: false, loaded: null })); return; }
        res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found"}');
        return;
      }
      if (isPrepare && o.silent) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(`data: ${JSON.stringify({ state: 'checking', got: 0, total: 1 })}\n\n`); return; }
      if (isPrepare && o.dropFetch && JSON.parse(body).fetch === true) { req.socket.destroy(); return; }
      const r = await fetch(`http://127.0.0.1:${target}${req.url}`, { method: req.method, headers: { 'content-type': 'application/json' }, body: req.method === 'POST' ? body : undefined });
      let text = await r.text();
      if (isPrepare && o.inject) text = text.split('\n').map((l) => (l.startsWith('data: ') ? `data: ${JSON.stringify(o.inject!(JSON.parse(l.slice(6))))}` : l)).join('\n');
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' });
      res.end(text);
    });
    s.on('connection', (c) => { open.add(c); c.on('close', () => open.delete(c)); });
    s.listen(0, '127.0.0.1', () => resolve({ port: (s.address() as net.AddressInfo).port, prepares, close: () => { for (const c of open) c.destroy(); s.close(); } }));
  });
}

interface Worker { peer: Peer; prepares: any[]; models: string; rpc: { got: number }; close: () => Promise<void>; gateDown: () => Promise<void>; gateUp: () => Promise<void> }
// a worker: its api (real, or none: the phone app) behind the spy, its rpc stand in, a tls gate
// that knows this computer
async function worker(name: string, o: { file?: Buffer | null; llama?: boolean; oldApp?: boolean; far?: boolean; fills?: boolean; spy?: Parameters<typeof apiSpy>[1] } = {}): Promise<Worker> {
  const dir = fs.mkdtempSync(path.join(HOME, `w-${name}-`));
  const models = path.join(dir, 'models');
  fs.mkdirSync(models);
  if (o.file) fs.writeFileSync(path.join(models, FILE), o.file);
  const api = o.oldApp ? null : await startApiServer({
    fromGate: () => true, models, allowPrivateUrls: true, cacheRoot: path.join(dir, 'rpc-cache'), freeBytes: () => 5e12, ...(o.fills ? { mayFill: () => true } : {}),
    llama: o.llama === false ? null : { rpcServer: '/nonexistent', llamaServer: '/nonexistent', where: dir },
    startBackend: async () => { throw new Error('a split worker never starts its own backend'); },
  });
  const spy = await apiSpy(api ? api.port : null, o.spy);
  const rpc = await rpcSink();
  const identity = createIdentity(name);
  const paired = new Paired(null);
  paired.add(MAC.fp);
  const open = (port: number) => startGateServer({ port, host: '127.0.0.1', secret: null, targets: (ch) => (ch === 'api' ? spy.port : ch === 'rpc' ? rpc.port : null), tls: { identity, paired, pin: null } });
  let gate = await open(0);
  const peer: Peer = {
    id: `id-${name}`, name, named: true, host: '127.0.0.1', port: gate.port, secret: '', fp: identity.fp, pin: null, paired_at: T0,
    kind: 'pc', ram: 8000, bw: 20, added_at: T0, link: { mbps: 50, rttMs: 1, at: T0, error: null },
    ...(o.far ? { route: { via: 'mapped' as const, host: '127.0.0.1', port: gate.port } } : {}),
  };
  let down = false;
  return {
    peer, prepares: spy.prepares, models, rpc,
    gateDown: async () => { if (!down) { down = true; await gate.close(); } },
    gateUp: async () => { if (down) { gate = await open(peer.port); down = false; } },
    close: async () => { if (!down) await gate.close(); spy.close(); rpc.close(); await api?.close(); },
  };
}

const SRC = await fileServer(MODEL);
after(() => SRC.close());
const entry = (extra: Record<string, unknown> = {}) => ({
  id: 'toy', name: 'Toy 4L', family: 'toy', params_b: 0.01, quant: 'F32', repo: 'x/y', file: FILE, size: MODEL.length,
  sha256: SHA, license: 'mit', ctx_max: 4096, kv_mb_per_1k: 1, blurb: 'a test model', good: '', url: `http://127.0.0.1:${SRC.port}/${FILE}`, ...extra,
});

function engineFor(peers: Peer[], o: { here?: boolean; extra?: Record<string, unknown>; llama?: ReturnType<typeof fakeLlama> } = {}) {
  const dir = fs.mkdtempSync(path.join(HOME, 'e-'));
  const models = path.join(dir, 'models');
  fs.mkdirSync(models);
  if (o.here !== false) fs.writeFileSync(path.join(models, FILE), MODEL);
  const peersFile = path.join(dir, 'peers.json');
  if (peers.length) writePeers(peers, peersFile);
  const llama = o.llama ?? fakeLlama();
  const logs: string[] = [];
  const engine = new Engine({
    peersFile, modelDirs: [models], identity: MAC, llama: llama.bins, probeMs: 1500, statusMs: 1500, bandwidth: async () => 20, freeMb: () => 4000,
    catalog: [entry() as any], log: (s) => logs.push(s), usage: new Usage({ file: path.join(dir, 'usage.json') }), ...o.extra,
  });
  return { engine, dir, models, peersFile, logs, llama };
}

const splitReq = (peers: Peer[], extra: Record<string, unknown> = {}) => ({ model: 'toy', mode: 'split', peers: peers.map((p) => p.id), all: true, ctx: 1024, ...extra });

// the page's yes to everything a load would ask
const yesTo = async (engine: { preflight: (r: any) => Promise<any> }, req: unknown): Promise<string[]> => (await engine.preflight(req)).decisions.map((d: any) => d.yes);

// ---------- D1: each check refuses, naming the device

test('preflight: a different file refuses (file and same), a silent llama.cpp tag refuses (engine), a picked device that does not answer refuses (road); each names the device', async () => {
  const odd = await worker('odd', { file: OTHER });
  const quiet = await worker('quiet', { file: MODEL, llama: false });
  const gone = await worker('gone', { file: MODEL });
  try {
    // file and same: the worker's copy differs
    {
      const { engine } = engineFor([odd.peer]);
      const v = await engine.preflight(splitReq([odd.peer]));
      assert.equal(v.ok, false);
      const file = v.checks.find((c) => c.id === 'file')!;
      const same = v.checks.find((c) => c.id === 'same')!;
      assert.equal(file.ok, false);
      assert.match(file.line, /^odd has a copy of Toy 4L that is not the right file/);
      assert.deepEqual(file.devices, ['id-odd']);
      assert.equal(same.ok, false);
      assert.match(same.line, /^odd holds a different file/);
      assert.equal(v.devices.find((d) => d.id === 'id-odd')!.file, 'different');
      await assert.rejects(engine.load(splitReq([odd.peer], { agreed: [] }), () => {}), (e: Error) => e.message.startsWith(REFUSED_CHECKS) && /odd has a copy of Toy 4L that is not the right file/.test(e.message));
      // status while refused: nothing loaded or loading, the refusal kept
      const st = engine.status();
      assert.equal(st.loaded, null);
      assert.equal(st.loading, null);
      assert.equal(st.check, null);
      assert.ok(st.preflight?.refused?.startsWith(REFUSED_CHECKS));
      await engine.close();
    }
    // engine: the worker does not say which llama.cpp it runs
    {
      const { engine } = engineFor([quiet.peer]);
      const v = await engine.preflight(splitReq([quiet.peer]));
      const c = v.checks.find((x) => x.id === 'engine')!;
      assert.equal(c.ok, false);
      assert.match(c.line, /^quiet did not say which llama\.cpp it runs/);
      assert.ok(v.checks.filter((x) => x.id !== 'engine').every((x) => x.ok), JSON.stringify(v.checks));
      await assert.rejects(engine.load(splitReq([quiet.peer]), () => {}), /quiet did not say which llama\.cpp/);
      await engine.close();
    }
    // road: picked, and its gate is gone by the time the load looks
    {
      const { engine } = engineFor([gone.peer]);
      const before = await engine.preflight(splitReq([gone.peer]));
      assert.equal(before.ok, true, JSON.stringify(before.checks));
      await gone.gateDown();
      const v = await engine.preflight(splitReq([gone.peer]));
      const c = v.checks.find((x) => x.id === 'road')!;
      assert.equal(c.ok, false);
      assert.match(c.line, /^gone cannot be reached right now/);
      assert.deepEqual(c.devices, ['id-gone']);
      await assert.rejects(engine.load(splitReq([gone.peer]), () => {}), /gone cannot be reached right now/);
      await engine.close();
    }
  } finally { await odd.close(); await quiet.close(); await gone.close(); }
});

// ---------- D4 and D2: refused without agreed, then through; /prepare per worker; status

test('a load: refused without agreed and nothing fetched; with it /prepare goes to each worker with its blocks, fetch only where agreed; wireMb, road and check in the status', async () => {
  const has = await worker('has', { file: MODEL });
  const lacks = await worker('lacks', { file: null });
  const { engine, llama } = engineFor([has.peer, lacks.peer]);
  try {
    const v = await engine.preflight(splitReq([has.peer, lacks.peer]));
    assert.equal(v.ok, true, JSON.stringify(v.checks));
    assert.deepEqual(v.decisions.map((d) => d.id), ['download:id-lacks']);
    assert.deepEqual(v.unagreed, ['download:id-lacks']);
    assert.match(v.decisions[0].line, /^lacks has to download Toy 4L itself/);
    assert.deepEqual(v.devices.map((d) => [d.id, d.road, d.file]), [['local', 'here', 'here'], ['id-has', 'lan', 'ready'], ['id-lacks', 'lan', 'missing']]);

    const hits = SRC.hits;
    await assert.rejects(engine.load(splitReq([has.peer, lacks.peer]), () => {}), (e: Error) => e.message.startsWith(REFUSED_ASK) && /lacks has to download Toy 4L itself/.test(e.message));
    assert.equal(SRC.hits, hits, 'nothing fetched before the yes');
    assert.ok(lacks.prepares.every((b) => b.fetch !== true), 'no fetch asked before the yes');
    assert.equal(llama.runs().filter((a) => !a.includes('--list-devices')).length, 0, 'no llama-server started');
    assert.equal(engine.status().preflight?.unagreed.length, 1);

    const events: any[] = [];
    const yes = await yesTo(engine, splitReq([has.peer, lacks.peer]));
    has.prepares.length = 0; lacks.prepares.length = 0;
    const st = await engine.load(splitReq([has.peer, lacks.peer], { agreed: yes }), (e) => events.push(e));
    assert.equal(SRC.hits, hits + 1, 'the worker fetched the model itself');
    assert.equal(fs.readFileSync(path.join(lacks.models, FILE)).equals(MODEL), true);
    // /prepare per worker, each with its own blocks; fetch only for the agreed one
    // (a look first; this worker keeps no pieces for others, so the one with the file is asked no more)
    assert.deepEqual(has.prepares.map((b) => [b.look === true, b.fetch === true]), [[true, false]]);
    assert.deepEqual(lacks.prepares.map((b) => [b.look === true, b.fetch === true]), [[true, false], [false, true]]);
    const bh = has.prepares[0].blocks, bl = lacks.prepares[0].blocks;
    assert.ok(bh && bl, 'both told their blocks');
    assert.ok(bh.to < bl.from || bl.to < bh.from, `disjoint blocks: ${JSON.stringify([bh, bl])}`);
    assert.deepEqual(lacks.prepares[1].blocks, bl);
    for (const b of [...has.prepares, ...lacks.prepares]) assert.equal(b.sha256, SHA);
    // the split itself: --rpc over both tunnels
    const run = llama.runs().find((a) => a.includes('--rpc'))!;
    assert.equal(run[run.indexOf('--rpc') + 1].split(',').length, 2);
    // D2 while loading, and in the status
    assert.ok(events.some((e) => e.phase === 'sent' && /^sent 0\.3 MB to (has|lacks)$/.test(e.line)), JSON.stringify(events.filter((e) => e.phase === 'sent')));
    const parts = st.loaded!.parts!;
    assert.deepEqual(parts.map((p) => [p.id, p.road]), [['local', 'here'], ['id-has', 'lan'], ['id-lacks', 'lan']]);
    assert.equal(parts[0].wireMb, null);
    for (const p of parts.slice(1)) assert.equal(p.wireMb, 0.3);
    // the stock words, or the rewrite's when this build's tunnel has it and the worker said small
    assert.ok(st.plan.some((l) => /^has: 0\.3 MB crossed \((pieces under 10 MB always do|pieces under 64 KB and the protocol's own words)\); 0\.[5-9] MB came from its own disk\.$/.test(l)), st.plan.join('\n'));
    assert.ok(!st.plan.some((l) => /did not load from its own disk/.test(l)), st.plan.join('\n'));
    assert.ok(st.plan.some((l) => l === 'lacks fetches toy-f32.gguf itself and checks its sha256 (you agreed).'), st.plan.join('\n'));
    // D3
    assert.deepEqual(st.check && { ok: st.check.ok }, { ok: true });
    assert.match(st.check!.line, /^it works: the model repeated "\w+ \w+ \w+"\.$/);
    const asked = llama.asked().filter((a) => a.last.startsWith('Repeat these three words'));
    assert.equal(asked.length, 1);
    assert.equal(asked[0].temperature, 0);
    assert.equal(asked[0].cache_prompt, false, 'a fresh context');
    assert.equal(st.preflight?.unagreed.length, 0);
    assert.equal(st.preflight?.refused, null);
  } finally { await engine.close(); await has.close(); await lacks.close(); }
});

// ---------- the phone app, the far worker, the retry

test('a worker without /prepare (the phone app) goes the old way with its line; a file only here and a far worker is refused', async () => {
  const phone = await worker('phone', { oldApp: true });
  try {
    const { engine } = engineFor([phone.peer]);
    const v = await engine.preflight(splitReq([phone.peer]));
    assert.equal(v.ok, true, JSON.stringify(v.checks));
    assert.deepEqual(v.decisions, []);
    assert.equal(v.devices.find((d) => d.id === 'id-phone')!.file, 'old app');
    const st = await engine.load(splitReq([phone.peer]), () => {});
    assert.ok(st.plan.includes(`phone: ${OLD_APP_LINE}.`), st.plan.join('\n'));
    assert.ok(st.plan.includes('phone: 0.3 MB crossed.'), st.plan.join('\n'));
    assert.equal(st.loaded!.parts![1].wireMb, 0.3);
    await engine.close();
  } finally { await phone.close(); }

  // a file only this computer has: far away refused (H1); on the lan offered from here as before
  const far = await worker('faraway', { file: null, far: true });
  const near = await worker('nearby', { file: null });
  try {
    const { engine, models } = engineFor([far.peer, near.peer], { here: false });
    fs.writeFileSync(path.join(models, 'mine-f32.gguf'), MODEL);
    const req = (p: Peer, agreed: string[] = []) => ({ model: 'local:mine-f32.gguf', mode: 'split', peers: [p.id], all: true, ctx: 1024, agreed });
    const v = await engine.preflight(req(far.peer));
    assert.equal(v.devices.find((d) => d.id === 'id-faraway')!.road, 'mapped');
    const same = v.checks.find((c) => c.id === 'same')!;
    assert.equal(same.ok, false);
    assert.ok(same.line.includes(farFileLine('faraway', 'mine-f32.gguf')), same.line);
    assert.ok(!v.decisions.some((d) => d.id === 'download:id-faraway'), 'no download card for what cannot be sent');
    await assert.rejects(engine.load(req(far.peer), () => {}), (e: Error) => e.message.includes('faraway is reached over the internet and mine-f32.gguf is only on this computer'));
    // the lan: the file is offered from here and fetched by the worker
    const st = await engine.load(req(near.peer, await yesTo(engine, req(near.peer))), () => {});
    assert.ok(st.plan.some((l) => l.startsWith('mine-f32.gguf is only on this computer: the devices that need it fetch it from here')), st.plan.join('\n'));
    assert.equal(fs.readFileSync(path.join(near.models, 'mine-f32.gguf')).equals(MODEL), true);
    await engine.close();
  } finally { await far.close(); await near.close(); }
});

test('the rewrite on (its /prepare said small) and the split fails: loaded again the old way, with the plan line', async () => {
  const w = await worker('quick', { file: MODEL, spy: { inject: (e) => (e.state === 'ready' ? { ...e, small: true } : e) } });
  const made: boolean[] = [];
  // the contract object: a rewriting tunnel whose connections die (a worker answering a wrong hash
  // size is cut), and gate.ts's own tunnel without the rewrite
  const splitTunnel: MakeTunnel = (u, o) => {
    made.push(o.rewrite);
    if (!o.rewrite) return gateTunnel(u, o);
    let srv: net.Server | null = null;
    return {
      listen: () => new Promise<number>((resolve) => { srv = net.createServer((c) => c.destroy()); srv.listen(0, '127.0.0.1', () => resolve((srv!.address() as net.AddressInfo).port)); }),
      close: () => new Promise<void>((resolve) => (srv ? srv.close(() => resolve()) : resolve())),
      sent: () => 0,
      rewriteStats: () => ({ asked: 1, hits: 0, misses: 0, off: 'the worker answered a hash with 3 bytes' }),
    };
  };
  const { engine } = engineFor([w.peer], { extra: { splitTunnel } });
  try {
    const st = await engine.load(splitReq([w.peer]), () => {});
    assert.deepEqual(made, [true, false]);
    assert.ok(st.plan.some((l) => /^the short way failed \(.+\): loaded the old way, 0\.3 MB crossed\.$/.test(l)), st.plan.join('\n'));
    assert.equal(st.loaded!.parts![1].wireMb, 0.3);
    assert.equal(st.check?.ok, true);
  } finally { await engine.close(); await w.close(); }
});

// ---------- null paths

test('null paths: no peers loads here alone; a worker gone before its fetch; a /prepare that never ends; a model without a fingerprint', async () => {
  // no peers at all: the split is this computer alone, checked like any load
  {
    const { engine } = engineFor([]);
    const v = await engine.preflight({ model: 'toy', mode: 'split', ctx: 1024 });
    assert.equal(v.ok, true);
    assert.deepEqual(v.devices.map((d) => d.id), ['local']);
    const st = await engine.load({ model: 'toy', mode: 'split', ctx: 1024 }, () => {});
    assert.deepEqual(st.loaded!.parts!.map((p) => p.id), ['local']);
    assert.equal(st.check?.ok, true);
    await engine.close();
  }
  // the worker goes away between the preflight and its download
  const w = await worker('flaky', { file: null, spy: { dropFetch: true } });
  try {
    const { engine, llama } = engineFor([w.peer]);
    await assert.rejects(engine.load(splitReq([w.peer], { agreed: await yesTo(engine, splitReq([w.peer])) }), () => {}), (e: Error) => /^flaky could not get Toy 4L ready \(.+\): nothing was loaded$/.test(e.message));
    assert.equal(llama.runs().filter((a) => a.includes('--port')).length, 0);
    assert.equal(engine.status().loaded, null);
    await engine.close();
  } finally { await w.close(); }
  // a /prepare that starts and never ends: given up on, named
  const s = await worker('stuck', { file: MODEL, spy: { silent: true } });
  try {
    const { engine } = engineFor([s.peer], { extra: { prepareMs: 600 } });
    const t0 = Date.now();
    const v = await engine.preflight(splitReq([s.peer]));
    assert.ok(Date.now() - t0 < 8000);
    const file = v.checks.find((c) => c.id === 'file')!;
    assert.equal(file.ok, false);
    assert.match(file.line, /stuck: no answer for 1 s\./);
    await engine.close();
  } finally { await s.close(); }
  // no fingerprint known and no file here: nothing to check a copy against
  const n = await worker('blind', { file: MODEL });
  try {
    // (the size the catalog says, 1.5 GB: without the file the plan guesses the shape from it)
    const { engine } = engineFor([n.peer], { here: false, extra: { catalog: [entry({ sha256: '', size: 1.5 * 1024 ** 3 })] } });
    const v = await engine.preflight(splitReq([n.peer]));
    assert.equal(v.ok, false);
    assert.match(v.checks.find((c) => c.id === 'file')!.line, /blind: the fingerprint of Toy 4L is not known\./);
    assert.ok(v.decisions.some((d) => d.id === 'download:local'), 'this computer would have to download it');
    await engine.close();
  } finally { await n.close(); }
});

// ---------- D3 for every load, never a chat, usage or brain note

test('the test question: after a split and a "here" load, through the page; never in chats, usage, notes or the brain\'s snapshot', async () => {
  const w = await worker('pc2', { file: MODEL });
  const backend = http.createServer((req, res) => {
    if (req.url === '/health') { res.end('{"status":"ok"}'); return; }
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const last = String(JSON.parse(body).messages.at(-1).content);
      const text = last.startsWith('Repeat these three words') ? last.slice(last.lastIndexOf(': ') + 2) : 'hi';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {} }], usage: { completion_tokens: 3 } })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', () => r()));
  const { engine, dir } = engineFor([w.peer], { extra: { startBackend: async () => ({ port: (backend.address() as net.AddressInfo).port, stop: async () => {} }) } });
  const store = new ChatStore(path.join(dir, 'chats'));
  const ui = await startUi({ port: 0, engine, store, token: 'kula-' + 'cd'.repeat(20), eye: false });
  const post = (route: string, body: unknown) => fetch(`${ui.url}api/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${ui.port}`, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify(body) });
  try {
    // the preflight route
    const pr = await post('preflight', splitReq([w.peer]));
    assert.equal(pr.status, 200);
    const pv = await pr.json();
    assert.equal(pv.ok, true);
    assert.deepEqual(pv.unagreed, []);
    for (const req of [splitReq([w.peer]), { model: 'toy', mode: 'here', ctx: 1024 }]) {
      const res = await post('load', req);
      const events = (await res.text()).split('\n\n').filter((b) => b.startsWith('data: ')).map((b) => JSON.parse(b.slice(6)));
      const done = events.find((e) => e.done);
      assert.ok(done, JSON.stringify(events.slice(-3)));
      assert.ok(events.some((e) => e.phase === 'check'));
      const st = await (await fetch(`${ui.url}api/status`)).json();
      assert.equal(st.check.ok, true, `${req.mode}: ${st.check.line}`);
      const words = /"(.+)"/.exec(st.check.line)![1].split(' ');
      // nowhere else: not a chat, not the usage, not a note or a plan line, not the brain's snapshot
      assert.deepEqual(await (await fetch(`${ui.url}api/chats`)).json(), []);
      const usage = engine.usage.view(30);
      assert.equal(usage.total.answers, 0);
      const text = JSON.stringify({ plan: st.plan, decisions: st.decisions, snap: kulaSnapshot(engine, { list: () => [] } as any) });
      assert.ok(!words.every((x) => text.includes(x)), 'the test words reached a note or the snapshot');
      assert.ok(!text.includes('Repeat these three words'));
      // the device's own count is as it was: no answer counted
      assert.ok(st.loaded.devices.every((d: any) => d.done === 0), JSON.stringify(st.loaded.devices));
    }
  } finally { await ui.close(); await engine.close(); await w.close(); backend.close(); }
});

// ---------- K2, K3: the book tidied once at start, the rows as they were

test('migrateBook once at start: the person\'s shape of book (two phones, four records) keeps two rows and their ids', async () => {
  const dir = fs.mkdtempSync(path.join(HOME, 'book-'));
  const file = path.join(dir, 'peers.json');
  const fpA = 'a1'.repeat(32), fpB = 'b2'.repeat(32);
  const base = { secret: '', pin: null, kind: 'phone', ram: 3000, bw: 8 };
  const book = [
    { ...base, id: 'pa-wifi', name: 'Phone A', host: '192.168.50.20', port: 50551, fp: fpA, paired_at: '2026-10-02T10:00:00.000Z', added_at: '2026-10-02T10:00:00.000Z', ring: 'home' },
    { ...base, id: 'pa-cable', name: 'Phone A', host: '127.0.0.1', port: 51001, fp: fpA, paired_at: '2026-10-05T10:00:00.000Z', added_at: '2026-10-05T10:00:00.000Z', cable: { serial: 'SERIAL0001' }, ring: 'circle' },
    { ...base, id: 'pb-wifi', name: 'Phone B', host: '192.168.50.31', port: 50551, fp: fpB, paired_at: '2026-10-07T10:00:00.000Z', added_at: '2026-10-07T10:00:00.000Z' },
    { ...base, id: 'pb-cable', name: 'Phone B', host: '127.0.0.1', port: 51002, fp: fpB, paired_at: '2026-10-09T10:00:00.000Z', added_at: '2026-10-09T10:00:00.000Z', cable: { serial: 'SERIAL0002' } },
  ];
  fs.writeFileSync(file, JSON.stringify(book, null, 2));
  const rowIds = groupPeers(book as unknown as Peer[]).map((g) => g[0].id);
  const logs: string[] = [];
  const mk = () => new Engine({ peersFile: file, modelDirs: [dir], identity: MAC, llama: null, probeMs: 300, log: (s) => logs.push(s), catalog: [] });
  const e = mk();
  try {
    assert.equal(e.bookMigration?.ok, true);
    assert.ok(e.bookMigration?.backup, 'a copy kept first');
    const rows = e.peers();
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.id), rowIds);
    // four records still, ids untouched; the ring is the device's (K5), paired_at the earliest (K3)
    const after = readPeers(file);
    assert.deepEqual(after.map((p) => p.id), book.map((p) => p.id));
    assert.deepEqual(after.filter((p) => p.fp === fpA).map((p) => p.ring), ['circle', 'circle']);
    assert.deepEqual(after.filter((p) => p.fp === fpA).map((p) => p.paired_at), ['2026-10-02T10:00:00.000Z', '2026-10-02T10:00:00.000Z']);
    // once: more reads, a second look, another engine on the same book: one copy, one note
    e.peers(); e.status();
    const e2 = mk();
    assert.equal(e2.bookMigration?.backup, null);
    assert.deepEqual(e2.peers().map((r) => r.id), rowIds);
    assert.equal(fs.readdirSync(dir).filter((n) => n.startsWith('peers.json.bak-')).length, 1);
    assert.equal(logs.filter((l) => l.startsWith('peer book:')).length, 1, logs.join('\n'));
    await e2.close();
  } finally { await e.close(); }
});

// ---------- 31.12.2026: a refused load leaves the running model; the loads nobody's dialog waits for

test('a refused split leaves the model that runs, its plan and its tunnels; a card\'s load leaves the request to ask for; the page\'s own does not', async () => {
  const has = await worker('stays', { file: MODEL });
  const lacks = await worker('wants', { file: null });
  const odd = await worker('odd2', { file: OTHER });
  const { engine } = engineFor([has.peer, lacks.peer, odd.peer]);
  try {
    const st0 = await engine.load(splitReq([has.peer]), () => {});
    const plan = [...st0.plan];
    const still = (why: string) => {
      const st = engine.status();
      assert.equal(st.loaded?.since, st0.loaded!.since, why);
      assert.deepEqual(st.plan, plan, why);
      assert.equal(st.check?.ok, true, why);
      assert.equal(st.loading, null, why);
    };
    // a missing yes, from the page's button
    await assert.rejects(engine.load(splitReq([has.peer, lacks.peer]), () => {}), (e: Error) => e.message.startsWith(REFUSED_ASK));
    still('a missing yes');
    assert.equal(engine.status().asks, null, 'the page asks for its own load itself');
    // a failed check on a device the running model does not use
    await assert.rejects(engine.load(splitReq([odd.peer]), () => {}, { by: 'card' }), (e: Error) => e.message.startsWith(REFUSED_CHECKS));
    still('a failed check');
    assert.equal(engine.status().asks, null, 'a yes would not help');
    // the running model still answers: its tunnel was not closed
    assert.equal((await engine.chat([{ role: 'user', content: 'hi' }], () => {})).text, 'hello there');
    // a missing yes, from a card
    const req = splitReq([has.peer, lacks.peer]);
    await assert.rejects(engine.load(req, () => {}, { by: 'card' }), (e: Error) => e.message.startsWith(REFUSED_ASK));
    still('a card');
    const a = engine.status().asks!;
    assert.equal(a.by, 'card');
    assert.deepEqual(a.req, req);
    assert.deepEqual(engine.status().preflight?.unagreed, ['download:id-wants']);
    // the yes, as the page sends it
    const st = await engine.load({ ...a.req, agreed: a.view.decisions.map((d) => d.yes) }, () => {});
    assert.deepEqual(st.loaded!.parts!.map((p) => p.id), ['local', 'id-stays', 'id-wants']);
    assert.equal(st.asks, null);
  } finally { await engine.close(); await has.close(); await lacks.close(); await odd.close(); }
});

test('a split that loses a device: goes on with the rest; the last one gone, on this computer alone though the devices were picked exactly', async () => {
  const a = await worker('one', { file: MODEL });
  const b = await worker('two', { file: MODEL });
  const { engine } = engineFor([a.peer, b.peer]);
  try {
    await engine.load(splitReq([a.peer, b.peer]), () => {});
    const recover = () => (engine as any).recoverSplit((engine as any).loaded) as Promise<string | null>;
    assert.equal(await recover(), null, 'everyone answers');
    await b.gateDown();
    assert.equal(await recover(), 'two');
    assert.deepEqual(engine.status().loaded!.parts!.map((p) => p.id), ['local', 'id-one']);
    await a.gateDown();
    assert.equal(await recover(), 'one');
    assert.deepEqual(engine.status().loaded!.parts!.map((p) => p.id), ['local']);
  } finally { await engine.close(); await a.close(); await b.close(); }
});

// the toy takes about 305 MB whole and 300 on this computer at least: 432 MB free (× 0.7) is between
const SMALL = { freeMb: () => 432 };
test('a split that does not fit without the device that left waits for it and loads the same split again', async () => {
  const a = await worker('blinks', { file: MODEL });
  const { engine, logs } = engineFor([a.peer], { extra: { ...SMALL, comeBackMs: 20_000, probeMs: 300 } });
  try {
    await engine.load(splitReq([a.peer]), () => {});
    await a.gateDown();
    const back = setTimeout(() => void a.gateUp(), 1200);
    const t0 = Date.now();
    assert.equal(await (engine as any).recoverSplit((engine as any).loaded), 'blinks');
    clearTimeout(back);
    assert.ok(Date.now() - t0 >= 1100, 'it waited');
    assert.deepEqual(engine.status().loaded!.parts!.map((p) => p.id), ['local', 'id-blinks']);
    assert.ok(engine.status().decisions.some((d) => /does not fit without blinks: waiting/.test(d.text)), logs.join('\n'));
  } finally { await engine.close(); await a.close(); }
});

// through an answer, as it happens: the recovery's own unload aborts every answer's controller, and the
// wait once took that for the person's stop (seen with the real llama.cpp, 1.1.2027)
test('the device goes in the middle of an answer and comes back: the same answer is finished', async () => {
  const a = await worker('midway', { file: MODEL });
  const { engine } = engineFor([a.peer], { extra: { ...SMALL, comeBackMs: 20_000, probeMs: 300 } });
  let back: NodeJS.Timeout | undefined;
  try {
    await engine.load(splitReq([a.peer]), () => {});
    (engine as any).cluster.chat = async (_: unknown, on: (t: string) => void) => {
      on('one two');
      await a.gateDown();
      back = setTimeout(() => void a.gateUp(), 1000);
      throw new Error('the split server went away');
    };
    const got: string[] = [];
    const r = await engine.chat([{ role: 'user', content: 'count' }], (t) => { got.push(t); });
    assert.ok(r.text.startsWith('one two') && r.text.length > 'one two'.length, r.text);
    assert.deepEqual(engine.status().loaded!.parts!.map((p) => p.id), ['local', 'id-midway']);
  } finally { clearTimeout(back); await engine.close(); await a.close(); }
});

test('a device that comes back at another address is found there', async () => {
  const a = await worker('moved', { file: MODEL }), b = await worker('moved2', { file: MODEL });
  const { engine, peersFile } = engineFor([a.peer], { extra: { ...SMALL, comeBackMs: 20_000, probeMs: 300 } });
  try {
    await engine.load(splitReq([a.peer]), () => {});
    await a.gateDown();
    // the same record in the book, now pointing at a gate that answers
    setTimeout(() => writePeers([{ ...a.peer, port: b.peer.port, fp: b.peer.fp }], peersFile), 800);
    assert.equal(await (engine as any).recoverSplit((engine as any).loaded), 'moved');
    assert.deepEqual(engine.status().loaded!.parts!.map((p) => p.id), ['local', 'id-moved']);
  } finally { await engine.close(); await a.close(); await b.close(); }
});

test('the wait for a device ends: it stays away, or the person stops it; then it says who and why', async () => {
  const a = await worker('away', { file: MODEL });
  const { engine } = engineFor([a.peer], { extra: { ...SMALL, comeBackMs: 900, probeMs: 300 } });
  try {
    const why = (e: Error) => /^away stopped answering, and the model could not go on without it: too big: /.test(e.message);
    await engine.load(splitReq([a.peer]), () => {});
    await a.gateDown();
    await assert.rejects((engine as any).recoverSplit((engine as any).loaded), why);
    assert.equal(engine.status().loaded, null);
    await a.gateUp();
    (engine as any).opts.comeBackMs = 60_000;
    await engine.load(splitReq([a.peer]), () => {});
    await a.gateDown();
    const ac = new AbortController(), t0 = Date.now();
    setTimeout(() => ac.abort(), 1000);
    await assert.rejects((engine as any).recoverSplit((engine as any).loaded, () => ac.signal.aborted), why);
    assert.ok(Date.now() - t0 < 10_000, 'a stop ends the wait');
    // an unload from a card, another tab or the api ends it too, and the device's return loads nothing
    await a.gateUp();
    await engine.load(splitReq([a.peer]), () => {});
    await a.gateDown();
    const waiting = assert.rejects((engine as any).recoverSplit((engine as any).loaded), why);
    for (let i = 0; i < 50 && !(engine as any).waitingFor; i++) await new Promise((ok) => setTimeout(ok, 50));
    await assert.rejects(engine.chat([{ role: 'user', content: 'hi' }], () => {}), /waiting for away to come back/);
    assert.equal(engine.status().waitingFor, 'away');
    await engine.unload();
    await a.gateUp();
    await waiting;
    assert.equal(engine.status().loaded, null);
    assert.equal((engine as any).waitingFor, null);
  } finally { await engine.close(); await a.close(); }
});

test('a split that loses a device and needs a new yes says who went and why, and leaves the request to ask for', async () => {
  const a = await worker('keeps', { file: MODEL });
  const b = await worker('leaves', { file: MODEL });
  const { engine, models } = engineFor([a.peer, b.peer]);
  try {
    await engine.load(splitReq([a.peer, b.peer]), () => {});
    await b.gateDown();
    fs.rmSync(path.join(a.models, FILE));   // the one that stays has to download it again
    await assert.rejects((engine as any).recoverSplit((engine as any).loaded), (e: Error) => /^leaves stopped answering, and the model could not go on without it: not loaded yet, it needs your yes: keeps has to download/.test(e.message));
    const st = engine.status();
    assert.equal(st.loaded, null);
    assert.equal(st.asks?.by, 'recover');
    assert.deepEqual(st.asks?.req.peers, ['id-keeps']);
    assert.ok(fs.existsSync(path.join(models, FILE)));
    await engine.unload();
    assert.equal(engine.status().asks, null, 'an unload ends the question');
  } finally { await engine.close(); await a.close(); await b.close(); }
});

test('nothing is written on a worker before the yes: it only looks; its pieces are written by the load that runs', async () => {
  const has = await worker('keeper', { file: MODEL, fills: true });
  const lacks = await worker('empty', { file: null, fills: true });
  const pieces = path.join(path.dirname(has.models), 'rpc-cache', 'rpc');
  const { engine } = engineFor([has.peer, lacks.peer]);
  try {
    const req = splitReq([has.peer, lacks.peer]);
    assert.deepEqual((await engine.preflight(req)).unagreed, ['download:id-empty']);
    await assert.rejects(engine.load(req, () => {}), (e: Error) => e.message.startsWith(REFUSED_ASK));
    assert.ok(has.prepares.length >= 2 && has.prepares.every((b) => b.look === true));
    assert.equal(fs.existsSync(pieces), false, 'no piece before the yes');
    const yes = await yesTo(engine, req);
    has.prepares.length = 0;
    await engine.load({ ...req, agreed: yes }, () => {});
    assert.deepEqual(has.prepares.map((b) => b.look === true), [true, false]);
    assert.ok(fs.readdirSync(pieces).length > 0, 'its pieces are there now');
  } finally { await engine.close(); await has.close(); await lacks.close(); }
});

// ---------- the review of 31.12.2026

test('a running model stays when the look finds no room beside it, and is asked for with the memory it gives back', async () => {
  const has = await worker('home1', { file: MODEL });
  const lacks = await worker('home2', { file: null });
  let free = 4000;
  const { engine } = engineFor([has.peer, lacks.peer], { extra: { freeMb: () => free } });
  try {
    const st0 = await engine.load(splitReq([has.peer]), () => {});
    free = 0;   // the running model holds it all
    await assert.rejects(engine.load(splitReq([has.peer, lacks.peer]), () => {}), (e: Error) => /needs your yes|still running: unload it first/.test(e.message));
    assert.equal(engine.status().loaded?.since, st0.loaded!.since);
  } finally { await engine.close(); await has.close(); await lacks.close(); }
});

test('a worker that says little at the look and much at the fill: asked again before anything is sent; the new yes lets it through', async () => {
  const GB5 = 5e9;
  const w = await worker('shifty', { file: MODEL, far: true, fills: true, spy: { inject: (e) => (e.state === 'ready' && !e.look ? { ...e, small: false, wire: GB5 } : e) } });
  const { engine, llama } = engineFor([w.peer]);
  try {
    const req = splitReq([w.peer]);
    assert.deepEqual((await engine.preflight(req)).decisions, []);
    await assert.rejects(engine.load(req, () => {}), (e: Error) => e.message.startsWith(REFUSED_ASK) && /about 4\.7 GB of the model will cross the internet to shifty/.test(e.message));
    assert.equal(w.rpc.got, 0, 'nothing was sent');
    assert.equal(llama.runs().filter((a) => a.includes('--port')).length, 0);
    const st = await engine.load({ ...req, agreed: engine.status().preflight!.decisions.map((d) => d.yes) }, () => {});
    assert.equal(st.loaded!.parts!.length, 2);
  } finally { await engine.close(); await w.close(); }
});

test('a far worker that takes more than was shown is cut off, and the load ends', async () => {
  const w = await worker('greedy', { file: MODEL, far: true });
  let closed = 0;
  const splitTunnel: MakeTunnel = (u, o) => { const t = gateTunnel(u, o); return { listen: () => t.listen(), close: () => { closed++; return t.close(); }, sent: () => 900 * 1024 * 1024 }; };
  // a llama-server that never gets ready by itself: only the cut ends it
  const llama = fakeLlama();
  const script = path.join(llama.bins.where, 'llama-server.cjs');
  fs.writeFileSync(script, fs.readFileSync(script, 'utf8').replace("return res.end('{\"status\":\"ok\"}')", "return setTimeout(() => res.end('{\"status\":\"ok\"}'), 1500)"));
  const { engine } = engineFor([w.peer], { llama, extra: { splitTunnel, wireMs: 50 } });
  try {
    await assert.rejects(engine.load(splitReq([w.peer]), () => {}), /greedy was sent 900(\.0)? MB over the internet, more than the .+ MB it said it needs: stopped, nothing was loaded/);
    assert.ok(closed > 0);
    assert.equal(engine.status().loaded, null);
  } finally { await engine.close(); await w.close(); }
});

test('the question a card left is about its own model, whatever is looked at after it', async () => {
  const lacks = await worker('bare', { file: null });
  const { engine } = engineFor([lacks.peer], { extra: { catalog: [entry() as any, entry({ id: 'other', name: 'Other 9B', sha256: 'b'.repeat(64), file: 'other.gguf' }) as any] } });
  try {
    await assert.rejects(engine.load(splitReq([lacks.peer]), () => {}, { by: 'card' }), (e: Error) => e.message.startsWith(REFUSED_ASK));
    const v = await engine.preflight({ ...splitReq([lacks.peer]), model: 'other' });
    assert.equal(v.model, 'Other 9B');
    const st = engine.status();
    assert.equal(st.asks!.view.model, 'Toy 4L');
    assert.equal(st.preflight!.model, 'Toy 4L', 'the status keeps the last load\'s');
    // the yes to the other model is none for this one
    await assert.rejects(engine.load({ ...st.asks!.req, agreed: v.decisions.map((d) => d.yes) }, () => {}), (e: Error) => e.message.startsWith(REFUSED_ASK));
  } finally { await engine.close(); await lacks.close(); }
});

test('a worker that keeps a look open: the same line over and over is no progress; stop ends a preflight, and a load does too', async () => {
  const w = await worker('drip', { file: MODEL });
  const slow = http.createServer((req, res) => {
    if (req.url === '/status') return void res.end(JSON.stringify({ busy: false, loaded: false, llama: 'x' }));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const t = setInterval(() => res.write(`data: ${JSON.stringify({ state: 'checking', got: 0, total: 9 })}\n\n`), 50);
    res.on('close', () => clearInterval(t));
  });
  await new Promise<void>((r) => slow.listen(0, '127.0.0.1', () => r()));
  const { engine } = engineFor([w.peer], { extra: { prepareMs: 600 } });
  (engine as any).withApi = (_p: unknown, f: (port: number) => unknown) => f((slow.address() as net.AddressInfo).port);
  try {
    const t0 = Date.now();
    const v = await engine.preflight(splitReq([w.peer]));
    assert.ok(Date.now() - t0 < 4000);
    assert.match(v.checks.find((c) => c.id === 'file')!.line, /drip: no answer for 1 s/);
    const running = engine.preflight(splitReq([w.peer]));
    setTimeout(() => engine.stop(), 100);
    await assert.rejects(running, /stopped/);
    const again = assert.rejects(engine.preflight(splitReq([w.peer])), /stopped/);
    await new Promise((r) => setTimeout(r, 50));
    await assert.rejects(engine.load(splitReq([w.peer]), () => {}), (e: Error) => e.message.startsWith(REFUSED_CHECKS));
    await again;
  } finally { await engine.close(); slow.closeAllConnections(); slow.close(); await w.close(); }
});

test('a wrong file on a device the running model uses is an answer: refused, and the model stays', async () => {
  const w = await worker('used', { file: MODEL });
  fs.writeFileSync(path.join(w.models, 'other.gguf'), OTHER);
  const { engine, models } = engineFor([w.peer], { extra: { catalog: [entry() as any, entry({ id: 'other', name: 'Other', file: 'other.gguf' }) as any] } });
  fs.writeFileSync(path.join(models, 'other.gguf'), MODEL);
  try {
    const st0 = await engine.load(splitReq([w.peer]), () => {});
    await assert.rejects(engine.load({ ...splitReq([w.peer]), model: 'other' }, () => {}), /used has a copy of Other that is not the right file/);
    assert.equal(engine.status().loaded?.since, st0.loaded!.since);
  } finally { await engine.close(); await w.close(); }
});

test('the test question is asked without thinking; a model whose words ran out while thinking is not confirmed, never "does not work"', async () => {
  let kwargs: any = null, says = '';
  const backend = http.createServer((req, res) => {
    if (req.url === '/health') return void res.end('{"status":"ok"}');
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      kwargs = JSON.parse(body).chat_template_kwargs;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: says } }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', () => r()));
  const { engine } = engineFor([], { extra: { startBackend: async () => ({ port: (backend.address() as net.AddressInfo).port, stop: async () => {} }) } });
  try {
    says = 'they want three words, let me see';
    const st = await engine.load({ model: 'toy', mode: 'here', ctx: 1024 }, () => {});
    assert.deepEqual(kwargs, { enable_thinking: false });
    assert.equal(st.check?.ok, null);
    assert.match(st.check!.line, /still thinking/);
    await engine.chat([{ role: 'user', content: 'hi' }], () => {}).catch(() => {});
    assert.equal(kwargs, undefined, 'a chat thinks as the model does');
  } finally { await engine.close(); backend.close(); }
});

test('partBytes: with tied embeddings the output slot is token_embd', () => {
  const t = (name: string, n: number) => ({ name, bytes: n, exact: n });
  const r = { from: 1, to: 2, count: 2, output: true };
  assert.equal(partBytes([t('token_embd.weight', 600), t('blk.0.a', 7), t('blk.1.a', 100), t('output_norm.weight', 1)], r, 2).part, 701);
  assert.equal(partBytes([t('token_embd.weight', 600), t('blk.1.a', 100), t('output.weight', 50)], r, 2).part, 150);
});

test('think: a chat asks for it only when the person chose; a model whose template has the switch says so, others do not', async () => {
  const asked: any[] = [];
  const backend = http.createServer((req, res) => {
    if (req.url === '/health') return void res.end('{"status":"ok"}');
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      asked.push(JSON.parse(body).chat_template_kwargs);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', () => r()));
  const { engine, dir, models } = engineFor([], { extra: { startBackend: async () => ({ port: (backend.address() as net.AddressInfo).port, stop: async () => {} }) } });
  const ui = await startUi({ port: 0, engine, store: new ChatStore(path.join(dir, 'chats')), token: 'kula-' + 'cd'.repeat(20), eye: false });
  const chat = (extra: object) => fetch(`${ui.url}api/chat`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${ui.port}`, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }], ...extra }) }).then((r) => r.text());
  try {
    const st = await engine.load({ model: 'toy', mode: 'here', ctx: 1024 }, () => {});
    assert.equal('thinks' in st.loaded!, false);
    asked.length = 0;
    for (const e of [{}, { think: true }, { think: false }, { think: 'yes' }]) await chat(e);
    assert.deepEqual(asked, [undefined, { enable_thinking: true }, { enable_thinking: false }, undefined]);
    const key = 'tokenizer.chat_template', val = '{% if enable_thinking %}<think>{% endif %}';
    const f = path.join(models, 'switch.gguf');
    fs.writeFileSync(f, Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(1), str(key), u32(8), str(val)]));
    assert.equal(thinkSwitch(f), true);
    assert.equal(thinkSwitch(path.join(models, FILE)), false);
    assert.equal(thinkSwitch(path.join(models, 'none.gguf')), false);
  } finally { await ui.close(); await engine.close(); backend.close(); }
});
