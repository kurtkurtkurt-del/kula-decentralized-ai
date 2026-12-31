// The Tunnel's byte counts (gate.ts sent/received): what the local program sent toward the gate and
// what came back, from the local sockets' own counters, over open and closed connections.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startGateServer, Tunnel } from '../src/gate.ts';

// a target that answers every connection with `reply(n)` bytes once it has n bytes
function target(reply: (n: number) => number): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve) => {
    const s = net.createServer((c) => {
      c.on('error', () => {});
      let got = 0;
      let want = -1;
      c.on('data', (d: Buffer) => {
        if (want < 0) want = d[0] * 1000; // the first byte says how many thousand bytes come
        got += d.length;
        if (got === want) c.write(Buffer.alloc(reply(got), 9));
      });
    });
    s.listen(0, '127.0.0.1', () => resolve({ port: (s.address() as net.AddressInfo).port, close: () => s.close() }));
  });
}

async function waitFor(ok: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!ok()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

// opens a connection through the tunnel, sends k thousand bytes, waits for `back` bytes
async function exchange(port: number, k: number, back: number): Promise<net.Socket> {
  const c = net.connect(port, '127.0.0.1');
  c.on('error', () => {});
  await new Promise((r) => c.once('connect', r));
  let got = 0;
  const done = new Promise<void>((r) => c.on('data', (d: Buffer) => { got += d.length; if (got >= back) r(); }));
  const body = Buffer.alloc(k * 1000, 1);
  body[0] = k;
  c.write(body);
  await done;
  assert.equal(got, back);
  return c;
}

test('sent() and received() count the bytes of open and of closed connections', async () => {
  const t = await target((n) => n * 2 + 500);
  const gate = await startGateServer({ port: 0, host: '127.0.0.1', secret: 's', targets: () => t.port });
  const tunnel = new Tunnel('127.0.0.1', gate.port, 's', 'api');
  const open = () => (tunnel as unknown as { open: Set<net.Socket> }).open.size;
  try {
    const port = await tunnel.listen();
    assert.deepEqual([tunnel.sent(), tunnel.received()], [0, 0]);
    const a = await exchange(port, 3, 6500);
    assert.deepEqual([tunnel.sent(), tunnel.received()], [3000, 6500], 'one open connection');
    const b = await exchange(port, 5, 10_500);
    assert.deepEqual([tunnel.sent(), tunnel.received()], [8000, 17_000], 'two open connections');
    a.destroy();
    await waitFor(() => open() === 1);
    assert.deepEqual([tunnel.sent(), tunnel.received()], [8000, 17_000], 'a closed one still counts');
    b.end();
    await waitFor(() => open() === 0);
    assert.deepEqual([tunnel.sent(), tunnel.received()], [8000, 17_000], 'both closed');
    const c = await exchange(port, 1, 2500);
    assert.deepEqual([tunnel.sent(), tunnel.received()], [9000, 19_500], 'a new one adds to the closed ones');
    c.destroy();
    await tunnel.close();
    await waitFor(() => open() === 0);
    assert.deepEqual([tunnel.sent(), tunnel.received()], [9000, 19_500], 'after the tunnel closed');
  } finally {
    await tunnel.close();
    await gate.close();
    t.close();
  }
});

test('the counters are the local leg\'s own socket counters (no listener of their own)', async () => {
  const t = await target((n) => n);
  const gate = await startGateServer({ port: 0, host: '127.0.0.1', secret: 's', targets: () => t.port });
  const tunnel = new Tunnel('127.0.0.1', gate.port, 's', 'api');
  try {
    const port = await tunnel.listen();
    const c = await exchange(port, 2, 2000);
    const [local] = [...(tunnel as unknown as { open: Set<net.Socket> }).open];
    assert.equal(tunnel.sent(), local.bytesRead);
    assert.equal(tunnel.received(), local.bytesWritten);
    c.destroy();
  } finally {
    await tunnel.close();
    await gate.close();
    t.close();
  }
});
