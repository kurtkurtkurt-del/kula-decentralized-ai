// my models' × (POST /api/models/delete, engine.deleteModel): the model's own files go, and nothing
// else; a loaded, loading or unknown model is refused with its files left in place.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'kula-delete-'));
process.env.KULA_NODE_HOME = HOME;   // never the real ~/.kula-node
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const { Engine } = await import('../src/ui/engine.ts');
const { createIdentity } = await import('../src/tls.ts');

const entry = (id: string, file: string, mmproj?: string) => ({
  id, name: id, file, size: 4, quant: 'Q4', params_b: 1, blurb: '', kv_mb_per_1k: 1, sha256: '0'.repeat(64),
  ...(mmproj ? { mmproj: { file: mmproj, size: 4, sha256: '0'.repeat(64) } } : {}),
});

function setup() {
  const dir = fs.mkdtempSync(path.join(HOME, 'x-'));
  const a = path.join(dir, 'a'), b = path.join(dir, 'b');
  for (const d of [a, b]) fs.mkdirSync(d);
  const put = (d: string, f: string) => { fs.writeFileSync(path.join(d, f), 'gguf'); return path.join(d, f); };
  const engine = new Engine({
    peersFile: path.join(dir, 'peers.json'), modelDirs: [a, b], identity: createIdentity('mac'), llama: null,
    catalog: [entry('one', 'one.gguf'), entry('two', 'two.gguf'), entry('eyes', 'eyes.gguf', 'eyes-mmproj.gguf')] as never,
  });
  return { dir, a, b, put, engine, end: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('deletes every copy of the model in the model folders, and only that model', () => {
  const w = setup();
  try {
    const gone = [w.put(w.a, 'one.gguf'), w.put(w.b, 'one.gguf')];
    const kept = [w.put(w.a, 'two.gguf'), w.put(w.a, 'one.gguf.notes')];
    assert.deepEqual(w.engine.deleteModel('one').sort(), gone.sort());
    for (const f of gone) assert.equal(fs.existsSync(f), false);
    for (const f of kept) assert.equal(fs.existsSync(f), true);
    assert.equal(w.engine.models().find((m) => m.id === 'one')!.here, false);
  } finally { w.end(); }
});

test('a photo model goes with its image encoder; a file outside the catalog goes by its local id', () => {
  const w = setup();
  try {
    w.put(w.a, 'eyes.gguf'); w.put(w.a, 'eyes-mmproj.gguf'); w.put(w.a, 'mine.gguf');
    assert.equal(w.engine.deleteModel('eyes').length, 2);
    assert.equal(w.engine.deleteModel('local:mine.gguf').length, 1);
    assert.deepEqual(fs.readdirSync(w.a), []);
  } finally { w.end(); }
});

test('refused, files untouched: loaded, loading, not here, and a path instead of an id', () => {
  const w = setup();
  try {
    const one = w.put(w.a, 'one.gguf');
    const outside = w.put(w.dir, 'outside.gguf');
    const e = w.engine as unknown as { loaded: unknown; loading: unknown };
    e.loaded = { model: { id: 'one' } };
    assert.throws(() => w.engine.deleteModel('one'), /unload it first/);
    e.loaded = null;
    e.loading = { id: 'one' };
    assert.throws(() => w.engine.deleteModel('one'), /stop it first/);
    e.loading = null;
    for (const id of ['two', '', 'nope', 'local:../outside.gguf', '../outside.gguf']) assert.throws(() => w.engine.deleteModel(id), /not on this computer/);
    assert.equal(fs.existsSync(one), true);
    assert.equal(fs.existsSync(outside), true);
  } finally { w.end(); }
});
