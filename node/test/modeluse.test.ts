// when a model file was last used: written by the one place that starts llama-server
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'kula-use-'));
process.env.KULA_NODE_HOME = HOME;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const { noteUse, readUse, unusedSince, useFile, FILES_KEPT } = await import('../src/modeluse.ts');
const { startChild, freePort } = await import('../src/children.ts');
fs.mkdirSync(path.join(HOME, 'models'));
const file = (n: string, mtime: number) => { const f = path.join(HOME, 'models', n); fs.writeFileSync(f, 'x'); fs.utimesSync(f, mtime / 1000, mtime / 1000); return f; };

test('unused since the latest of: its use, the day the writing began, its download', () => {
  const a = file('a.gguf', 1000); const b = file('b.gguf', 1000);
  assert.equal(unusedSince(a, readUse()), null);   // nothing written down yet: kula cannot say
  noteUse(a, 50_000);
  noteUse(a, 90_000);
  assert.equal(unusedSince(a, readUse()), 90_000);
  assert.equal(unusedSince(b, readUse()), 50_000);   // never seen used: only since the writing began
  assert.equal(unusedSince(file('new.gguf', 70_000), readUse()), 70_000);
  assert.equal(unusedSince(path.join(HOME, 'models', 'gone.gguf'), readUse()), null);
  if (process.platform !== 'win32') assert.equal(fs.statSync(useFile()).mode & 0o777, 0o600);
});

test('only files of kula\'s own models folder; a broken file starts over; the list is bounded', () => {
  noteUse(path.join(HOME, 'elsewhere.gguf'), 95_000);
  assert.deepEqual(Object.keys(readUse()!.last), ['a.gguf']);
  for (let i = 0; i < FILES_KEPT + 5; i++) noteUse(path.join(HOME, 'models', `f${i}.gguf`), 100_000 + i);
  assert.equal(Object.keys(readUse()!.last).length, FILES_KEPT);
  fs.writeFileSync(useFile(), '{"v":1,"since":"x"');
  assert.equal(readUse(), null);
  noteUse(path.join(HOME, 'models', 'a.gguf'), 200_000);
  assert.deepEqual(readUse(), { v: 1, since: 200_000, last: { 'a.gguf': 200_000 } });
});

test('a program started on a model file writes its use, at the start and at the end', async () => {
  const m = file('run.gguf', 1000);
  const port = await freePort();
  const js = path.join(HOME, 'serve.cjs');
  fs.writeFileSync(js, `require('net').createServer().listen(${port}, '127.0.0.1')`);
  const child = await startChild('fake', process.execPath, [js, '-m', m], port, () => {});
  const first = readUse()!.last['run.gguf'];
  assert.ok(first > 1000);
  await new Promise((r) => setTimeout(r, 20));
  await child.stop();
  assert.ok(readUse()!.last['run.gguf'] > first);
});
