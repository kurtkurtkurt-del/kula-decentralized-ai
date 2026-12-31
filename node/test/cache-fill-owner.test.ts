// Who may put pieces in a worker's rpc cache (share.ts mayFillCache, api.ts mayFill): the rule, and
// that the certificate the real gate checked is the one the api asks about.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'kula-fill-'));
process.env.KULA_NODE_HOME = HOME;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const { mayFillCache } = await import('../src/share.ts');
const { FULL_CATALOG } = await import('../src/ui/lineup.ts');
const { startApiServer } = await import('../src/api.ts');
const { startGateServer, handshake, connectRemote, apiFpOf } = await import('../src/gate.ts');
const { createIdentity, Paired } = await import('../src/tls.ts');
const { createHash } = await import('node:crypto');

const OTHER = 'ab'.repeat(32);
test('the rule: a listed model for anyone; another file only for a device that is the person\'s own on every record', () => {
  const fp = 'a1'.repeat(32);
  assert.equal(mayFillCache(FULL_CATALOG[0].sha256.toUpperCase(), null, []), true);
  assert.equal(mayFillCache(OTHER, fp, [{ fp: fp.toUpperCase(), ring: 'home' }]), true);
  assert.equal(mayFillCache(OTHER, fp, [{ fp, ring: 'home' }, { fp, ring: 'circle' }]), false, 'the widest ring decides');
  assert.equal(mayFillCache(OTHER, fp, [{ fp, ring: 'world' }]), false);
  assert.equal(mayFillCache(OTHER, fp, [{ fp: 'b2'.repeat(32), ring: 'home' }]), false, 'an unknown certificate');
  assert.equal(mayFillCache(OTHER, null, [{ fp: null, ring: 'home' }]), false, 'no certificate');
});

test('through the real gate the api asks about the caller\'s own certificate', async () => {
  const models = fs.mkdtempSync(path.join(HOME, 'm-'));
  const body = Buffer.from('not a gguf, but the file asked for');
  fs.writeFileSync(path.join(models, 'x.gguf'), body);
  const sha = createHash('sha256').update(body).digest('hex');
  const seen: (string | null)[] = [];
  const api = await startApiServer({ models, llama: null, cacheRoot: path.join(HOME, 'cache'), mayFill: (_s, port) => { seen.push(apiFpOf(port)); return false; } });
  const worker = createIdentity('worker');
  const paired = new Paired(null);
  const gate = await startGateServer({ port: 0, host: '127.0.0.1', secret: null, targets: () => api.port, tls: { identity: worker, paired, pin: null } });
  try {
    const ids = [createIdentity('one'), createIdentity('two')];
    for (const id of ids) {
      paired.add(id.fp);
      const h = await handshake(await connectRemote('127.0.0.1', gate.port, 3000), '', 'api', 3000, undefined, { identity: id, fp: worker.fp });
      const text = JSON.stringify({ name: 'x.gguf', sha256: sha, size: body.length, url: 'about:blank' });
      const answer = new Promise<string>((ok) => { let t = ''; h.socket.on('data', (d: Buffer) => { t += d; }); h.socket.on('close', () => ok(t)); h.socket.on('end', () => ok(t)); });
      h.socket.write(`POST /prepare HTTP/1.1\r\nhost: x\r\nconnection: close\r\ncontent-type: application/json\r\ncontent-length: ${text.length}\r\n\r\n${text}`);
      assert.match(await answer, /"state":"ready","pieces":0/);
    }
    assert.deepEqual(seen, ids.map((i) => i.fp));
  } finally { await gate.close(); await api.close(); }
});
