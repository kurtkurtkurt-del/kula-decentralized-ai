// The rpc cache (rpccache.ts) on small synthetic gguf files: FNV-1a 64 against its vectors and a
// BigInt reference, exact tensor sizes (ggml_nbytes) with the padded self-check, and fillCache:
// only tensors over 10 MB in the hinted blocks ±1, temp then rename, a piece that changed under
// the index written again, a short disk skipped and said, the sweep, and the null paths.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { readGguf, ggmlNbytes, GGML_TYPE_SIZE } from '../src/gguf.ts';
import {
  fnv1a64, fillCache, sweepCache, readIndex, indexFile, piecesDir, blockSet, blockHintProblem, sha256Cached,
  bigTensors, predictWire, hintsOutput,
  HASH_THRESHOLD, KEEP_FREE_BYTES, UNUSED_MS, SMALL_MIN, PROTOCOL_BYTES,
} from '../src/rpccache.ts';
import { startApiServer } from '../src/api.ts';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'kula-rpccache-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// ---- a gguf v3 writer: tensors in order, each one's data `gap` bytes (padded to 32 but the last) ----
type T = { name: string; type: number; dims: number[]; gap?: number; data?: Buffer };
const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const u64 = (v: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
const pad32 = (n: number) => Math.ceil(n / 32) * 32;
function writeGguf(file: string, tensors: T[], blocks = 4): Buffer[] {
  const kvs = [
    Buffer.concat([str('general.architecture'), u32(8), str('toy')]),
    Buffer.concat([str('toy.block_count'), u32(4), u32(blocks)]),
    Buffer.concat([str('general.alignment'), u32(4), u32(32)]),
  ];
  let off = 0;
  const datas: Buffer[] = [];
  const infos = tensors.map((t, i) => {
    const exact = ggmlNbytes(t.type, t.dims) ?? 0;
    const gap = t.gap ?? (i + 1 === tensors.length ? exact : pad32(exact));
    const data = t.data ?? randomBytes(gap);
    datas.push(data.subarray(0, gap));
    const b = Buffer.concat([str(t.name), u32(t.dims.length), ...t.dims.map(u64), u32(t.type), u64(off)]);
    off += gap;
    return b;
  });
  const head = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(tensors.length), u64(kvs.length), ...kvs, ...infos]);
  const fd = fs.openSync(file, 'w');
  fs.writeSync(fd, head);
  fs.writeSync(fd, Buffer.alloc(pad32(head.length) - head.length));
  for (const d of datas) fs.writeSync(fd, d);
  fs.closeSync(fd);
  return datas;
}

// FNV-1a 64 the plain way, for checking the two-halves one
function fnvRef(buf: Uint8Array, h = 0xcbf29ce484222325n): bigint {
  for (const b of buf) { h ^= BigInt(b); h = (h * 0x100000001b3n) & 0xffffffffffffffffn; }
  return h;
}

// the model the fill tests share: five blocks, one tensor over the threshold in each, one at
// exactly the threshold (it crosses the wire: the client hashes only above it), small ones, and a
// big tensor outside the blocks
const OVER = HASH_THRESHOLD + 1; // I8: one byte per element
const MODEL = path.join(TMP, 'toy-I8.gguf');
const MODEL_TENSORS: T[] = [
  { name: 'token_embd.weight', type: 24, dims: [OVER] },
  ...[0, 1, 2, 3, 4].flatMap((b): T[] => [
    { name: `blk.${b}.ffn_up.weight`, type: 24, dims: [OVER] },
    { name: `blk.${b}.attn_q.weight`, type: 0, dims: [64, 4] },
    ...(b === 2 ? [{ name: 'blk.2.ffn_gate.weight', type: 0, dims: [HASH_THRESHOLD / 4] }] : []),
  ]),
  { name: 'output_norm.weight', type: 0, dims: [64] },
];
const DATA = writeGguf(MODEL, MODEL_TENSORS, 5);
const SHA = createHash('sha256').update(fs.readFileSync(MODEL)).digest('hex');
const dataOf = (name: string): Buffer => { const i = MODEL_TENSORS.findIndex((t) => t.name === name); return DATA[i].subarray(0, ggmlNbytes(MODEL_TENSORS[i].type, MODEL_TENSORS[i].dims)!); };
const pieceNames = (root: string) => { try { return fs.readdirSync(piecesDir(root)).filter((n) => /^[0-9a-f]{16}$/.test(n)).sort(); } catch { return []; } };
const tmpNames = (root: string) => { try { return fs.readdirSync(piecesDir(root)).filter((n) => n.startsWith('.tmp-')); } catch { return []; } };
const freshRoot = () => fs.mkdtempSync(path.join(TMP, 'cache-'));
const plenty = () => 1e15;

test('fnv1a64: the reference vectors, and a buffer in chunks with the seed carried', () => {
  assert.equal(fnv1a64(Buffer.from('')), 'cbf29ce484222325');
  assert.equal(fnv1a64(Buffer.from('a')), 'af63dc4c8601ec8c');
  assert.equal(fnv1a64(Buffer.from('foobar')), '85944171f73967e8');
  const buf = randomBytes(100_003);
  const whole = fnv1a64(buf);
  assert.equal(whole, fnvRef(buf).toString(16).padStart(16, '0'));
  for (const step of [1, 7, 4096, 65_536, 99_999]) {
    let h: string | undefined;
    for (let i = 0; i < buf.length; i += step) h = fnv1a64(buf.subarray(i, i + step), h);
    assert.equal(h, whole, `chunks of ${step}`);
  }
  // high bytes and long runs of 0xff carry through both halves
  const ff = Buffer.alloc(10_000, 0xff);
  assert.equal(fnv1a64(ff), fnvRef(ff).toString(16).padStart(16, '0'));
  assert.throws(() => fnv1a64(buf, 'xyz'));
});

test('exact byte counts (ggml_nbytes) for the catalog models\' tensor types', () => {
  // the real Qwen3-1.7B Q8_0 table (T1): attn_k [2048, 1024] and ffn [2048, 6144]
  assert.equal(ggmlNbytes(8, [2048, 1024]), 2_228_224);
  assert.equal(ggmlNbytes(8, [6144, 2048]), 13_369_344);
  assert.equal(ggmlNbytes(8, [2048, 151936]), 330_612_736);
  assert.equal(ggmlNbytes(0, [2048]), 8192);           // F32
  assert.equal(ggmlNbytes(1, [128, 8]), 2048);         // F16
  assert.equal(ggmlNbytes(30, [128, 8]), 2048);        // BF16
  assert.equal(ggmlNbytes(12, [2048, 2048]), 2048 / 256 * 144 * 2048); // Q4_K
  assert.equal(ggmlNbytes(14, [2048, 151936]), 2048 / 256 * 210 * 151936); // Q6_K
  assert.equal(ggmlNbytes(13, [256, 3]), 176 * 3);     // Q5_K
  assert.equal(ggmlNbytes(6, [32, 2]), 44);            // Q5_0
  assert.equal(ggmlNbytes(2, [64]), 36);               // Q4_0
  assert.equal(ggmlNbytes(3, [64]), 40);               // Q4_1
  assert.equal(ggmlNbytes(10, [256]), 84);             // Q2_K
  assert.equal(ggmlNbytes(11, [256]), 110);            // Q3_K
  assert.equal(ggmlNbytes(23, [256]), 136);            // IQ4_XS
  assert.equal(ggmlNbytes(39, [32, 4]), 17 * 4);       // MXFP4
  // not whole blocks, a type removed from ggml, an empty dim
  assert.equal(ggmlNbytes(12, [128, 2]), null);
  assert.equal(ggmlNbytes(4, [32]), null);
  assert.equal(GGML_TYPE_SIZE[4], undefined);
  assert.equal(ggmlNbytes(0, [0, 5]), 0);
});

test('readGguf gives dims, type and the exact count, and skips a tensor the self-check cannot size', () => {
  const file = path.join(TMP, 'check.gguf');
  writeGguf(file, [
    { name: 'a', type: 8, dims: [64, 3] },                  // 34 × 2 × 3 = 204, padded to 224
    { name: 'liar', type: 24, dims: [100], gap: 64 },       // says 100 bytes, has 64 before the next
    { name: 'gone', type: 4, dims: [32], gap: 32 },         // a removed type: no size
    { name: 'last', type: 0, dims: [5] },                   // the last one: 20 bytes, no padding after it
  ]);
  const { tensors, dataStart, align } = readGguf(file);
  assert.equal(align, 32);
  assert.equal(dataStart % 32, 0);
  const by = Object.fromEntries(tensors.map((t) => [t.name, t]));
  assert.deepEqual([by.a.dims, by.a.type, by.a.exact, by.a.bytes], [[64, 3], 8, 204, 224]);
  assert.equal(by.liar.exact, null);
  assert.equal(by.liar.bytes, 64);
  assert.equal(by.gone.exact, null);
  assert.deepEqual([by.last.exact, by.last.bytes], [20, 20]);
});

test('blocks: the hint plus and minus one, kept within the model; a bad hint is named', () => {
  assert.equal(blockSet(null, 28), null);
  assert.deepEqual([...blockSet({ from: 1, to: 12 }, 28)!].sort((a, b) => a - b), Array.from({ length: 14 }, (_, i) => i));
  assert.deepEqual([...blockSet([0, 27], 28)!].sort((a, b) => a - b), [0, 1, 26, 27]);
  assert.deepEqual([...blockSet([5])!].sort((a, b) => a - b), [4, 5, 6]);
  assert.equal(blockHintProblem(undefined), null);
  assert.equal(blockHintProblem([1, 2]), null);
  assert.equal(blockHintProblem({ from: 3, to: 9 }), null);
  assert.match(blockHintProblem({ from: 9, to: 3 }) ?? '', /from <= to/);
  assert.match(blockHintProblem([1, -2]) ?? '', /block numbers/);
  assert.match(blockHintProblem('0-5') ?? '', /blocks/);
});

test('fillCache writes only the tensors of at least SMALL_MIN of the hinted blocks plus and minus one, named by their FNV, with an index', async () => {
  const root = freshRoot();
  const r = await fillCache(MODEL, SHA, [2], { root, freeBytes: plenty });
  assert.equal(r.ok, true, r.message ?? '');
  // blocks 1, 2, 3: their ffn_up and blk.2.ffn_gate (exactly 10 MB: since D2 F1b the tunnel asks
  // for it by hash); not the attn_q (1 KB, under SMALL_MIN), not token_embd, not blocks 0 and 4
  const want = ['blk.1.ffn_up.weight', 'blk.2.ffn_gate.weight', 'blk.2.ffn_up.weight', 'blk.3.ffn_up.weight'];
  assert.deepEqual([r.tensors, r.written, r.pieces, r.kept, r.bytes], [4, 4, 4, 0, 3 * OVER + HASH_THRESHOLD]);
  const names = want.map((n) => fnvRef(dataOf(n)).toString(16).padStart(16, '0')).sort();
  assert.deepEqual(pieceNames(root), names);
  for (const n of want) {
    const h = fnvRef(dataOf(n)).toString(16).padStart(16, '0');
    assert.ok(fs.readFileSync(path.join(piecesDir(root), h)).equals(dataOf(n)), `${n}: the piece is the tensor's bytes`);
  }
  assert.deepEqual(tmpNames(root), [], 'no temp file left');
  const { index, problem } = readIndex(root);
  assert.equal(problem, null);
  const m = index.models[SHA];
  assert.equal(m.file, path.resolve(MODEL));
  assert.deepEqual(Object.values(m.pieces).map((p) => p.tensor).sort(), want);
  for (const [h, p] of Object.entries(m.pieces)) {
    assert.equal(p.bytes, p.tensor === 'blk.2.ffn_gate.weight' ? HASH_THRESHOLD : OVER);
    assert.equal(p.mtime, fs.statSync(path.join(piecesDir(root), h)).mtimeMs);
    assert.ok(p.lastUsed > 0);
  }
  // no hint: every block, still never token_embd
  const all = await fillCache(MODEL, SHA, null, { root, freeBytes: plenty });
  assert.deepEqual([all.tensors, all.written, all.kept], [6, 2, 4]);
  assert.equal(pieceNames(root).length, 6);
});

test('a stopped fill leaves no piece and no temp file: pieces appear only by rename', async () => {
  const root = freshRoot();
  const ac = new AbortController();
  let calls = 0;
  const r = await fillCache(MODEL, SHA, [0], { root, freeBytes: plenty, signal: ac.signal, onProgress: () => { if (++calls === 1) ac.abort(); } });
  assert.equal(r.ok, false);
  assert.match(r.message ?? '', /stopped/);
  // the first tensor was cut after its first 8 MB chunk: nothing of it under a hash name
  for (const n of pieceNames(root)) assert.equal(fs.statSync(path.join(piecesDir(root), n)).size, OVER);
  assert.deepEqual(tmpNames(root), []);
});

test('a piece whose size or mtime differs from the index is written again; the rest is kept', async () => {
  const root = freshRoot();
  await fillCache(MODEL, SHA, [0], { root, freeBytes: plenty });
  const names = pieceNames(root);
  assert.equal(names.length, 2);
  const [a, b] = names.map((n) => path.join(piecesDir(root), n));
  fs.truncateSync(a, 100);                       // size differs
  const old = new Date(Date.now() - 86_400_000);
  fs.utimesSync(b, old, old);                    // mtime differs, the bytes are the same
  const r = await fillCache(MODEL, SHA, [0], { root, freeBytes: plenty });
  assert.deepEqual([r.ok, r.written, r.kept], [true, 2, 0]);
  assert.equal(fs.statSync(a).size, OVER);
  assert.equal(readIndex(root).index.models[SHA].pieces[path.basename(b)].mtime, fs.statSync(b).mtimeMs);
  const again = await fillCache(MODEL, SHA, [0], { root, freeBytes: plenty });
  assert.deepEqual([again.written, again.kept], [0, 2]);
  // a piece file gone from under the index
  fs.rmSync(a);
  const back = await fillCache(MODEL, SHA, [0], { root, freeBytes: plenty });
  assert.deepEqual([back.written, back.kept], [1, 1]);
  assert.ok(fs.existsSync(a));
});

test('a disk that would keep less than 1 GB free: skipped, and said so', async () => {
  const root = freshRoot();
  const need = 3 * OVER + HASH_THRESHOLD; // blocks 1..3: three ffn_up and blk.2.ffn_gate
  const short = await fillCache(MODEL, SHA, [2], { root, freeBytes: () => need + KEEP_FREE_BYTES - 1 });
  assert.equal(short.ok, false);
  assert.equal(short.written, 0);
  assert.match(short.message ?? '', /not enough free disk for the rpc cache: 4 pieces/);
  assert.deepEqual(pieceNames(root), []);
  const enough = await fillCache(MODEL, SHA, [2], { root, freeBytes: () => need + KEEP_FREE_BYTES });
  assert.deepEqual([enough.ok, enough.written], [true, 4]);
});

test('the sweep: a gone gguf, a piece unused for 30 days, a piece nobody holds and a dead temp file go', async () => {
  const root = freshRoot();
  // a second model, filled, then its file removed
  const other = path.join(TMP, 'other.gguf');
  writeGguf(other, [{ name: 'blk.0.ffn_up.weight', type: 24, dims: [OVER] }], 1);
  const r2 = await fillCache(other, 'b'.repeat(64), null, { root, freeBytes: plenty });
  assert.equal(r2.written, 1);
  const otherPiece = pieceNames(root)[0];
  // the shared model, its blocks 0..1 a long time ago, block 4 now
  const t0 = Date.now();
  await fillCache(MODEL, SHA, { from: 0, to: 0 }, { root, freeBytes: plenty, now: () => t0 - UNUSED_MS - 1000 });
  const oldPieces = pieceNames(root).filter((n) => n !== otherPiece);
  assert.equal(oldPieces.length, 2);
  fs.rmSync(other);
  const stray = path.join(piecesDir(root), '0123456789abcdef');
  fs.writeFileSync(stray, 'x');
  const deadTmp = path.join(piecesDir(root), '.tmp-dead');
  fs.writeFileSync(deadTmp, 'x');
  const past = new Date(t0 - 2 * 3600_000);
  fs.utimesSync(deadTmp, past, past);
  const liveTmp = path.join(piecesDir(root), '.tmp-live');
  fs.writeFileSync(liveTmp, 'x');
  const r = await fillCache(MODEL, SHA, [4], { root, freeBytes: plenty });
  assert.equal(r.ok, true);
  assert.equal(r.swept, 4, 'the other model\'s piece, two unused pieces, the stray');
  const left = pieceNames(root);
  assert.equal(left.length, 2, 'blocks 3 and 4');
  for (const n of [otherPiece, ...oldPieces, '0123456789abcdef']) assert.ok(!left.includes(n), `${n} swept`);
  assert.ok(!fs.existsSync(deadTmp));
  assert.ok(fs.existsSync(liveTmp), 'a temp file a running fill may own stays');
  const idx = readIndex(root).index;
  assert.equal(idx.models['b'.repeat(64)], undefined);
  assert.deepEqual(Object.values(idx.models[SHA].pieces).map((p) => p.tensor).sort(), ['blk.3.ffn_up.weight', 'blk.4.ffn_up.weight']);
  // sweepCache on its own, later: everything unused for 30 days
  const s = await sweepCache({ root, now: () => Date.now() + UNUSED_MS + 60_000 });
  assert.equal(s.removed, 2);
  assert.deepEqual(pieceNames(root), []);
});

test('null paths: no block tensors, a missing file, an unreadable index, a read-only home: a message, no throw', async () => {
  const root = freshRoot();
  const flat = path.join(TMP, 'flat.gguf');
  writeGguf(flat, [{ name: 'token_embd.weight', type: 24, dims: [OVER] }, { name: 'output.weight', type: 0, dims: [8] }], 0);
  const r1 = await fillCache(flat, 'c'.repeat(64), null, { root, freeBytes: plenty });
  assert.equal(r1.ok, true);
  assert.equal(r1.pieces, 0);
  assert.match(r1.message ?? '', /no block tensors/);
  assert.deepEqual(pieceNames(root), []);

  const r2 = await fillCache(path.join(TMP, 'nope.gguf'), 'c'.repeat(64), null, { root, freeBytes: plenty });
  assert.equal(r2.ok, false);
  assert.match(r2.message ?? '', /cannot read nope\.gguf/);

  const notGguf = path.join(TMP, 'not.gguf');
  fs.writeFileSync(notGguf, 'hello');
  const r3 = await fillCache(notGguf, 'c'.repeat(64), null, { root, freeBytes: plenty });
  assert.equal(r3.ok, false);
  assert.match(r3.message ?? '', /cannot read not\.gguf/);

  // small tensors only in the blocks (under SMALL_MIN): nothing to cache, every tensor crosses
  const small = path.join(TMP, 'small.gguf');
  writeGguf(small, [{ name: 'blk.0.attn_q.weight', type: 0, dims: [64] }], 1);
  const r4 = await fillCache(small, 'c'.repeat(64), null, { root, freeBytes: plenty });
  assert.equal(r4.ok, true);
  assert.match(r4.message ?? '', /no tensor of 64 KB or more/);

  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(indexFile(root), '{ not json');
  const r5 = await fillCache(MODEL, SHA, [0], { root, freeBytes: plenty });
  assert.equal(r5.ok, true);
  assert.equal(r5.written, 2);
  assert.match(r5.message ?? '', /index .* could not be read/);
  assert.equal(readIndex(root).problem, null, 'a good index was written in its place');

  const ro = fs.mkdtempSync(path.join(TMP, 'ro-'));
  fs.chmodSync(ro, 0o555);
  try {
    const r6 = await fillCache(MODEL, SHA, [0], { root: path.join(ro, 'rpc-cache'), freeBytes: plenty });
    assert.equal(r6.ok, false);
    assert.match(r6.message ?? '', /cannot write the rpc cache at/);
    const s = await sweepCache({ root: path.join(ro, 'rpc-cache') });
    assert.equal(s.removed, 0);
  } finally {
    fs.chmodSync(ro, 0o755);
  }
});

// ---- D2 F1b: the small pieces ----
// six blocks; in each one tensor of exactly SMALL_MIN (F32 [16384]) and one 4 bytes under it; an
// output.weight of SMALL_MIN, an output_norm under it, a token_embd of SMALL_MIN
const SMALL_MODEL = path.join(TMP, 'small-pieces.gguf');
const SMALL_TENSORS: T[] = [
  { name: 'token_embd.weight', type: 0, dims: [SMALL_MIN / 4] },
  ...[0, 1, 2, 3, 4, 5].flatMap((b): T[] => [
    { name: `blk.${b}.attn_k.weight`, type: 0, dims: [SMALL_MIN / 4] },
    { name: `blk.${b}.attn_norm.weight`, type: 0, dims: [SMALL_MIN / 4 - 1] },
  ]),
  { name: 'output.weight', type: 0, dims: [SMALL_MIN / 4] },
  { name: 'output_norm.weight', type: 0, dims: [SMALL_MIN / 4 - 1] },
];
const SMALL_DATA = writeGguf(SMALL_MODEL, SMALL_TENSORS, 6);
const SMALL_SHA = createHash('sha256').update(fs.readFileSync(SMALL_MODEL)).digest('hex');
const smallPiece = (name: string): string => {
  const i = SMALL_TENSORS.findIndex((t) => t.name === name);
  return fnvRef(SMALL_DATA[i].subarray(0, ggmlNbytes(SMALL_TENSORS[i].type, SMALL_TENSORS[i].dims)!)).toString(16).padStart(16, '0');
};
const indexed = (root: string, sha: string) => Object.values(readIndex(root).index.models[sha]?.pieces ?? {}).map((p) => p.tensor).sort();

test('the fill writes every block tensor of at least SMALL_MIN in the hinted blocks ±1, the output tensors when the hint says so, nothing below', async () => {
  assert.equal(SMALL_MIN, 65536);
  const root = freshRoot();
  const r = await fillCache(SMALL_MODEL, SMALL_SHA, { from: 2, to: 3 }, { root, freeBytes: plenty });
  assert.equal(r.ok, true, r.message ?? '');
  assert.deepEqual(indexed(root, SMALL_SHA), [1, 2, 3, 4].map((b) => `blk.${b}.attn_k.weight`));
  assert.deepEqual([r.tensors, r.written, r.bytes], [4, 4, 4 * SMALL_MIN]);
  for (const b of [1, 2, 3, 4]) assert.ok(pieceNames(root).includes(smallPiece(`blk.${b}.attn_k.weight`)));
  // nothing under SMALL_MIN, nothing of blocks 0 and 5, no output without the hint
  for (const n of ['blk.2.attn_norm.weight', 'blk.0.attn_k.weight', 'blk.5.attn_k.weight', 'output.weight', 'token_embd.weight']) {
    assert.ok(!pieceNames(root).includes(smallPiece(n)), `${n} is not written`);
  }
  // the worker holds the output slot: output.weight too (not output_norm, under SMALL_MIN; not token_embd)
  const o = await fillCache(SMALL_MODEL, SMALL_SHA, { from: 2, to: 3, output: true }, { root, freeBytes: plenty });
  assert.deepEqual([o.ok, o.tensors, o.written, o.kept], [true, 5, 1, 4]);
  assert.ok(pieceNames(root).includes(smallPiece('output.weight')));
  assert.ok(!pieceNames(root).includes(smallPiece('output_norm.weight')));
  assert.ok(!pieceNames(root).includes(smallPiece('token_embd.weight')));
  // the list form has no output flag; a bad flag is named
  assert.equal(blockHintProblem({ from: 1, to: 2, output: true }), null);
  assert.match(blockHintProblem({ from: 1, to: 2, output: 'yes' }) ?? '', /output/);
  assert.equal(hintsOutput([1, 2]), false);
  // tied embeddings (no output.weight): the output comes from token_embd, so it is written
  const tied = path.join(TMP, 'tied.gguf');
  const tiedData = writeGguf(tied, SMALL_TENSORS.filter((t) => t.name !== 'output.weight'), 6);
  const root2 = freshRoot();
  const t = await fillCache(tied, 'd'.repeat(64), { from: 0, to: 0, output: true }, { root: root2, freeBytes: plenty });
  assert.equal(t.ok, true, t.message ?? '');
  assert.deepEqual(indexed(root2, 'd'.repeat(64)), ['blk.0.attn_k.weight', 'blk.1.attn_k.weight', 'token_embd.weight']);
  assert.ok(pieceNames(root2).includes(fnvRef(tiedData[0].subarray(0, SMALL_MIN)).toString(16).padStart(16, '0')));
});

test('the predicted wire: the part\'s tensors without a piece (the hinted blocks as named) plus 2 MB', async () => {
  const root = freshRoot();
  const r = await fillCache(SMALL_MODEL, SMALL_SHA, { from: 2, to: 3, output: true }, { root, freeBytes: plenty });
  const under = SMALL_MIN - 4;
  // blocks 2 and 3 (no ±1): two attn_norm under SMALL_MIN; the output slot: output_norm
  assert.equal(PROTOCOL_BYTES, 2 * 1024 * 1024);
  assert.equal(r.wire, 3 * under + PROTOCOL_BYTES);
  // pieces that could not be written cross too: a short disk writes none
  const short = await fillCache(SMALL_MODEL, SMALL_SHA, { from: 2, to: 3 }, { root: freshRoot(), freeBytes: () => 0 });
  assert.equal(short.ok, false);
  assert.equal(short.wire, 2 * SMALL_MIN + 2 * under + PROTOCOL_BYTES);
  // pure: no hint is every block and no output
  const { tensors } = readGguf(SMALL_MODEL);
  assert.equal(predictWire(tensors, null, new Set()), 6 * (SMALL_MIN + under) + PROTOCOL_BYTES);
  assert.equal(predictWire(tensors, [0], new Set(['blk.0.attn_k.weight'])), under + PROTOCOL_BYTES);
});

test('POST /prepare\'s ready answer says small: true and the predicted wire', async () => {
  const dir = fs.mkdtempSync(path.join(TMP, 'w-'));
  const models = path.join(dir, 'models');
  fs.mkdirSync(models);
  fs.copyFileSync(SMALL_MODEL, path.join(models, 'small-pieces.gguf'));
  const api = await startApiServer({
    fromGate: () => true, mayFill: () => true, models, llama: null, allowPrivateUrls: true, cacheRoot: path.join(dir, 'rpc-cache'), freeBytes: () => 5e12,
    startBackend: async () => { throw new Error('the backend must not start'); },
  });
  try {
    const res = await fetch(`http://127.0.0.1:${api.port}/prepare`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'small-pieces.gguf', sha256: SMALL_SHA, size: fs.statSync(SMALL_MODEL).size, url: 'http://127.0.0.1:9/x', blocks: { from: 2, to: 3, output: true } }),
    });
    const events = (await res.text()).split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    const last = events.at(-1);
    assert.equal(last.state, 'ready', JSON.stringify(last));
    assert.deepEqual([last.small, last.wire, last.tensors, last.written], [true, 3 * (SMALL_MIN - 4) + PROTOCOL_BYTES, 5, 5]);
  } finally {
    await api.close();
  }
});

// The measured part (T1/TA: Qwen3-1.7B Q8_0 and 0.6B, worker blk.0..13), from the exact tensor
// tables the run wrote, when KULA_T1_TABLES names their folder: what the fill writes and what still crosses.
const T1 = process.env.KULA_T1_TABLES ?? '';   // the folder of that run, with its / at the end
const haveT1 = !!T1 && fs.existsSync(`${T1}table-1.7B.json`) && fs.existsSync(`${T1}table-0.6B.json`);
test('the T1 tables: blk.0..13 at the 64 KB bound', { skip: haveT1 ? false : 'the T1 tables are not here' }, () => {
  const load = (f: string) => (JSON.parse(fs.readFileSync(`${T1}${f}`, 'utf8')).tensors as { name: string; bytes: number }[])
    .map((t) => ({ name: t.name, bytes: t.bytes, exact: t.bytes, offset: 0, dims: [], type: 0 }));
  const blocks = new Set(Array.from({ length: 14 }, (_, i) => i));
  for (const [f, cached, cachedBytes, under] of [['table-1.7B.json', 98, 748_926_976 - 243_712, 243_712], ['table-0.6B.json', 98, 234_092_544 - 129_024, 129_024]] as const) {
    const ts = load(f);
    const { big, inBlocks } = bigTensors(ts, blocks);
    assert.equal(inBlocks, 154, f);
    assert.deepEqual([big.length, big.reduce((a, t) => a + (t.exact as number), 0)], [cached, cachedBytes], f);
    assert.equal(predictWire(ts, { from: 0, to: 13 }, new Set(big.map((t) => t.name))), under + PROTOCOL_BYTES, f);
  }
  // 1.7B: the 187,414,528 B that crossed in T1(b) are 56 pieces of 64 KB..10 MB (187,170,816 B) and
  // 56 under 64 KB (243,712 B)
  const ts = load('table-1.7B.json').filter((t) => /^blk\.(\d|1[0-3])\./.test(t.name));
  const mid = ts.filter((t) => t.bytes >= SMALL_MIN && t.bytes <= HASH_THRESHOLD);
  assert.deepEqual([mid.length, mid.reduce((a, t) => a + t.bytes, 0)], [56, 187_170_816]);
});

test('sha256Cached hashes a file once for its size and mtime', async () => {
  const root = freshRoot();
  const f = path.join(TMP, 'sum.bin');
  fs.writeFileSync(f, Buffer.alloc(1000, 1));
  const t = new Date(Date.now() - 10_000);
  fs.utimesSync(f, t, t);
  const one = await sha256Cached(f, { root });
  assert.equal(one, createHash('sha256').update(Buffer.alloc(1000, 1)).digest('hex'));
  // other bytes, same size and mtime: the remembered sum (the file is taken as unchanged)
  fs.writeFileSync(f, Buffer.alloc(1000, 2));
  fs.utimesSync(f, t, t);
  let progress = 0;
  assert.equal(await sha256Cached(f, { root, onProgress: () => progress++ }), one);
  assert.equal(progress, 0, 'not hashed again');
  // a new mtime: hashed again
  fs.utimesSync(f, new Date(), new Date());
  assert.equal(await sha256Cached(f, { root }), createHash('sha256').update(Buffer.alloc(1000, 2)).digest('hex'));
});
