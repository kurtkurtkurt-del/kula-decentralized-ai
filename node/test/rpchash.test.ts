// The short way for the small pieces (rpchash.ts, D2 F1b): between a fake llama-server (an
// in-memory leg whose chunks the test cuts) and a fake rpc server (a plain socket speaking the
// framing), a SET_TENSOR of SMALL_MIN..10 MB is asked for by hash: a hit drops it, a miss sends it
// unchanged and in order. Raw after the first graph, after HELLO caps, after 8 misses; cut on a
// broken answer or 30 s of silence; backpressure and the memory bound; the numbers checked against
// llama.cpp's source when it is on this computer; and the Tunnel with { rewrite } through a gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import {
  RpcHashProxy, newRewriteStats, rewriteAllowed, hashQuestion, RPC, RPC_RESPONDS, RPC_TENSOR_BYTES, SET_TENSOR_FLAG_AT,
  SET_TENSOR_DATA_AT, HASH_REQ_BYTES, HASH_ANSWER_BYTES, HELLO_RSP_BYTES, HELLO_CAPS_AT, REWRITE_MAX, RAW_AFTER_MISSES,
  ANSWER_MS, KILL_SWITCH, type RewriteStats, type Timers,
} from '../src/rpchash.ts';
import { fnv1a64, SMALL_MIN, HASH_THRESHOLD } from '../src/rpccache.ts';
import { startGateServer, Tunnel } from '../src/gate.ts';

// ---- frames ----
const u64 = (v: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const msg = (cmd: number, body: Buffer = Buffer.alloc(0)): Buffer => Buffer.concat([Buffer.from([cmd]), u64(body.length), body]);
const hello = () => msg(RPC.HELLO, Buffer.alloc(24));
// | rpc_tensor (296) | cache_flag (1) | offset (u64) | data |
const setTensor = (data: Buffer, flag = 0, offset = 123): Buffer => msg(RPC.SET_TENSOR, Buffer.concat([randomBytes(RPC_TENSOR_BYTES), Buffer.from([flag]), u64(offset), data]));
const dataOf = (frame: Buffer) => frame.subarray(9 + SET_TENSOR_DATA_AT);
const getTensor = (size: number) => msg(8, Buffer.concat([randomBytes(RPC_TENSOR_BYTES), u64(0), u64(size)]));

// ---- the fake rpc server: records every client frame, answers the way rpc_serve_client does ----
type Frame = { cmd: number; payload: Buffer; raw: Buffer };
interface FakeOpts {
  caps?: Buffer;                                 // HELLO answer caps (24 bytes)
  cache?: Set<string>;                           // fnv hex of the data it "has"
  answer?: (f: Frame) => Buffer | null;          // a SET_TENSOR_HASH answer of its own; null: silence
  delayMs?: number;                              // every response this late
  hello?: Buffer;                                // a HELLO answer of its own, size prefix included
}
function fakeServer(opts: FakeOpts = {}) {
  const frames: Frame[] = [];
  const state = { got: 0 };
  const respond = (f: Frame): Buffer | null => {
    switch (f.cmd) {
      case RPC.HELLO: { if (opts.hello) return opts.hello; const r = Buffer.alloc(HELLO_RSP_BYTES); r[0] = 3; (opts.caps ?? Buffer.alloc(24)).copy(r, HELLO_CAPS_AT); return Buffer.concat([u64(r.length), r]); }
      case RPC.SET_TENSOR_HASH: {
        if (opts.answer) return opts.answer(f);
        const h = f.payload.subarray(RPC_TENSOR_BYTES + 8);
        const hex = h.readUInt32LE(4).toString(16).padStart(8, '0') + h.readUInt32LE(0).toString(16).padStart(8, '0');
        return Buffer.concat([u64(1), Buffer.from([opts.cache?.has(hex) ? 1 : 0])]);
      }
      case 8: { const n = Number(f.payload.readBigUInt64LE(RPC_TENSOR_BYTES + 8)); return Buffer.concat([u64(n), Buffer.alloc(n, 0xab)]); }
      case 0: case 11: return Buffer.concat([u64(16), randomBytes(16)]);
      case 1: case 2: case 3: case 13: return Buffer.concat([u64(8), randomBytes(8)]);
      case 9: return Buffer.concat([u64(1), Buffer.from([1])]);
      case 15: return Buffer.concat([u64(4), Buffer.from([1, 0, 0, 0])]);
      default: return null;
    }
  };
  const server = net.createServer((c) => {
    c.on('error', () => {});
    let buf = Buffer.alloc(0);
    let chain = Promise.resolve();
    c.on('data', (d: Buffer) => {
      state.got += d.length;
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 9) {
        const size = Number(buf.readBigUInt64LE(1));
        if (buf.length < 9 + size) break;
        const f: Frame = { cmd: buf[0], payload: Buffer.from(buf.subarray(9, 9 + size)), raw: Buffer.from(buf.subarray(0, 9 + size)) };
        buf = buf.subarray(9 + size);
        frames.push(f);
        const r = respond(f);
        if (r) chain = chain.then(async () => { if (opts.delayMs) await new Promise((ok) => setTimeout(ok, opts.delayMs)); if (!c.destroyed) c.write(r); });
      }
    });
  });
  const ready = new Promise<number>((ok) => server.listen(0, '127.0.0.1', () => ok((server.address() as net.AddressInfo).port)));
  return { frames, state, ready, close: () => server.close() };
}

// ---- an in-memory leg: the test pushes exactly the chunks it wants; writes are recorded ----
function memLeg() {
  const out: Buffer[] = [];
  let held: (() => void)[] | null = null;
  const d = new Duplex({
    allowHalfOpen: true,
    read() {},
    write(c: Buffer, _e, cb) { out.push(Buffer.from(c)); if (held) held.push(cb); else cb(); },
  });
  return {
    d, out,
    bytes: () => out.reduce((a, b) => a + b.length, 0),
    buf: () => Buffer.concat(out),
    hold: () => { held = []; },
    release: () => { const h = held ?? []; held = null; for (const cb of h) cb(); },
  };
}

async function waitFor(ok: () => boolean, ms = 5000, what = 'a condition'): Promise<void> {
  const t0 = Date.now();
  while (!ok()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const tick = () => new Promise((r) => setImmediate(r));

// a proxy between a memory leg (the local llama-server) and a socket to a fake server
async function harness(fake: FakeOpts = {}, extra: { timers?: Timers; stats?: RewriteStats } = {}) {
  const srv = fakeServer(fake);
  const port = await srv.ready;
  const remote = net.connect(port, '127.0.0.1');
  await new Promise((r) => remote.once('connect', r));
  const local = memLeg();
  const stats = extra.stats ?? newRewriteStats();
  const proxy = new RpcHashProxy(local.d, remote, { stats, timers: extra.timers });
  let ended = false;
  const run = proxy.run().then(() => { ended = true; });
  const push = (b: Buffer, step = b.length) => { for (let i = 0; i < b.length; i += step) local.d.push(b.subarray(i, i + step)); };
  // the client waits for a response the way llama.cpp's dispatcher does: `n` more bytes back
  const call = async (frame: Buffer, n: number) => { const before = local.bytes(); push(frame); await waitFor(() => local.bytes() >= before + n, 5000, `${n} response bytes`); };
  const close = async () => { local.d.destroy(); remote.destroy(); await run; srv.close(); };
  return { srv, local, remote, proxy, stats, push, call, close, run, ended: () => ended };
}
const HELLO_BACK = 8 + HELLO_RSP_BYTES;
const cmds = (fs_: Frame[]) => fs_.map((f) => f.cmd);

test('a hit drops the frame, a miss sends the held frame unchanged; every other frame keeps its place', async () => {
  const a = setTensor(randomBytes(100_000));
  const b = setTensor(randomBytes(SMALL_MIN));
  const cache = new Set([fnv1a64(dataOf(a))]);
  const h = await harness({ cache });
  try {
    await h.call(hello(), HELLO_BACK);
    await h.call(msg(0, Buffer.alloc(12)), 24);               // ALLOC_BUFFER
    const init = msg(12, randomBytes(RPC_TENSOR_BYTES));       // INIT_TENSOR: no response
    const clear = msg(5, randomBytes(9));                      // BUFFER_CLEAR: no response
    h.push(Buffer.concat([a, init, b, clear]));
    await h.call(msg(1, Buffer.alloc(4)), 16);                 // GET_ALIGNMENT
    await waitFor(() => h.srv.frames.length === 8, 5000, 'eight frames');
    assert.deepEqual(cmds(h.srv.frames), [14, 0, 7, 12, 7, 6, 5, 1]);
    const [, , qa, i2, qb, sb, c2] = h.srv.frames;
    assert.ok(qa.raw.equals(hashQuestion(a)));
    assert.equal(qa.payload.length, HASH_REQ_BYTES);
    assert.ok(qa.payload.subarray(0, RPC_TENSOR_BYTES).equals(a.subarray(9, 9 + RPC_TENSOR_BYTES)), 'the tensor');
    assert.ok(qa.payload.subarray(RPC_TENSOR_BYTES, RPC_TENSOR_BYTES + 8).equals(u64(123)), 'the offset');
    assert.equal(qa.payload.readBigUInt64LE(RPC_TENSOR_BYTES + 8).toString(16).padStart(16, '0'), fnv1a64(dataOf(a)), 'the FNV-1a 64 of the data, little endian');
    assert.ok(i2.raw.equals(init) && c2.raw.equals(clear));
    assert.ok(qb.raw.equals(hashQuestion(b)));
    assert.ok(sb.raw.equals(b), 'the missed frame, byte for byte');
    assert.deepEqual(h.stats, { asked: 2, hits: 1, misses: 1, off: null });
    assert.equal(h.proxy.written, h.srv.state.got, 'written: the bytes the remote side got');
    // the local leg got exactly the responses it asked for, never a hash answer
    assert.equal(h.local.bytes(), HELLO_BACK + 24 + 16);
  } finally { await h.close(); }
});

test('frames cut into chunks of any size, and two SET_TENSORs back to back', async () => {
  for (const step of [1, 7, 297, 4096, 65_536]) {
    const x = setTensor(randomBytes(70_000));
    const y = setTensor(randomBytes(SMALL_MIN + 1));
    const z = setTensor(randomBytes(SMALL_MIN - 1));          // under SMALL_MIN: streams
    const cache = new Set([fnv1a64(dataOf(x))]);
    const h = await harness({ cache });
    try {
      await h.call(hello(), HELLO_BACK);
      h.push(Buffer.concat([x, y, z, msg(4, u64(9))]), step);
      await waitFor(() => h.srv.frames.length === 6, 5000, `six frames at step ${step}`);
      assert.deepEqual(cmds(h.srv.frames), [14, 7, 7, 6, 6, 4], `step ${step}`);
      assert.ok(h.srv.frames[3].raw.equals(y) && h.srv.frames[4].raw.equals(z), `step ${step}: in order, unchanged`);
      assert.deepEqual([h.stats.asked, h.stats.hits, h.stats.misses], [2, 1, 1]);
    } finally { await h.close(); }
  }
  // both hit, both miss
  for (const hit of [true, false]) {
    const p = setTensor(randomBytes(80_000));
    const q = setTensor(randomBytes(90_000));
    const h = await harness({ cache: new Set(hit ? [fnv1a64(dataOf(p)), fnv1a64(dataOf(q))] : []) });
    try {
      await h.call(hello(), HELLO_BACK);
      h.push(Buffer.concat([p, q]));
      await h.call(msg(15), 12);
      assert.deepEqual(cmds(h.srv.frames), hit ? [14, 7, 7, 15] : [14, 7, 6, 7, 6, 15]);
    } finally { await h.close(); }
  }
});

test('the bounds: exactly SMALL_MIN and 10 MB are asked for; over 10 MB streams through unbuffered; a set cache_flag is not rewritten', async () => {
  const h = await harness();
  try {
    await h.call(hello(), HELLO_BACK);
    const top = setTensor(randomBytes(REWRITE_MAX));
    const low = setTensor(randomBytes(SMALL_MIN));
    h.push(top, 65_536);
    h.push(low);
    await h.call(msg(15), 12);
    assert.deepEqual(cmds(h.srv.frames), [14, 7, 6, 7, 6, 15]);
    assert.ok(h.proxy.peak <= top.length + 65_536, `peak ${h.proxy.peak}`);
    // a frame over 10 MB: llama.cpp asked by hash itself; it streams, the server has bytes long before its end
    const over = setTensor(randomBytes(REWRITE_MAX + 1), 1);
    const peak0 = h.proxy.peak;
    const before = h.srv.state.got;
    h.push(over.subarray(0, 5_000_000), 65_536);
    await waitFor(() => h.srv.state.got >= before + 5_000_000, 5000, 'the first half on the server');
    h.push(over.subarray(5_000_000), 65_536);
    const flagged = setTensor(randomBytes(100_000), 1);
    h.push(flagged, 100);
    await h.call(msg(15), 12);
    assert.deepEqual(cmds(h.srv.frames).slice(6), [6, 6, 15]);
    assert.ok(h.srv.frames[6].raw.equals(over) && h.srv.frames[7].raw.equals(flagged));
    assert.equal(h.proxy.peak, peak0, 'the frame over 10 MB was never held');
    assert.deepEqual([h.stats.asked, h.stats.misses], [2, 2]);
  } finally { await h.close(); }
});

test('raw after the first GRAPH_COMPUTE or GRAPH_RECOMPUTE: later SET_TENSORs pay no round trip', async () => {
  for (const g of [RPC.GRAPH_COMPUTE, RPC.GRAPH_RECOMPUTE]) {
    const h = await harness();
    try {
      await h.call(hello(), HELLO_BACK);
      const before = setTensor(randomBytes(70_000));
      const after = setTensor(randomBytes(70_000));
      h.push(Buffer.concat([before, msg(g, randomBytes(g === RPC.GRAPH_COMPUTE ? 500 : 4)), after]));
      await h.call(getTensor(1000), 1008);  // raw now: the response is still passed whole
      assert.deepEqual(cmds(h.srv.frames), [14, 7, 6, g, 6, 8]);
      assert.ok(h.srv.frames[4].raw.equals(after));
      assert.equal(h.stats.asked, 1);
      assert.equal(h.stats.off, null, 'a graph is the normal end of the load, not a problem');
      assert.match(h.proxy.rawWhy ?? '', /graph/);
    } finally { await h.close(); }
  }
});

test('raw after a HELLO answer with caps that are not all zero', async () => {
  const caps = Buffer.alloc(24); caps[23] = 1;
  const h = await harness({ caps });
  try {
    await h.call(hello(), HELLO_BACK);
    h.push(setTensor(randomBytes(70_000)));
    await h.call(msg(15), 12);
    assert.deepEqual(cmds(h.srv.frames), [14, 6, 15]);
    assert.equal(h.stats.asked, 0);
    assert.match(h.stats.off ?? '', /caps/);
  } finally { await h.close(); }
});

test('a HELLO answer of another size is passed on and never kept: the worker does not choose how much memory this side takes', async () => {
  // 2^52 bytes announced: allocating it would throw inside the socket's data handler
  const huge = Buffer.alloc(8); huge.writeBigUInt64LE(1n << 52n);
  const h = await harness({ hello: Buffer.concat([huge, Buffer.from([1, 2, 3])]) });
  try {
    await h.call(hello(), 11);
    assert.ok(h.local.buf().equals(Buffer.concat([huge, Buffer.from([1, 2, 3])])));
    assert.equal(h.ended(), false);
  } finally { await h.close(); }
  // a whole one of 27 bytes: raw from there on
  const h2 = await harness({ hello: Buffer.concat([u64(27), Buffer.alloc(27)]) });
  try {
    await h2.call(hello(), 35);
    h2.push(setTensor(randomBytes(70_000)));
    await h2.call(msg(15), 12);
    assert.deepEqual(cmds(h2.srv.frames), [14, 6, 15]);
    assert.match(h2.stats.off ?? '', /another size/);
  } finally { await h2.close(); }
});

test('raw after 8 misses in a row; a hit starts the count again', async () => {
  const h = await harness();
  try {
    await h.call(hello(), HELLO_BACK);
    const nine = Array.from({ length: RAW_AFTER_MISSES + 1 }, () => setTensor(randomBytes(SMALL_MIN)));
    h.push(Buffer.concat(nine));
    await h.call(msg(15), 12);
    assert.deepEqual(cmds(h.srv.frames), [14, ...Array.from({ length: RAW_AFTER_MISSES }, () => [7, 6]).flat(), 6, 15]);
    nine.forEach((f, i) => assert.ok(h.srv.frames[i === RAW_AFTER_MISSES ? 17 : 2 + 2 * i].raw.equals(f), `frame ${i}`));
    assert.deepEqual(h.stats, { asked: 8, hits: 0, misses: 8, off: '8 misses in a row' });
  } finally { await h.close(); }
  // 7 misses, a hit, 7 misses: never 8 in a row, every one asked
  const frames = Array.from({ length: 15 }, () => setTensor(randomBytes(SMALL_MIN)));
  const h2 = await harness({ cache: new Set([fnv1a64(dataOf(frames[7]))]) });
  try {
    await h2.call(hello(), HELLO_BACK);
    h2.push(Buffer.concat(frames));
    await h2.call(msg(15), 12);
    assert.deepEqual([h2.stats.asked, h2.stats.hits, h2.stats.misses, h2.stats.off], [15, 1, 14, null]);
  } finally { await h2.close(); }
});

test('the connection is cut on an answer of the wrong size, a wrong result byte, or 30 s of silence', async () => {
  for (const [answer, why] of [[Buffer.concat([u64(2), Buffer.from([1, 1])]), /size 2/], [Buffer.concat([u64(1), Buffer.from([2])]), /answer of 2/]] as const) {
    const h = await harness({ answer: () => answer });
    try {
      await h.call(hello(), HELLO_BACK);
      h.push(setTensor(randomBytes(70_000)));
      await waitFor(h.ended, 5000, 'the cut');
      assert.ok(h.local.d.destroyed && h.remote.destroyed);
      assert.match(h.stats.off ?? '', why);
      assert.equal(h.local.bytes(), HELLO_BACK, 'nothing of the answer reached llama-server');
    } finally { await h.close(); }
  }
  const started: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const timers: Timers = (fn, ms) => { const t = { fn, ms, cancelled: false }; started.push(t); return () => { t.cancelled = true; }; };
  // an answered question cancels its timer
  const ok = await harness({}, { timers });
  try {
    await ok.call(hello(), HELLO_BACK);
    ok.push(setTensor(randomBytes(70_000)));
    await ok.call(msg(15), 12);
    assert.deepEqual(started.map((t) => [t.ms, t.cancelled]), [[ANSWER_MS, true]]);
  } finally { await ok.close(); }
  started.length = 0;
  const h = await harness({ answer: () => null }, { timers });
  try {
    await h.call(hello(), HELLO_BACK);
    h.push(setTensor(randomBytes(70_000)));
    await waitFor(() => started.length === 1, 5000, 'the timer');
    assert.equal(started[0].ms, 30_000);
    assert.equal(h.ended(), false);
    started[0].fn();
    await waitFor(h.ended, 5000, 'the cut');
    assert.match(h.stats.off ?? '', /no answer .* 30 s/);
  } finally { await h.close(); }
});

test('backpressure: the local leg is not read while the remote side needs a drain, and the remote one not while the local does', async () => {
  const local = memLeg();
  const remote = memLeg();
  const proxy = new RpcHashProxy(local.d, remote.d, {});
  const run = proxy.run();
  try {
    remote.hold();
    const one = Buffer.concat([msg(5, randomBytes(50_000)), msg(5, randomBytes(50_000))]);
    local.d.push(one);
    await tick(); await tick();
    assert.equal(proxy.written, one.length);
    assert.ok(local.d.isPaused(), 'the local leg is paused');
    const two = msg(5, randomBytes(30_000));
    local.d.push(two);
    await tick(); await tick();
    assert.equal(proxy.written, one.length, 'nothing more was read');
    remote.release();
    await waitFor(() => proxy.written === one.length + two.length, 5000, 'the rest after the drain');
    // the other way: a GET_TENSOR response while llama-server reads slowly
    local.hold();
    local.d.push(getTensor(200_000));
    await tick();
    remote.d.push(Buffer.concat([u64(200_000), Buffer.alloc(200_000, 1)]));
    await tick(); await tick();
    assert.ok(remote.d.isPaused(), 'the remote leg is paused');
    local.release();
    await waitFor(() => !remote.d.isPaused(), 5000, 'the remote leg going on');
  } finally { local.d.destroy(); remote.d.destroy(); await run; }
});

test('memory: at most one held frame and 64 KB, a 10 MB frame in 64 KB chunks with frames after it', async () => {
  const h = await harness();
  try {
    await h.call(hello(), HELLO_BACK);
    const big = setTensor(randomBytes(REWRITE_MAX));
    const tail = Buffer.concat([msg(5, randomBytes(9)), msg(4, u64(1)), setTensor(randomBytes(SMALL_MIN - 1))]);
    const all = Buffer.concat([big, tail]);
    h.push(all, 65_536);
    await h.call(msg(15), 12);
    assert.deepEqual(cmds(h.srv.frames), [14, 7, 6, 5, 4, 6, 15]);
    assert.ok(h.proxy.peak > REWRITE_MAX, 'the frame was held');
    assert.ok(h.proxy.peak <= big.length + 65_536, `peak ${h.proxy.peak} over one frame + 64 KB`);
    assert.ok(Buffer.concat(h.srv.frames.slice(2, 6).map((f) => f.raw)).equals(all), 'in order, unchanged');
  } finally { await h.close(); }
});

test('a response is owed for every command that has one: a SET_TENSOR while it is owed is not rewritten', async () => {
  const back: Record<number, number> = { 0: 24, 1: 16, 2: 16, 3: 16, 7: 9, 8: 8 + 3000, 9: 9, 11: 24, 13: 16, 15: 12 };
  // the list written out (HELLO is the first message, above), not read from RPC_RESPONDS
  for (const cmd of [0, 1, 2, 3, 7, 8, 9, 11, 13, 15]) {
    const h = await harness({ delayMs: 60 });
    try {
      await h.call(hello(), HELLO_BACK);
      const ask = cmd === 8 ? getTensor(3000) : cmd === 7 ? msg(7, randomBytes(HASH_REQ_BYTES)) : msg(cmd, randomBytes(40));
      const during = setTensor(randomBytes(70_000));
      const after = setTensor(randomBytes(70_000));
      const got = h.local.bytes();
      h.push(Buffer.concat([ask, during]));      // `during` comes while the answer is owed
      await waitFor(() => h.local.bytes() >= got + back[cmd], 5000, `the answer to ${cmd}`);
      await tick();
      h.push(after);
      await h.call(msg(4, u64(1)), 0);
      await waitFor(() => h.srv.frames.length === 6, 5000, `six frames for ${cmd}`);
      assert.deepEqual(cmds(h.srv.frames), [14, cmd, 6, 7, 6, 4], `cmd ${cmd}`);
      assert.ok(h.srv.frames[2].raw.equals(during), `cmd ${cmd}: the owed-time frame went as it was`);
      assert.equal(h.local.bytes(), HELLO_BACK + back[cmd], `cmd ${cmd}: the response passed whole`);
    } finally { await h.close(); }
  }
  // the commands without a response owe nothing: the next SET_TENSOR is asked for at once
  for (const cmd of [4, 5, 12, 17]) {
    const h = await harness({ delayMs: 60 });
    try {
      await h.call(hello(), HELLO_BACK);
      h.push(Buffer.concat([msg(cmd, randomBytes(40)), setTensor(randomBytes(70_000))]));
      await waitFor(() => h.srv.frames.length === 4, 5000, `four frames for ${cmd}`);
      assert.deepEqual(cmds(h.srv.frames), [14, cmd, 7, 6], `cmd ${cmd}`);
    } finally { await h.close(); }
  }
});

test('KULA_RPC_REWRITE=0 is the kill switch', () => {
  assert.equal(KILL_SWITCH, 'KULA_RPC_REWRITE');
  assert.equal(rewriteAllowed({}), true);
  assert.equal(rewriteAllowed({ KULA_RPC_REWRITE: '1' }), true);
  assert.equal(rewriteAllowed({ KULA_RPC_REWRITE: '0' }), false);
});

// ---- the numbers against llama.cpp's source (b11157), when it is on this computer ----
const SRC_CANDIDATES = [
  '../../../../../.llama/llama.cpp-b11157/ggml/',        // a worktree of the checkout
  '../../.llama/llama.cpp-b11157/ggml/',                 // the checkout itself
  '../../app/modules/kula-llama/android/src/main/cpp/llama.cpp/ggml/',
].map((p) => fileURLToPath(new URL(p, import.meta.url)));
const SRC = SRC_CANDIDATES.find((p) => fs.existsSync(`${p}src/ggml-rpc/ggml-rpc.cpp`));
const structFields = (text: string, name: string): string[] => {
  const at = text.indexOf(`struct ${name} {`);
  assert.ok(at >= 0, `struct ${name}`);
  return text.slice(text.indexOf('{', at) + 1, text.indexOf('};', at)).split('\n').map((l) => l.replace(/\/\/.*$/, '').trim()).filter(Boolean);
};
test('the protocol numbers match llama.cpp\'s source', { skip: SRC ? false : 'llama.cpp source not here' }, () => {
  const rpc = fs.readFileSync(`${SRC}src/ggml-rpc/ggml-rpc.cpp`, 'utf8');
  const start = rpc.search(/enum rpc_cmd \{/);
  const cmdNames = rpc.slice(rpc.indexOf('{', start) + 1, rpc.indexOf('}', start)).split('\n').map((l) => l.replace(/\/\/.*$/, '').replace(/[=,].*$/, '').trim()).filter(Boolean);
  const num = (n: string) => cmdNames.indexOf(`RPC_CMD_${n}`);
  assert.deepEqual([num('SET_TENSOR'), num('SET_TENSOR_HASH'), num('GRAPH_COMPUTE'), num('HELLO'), num('GRAPH_RECOMPUTE')], [RPC.SET_TENSOR, RPC.SET_TENSOR_HASH, RPC.GRAPH_COMPUTE, RPC.HELLO, RPC.GRAPH_RECOMPUTE]);
  // the commands the server answers: each case of rpc_serve_client's switch that calls send_msg,
  // and HELLO, answered before the loop
  const loop = rpc.slice(rpc.indexOf('switch (cmd) {', rpc.indexOf('rsp.conn_caps')));
  const cases = loop.split(/case RPC_CMD_/).slice(1).map((c) => ({ name: c.slice(0, c.indexOf(':')), sends: /send_msg\(/.test(c.slice(0, c.indexOf('break;') >= 0 ? c.indexOf('break;') : c.length)) }));
  assert.equal(cases.length, num('NONE'), 'every command before NONE (0..17) has a case');
  assert.equal(num('NONE'), 18);
  const answered = cases.filter((c) => c.sends).map((c) => num(c.name));
  answered.push(num('HELLO'));
  assert.match(rpc, /server\.hello\(rsp\);[\s\S]{0,200}send_msg\(sock, &rsp, sizeof\(rsp\)\)/);
  assert.deepEqual(answered.sort((a, b) => a - b), [...RPC_RESPONDS]);
  // framing: a request | cmd | u64 size | data |, a response | u64 size | data |
  assert.match(rpc, /RPC request : \| rpc_cmd \(1 byte\) \| request_size \(8 bytes\) \| request_data \(request_size bytes\) \|/);
  assert.match(rpc, /RPC response: \| response_size \(8 bytes\) \| response_data \(response_size bytes\) \|/);
  assert.match(rpc, /static bool send_msg\(socket_ptr sock, const void \* msg, size_t msg_size\) \{\s*if \(!sock->send_data\(&msg_size, sizeof\(msg_size\)\)\)/);
  // set_tensor: | rpc_tensor | cache_flag (1 byte) | offset (8 bytes) | data |: flag at 296, data at 305
  assert.match(rpc, /serialization format: \| rpc_tensor \| cache_flag \(1 byte\) \| offset \(8 bytes\) \| data \(size bytes\) \|/);
  assert.equal(SET_TENSOR_FLAG_AT, RPC_TENSOR_BYTES);
  assert.equal(SET_TENSOR_DATA_AT, RPC_TENSOR_BYTES + 1 + 8);
  // the hash question and its answer
  assert.deepEqual(structFields(rpc, 'rpc_msg_set_tensor_hash_req'), ['rpc_tensor tensor;', 'uint64_t offset;', 'uint64_t hash;']);
  assert.equal(HASH_REQ_BYTES, RPC_TENSOR_BYTES + 8 + 8);
  assert.deepEqual(structFields(rpc, 'rpc_msg_set_tensor_hash_rsp'), ['uint8_t result;']);
  assert.equal(HASH_ANSWER_BYTES, 8 + 1);
  assert.match(rpc, /response\.result = 0;\s*return true;/);
  assert.match(rpc, /response\.result = 1;\s*return true;/);
  // HELLO's answer: major, minor, patch, padding, then the caps
  assert.deepEqual(structFields(rpc, 'rpc_msg_hello_rsp'), ['uint8_t major;', 'uint8_t minor;', 'uint8_t patch;', 'uint8_t padding;', 'uint8_t conn_caps[RPC_CONN_CAPS_SIZE];']);
  assert.equal(HELLO_CAPS_AT, 4);
  assert.match(fs.readFileSync(`${SRC}src/ggml-rpc/transport.h`, 'utf8'), /RPC_CONN_CAPS_SIZE = 24;/);
  assert.equal(HELLO_RSP_BYTES, 4 + 24);
  // the client asks by hash itself only over 10 MB; the hash is FNV-1a 64 with these constants
  assert.match(rpc, /const size_t HASH_THRESHOLD = 10 \* 1024 \* 1024;/);
  assert.match(rpc, /return size > HASH_THRESHOLD && tensor->buffer->usage == GGML_BACKEND_BUFFER_USAGE_WEIGHTS;/);
  assert.equal(REWRITE_MAX, HASH_THRESHOLD);
  assert.match(rpc, /uint64_t hash = 0xcbf29ce484222325ULL/);
  assert.match(rpc, /const uint64_t fnv_prime = 0x100000001b3ULL;/);
  assert.match(rpc, /request->hash = fnv_hash\(\(const uint8_t\*\)data, size\);/);
  // one dispatcher thread: send, and for a command with output read the whole answer before the next
  assert.match(rpc, /if \(msg_ptr->output\) \{\s*bool status = send_rpc_cmd\(sock, msg_ptr->cmd, msg_ptr->input\.get\(\), msg_ptr->input_size, msg_ptr->output, msg_ptr->output_size\);/);
});

// ---- the Tunnel: { rewrite } on the rpc channel, through a gate with its rpc guard ----
async function tunnelRun(opts: { rewrite?: boolean } | undefined, env?: string) {
  const a = setTensor(randomBytes(100_000));
  const b = setTensor(randomBytes(200_000));
  const srv = fakeServer({ cache: new Set([fnv1a64(dataOf(a))]) });
  const port = await srv.ready;
  const gate = await startGateServer({ port: 0, host: '127.0.0.1', secret: 's', rpcGuard: true, targets: () => port });
  const saved = process.env[KILL_SWITCH];
  if (env !== undefined) process.env[KILL_SWITCH] = env;
  const tunnel = opts ? new Tunnel('127.0.0.1', gate.port, 's', 'rpc', null, opts) : new Tunnel('127.0.0.1', gate.port, 's', 'rpc');
  if (env !== undefined) { if (saved === undefined) delete process.env[KILL_SWITCH]; else process.env[KILL_SWITCH] = saved; }
  const lp = await tunnel.listen();
  const c = net.connect(lp, '127.0.0.1');
  c.on('error', () => {});
  await new Promise((r) => c.once('connect', r));
  let got = 0;
  c.on('data', (d: Buffer) => { got += d.length; });
  const wrote = { n: 0 };
  const send = (f: Buffer) => { wrote.n += f.length; c.write(f); };
  send(hello());
  await waitFor(() => got >= HELLO_BACK);
  send(a); send(b);
  send(msg(1, Buffer.alloc(4)));
  await waitFor(() => got >= HELLO_BACK + 16);
  return { srv, gate, tunnel, c, a, b, wrote, got: () => got, close: async () => { c.destroy(); await tunnel.close(); await gate.close(); srv.close(); } };
}

test('Tunnel with { rewrite: true }: sent() is the bytes written to the remote side, rewriteStats() counts; Tunnel.over takes the option too', async () => {
  const t = await tunnelRun({ rewrite: true });
  try {
    assert.equal(t.tunnel.rewrite, true);
    assert.deepEqual(cmds(t.srv.frames), [14, 7, 7, 6, 1]);
    assert.ok(t.srv.frames[3].raw.equals(t.b), 'the miss arrived as sent');
    assert.deepEqual(t.tunnel.rewriteStats(), { asked: 2, hits: 1, misses: 1, off: null });
    assert.equal(t.tunnel.sent(), t.srv.state.got, 'sent: what the remote side was given');
    assert.equal(t.tunnel.sent(), t.wrote.n - t.a.length + 2 * (9 + HASH_REQ_BYTES));
    assert.equal(t.tunnel.received(), t.got());
    const open = (t.tunnel as unknown as { open: Set<net.Socket> }).open;
    t.c.destroy();
    await waitFor(() => open.size === 0);
    assert.equal(t.tunnel.sent(), t.srv.state.got, 'a closed connection still counts');
  } finally { await t.close(); }
  const over = Tunnel.over(async () => net.connect(1, '127.0.0.1'), 's', 'rpc', null, { rewrite: true });
  assert.equal(over.rewrite, true);
  assert.equal(Tunnel.over(async () => net.connect(1, '127.0.0.1'), 's', 'api', null, { rewrite: true }).rewrite, false, 'only the rpc channel');
});

test('Tunnel without rewrite, or with KULA_RPC_REWRITE=0: the plain pipe and today\'s counters', async () => {
  for (const [opts, env, off] of [[undefined, undefined, 'not asked'], [{ rewrite: false }, undefined, 'not asked'], [{ rewrite: true }, '0', 'KULA_RPC_REWRITE=0']] as const) {
    const t = await tunnelRun(opts, env);
    try {
      assert.equal(t.tunnel.rewrite, false);
      assert.deepEqual(cmds(t.srv.frames), [14, 6, 6, 1]);
      assert.deepEqual(t.tunnel.rewriteStats(), { asked: 0, hits: 0, misses: 0, off });
      const [local] = [...(t.tunnel as unknown as { open: Set<net.Socket> }).open];
      assert.equal(t.tunnel.sent(), local.bytesRead);
      assert.equal(t.tunnel.sent(), t.wrote.n);
      assert.equal(t.tunnel.received(), local.bytesWritten);
    } finally { await t.close(); }
  }
});

test('the hash bound is the cache\'s: SMALL_MIN 64 KB, REWRITE_MAX the 10 MB llama.cpp asks above', () => {
  assert.equal(SMALL_MIN, 65_536);
  assert.equal(REWRITE_MAX, 10_485_760);
  assert.equal(HASH_THRESHOLD, REWRITE_MAX);
});
