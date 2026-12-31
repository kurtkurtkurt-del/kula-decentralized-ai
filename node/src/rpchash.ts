// The short way for the small pieces (24.11.2026, docs/BAGLANTI.md D2, orkestra D2 "F1b"): on the
// master, between the local llama-server and a worker's gate, a tunnel of the rpc channel with
// `rewrite` on turns each RPC_CMD_SET_TENSOR whose data is SMALL_MIN..10 MB into the question
// llama.cpp itself asks for pieces over 10 MB (RPC_CMD_SET_TENSOR_HASH). The worker filled its
// cache from its own checked gguf (rpccache.ts fillCache: every block tensor of at least
// SMALL_MIN), so a hit means the bytes need not cross; a miss sends the held frame unchanged.
// Stock llama.cpp on both ends; nothing here runs on the worker.
//
// llama.cpp b11157, ggml/src/ggml-rpc/ggml-rpc.cpp (checked by test/rpchash.test.ts):
//   - a client message is | cmd (1 byte) | size (u64 le) | payload |; a response is
//     | size (u64 le) | payload | (send_rpc_cmd, send_msg, recv_msg)
//   - the commands the server answers: ALLOC_BUFFER 0, GET_ALIGNMENT 1, GET_MAX_SIZE 2,
//     BUFFER_GET_BASE 3, SET_TENSOR_HASH 7, GET_TENSOR 8, COPY_TENSOR 9, GET_DEVICE_MEMORY 11,
//     GET_ALLOC_SIZE 13, HELLO 14, DEVICE_COUNT 15; the rest (4, 5, 6, 10, 12, 16, 17) get nothing
//   - SET_TENSOR (6): | rpc_tensor (296) | cache_flag (1) | offset (u64) | data |, so data starts
//     at payload byte 305; SET_TENSOR_HASH (7): | rpc_tensor (296) | offset (u64) | hash (u64) |,
//     312 bytes, answered | size = 1 (u64) | result (1 byte: 1 hit, 0 miss) |: 9 bytes
//   - the hash is FNV-1a 64 of the data; a hit sets the tensor from <cache>/<16 hex of the hash>
//   - one dispatcher thread per connection sends a message and, for one with a response, reads the
//     whole response before the next: when a client frame arrives, no response is owed, so a held
//     SET_TENSOR (no response) and one question in its place cannot reorder anything
//   - the HELLO answer is | major | minor | patch | pad | conn_caps (24) |: caps not all zero
//     would upgrade the transport (RDMA), after which the stream is not ours to parse
// Raw (a plain pipe for the rest of the connection) after the first GRAPH_COMPUTE (10) or
// GRAPH_RECOMPUTE (16): later SET_TENSORs carry per-word inputs and must not pay a round trip.
import type { Duplex } from 'node:stream';
import { fnv1a64, HASH_THRESHOLD, SMALL_MIN } from './rpccache.js';

export const RPC = {
  SET_TENSOR: 6,
  SET_TENSOR_HASH: 7,
  GRAPH_COMPUTE: 10,
  HELLO: 14,
  GRAPH_RECOMPUTE: 16,
} as const;
// the commands whose response the server sends (ggml-rpc.cpp rpc_serve_client: send_msg)
export const RPC_RESPONDS: readonly number[] = [0, 1, 2, 3, 7, 8, 9, 11, 13, 14, 15];
export const RPC_TENSOR_BYTES = 296;
export const SET_TENSOR_FLAG_AT = RPC_TENSOR_BYTES;       // cache_flag in a SET_TENSOR payload
export const SET_TENSOR_OFFSET_AT = RPC_TENSOR_BYTES + 1; // offset (u64)
export const SET_TENSOR_DATA_AT = RPC_TENSOR_BYTES + 9;   // 305: the data
export const HASH_REQ_BYTES = RPC_TENSOR_BYTES + 16;      // 312
export const HASH_ANSWER_BYTES = 9;                       // u64 size (1) + the result byte
export const HELLO_RSP_BYTES = 28;                        // major, minor, patch, pad, 24 caps
export const HELLO_CAPS_AT = 4;
export const REWRITE_MAX = HASH_THRESHOLD;                // above it llama.cpp asks by hash itself
export const RAW_AFTER_MISSES = 8;                        // misses in a row: the cache is not there
export const ANSWER_MS = 30_000;                          // a question not answered in this: cut
export const KILL_SWITCH = 'KULA_RPC_REWRITE';

export interface RewriteStats {
  asked: number;      // questions sent
  hits: number;       // frames that did not cross
  misses: number;     // frames sent after a miss
  off: string | null; // why rewriting stopped or never ran; null while it worked
}
export const newRewriteStats = (): RewriteStats => ({ asked: 0, hits: 0, misses: 0, off: null });

/** False when KULA_RPC_REWRITE=0 turns the short way off. */
export function rewriteAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[KILL_SWITCH] !== '0';
}

// a timer the tests can drive: start it, get back its cancel
export type Timers = (fn: () => void, ms: number) => () => void;
const realTimers: Timers = (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); };

export interface RpcHashOptions {
  stats?: RewriteStats;  // the tunnel's, shared by its connections
  min?: number;          // default SMALL_MIN
  max?: number;          // default REWRITE_MAX
  answerMs?: number;     // default ANSWER_MS
  timers?: Timers;
  log?: (line: string) => void;
}

/** The fnv1a64 hex of `buf` as the u64 llama.cpp writes (little endian). */
export function hashBytes(buf: Uint8Array): Buffer {
  const hex = fnv1a64(buf);
  const b = Buffer.alloc(8);
  b.writeUInt32LE(parseInt(hex.slice(8), 16) >>> 0, 0);
  b.writeUInt32LE(parseInt(hex.slice(0, 8), 16) >>> 0, 4);
  return b;
}

/** The SET_TENSOR_HASH frame for a whole SET_TENSOR frame (header included). */
export function hashQuestion(frame: Buffer): Buffer {
  const p = frame.subarray(9);
  const q = Buffer.alloc(9 + HASH_REQ_BYTES);
  q[0] = RPC.SET_TENSOR_HASH;
  q.writeBigUInt64LE(BigInt(HASH_REQ_BYTES), 1);
  p.copy(q, 9, 0, RPC_TENSOR_BYTES);
  p.copy(q, 9 + RPC_TENSOR_BYTES, SET_TENSOR_OFFSET_AT, SET_TENSOR_DATA_AT);
  hashBytes(p.subarray(SET_TENSOR_DATA_AT)).copy(q, 9 + RPC_TENSOR_BYTES + 8);
  return q;
}

/**
 * One rpc connection on the master side: `local` is llama-server's leg, `remote` the worker's
 * (after the gate handshake; `fromRemote` the bytes that came with it). run() resolves when both
 * are closed. `written` is the bytes written to the remote side.
 */
export class RpcHashProxy {
  written = 0;
  peak = 0;               // the most bytes this proxy held at once (a held frame + the rest of a chunk)
  rawWhy: string | null = null;
  private readonly stats: RewriteStats;
  private readonly min: number;
  private readonly max: number;
  private readonly answerMs: number;
  private readonly timers: Timers;
  private readonly log: (line: string) => void;

  // client side
  private raw = false;
  private stage: 'cmd' | 'size' | 'body' = 'cmd';
  private cmd = -1;
  private head = Buffer.alloc(9);
  private headLen = 0;
  private left = 0;
  private bodyAt = 0;
  private held: Buffer | null = null; // a whole SET_TENSOR frame being collected
  private heldLen = 0;
  private queue: Buffer | null = null; // the unread rest of a local chunk, while a question is out
  private waiting = false;
  private cancel: (() => void) | null = null;
  private row = 0;
  private needDrain = false;
  private localEnded = false;
  private remoteEnded = false;

  // server side
  private owed: number[] = [];        // commands whose response is still to come
  private rStage: 'size' | 'body' = 'size';
  private rHead = Buffer.alloc(8);
  private rHeadLen = 0;
  private rLeft = 0;
  private rHello: Buffer | null = null;
  private rHelloLen = 0;
  private answer = Buffer.alloc(HASH_ANSWER_BYTES);
  private answerLen = 0;

  private done = false;
  private resolveRun: () => void = () => {};

  constructor(private readonly local: Duplex, private readonly remote: Duplex, opts: RpcHashOptions = {}) {
    this.stats = opts.stats ?? newRewriteStats();
    this.min = opts.min ?? SMALL_MIN;
    this.max = opts.max ?? REWRITE_MAX;
    this.answerMs = opts.answerMs ?? ANSWER_MS;
    this.timers = opts.timers ?? realTimers;
    this.log = opts.log ?? (() => {});
  }

  run(fromRemote: Buffer = Buffer.alloc(0)): Promise<void> {
    return new Promise((resolve) => {
      this.resolveRun = resolve;
      const { local, remote } = this;
      const finish = () => this.close();
      local.on('error', finish); remote.on('error', finish);
      local.on('close', finish); remote.on('close', finish);
      local.on('data', (c: Buffer) => this.onLocal(c));
      remote.on('data', (c: Buffer) => this.onRemote(c));
      local.on('end', () => { this.localEnded = true; this.maybeEndRemote(); });
      remote.on('end', () => { this.remoteEnded = true; local.end(); });
      remote.on('drain', () => { this.needDrain = false; this.flow(); });
      local.on('drain', () => remote.resume());
      if (fromRemote.length) this.onRemote(fromRemote);
      if (!this.done) this.flow();
    });
  }

  // destroys both sides (a broken answer, a timeout, or one side gone)
  close(why?: string): void {
    if (why) { this.log(`rpc rewrite: ${why}; connection cut`); if (this.stats.off === null) this.stats.off = why; }
    if (this.done) return;
    this.done = true;
    this.cancel?.(); this.cancel = null;
    this.held = null; this.queue = null;
    this.local.destroy();
    this.remote.destroy();
    this.resolveRun();
  }

  private goRaw(why: string, problem: boolean): void {
    if (this.raw) return;
    this.raw = true;
    this.rawWhy = why;
    // a frame being collected (no question out yet) goes as far as it came; the rest follows raw
    if (this.held && !this.waiting) { const h = this.held.subarray(0, this.heldLen); this.held = null; this.out(h); }
    if (problem && this.stats.off === null) this.stats.off = why;
    if (problem) this.log(`rpc rewrite off for this connection: ${why}`);
  }

  private out(buf: Buffer, cb?: () => void): void {
    if (!buf.length) { cb?.(); return; }
    this.written += buf.length;
    if (!this.remote.write(buf, cb ? () => cb() : undefined)) this.needDrain = true;
  }

  private note(): void {
    const n = (this.held ? this.held.length : 0) + (this.queue ? this.queue.length : 0);
    if (n > this.peak) this.peak = n;
  }

  // reads the local leg only while no question is out and the remote side drains
  private flow(): void {
    if (this.done) return;
    if (this.waiting || this.needDrain) { this.local.pause(); return; }
    if (this.queue) { const q = this.queue; this.queue = null; this.process(q); if (this.done) return; }
    if (this.waiting || this.needDrain) { this.local.pause(); return; }
    this.maybeEndRemote();
    this.local.resume();
  }

  private maybeEndRemote(): void {
    if (!this.localEnded || this.waiting || this.queue || this.done) return;
    if (this.held) { const h = this.held.subarray(0, this.heldLen); this.held = null; this.out(h); }
    this.remote.end();
  }

  private onLocal(chunk: Buffer): void {
    if (this.done) return;
    if (this.queue) { this.queue = Buffer.concat([this.queue, chunk]); this.note(); this.local.pause(); return; }
    this.process(chunk);
    if (this.waiting || this.needDrain) this.local.pause();
  }

  private process(chunk: Buffer): void {
    let i = 0;
    while (i < chunk.length) {
      if (this.raw) { this.out(i ? chunk.subarray(i) : chunk); return; }
      if (this.stage === 'cmd') {
        const c = chunk[i];
        if (c === RPC.GRAPH_COMPUTE || c === RPC.GRAPH_RECOMPUTE) {
          this.goRaw(c === RPC.GRAPH_COMPUTE ? 'graph compute' : 'graph recompute', false);
          continue; // the raw branch sends this byte and the rest
        }
        i++;
        this.cmd = c;
        this.head[0] = c;
        this.headLen = 1;
        this.stage = 'size';
        continue;
      }
      if (this.stage === 'size') {
        const n = Math.min(9 - this.headLen, chunk.length - i);
        chunk.copy(this.head, this.headLen, i, i + n);
        this.headLen += n;
        i += n;
        if (this.headLen < 9) continue;
        const size = this.head.readBigUInt64LE(1);
        if (size > BigInt(Number.MAX_SAFE_INTEGER)) {
          this.out(Buffer.from(this.head));
          this.goRaw('a message too large to parse', true);
          continue;
        }
        this.left = Number(size);
        this.bodyAt = 0;
        const data = this.left - SET_TENSOR_DATA_AT;
        if (this.cmd === RPC.SET_TENSOR && this.owed.length === 0 && data >= this.min && data <= this.max) {
          this.held = Buffer.allocUnsafe(9 + this.left);
          this.head.copy(this.held, 0);
          this.heldLen = 9;
          this.note();
        } else {
          this.out(Buffer.from(this.head));
          if (RPC_RESPONDS.includes(this.cmd)) this.owed.push(this.cmd);
        }
        this.stage = 'body';
        if (this.left === 0) this.stage = 'cmd';
        continue;
      }
      // body
      const n = Math.min(this.left, chunk.length - i);
      const part = chunk.subarray(i, i + n);
      i += n;
      this.left -= n;
      if (this.held) {
        part.copy(this.held, this.heldLen);
        this.heldLen += n;
        this.bodyAt += n;
        // a set cache_flag is not ours to answer: the frame goes as it is
        if (this.bodyAt > SET_TENSOR_FLAG_AT && this.held[9 + SET_TENSOR_FLAG_AT] !== 0) {
          const h = this.held.subarray(0, this.heldLen);
          this.held = null;
          this.out(h);
        }
      } else {
        this.out(part);
        this.bodyAt += n;
      }
      if (this.left === 0) {
        this.stage = 'cmd';
        if (this.held) {
          if (i < chunk.length) { this.queue = chunk.subarray(i); }
          this.ask();
          this.note();
          return;
        }
      }
    }
  }

  // the held frame is whole: ask for it by hash
  private ask(): void {
    const frame = this.held as Buffer;
    this.waiting = true;
    this.answerLen = 0;
    this.stats.asked++;
    this.out(hashQuestion(frame), () => {
      if (this.done || !this.waiting || this.held !== frame) return;   // answered before this write was told: the next question has its own timer
      this.cancel = this.timers(() => this.close(`no answer to a hash question in ${Math.round(this.answerMs / 1000)} s`), this.answerMs);
    });
  }

  private onAnswer(): boolean {
    const size = this.answer.readBigUInt64LE(0);
    if (size !== 1n) { this.close(`a hash answer of size ${size} (not 1)`); return false; }
    if (this.answerLen < HASH_ANSWER_BYTES) return true;
    const result = this.answer[8];
    if (result !== 0 && result !== 1) { this.close(`a hash answer of ${result} (not 0 or 1)`); return false; }
    this.cancel?.(); this.cancel = null;
    this.waiting = false;
    const frame = this.held as Buffer;
    this.held = null;
    if (result === 1) {
      this.stats.hits++;
      this.row = 0;
    } else {
      this.stats.misses++;
      this.row++;
      this.out(frame);
      if (this.row >= RAW_AFTER_MISSES) this.goRaw(`${RAW_AFTER_MISSES} misses in a row`, true);
    }
    return true;
  }

  private onRemote(chunk: Buffer): void {
    if (this.done) return;
    let i = 0;
    let answered = false;
    const fwd: Buffer[] = [];
    while (i < chunk.length) {
      if (this.waiting) {
        const n = Math.min(HASH_ANSWER_BYTES - this.answerLen, chunk.length - i);
        chunk.copy(this.answer, this.answerLen, i, i + n);
        this.answerLen += n;
        i += n;
        if (this.answerLen >= 8 && !this.onAnswer()) return;
        if (!this.waiting) answered = true;
        continue;
      }
      if (this.raw && this.owed.length === 0) { fwd.push(chunk.subarray(i)); break; }
      if (this.owed.length === 0) {
        // the server never speaks unasked; whatever this is, it is not ours to parse
        this.goRaw('bytes from the server nobody asked for', true);
        fwd.push(chunk.subarray(i));
        break;
      }
      if (this.rStage === 'size') {
        const n = Math.min(8 - this.rHeadLen, chunk.length - i);
        chunk.copy(this.rHead, this.rHeadLen, i, i + n);
        fwd.push(chunk.subarray(i, i + n));
        this.rHeadLen += n;
        i += n;
        if (this.rHeadLen < 8) continue;
        this.rHeadLen = 0;
        const size = this.rHead.readBigUInt64LE(0);
        if (size > BigInt(Number.MAX_SAFE_INTEGER)) { this.owed = []; this.goRaw('a response too large to parse', true); continue; }
        this.rLeft = Number(size);
        // kept only when it is the size a HELLO answer has: the worker names the size, so it never decides
        // how much memory this side takes
        this.rHello = this.owed[0] === RPC.HELLO && this.rLeft === HELLO_RSP_BYTES ? Buffer.alloc(HELLO_RSP_BYTES) : null;
        this.rHelloLen = 0;
        this.rStage = 'body';
        if (this.rLeft === 0) this.answered();
        continue;
      }
      const n = Math.min(this.rLeft, chunk.length - i);
      if (this.rHello) { chunk.copy(this.rHello, this.rHelloLen, i, i + n); this.rHelloLen += n; }
      fwd.push(chunk.subarray(i, i + n));
      this.rLeft -= n;
      i += n;
      if (this.rLeft === 0) this.answered();
    }
    for (const b of fwd) if (b.length && !this.local.write(b)) this.remote.pause();
    // the answer came: the local leg goes on (after the whole chunk was read, so bytes after an
    // answer are never taken for the next one's)
    if (answered) this.flow();
  }

  // a whole response passed
  private answered(): void {
    const cmd = this.owed.shift();
    this.rStage = 'size';
    if (cmd === RPC.HELLO) {
      const caps = this.rHello?.subarray(HELLO_CAPS_AT, HELLO_CAPS_AT + 24);
      if (!caps) this.goRaw('a HELLO answer of another size', true);
      else if (caps.some((b) => b !== 0)) this.goRaw('the worker offered another transport (HELLO caps)', true);
    }
    this.rHello = null;
  }
}
