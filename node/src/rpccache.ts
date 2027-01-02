// The worker's rpc tensor cache, filled from the gguf this computer downloaded and checked itself
// (docs/BAGLANTI.md D2: the model does not travel; H1-H4). llama.cpp b11157:
//   - a client sends RPC_CMD_SET_TENSOR_HASH instead of the bytes when the tensor is over
//     HASH_THRESHOLD (10 MB) and sits in a weights buffer (ggml-rpc.cpp:87,716-737); the hash is
//     FNV-1a 64 of the whole tensor (the loader sets each tensor whole, llama-model-loader.cpp);
//     the master's tunnel asks the same for SET_TENSORs of SMALL_MIN..10 MB (rpchash.ts)
//   - the server answers from <cache>/<16 hex of that hash>, a file it reads whole with no size or
//     hash check (ggml-rpc.cpp:1476-1494); <cache> is $LLAMA_CACHE/rpc/ (rpc-server.cpp), which
//     share.ts sets to <home>/rpc-cache, so the pieces are <home>/rpc-cache/rpc/<16 hex>
//   - the server writes a piece only for a SET_TENSOR with cache_flag set; the gate zeroes that
//     flag (rpcguard.ts), so only this file writes pieces
// The index, <home>/rpc-cache/index.json, holds by model sha256 each piece's hash, bytes, mtime and
// when it was last prepared, and by file path the gguf's sha256 for its size and mtime.
import { noteUse } from './modeluse.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { home } from './paths.js';
import { readGguf, type GgufTensor } from './gguf.js';
import { sha256Of } from './download.js';

export const HASH_THRESHOLD = 10 * 1024 * 1024; // ggml-rpc.cpp HASH_THRESHOLD: only tensors over it are asked for by hash
// The master's tunnel asks by hash for SMALL_MIN..10 MB too (rpchash.ts, D2 F1b), so the fill writes
// every tensor of at least this. Below it a question (~330 bytes and a round trip) costs more than
// the bytes on a 1 MB/s road.
export const SMALL_MIN = 64 * 1024;
// what crosses besides the tensors under SMALL_MIN: the protocol's own messages and the questions
export const PROTOCOL_BYTES = 2 * 1024 * 1024;
export const FNV_OFFSET = 'cbf29ce484222325';
export const CHUNK_BYTES = 8 * 1024 * 1024;     // read, hash and write in these; the event loop gets a turn between them
export const KEEP_FREE_BYTES = 1024 ** 3;       // a fill leaves at least this much disk free
export const UNUSED_MS = 30 * 24 * 3600_000;    // a piece not prepared for this long is swept
export const TMP_MAX_AGE_MS = 3600_000;          // a temp piece this old was left by a fill that died
export const PIECE_RE = /^[0-9a-f]{16}$/;

const MB = 1024 * 1024;
const mb = (n: number) => `${Math.round(n / MB)} MB`;

// ---- FNV-1a 64, without BigInt: the state is two 32-bit halves ----
// prime 0x100000001b3 = 2^40 + 0x1b3, so h·prime = h·0x1b3 + (h << 40): the low half times 0x1b3
// carries into the high half, and the low half shifted by 40 lands in the high half shifted by 8.
type Fnv = { hi: number; lo: number };
function fnvStep(s: Fnv, buf: Uint8Array): void {
  let hi = s.hi;
  let lo = s.lo;
  for (let i = 0; i < buf.length; i++) {
    lo = (lo ^ buf[i]) >>> 0;
    const l = lo * 0x1b3;            // < 2^41, exact
    const nlo = l >>> 0;
    hi = (Math.imul(hi, 0x1b3) + (l - nlo) / 4294967296 + (lo << 8)) >>> 0;
    lo = nlo;
  }
  s.hi = hi;
  s.lo = lo;
}
const fnvHex = (s: Fnv) => s.hi.toString(16).padStart(8, '0') + s.lo.toString(16).padStart(8, '0');
const fnvOf = (seed: string): Fnv => {
  if (!PIECE_RE.test(seed)) throw new Error('fnv1a64: the seed is 16 hex characters');
  return { hi: parseInt(seed.slice(0, 8), 16) >>> 0, lo: parseInt(seed.slice(8), 16) >>> 0 };
};

/**
 * FNV-1a 64 of `buf` as 16 lowercase hex (the name llama.cpp gives a cache piece). `seed` is the
 * hash so far: a buffer hashed in chunks passes each chunk's result as the next one's seed.
 */
export function fnv1a64(buf: Uint8Array, seed: string = FNV_OFFSET): string {
  const s = fnvOf(seed);
  fnvStep(s, buf);
  return fnvHex(s);
}

// ---- where it lives ----
export function cacheRoot(h: string = home()): string { return path.join(h, 'rpc-cache'); }
export function piecesDir(root: string = cacheRoot()): string { return path.join(root, 'rpc'); }
export function indexFile(root: string = cacheRoot()): string { return path.join(root, 'index.json'); }

export interface PieceRec { tensor: string; bytes: number; mtime: number; lastUsed: number }
export interface ModelRec { file: string; size: number; pieces: Record<string, PieceRec> }
export interface SumRec { size: number; mtime: number; sha256: string }
export interface CacheIndex { v: 1; models: Record<string, ModelRec>; sums: Record<string, SumRec> }

const emptyIndex = (): CacheIndex => ({ v: 1, models: {}, sums: {} });

/** The index; a missing one is empty, an unreadable one is empty with `problem` saying so. */
export function readIndex(root: string = cacheRoot()): { index: CacheIndex; problem: string | null } {
  const f = indexFile(root);
  let text: string;
  try { text = fs.readFileSync(f, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { index: emptyIndex(), problem: null };
    return { index: emptyIndex(), problem: `the rpc cache index ${f} could not be read (${(e as Error).message}); starting a new one` };
  }
  try {
    const j = JSON.parse(text);
    if (!j || typeof j !== 'object' || j.v !== 1 || typeof j.models !== 'object' || !j.models) throw new Error('not an index');
    return { index: { v: 1, models: j.models, sums: j.sums && typeof j.sums === 'object' ? j.sums : {} }, problem: null };
  } catch (e) {
    return { index: emptyIndex(), problem: `the rpc cache index ${f} could not be read (${(e as Error).message}); starting a new one` };
  }
}

/** Writes the index (temp file, then rename); the error's message, or null. */
export function writeIndex(root: string, index: CacheIndex): string | null {
  const f = indexFile(root);
  const tmp = `${f}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(index));
    fs.renameSync(tmp, f);
    return null;
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    return `the rpc cache index ${f} could not be written (${(e as Error).message})`;
  }
}

/** Free bytes on the disk that holds `dir` (or its nearest existing parent), null when unknown. */
export function freeBytesOf(dir: string): number | null {
  let d = dir;
  for (let i = 0; i < 64; i++) {
    try { const s = fs.statfsSync(d); return Number(s.bavail) * Number(s.bsize); } catch {}
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}

// one index writer per cache folder in this process
const locks = new Map<string, Promise<unknown>>();
function withLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(root);
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return run;
}

// ---- which tensors ----
// A hint: a list of block numbers, or an inclusive range. The fill takes the hinted blocks ±1
// (the planner's split may move a boundary by a block); no hint: every block. `output: true` (the
// range form) says this worker also holds the output slot: the output tensors are written too.
export type BlockHint = number[] | { from: number; to: number; output?: boolean };

/** Why a hint from a request is not one, or null. */
export function blockHintProblem(h: unknown): string | null {
  if (h === undefined || h === null) return null;
  const ok = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) < 1e5;
  if (Array.isArray(h)) return h.length <= 1e5 && h.every(ok) ? null : 'blocks: a list of block numbers';
  if (typeof h === 'object') {
    const r = h as { from?: unknown; to?: unknown; output?: unknown };
    if (r.output !== undefined && typeof r.output !== 'boolean') return 'blocks: output is true or false';
    return ok(r.from) && ok(r.to) && (r.from as number) <= (r.to as number) ? null : 'blocks: {from, to} with from <= to';
  }
  return 'blocks: a list of block numbers or {from, to}';
}

/** Does the hint say the worker holds the output slot? */
export const hintsOutput = (hint: BlockHint | null | undefined): boolean => !!hint && !Array.isArray(hint) && hint.output === true;

/** The blocks a hint names, as they are (no ±1); null: every block. */
export function hintBlocks(hint: BlockHint | null | undefined): Set<number> | null {
  if (!hint) return null;
  return new Set(Array.isArray(hint) ? hint : Array.from({ length: hint.to - hint.from + 1 }, (_, i) => hint.from + i));
}

// The output slot's tensors: output.* (output.weight, output_norm.weight, ...), and token_embd.weight
// when the model has no output.weight (tied embeddings: llama.cpp loads the output from it).
const isOutput = (name: string, tied: boolean): boolean => name.startsWith('output') || (tied && name === 'token_embd.weight');
const tiedOf = (tensors: GgufTensor[]): boolean => !tensors.some((t) => t.name === 'output.weight');

/** The blocks a hint covers, ±1, within 0..nLayer-1 when nLayer is known; null: every block. */
export function blockSet(hint: BlockHint | null | undefined, nLayer: number | null = null): Set<number> | null {
  if (!hint) return null;
  const base = Array.isArray(hint) ? hint : Array.from({ length: hint.to - hint.from + 1 }, (_, i) => hint.from + i);
  const out = new Set<number>();
  for (const b of base) for (const n of [b - 1, b, b + 1]) if (n >= 0 && (nLayer === null || n < nLayer)) out.add(n);
  return out;
}

const BLK_RE = /^blk\.(\d+)\./;
/**
 * The tensors of at least `min` bytes (default SMALL_MIN) in the given blocks (null: all), plus the
 * output tensors when `output`; how many block tensors there are, and how many of at least `min`
 * cannot be sized.
 */
export function bigTensors(tensors: GgufTensor[], blocks: Set<number> | null, output = false, min = SMALL_MIN): { big: GgufTensor[]; inBlocks: number; unsized: number } {
  let inBlocks = 0;
  let unsized = 0;
  const big: GgufTensor[] = [];
  const tied = tiedOf(tensors);
  for (const t of tensors) {
    const m = BLK_RE.exec(t.name);
    if (m) {
      if (blocks && !blocks.has(Number(m[1]))) continue;
      inBlocks++;
    } else if (!output || !isOutput(t.name, tied)) continue;
    if (t.exact === null) { if (t.bytes >= min) unsized++; continue; }
    if (t.exact >= min) big.push(t);
  }
  return { big, inBlocks, unsized };
}

/**
 * The bytes predicted to cross for this worker's part (the hinted blocks as named, and the output
 * tensors when the hint says so): every tensor without a piece in `have` (by name), plus
 * PROTOCOL_BYTES. With the cache filled that is the tensors under SMALL_MIN and the protocol.
 */
export function predictWire(tensors: GgufTensor[], hint: BlockHint | null, have: Set<string>): number {
  const blocks = hintBlocks(hint);
  const output = hintsOutput(hint);
  const tied = tiedOf(tensors);
  let n = PROTOCOL_BYTES;
  for (const t of tensors) {
    const m = BLK_RE.exec(t.name);
    const mine = m ? (!blocks || blocks.has(Number(m[1]))) : output && isOutput(t.name, tied);
    if (mine && !have.has(t.name)) n += t.exact ?? t.bytes;
  }
  return n;
}

/** What a fill would do, and what would then cross; nothing is written. */
export interface CacheLook { pieces: number; tensors: number; unsized: number; toWrite: number; wire: number; message: string | null }
/**
 * Looks at the cache for `file` the way fillCache would, writing nothing: the pieces that are there,
 * the bytes a fill would write, and the bytes that would cross once it has (every tensor without a
 * piece now when the disk has no room for them).
 */
export function lookCache(file: string, sha256: string, hint: BlockHint | null, opts: Pick<FillOptions, 'root' | 'freeBytes'> = {}): CacheLook {
  const table = readGguf(file);
  const arch = table.meta['general.architecture'];
  const nl = typeof arch === 'string' ? table.meta[`${arch}.block_count`] : undefined;
  const { big, unsized } = bigTensors(table.tensors, blockSet(hint, typeof nl === 'number' ? nl : null), hintsOutput(hint));
  const root = opts.root ?? cacheRoot();
  const dir = piecesDir(root);
  const pieces = readIndex(root).index.models[sha256.toLowerCase()]?.pieces ?? {};
  const have = new Set<string>();
  for (const [h, p] of Object.entries(pieces)) {
    try { const st = fs.statSync(path.join(dir, h)); if (st.size === p.bytes && st.mtimeMs === p.mtime) have.add(p.tensor); } catch {}
  }
  const todo = big.filter((t) => !have.has(t.name));
  const toWrite = todo.reduce((a, t) => a + (t.exact as number), 0);
  // the folder may not be there yet: the disk of the nearest one that is
  let at = dir;
  while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  const free = toWrite > 0 ? (opts.freeBytes ?? freeBytesOf)(at) : null;
  const room = free === null || free >= toWrite + KEEP_FREE_BYTES;
  if (room) for (const t of todo) have.add(t.name);
  return {
    pieces: big.length - todo.length, tensors: big.length, unsized, toWrite: room ? toWrite : 0,
    wire: predictWire(table.tensors, hint, have),
    message: room ? null : `not enough free disk for the rpc cache: ${todo.length} pieces (${mb(toWrite)}) will cross the wire`,
  };
}

// ---- the fill ----
export interface FillOptions {
  root?: string;                                       // default <home>/rpc-cache
  onProgress?: (done: number, total: number) => void;  // bytes written of the bytes to write
  signal?: AbortSignal;
  freeBytes?: (dir: string) => number | null;          // tests hand in a disk
  now?: () => number;
  log?: (s: string) => void;
}

export interface FillResult {
  ok: boolean;            // every big tensor of the hinted blocks has its piece
  tensors: number;        // big tensors (at least SMALL_MIN) in the hinted blocks ±1 (and output slot)
  pieces: number;         // of them, with a piece in the cache now
  bytes: number;          // those pieces' bytes
  written: number;        // pieces written by this fill
  writtenBytes: number;
  kept: number;           // pieces already there, matching the index
  unsized: number;        // tensors the self-check could not size (left to cross the wire)
  swept: number;          // pieces the sweep removed
  ms: number;
  dir: string;            // the pieces folder
  message: string | null; // why not ok, or a note
  wire: number;           // bytes predicted to cross for the hinted part (predictWire); 0 when unknown
}

/**
 * Writes the cache pieces of `file` (a gguf whose sha256 is `sha256`, checked by the caller): every
 * tensor of at least SMALL_MIN in the hinted blocks ±1 (every block without a hint), and the output
 * tensors when the hint says this worker holds the output slot, each to a temp file
 * renamed to its FNV-1a 64. A piece whose size or mtime differs from the index is written again.
 * Skipped, and said so, when the disk would keep less than 1 GB free. Then sweeps the cache.
 * Never throws: a problem comes back as `message` with ok false.
 */
export function fillCache(file: string, sha256: string, blocks?: BlockHint | null, opts: FillOptions = {}): Promise<FillResult> {
  let root: string;
  try { root = opts.root ?? cacheRoot(); } catch (e) {
    return Promise.resolve({ ok: false, tensors: 0, pieces: 0, bytes: 0, written: 0, writtenBytes: 0, kept: 0, unsized: 0, swept: 0, ms: 0, dir: '', message: `no rpc cache folder: ${(e as Error).message}`, wire: 0 });
  }
  noteUse(file);   // another device's split is made from this file: it is in use
  return withLock(root, () => fill(file, sha256, blocks ?? null, root, opts));
}

async function fill(file: string, sha256: string, hint: BlockHint | null, root: string, opts: FillOptions): Promise<FillResult> {
  const t0 = Date.now();
  const now = opts.now ?? Date.now;
  const dir = piecesDir(root);
  const r: FillResult = { ok: false, tensors: 0, pieces: 0, bytes: 0, written: 0, writtenBytes: 0, kept: 0, unsized: 0, swept: 0, ms: 0, dir, message: null, wire: 0 };
  const have = new Set<string>(); // tensors with their piece in the cache now
  let tensorsOf: GgufTensor[] = [];
  const done = (message: string | null, ok: boolean): FillResult => {
    r.ok = ok; r.message = message; r.ms = Date.now() - t0;
    if (tensorsOf.length) r.wire = predictWire(tensorsOf, hint, have);
    if (message) opts.log?.(`rpc cache: ${message}`);
    return r;
  };

  let table: ReturnType<typeof readGguf>;
  let size: number;
  try { size = fs.statSync(file).size; table = readGguf(file); } catch (e) {
    return done(`cannot read ${path.basename(file)}: ${(e as Error).message}`, false);
  }
  const arch = table.meta['general.architecture'];
  const nl = typeof arch === 'string' ? table.meta[`${arch}.block_count`] : undefined;
  tensorsOf = table.tensors;
  const { big, inBlocks, unsized } = bigTensors(table.tensors, blockSet(hint, typeof nl === 'number' ? nl : null), hintsOutput(hint));
  r.tensors = big.length;
  r.unsized = unsized;
  const unsizedNote = unsized ? `; ${unsized} tensor${unsized === 1 ? '' : 's'} could not be sized and will cross the wire` : '';
  if (inBlocks === 0) return done(`${path.basename(file)} has no block tensors${hint ? ' in these blocks' : ''}: nothing to cache`, true);
  if (big.length === 0) return done(`no tensor of ${SMALL_MIN / 1024} KB or more in ${hint ? 'these blocks' : path.basename(file)}: nothing to cache, every tensor crosses the wire${unsizedNote}`, unsized === 0);

  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {
    return done(`cannot write the rpc cache at ${dir}: ${(e as Error).message}`, false);
  }
  const { index, problem } = readIndex(root);
  const notes: string[] = problem ? [problem] : [];
  const sha = sha256.toLowerCase();
  const model: ModelRec = index.models[sha] ?? { file: path.resolve(file), size, pieces: {} };
  model.file = path.resolve(file);
  model.size = size;
  index.models[sha] = model;
  const byTensor = new Map<string, string>();
  for (const [h, p] of Object.entries(model.pieces)) byTensor.set(p.tensor, h);

  const stamp = now();
  const todo: GgufTensor[] = [];
  for (const t of big) {
    const h = byTensor.get(t.name);
    const rec = h ? model.pieces[h] : undefined;
    let st: fs.Stats | null = null;
    if (h && rec) { try { st = fs.statSync(path.join(dir, h)); } catch {} }
    if (h && rec && st && st.size === t.exact && rec.bytes === t.exact && st.mtimeMs === rec.mtime) {
      rec.lastUsed = stamp;
      r.kept++; r.pieces++; r.bytes += t.exact;
      have.add(t.name);
    } else {
      if (h) delete model.pieces[h];
      todo.push(t);
    }
  }
  const need = todo.reduce((a, t) => a + (t.exact as number), 0);
  const free = need > 0 ? (opts.freeBytes ?? freeBytesOf)(dir) : null;
  if (need > 0 && free !== null && free < need + KEEP_FREE_BYTES) {
    notes.push(`not enough free disk for the rpc cache: ${todo.length} pieces (${mb(need)}) need ${mb(need + KEEP_FREE_BYTES)} free, ${mb(free)} free; skipped, those tensors will cross the wire`);
    finish(index, root, dir, now(), r, notes);
    return done(notes.join('; ') + unsizedNote, false);
  }

  let fd: fs.promises.FileHandle | null = null;
  let failed: string | null = null;
  try {
    fd = await fs.promises.open(file, 'r');
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    let wrote = 0;
    for (const t of todo) {
      if (opts.signal?.aborted) { failed = 'stopped'; break; }
      const bytes = t.exact as number;
      const h = await writePiece(fd, buf, table.dataStart + t.offset, bytes, dir, opts.signal, (n) => { wrote += n; opts.onProgress?.(wrote, need); });
      const st = fs.statSync(path.join(dir, h));
      model.pieces[h] = { tensor: t.name, bytes, mtime: st.mtimeMs, lastUsed: stamp };
      r.written++; r.writtenBytes += bytes; r.pieces++; r.bytes += bytes;
      have.add(t.name);
    }
  } catch (e) {
    failed = (e as Error).message;
  } finally {
    await fd?.close().catch(() => {});
  }
  if (failed) notes.push(failed === 'stopped' ? 'stopped' : `writing the rpc cache failed: ${failed}`);
  finish(index, root, dir, now(), r, notes);
  return done(notes.length ? notes.join('; ') + unsizedNote : (unsizedNote ? unsizedNote.slice(2) : null), !failed && unsized === 0);
}

// the sweep and the index, after a fill
function finish(index: CacheIndex, root: string, dir: string, at: number, r: FillResult, notes: string[]): void {
  r.swept = sweepIndex(index, dir, at);
  const w = writeIndex(root, index);
  if (w) notes.push(w);
}

// One piece: read `size` bytes at `at` in CHUNK_BYTES, hash and write them to a temp file, rename it
// to its hash. The temp file is removed when anything fails.
async function writePiece(src: fs.promises.FileHandle, buf: Buffer, at: number, size: number, dir: string, signal: AbortSignal | undefined, onBytes: (n: number) => void): Promise<string> {
  const tmp = path.join(dir, `.tmp-${randomBytes(6).toString('hex')}`);
  const out = await fs.promises.open(tmp, 'w');
  const s = fnvOf(FNV_OFFSET);
  try {
    let pos = 0;
    while (pos < size) {
      if (signal?.aborted) throw new Error('stopped');
      const want = Math.min(buf.length, size - pos);
      const { bytesRead } = await src.read(buf, 0, want, at + pos);
      if (bytesRead !== want) throw new Error('the gguf is shorter than its tensor table says');
      const chunk = buf.subarray(0, want);
      fnvStep(s, chunk);
      let off = 0;
      while (off < want) off += (await out.write(chunk, off, want - off)).bytesWritten;
      pos += want;
      onBytes(want);
      await new Promise((r) => setImmediate(r));
    }
    await out.close();
  } catch (e) {
    await out.close().catch(() => {});
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  const h = fnvHex(s);
  try { fs.renameSync(tmp, path.join(dir, h)); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  return h;
}

// ---- the sweep ----
// A model whose gguf is gone (or is another size now) loses its pieces; a piece not prepared for
// UNUSED_MS goes; then every piece file no model holds, and temp files a dead fill left, are removed.
function sweepIndex(index: CacheIndex, dir: string, at: number): number {
  for (const [sha, m] of Object.entries(index.models)) {
    let size = -1;
    try { size = fs.statSync(m.file).size; } catch {}
    if (size !== m.size) { delete index.models[sha]; continue; }
    for (const [h, p] of Object.entries(m.pieces)) if (!(at - p.lastUsed <= UNUSED_MS)) delete m.pieces[h];
    if (!Object.keys(m.pieces).length) delete index.models[sha];
  }
  for (const f of Object.keys(index.sums)) { if (!fs.existsSync(f)) delete index.sums[f]; }
  const held = new Set<string>();
  for (const m of Object.values(index.models)) for (const h of Object.keys(m.pieces)) held.add(h);
  let removed = 0;
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const n of names) {
    const f = path.join(dir, n);
    try {
      if (PIECE_RE.test(n) && !held.has(n)) { fs.rmSync(f, { force: true }); removed++; }
      else if (n.startsWith('.tmp-') && at - fs.statSync(f).mtimeMs > TMP_MAX_AGE_MS) fs.rmSync(f, { force: true });
    } catch {}
  }
  return removed;
}

/** Sweeps the cache on its own (fillCache sweeps after every fill). */
export function sweepCache(opts: { root?: string; now?: () => number } = {}): Promise<{ removed: number; message: string | null }> {
  let root: string;
  try { root = opts.root ?? cacheRoot(); } catch (e) { return Promise.resolve({ removed: 0, message: (e as Error).message }); }
  return withLock(root, async () => {
    const { index, problem } = readIndex(root);
    const removed = sweepIndex(index, piecesDir(root), (opts.now ?? Date.now)());
    const w = fs.existsSync(root) ? writeIndex(root, index) : null;
    return { removed, message: [problem, w].filter(Boolean).join('; ') || null };
  });
}

// ---- the gguf's sha256, remembered by size and mtime ----
/**
 * The sha256 of `file`: from the index when its size and mtime are the ones it was hashed at,
 * otherwise hashed now (onProgress; signal stops it with an error) and remembered. A cache that cannot be written still hashes.
 */
export async function sha256Cached(file: string, opts: { root?: string; onProgress?: (got: number, total: number) => void; signal?: AbortSignal } = {}): Promise<string> {
  const full = path.resolve(file);
  const st = fs.statSync(full);
  let root: string | null = null;
  try { root = opts.root ?? cacheRoot(); } catch {}
  if (root) {
    const s = readIndex(root).index.sums[full];
    if (s && s.size === st.size && s.mtime === st.mtimeMs && typeof s.sha256 === 'string') return s.sha256;
  }
  const sum = await sha256Of(full, opts.onProgress, opts.signal);
  if (root) await rememberSha256(full, sum, root).catch(() => {});
  return sum;
}

/** Remembers that `file`, as it is now on disk, has this sha256 (a download just checked). */
export async function rememberSha256(file: string, sha256: string, root: string = cacheRoot()): Promise<void> {
  const full = path.resolve(file);
  await withLock(root, async () => {
    const st = fs.statSync(full);
    const { index } = readIndex(root);
    index.sums[full] = { size: st.size, mtime: st.mtimeMs, sha256 };
    writeIndex(root, index);
  });
}
