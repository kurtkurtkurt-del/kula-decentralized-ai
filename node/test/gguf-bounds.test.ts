// readGguf's bounds (gguf.ts): a header cannot make this computer take gigabytes or loop for
// minutes, and a long array is stepped over with what follows it read right.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readGguf } from '../src/gguf.ts';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'kula-gguf-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const u64 = (v: number | bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
let n = 0;
const file = (...parts: Buffer[]) => { const f = path.join(TMP, `${n++}.gguf`); fs.writeFileSync(f, Buffer.concat([Buffer.from('GGUF'), u32(3), ...parts])); return f; };
const array = (key: string, type: number, count: number | bigint) => Buffer.concat([str(key), u32(9), u32(type), u64(count)]);

test('an array longer than one read is stepped over; the key and the tensor after it are right', () => {
  const count = 3_000_000;
  const f = file(u64(1), u64(2), array('a.scores', 6, count), Buffer.alloc(count * 4, 7), str('a.after'), u32(4), u32(42), str('blk.0.x'), u32(1), u64(8), u32(0), u64(0), Buffer.alloc(64));
  const g = readGguf(f);
  assert.deepEqual(g.meta, { 'a.scores': count, 'a.after': 42 });
  assert.equal(g.tensors[0].name, 'blk.0.x');
  assert.equal(g.dataStart % 32, 0);
  assert.ok(g.dataStart > count * 4);
});

test('refused at once: too many tensors or keys, an array past the bound or past the end of the file', () => {
  const t0 = Date.now();
  assert.throws(() => readGguf(file(u64(1n << 40n), u64(0))), /too many/);
  assert.throws(() => readGguf(file(u64(0), u64(1n << 40n))), /too many/);
  assert.throws(() => readGguf(file(u64(0), u64(1), array('a', 10, 1n << 50n))), /too large/);
  assert.throws(() => readGguf(file(u64(0), u64(1), array('a', 0, 10_000_000), Buffer.alloc(100))), /truncated/);
  assert.ok(Date.now() - t0 < 1000);
});
