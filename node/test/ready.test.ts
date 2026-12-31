import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Engine } from '../src/ui/engine.ts';
import { createIdentity } from '../src/tls.ts';
import { Ready, READY_ASK_BYTES } from '../src/ui/ready.ts';
import type { SetupPlan } from '../src/llama.ts';

const plan = (totalBytes: number | null): SetupPlan => ({ tag: 'b1', platform: 'linux', arch: 'x64', action: 'download', dest: '/x', downloads: [], totalBytes, notes: [] });

test('a small download starts at once, says how far it is, and a second press joins the first', async () => {
  let runs = 0;
  let end = () => {};
  const r = new Ready({
    plan: async () => plan(11e6),
    setup: async ({ onProgress, log }) => { runs++; onProgress(5e6, 11e6); await new Promise<void>((ok) => { end = ok; }); log('sha256 ok'); },
  });
  assert.equal(r.view().running, false);
  assert.equal(r.start().running, true);
  r.start();
  await new Promise((ok) => setImmediate(ok));
  assert.deepEqual([r.view().line, r.view().got, r.view().total], ['downloading', 5e6, 11e6]);
  end();
  await r.idle();
  assert.equal(runs, 1);
  assert.deepEqual([r.view().running, r.view().error, r.view().ask], [false, null, null]);
});

test('a big or unknown size is asked about first; nothing is fetched until the yes', async () => {
  for (const [size, ask] of [[READY_ASK_BYTES + 1, READY_ASK_BYTES + 1], [null, -1]] as const) {
    let runs = 0;
    const r = new Ready({ plan: async () => plan(size), setup: async () => { runs++; } });
    r.start();
    await r.idle();
    assert.deepEqual([r.view().ask, r.view().running, runs], [ask, false, 0]);
    r.start(true);
    await r.idle();
    assert.deepEqual([r.view().ask, runs], [null, 1]);
  }
});

test('a failure is said in one line and can be tried again', async () => {
  let n = 0;
  const r = new Ready({ plan: async () => plan(1), setup: async () => { if (n++ === 0) throw new Error('no internet\nbuild it yourself: ...'); } });
  r.start();
  await r.idle();
  assert.deepEqual([r.view().error, r.view().running], ['no internet', false]);
  r.start();
  await r.idle();
  assert.equal(r.view().error, null);
});

test('the engine does not call this computer ready while the new program is still being checked', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kula-ready-'));
  let here = false;
  let end = () => {};
  const bins = { rpcServer: '/x/ggml-rpc-server', llamaServer: '/x/llama-server', where: '/x' };
  const engine = new Engine({
    peersFile: path.join(dir, 'peers.json'), modelDirs: [dir], identity: createIdentity('mac'), llama: () => (here ? bins : null),
    ready: { plan: async () => plan(11e6), setup: async () => { here = true; await new Promise<void>((ok) => { end = ok; }); } },
  });
  try {
    assert.equal(engine.status().llama, false);
    engine.getReady(false);
    await new Promise((ok) => setImmediate(ok));
    assert.equal(here, true);
    assert.deepEqual([engine.status().llama, engine.status().ready.running], [false, true]);
    end();
    await new Promise((ok) => setImmediate(ok));
    assert.deepEqual([engine.status().llama, engine.status().ready.running], [true, false]);
    assert.equal(engine.getReady(false).running, false, 'already here: nothing starts');
  } finally { await engine.close?.(); fs.rmSync(dir, { recursive: true, force: true }); }
});
