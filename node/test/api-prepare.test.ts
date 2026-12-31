// POST /prepare (api.ts): the worker gets its rpc cache ready from the gguf it has, or fetches it
// first through the same download and url policy as /load; it never starts the backend. Its three
// answers (ready, missing, different), the download path against a local http source, and
// GET /status's llama tag.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { startApiServer, NOT_FILLED, type ApiServer } from '../src/api.ts';
import { HASH_THRESHOLD, piecesDir, fnv1a64, readIndex } from '../src/rpccache.ts';
import { TAG } from '../src/llama.ts';
import { NOT_PUBLIC } from '../src/policy.ts';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'kula-prepare-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// a gguf v3: token_embd (small), blk.0.ffn_up (I8, one byte over the threshold), blk.0.attn_q (small)
const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const u64 = (v: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
const pad32 = (n: number) => Math.ceil(n / 32) * 32;
const OVER = HASH_THRESHOLD + 1;
function gguf(): { body: Buffer; big: Buffer } {
  const tensors: [string, number, number[], number][] = [['token_embd.weight', 0, [64], 256], ['blk.0.ffn_up.weight', 24, [OVER], pad32(OVER)], ['blk.0.attn_q.weight', 0, [64], 256]];
  const kvs = [Buffer.concat([str('general.architecture'), u32(8), str('toy')]), Buffer.concat([str('toy.block_count'), u32(4), u32(1)])];
  let off = 0;
  const infos = tensors.map(([name, type, dims, gap]) => { const b = Buffer.concat([str(name), u32(dims.length), ...dims.map(u64), u32(type), u64(off)]); off += gap; return b; });
  const head = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(tensors.length), u64(kvs.length), ...kvs, ...infos]);
  const data = randomBytes(off);
  const body = Buffer.concat([head, Buffer.alloc(pad32(head.length) - head.length), data]);
  return { body, big: data.subarray(256, 256 + OVER) };
}
const MODEL = gguf();
const SHA = createHash('sha256').update(MODEL.body).digest('hex');
const NAME = 'toy-I8.gguf';

function fileServer(body: Buffer): Promise<{ port: number; close: () => void; hits: number }> {
  return new Promise((resolve) => {
    const out = { port: 0, close: () => s.close(), hits: 0 };
    const s = http.createServer((_req, res) => { out.hits++; res.writeHead(200, { 'content-length': body.length }); res.end(body); });
    s.listen(0, '127.0.0.1', () => { out.port = (s.address() as any).port; resolve(out); });
  });
}

async function prepare(api: ApiServer, body: unknown): Promise<{ status: number; events: any[] }> {
  const res = await fetch(`http://127.0.0.1:${api.port}/prepare`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await res.text();
  if (res.headers.get('content-type') !== 'text/event-stream') return { status: res.status, events: [JSON.parse(text)] };
  return { status: res.status, events: text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6))) };
}

function setup(extra: Partial<Parameters<typeof startApiServer>[0]> = {}) {
  const dir = fs.mkdtempSync(path.join(TMP, 'w-'));
  const models = path.join(dir, 'models');
  const root = path.join(dir, 'rpc-cache');
  const started: string[] = [];
  return {
    models, root, started,
    api: startApiServer({
      fromGate: () => true, mayFill: () => true, models, llama: null, allowPrivateUrls: true, cacheRoot: root, freeBytes: () => 5e12,
      startBackend: async (file) => { started.push(file); throw new Error('the backend must not start'); },
      ...extra,
    }),
  };
}

test('missing, then fetch:true downloads, checks and fills (ready), then ready again from the cache without hashing', async () => {
  const w = setup();
  const api = await w.api;
  const src = await fileServer(MODEL.body);
  const url = `http://127.0.0.1:${src.port}/${NAME}`;
  try {
    const m = await prepare(api, { name: NAME, sha256: SHA, size: MODEL.body.length, url });
    assert.deepEqual(m.events.at(-1), { state: 'missing', free: 5e12 });
    assert.equal(src.hits, 0, 'nothing fetched without fetch:true');

    const r = await prepare(api, { name: NAME, sha256: SHA, size: MODEL.body.length, url, fetch: true, blocks: [0] });
    assert.equal(r.status, 200);
    const states = r.events.map((e) => e.state);
    for (const s of ['running', 'checking', 'filling']) assert.ok(states.includes(s), `${s} in ${states.join(',')}`);
    const last = r.events.at(-1);
    assert.equal(last.state, 'ready', JSON.stringify(last));
    assert.deepEqual([last.pieces, last.bytes, last.tensors, last.written, last.kept, last.unsized, last.note], [1, OVER, 1, 1, 0, 0, null]);
    assert.equal(src.hits, 1);
    assert.ok(fs.readFileSync(path.join(w.models, NAME)).equals(MODEL.body), 'the file came through the download path');
    const piece = path.join(piecesDir(w.root), fnv1a64(MODEL.big));
    assert.ok(fs.readFileSync(piece).equals(MODEL.big), 'the piece is the tensor');
    assert.equal(readIndex(w.root).index.sums[path.join(w.models, NAME)]?.sha256, SHA, 'the checked sha256 is remembered');

    const again = await prepare(api, { name: NAME, sha256: SHA, size: MODEL.body.length, url, blocks: [0] });
    const last2 = again.events.at(-1);
    assert.deepEqual([last2.state, last2.pieces, last2.written, last2.kept], ['ready', 1, 0, 1]);
    assert.equal(again.events.filter((e) => e.state === 'checking' && e.got > 0).length, 0, 'the sha256 came from the cache');
    assert.equal(src.hits, 1);

    assert.deepEqual(w.started, [], 'the backend never started');
    const st = await (await fetch(`http://127.0.0.1:${api.port}/status`)).json();
    assert.deepEqual([st.loaded, st.busy, st.llama], [false, false, undefined]);
  } finally {
    src.close();
    await api.close();
  }
});

test('a friend cannot choose what goes in the rpc cache: refused by mayFill, or with no mayFill at all, nothing is written and the whole part is said to cross', async () => {
  for (const mayFill of [() => false, undefined]) {
    const asked: string[] = [];
    const w = setup({ mayFill: mayFill && ((sha: string) => { asked.push(sha); return mayFill(); }) });
    fs.mkdirSync(w.models, { recursive: true });
    fs.writeFileSync(path.join(w.models, NAME), MODEL.body);
    const api = await w.api;
    try {
      const r = await prepare(api, { name: NAME, sha256: SHA, size: MODEL.body.length, url: 'about:blank', blocks: [0] });
      const last = r.events.at(-1);
      assert.deepEqual([last.state, last.pieces, last.small, last.note], ['ready', 0, false, NOT_FILLED]);
      assert.ok(last.wire > OVER, 'the big tensor is counted as crossing');
      assert.equal(fs.existsSync(piecesDir(w.root)), false, 'no piece folder');
      if (mayFill) assert.deepEqual(asked, [SHA]);
    } finally { await api.close(); }
  }
});

test('different: a file of that name with other bytes is never replaced', async () => {
  const w = setup();
  const api = await w.api;
  try {
    fs.mkdirSync(w.models, { recursive: true });
    const other = randomBytes(5000);
    fs.writeFileSync(path.join(w.models, NAME), other);
    const r = await prepare(api, { name: NAME, sha256: SHA, size: MODEL.body.length, url: 'http://127.0.0.1:9/x', fetch: true });
    assert.deepEqual(r.events.at(-1), { state: 'different', why: `a different ${NAME} is already on this computer; it is not replaced (remove it there first)` });
    assert.ok(fs.readFileSync(path.join(w.models, NAME)).equals(other));
    assert.equal(fs.existsSync(piecesDir(w.root)), false, 'no cache written');
  } finally {
    await api.close();
  }
});

test('a download with the wrong sha256 is deleted; bad requests and the url policy are refused before any work', async () => {
  const w = setup();
  const api = await w.api;
  const src = await fileServer(MODEL.body);
  try {
    const url = `http://127.0.0.1:${src.port}/${NAME}`;
    const bad = await prepare(api, { name: NAME, sha256: 'a'.repeat(64), size: MODEL.body.length, url, fetch: true });
    assert.match(bad.events.at(-1).error, /checksum mismatch/);
    assert.equal(fs.existsSync(path.join(w.models, NAME)), false);
    assert.equal((await prepare(api, { name: NAME, sha256: SHA, size: 1, url, blocks: { from: 3, to: 1 } })).status, 400);
    assert.equal((await prepare(api, { name: NAME, sha256: 'zz', size: 1, url })).status, 400);
    assert.equal((await prepare(api, { sha256: SHA, size: 1, url })).status, 400);
  } finally {
    src.close();
    await api.close();
  }
  // a worker that takes no private url: a fetch from 127.0.0.1 is refused like /load refuses it
  const strict = setup({ allowPrivateUrls: false });
  const api2 = await strict.api;
  try {
    const r = await prepare(api2, { name: NAME, sha256: SHA, size: MODEL.body.length, url: `http://127.0.0.1:1/${NAME}`, fetch: true });
    assert.equal(r.status, 400);
    assert.equal(r.events[0].error, NOT_PUBLIC);
  } finally {
    await api2.close();
  }
});

test('GET /status names the llama.cpp tag when this worker has llama.cpp', async () => {
  const w = setup({ llama: { rpcServer: '/nope/rpc', llamaServer: '/nope/server', where: '/nope' } });
  const api = await w.api;
  try {
    const st = await (await fetch(`http://127.0.0.1:${api.port}/status`)).json();
    assert.equal(st.llama, TAG);
    assert.equal(st.loaded, false);
  } finally {
    await api.close();
  }
});

test('look: true says what a fill would do and writes and fetches nothing; the same request without it then fills', async () => {
  const w = setup();
  const api = await w.api;
  const src = await fileServer(MODEL.body);
  const body = { name: NAME, sha256: SHA, size: MODEL.body.length, url: `http://127.0.0.1:${src.port}/${NAME}`, blocks: [0] };
  try {
    // fetch does not win over look
    assert.equal((await prepare(api, { ...body, look: true, fetch: true })).events.at(-1).state, 'missing');
    assert.equal(src.hits, 0);
    fs.writeFileSync(path.join(w.models, NAME), MODEL.body);
    const l = (await prepare(api, { ...body, look: true })).events.at(-1);
    assert.deepEqual([l.state, l.look, l.pieces, l.tensors, l.toWrite, l.small], ['ready', true, 0, 1, OVER, true]);
    assert.equal(fs.existsSync(piecesDir(w.root)), false, 'no piece written');
    const f = (await prepare(api, body)).events.at(-1);
    assert.deepEqual([f.look, f.written, f.wire], [undefined, 1, l.wire], 'the look had the wire right');
    const again = (await prepare(api, { ...body, look: true })).events.at(-1);
    assert.deepEqual([again.pieces, again.toWrite, again.wire], [1, 0, l.wire]);
  } finally { src.close(); await api.close(); }
  // no room on the disk: the big piece is counted as crossing
  const full = setup({ freeBytes: () => 1000 });
  const api2 = await full.api;
  try {
    fs.mkdirSync(full.models, { recursive: true });
    fs.writeFileSync(path.join(full.models, NAME), MODEL.body);
    const l = (await prepare(api2, { ...body, look: true })).events.at(-1);
    assert.equal(l.toWrite, 0);
    assert.ok(l.wire > OVER);
    assert.match(l.note, /not enough free disk/);
  } finally { await api2.close(); }
});
