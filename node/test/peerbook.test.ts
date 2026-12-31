// The peer book's invariants (peerbook.ts, docs/BAGLANTI.md K1-K5): one device's records agree on
// what belongs to the device, exact duplicate roads merge into the oldest id, no other id ever
// changes, the book on disk is tidied once with a backup, trust is given once (K3) and never
// carried to another certificate (K4). All values here are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tidyBook, migrateBook, roadKey } from '../src/peerbook.ts';
import { readPeers, writePeers, upsertPeer, findPeer, parsePeerText, type Peer } from '../src/peers.ts';
import { groupPeers, groupOf } from '../src/ui/devices.ts';

const FP_A = 'a1'.repeat(32);
const FP_B = 'b2'.repeat(32);
const FP_X = 'c3'.repeat(32);

const rec = (o: Partial<Peer> & { id: string }): Peer => ({
  name: 'phone', host: '10.0.0.11', port: 50551, secret: '', fp: FP_A, pin: null, paired_at: '2026-11-01T10:00:00.000Z',
  relay: null, kind: 'phone', ram: null, bw: null, added_at: '2026-11-01T10:00:00.000Z', last_ok: null, ...o,
});

// the shape of a real book: two phones, each a cable record and a wi-fi record
function realShape(): Peer[] {
  return [
    rec({ id: 'cable:SERIALAAAA01', name: 'Phone A', host: '127.0.0.1', port: 41001, fp: FP_A, cable: { serial: 'SERIALAAAA01' }, wid: 'wid-aaaa-0001', paired_at: '2026-11-02T09:00:00.000Z', added_at: '2026-11-02T09:00:00.000Z' }),
    rec({ id: 'cable:SERIALBBBB02', name: 'Phone B', host: '127.0.0.1', port: 41002, fp: FP_B, cable: { serial: 'SERIALBBBB02' }, wid: 'wid-bbbb-0002', paired_at: '2026-11-03T09:00:00.000Z', added_at: '2026-11-03T09:00:00.000Z' }),
    rec({ id: 'wid-aaaa-0001', wid: 'wid-aaaa-0001', name: 'Phone A', host: '10.0.0.11', port: 50551, fp: FP_A, paired_at: '2026-11-02T09:00:00.000Z', added_at: '2026-11-04T09:00:00.000Z' }),
    rec({ id: 'wid-bbbb-0002', wid: 'wid-bbbb-0002', name: 'Phone B', host: '10.0.0.12', port: 50551, fp: FP_B, paired_at: '2026-11-03T09:00:00.000Z', added_at: '2026-11-04T09:01:00.000Z' }),
  ];
}

function tmpBook(): { dir: string; file: string; done: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kula-peerbook-'));
  return { dir, file: path.join(dir, 'peers.json'), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('the real shape (two phones, four records) is already tidy: two rows of two roads, the same ids, the same objects', () => {
  const list = realShape();
  const tidy = tidyBook(list);
  assert.deepEqual(tidy, list);
  tidy.forEach((p, i) => assert.equal(p, list[i], 'a record that needs no change is the same object'));
  const groups = groupPeers(tidy);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map((g) => g.map((p) => p.id)), [['cable:SERIALAAAA01', 'wid-aaaa-0001'], ['cable:SERIALBBBB02', 'wid-bbbb-0002']]);
  const b = tmpBook();
  try {
    writePeers(list, b.file);
    const back = readPeers(b.file);
    assert.deepEqual(back.map((p) => p.id), list.map((p) => p.id), 'no id changes on write');
    assert.deepEqual(back, list);
  } finally { b.done(); }
});

test('stores keyed by record id (learned speeds) still find every record after a write that tidies', () => {
  const list = [
    ...realShape(),
    // a narrower ring on one road and a second, later wi-fi road with the same address: tidied
    rec({ id: '10.0.0.11:50551', fp: FP_A, host: '10.0.0.11', port: 50551, added_at: '2026-11-20T09:00:00.000Z', paired_at: null, pin: 'deadbeefdeadbeef' }),
  ];
  const speeds: Record<string, number> = Object.fromEntries(list.map((p, i) => [p.id, i + 1]));
  const b = tmpBook();
  try {
    writePeers(list, b.file);
    const back = readPeers(b.file);
    // the four ids of the real shape are all still there, unchanged
    for (const p of realShape()) assert.ok(back.some((x) => x.id === p.id), `kept ${p.id}`);
    // and every key of the store finds a record: the duplicate by its merged-away id
    for (const id of Object.keys(speeds)) assert.ok(findPeer(back, id), `found ${id}`);
    assert.equal(findPeer(back, '10.0.0.11:50551')?.id, 'wid-aaaa-0001');
    assert.equal(groupOf(groupPeers(back), '10.0.0.11:50551')?.[0].id, 'cable:SERIALAAAA01');
  } finally { b.done(); }
});

test('an exact duplicate road merges into the oldest id: same fp and host:port, or same fp and cable serial', () => {
  const older = rec({ id: 'wid-aaaa-0001', host: '10.0.0.11', port: 50551, added_at: '2026-11-01T10:00:00.000Z', last_ok: '2026-11-05T00:00:00.000Z' });
  const newer = rec({ id: '10.0.0.11:50551', host: '10.0.0.11', port: 50551, added_at: '2026-11-09T10:00:00.000Z', last_ok: '2026-11-09T00:00:00.000Z', ram: 5000 });
  // the newer first in book order: the oldest id is still the one kept, where the oldest was
  const tidy = tidyBook([newer, older]);
  assert.equal(tidy.length, 1);
  assert.equal(tidy[0].id, 'wid-aaaa-0001');
  assert.equal(tidy[0].added_at, older.added_at);
  assert.equal(tidy[0].last_ok, '2026-11-09T00:00:00.000Z', 'the latest last_ok');
  assert.equal(tidy[0].ram, 5000, 'the newer road facts');
  assert.deepEqual(tidy[0].aka, ['10.0.0.11:50551']);
  // a cable serial twice
  const c1 = rec({ id: 'cable:SERIALAAAA01', host: '127.0.0.1', port: 41001, cable: { serial: 'SERIALAAAA01' }, added_at: '2026-11-01T00:00:00.000Z' });
  const c2 = rec({ id: 'cable:again', host: '127.0.0.1', port: 41999, cable: { serial: 'SERIALAAAA01' }, added_at: '2026-11-02T00:00:00.000Z' });
  const t2 = tidyBook([c1, c2]);
  assert.deepEqual(t2.map((p) => p.id), ['cable:SERIALAAAA01']);
  assert.equal(t2[0].port, 41999, 'the newer forward port');
  // the same address under another certificate, or a cable of another serial, is not a duplicate
  assert.equal(tidyBook([older, rec({ id: 'other', fp: FP_X, paired_at: null })]).length, 2);
  assert.equal(tidyBook([c1, rec({ id: 'cable:S2', host: '127.0.0.1', port: 41001, cable: { serial: 'S2' } })]).length, 2);
  // a relay record or one with no address has no road to compare
  assert.equal(roadKey(rec({ id: 'r', host: '', port: 0, relay: { url: 'wss://relay.example', code: '123456' } })), null);
  assert.equal(roadKey(rec({ id: 'h', host: '', port: 0 })), null);
});

test('the widest ring wins and holds for every road (K5); the earliest paired_at; the given name; the claim; the worker id', () => {
  const list = [
    rec({ id: 'cable:S1', host: '127.0.0.1', port: 41001, cable: { serial: 'S1' }, paired_at: '2026-11-05T00:00:00.000Z', wid: null, name: 'Pixel 7' }),
    rec({ id: 'wid-1', wid: 'wid-1', ring: 'circle', paired_at: '2026-11-02T00:00:00.000Z', name: 'my phone', named: true, claim: { at: '2026-11-02T00:00:00.000Z', from: '203.0.113.9' } }),
    rec({ id: 'relay:654321', host: '', port: 0, relay: { url: 'wss://relay.example', code: '654321' }, paired_at: null, pin: 'deadbeefdeadbeef', name: 'code 654321' }),
  ];
  const tidy = tidyBook(list);
  assert.deepEqual(tidy.map((p) => p.id), ['cable:S1', 'wid-1', 'relay:654321'], 'ids and order kept');
  for (const p of tidy) {
    assert.equal(p.ring, 'circle');
    assert.equal(p.paired_at, '2026-11-02T00:00:00.000Z');
    assert.equal(p.name, 'my phone');
    assert.equal(p.named, true);
    assert.deepEqual(p.claim, { at: '2026-11-02T00:00:00.000Z', from: '203.0.113.9' });
    assert.equal(p.wid, 'wid-1');
  }
  assert.equal(list[0].ring, undefined, 'the input is not changed');
  // a ring set on one road, written: every road of the device has it
  const b = tmpBook();
  try {
    const book = realShape();
    book[2].ring = 'circle';
    writePeers(book, b.file);
    const back = readPeers(b.file);
    assert.equal(back.find((p) => p.id === 'cable:SERIALAAAA01')?.ring, 'circle');
    assert.equal(back.find((p) => p.id === 'wid-aaaa-0001')?.ring, 'circle');
    assert.equal(back.find((p) => p.id === 'cable:SERIALBBBB02')?.ring, undefined, 'another device is untouched');
  } finally { b.done(); }
});

test("a merge of one road never narrows the ring: a friend's record stays a friend's, whichever came first", () => {
  for (const [older, newer] of [['circle', 'home'], ['home', 'circle'], ['circle', undefined], [undefined, 'circle']] as const) {
    const tidy = tidyBook([
      rec({ id: 'old', ...(older ? { ring: older } : {}) }),
      rec({ id: 'new', added_at: '2026-11-20T00:00:00.000Z', ...(newer ? { ring: newer } : {}) }),
    ]);
    assert.deepEqual(tidy.map((p) => [p.id, p.ring]), [['old', 'circle']], `${older} then ${newer}`);
  }
});

test('tidying is idempotent', () => {
  const list = [
    ...realShape(),
    rec({ id: '10.0.0.11:50551', added_at: '2026-11-20T00:00:00.000Z', ring: 'circle' }),
    rec({ id: 'v1-a', fp: null, secret: '0123456789abcdef', paired_at: null }),
  ];
  const once = tidyBook(list);
  const twice = tidyBook(once);
  assert.deepEqual(twice, once);
  twice.forEach((p, i) => assert.equal(p, once[i]));
});

test('migrateBook: a backup once (never over an old one), then tidy; a second run changes nothing; a missing or bad book is left alone', () => {
  const b = tmpBook();
  try {
    const list = [...realShape(), rec({ id: '10.0.0.11:50551', added_at: '2026-11-20T00:00:00.000Z', ring: 'circle' })];
    const text = JSON.stringify(list, null, 2) + '\n';
    fs.writeFileSync(b.file, text);
    const r1 = migrateBook(b.file, new Date('2026-11-24T12:00:00Z'));
    assert.equal(r1.ok, true);
    assert.equal(r1.changed, true);
    assert.equal(r1.merged, 1);
    assert.equal(r1.backup, `${b.file}.bak-2026-11-24`);
    assert.equal(fs.readFileSync(r1.backup!, 'utf8'), text, 'the backup is the book as it was');
    if (process.platform !== 'win32') assert.equal(fs.statSync(r1.backup!).mode & 0o777, 0o600);
    const after1 = fs.readFileSync(b.file, 'utf8');
    assert.deepEqual(readPeers(b.file).map((p) => p.id), realShape().map((p) => p.id));
    const r2 = migrateBook(b.file, new Date('2026-11-25T12:00:00Z'));
    assert.equal(r2.ok, true);
    assert.equal(r2.changed, false);
    assert.equal(r2.backup, null, 'no second backup');
    assert.equal(fs.readFileSync(b.file, 'utf8'), after1);
    assert.deepEqual(fs.readdirSync(b.dir).filter((n) => n.includes('.bak-')), ['peers.json.bak-2026-11-24']);
  } finally { b.done(); }
  const c = tmpBook();
  try {
    // an old backup is never overwritten and no new one is written next to it
    fs.writeFileSync(`${c.file}.bak-2026-11-24`, 'old');
    fs.writeFileSync(c.file, JSON.stringify(realShape()));
    const r = migrateBook(c.file, new Date('2026-11-24T12:00:00Z'));
    assert.equal(r.backup, null);
    assert.equal(fs.readFileSync(`${c.file}.bak-2026-11-24`, 'utf8'), 'old');
    // missing
    const m = migrateBook(path.join(c.dir, 'nope.json'));
    assert.equal(m.ok, false);
    assert.match(m.message, /no peer book/);
    assert.equal(fs.existsSync(path.join(c.dir, 'nope.json')), false);
    // unreadable
    const bad = path.join(c.dir, 'bad.json');
    fs.writeFileSync(bad, '{not json');
    const u = migrateBook(bad);
    assert.equal(u.ok, false);
    assert.equal(fs.readFileSync(bad, 'utf8'), '{not json');
    assert.deepEqual(fs.readdirSync(c.dir).filter((n) => n.startsWith('bad.json.bak-')), []);
  } finally { c.done(); }
});

test('K3: a known certificate at a new address is a road of that device: paired at once, the fresh code kept, paired_at kept, one row', () => {
  const book = realShape();
  // the same phone on another wi-fi: its qr shows a new address and a fresh one-time code
  const qr = JSON.stringify({ k: 'kula-peer', v: 3, id: '192.168.7.40:50551', name: 'Phone A', host: '192.168.7.40', port: 50551, fp: FP_A, pin: '0123456789abcdef' });
  const p = parsePeerText(qr);
  assert.equal(p.pin, '0123456789abcdef');
  const { list, added } = upsertPeer(book, p);
  assert.equal(added, true);
  const road = list.find((x) => x.id === '192.168.7.40:50551')!;
  assert.equal(road.pin, '0123456789abcdef', 'there if the device removed this computer and asks for it');
  assert.equal(road.paired_at, '2026-11-02T09:00:00.000Z', 'the device\'s first paired_at');
  const tidy = tidyBook(list);
  const groups = groupPeers(tidy);
  assert.equal(groups.length, 2, 'still two devices');
  assert.deepEqual(groupOf(groups, '192.168.7.40:50551')!.map((x) => x.id), ['cable:SERIALAAAA01', 'wid-aaaa-0001', '192.168.7.40:50551']);
  // added again under its own id (the qr scanned twice): paired_at is not reset
  const again = upsertPeer(list, parsePeerText(qr));
  assert.equal(again.added, false);
  const r2 = again.list.find((x) => x.id === '192.168.7.40:50551')!;
  assert.equal(r2.paired_at, '2026-11-02T09:00:00.000Z');
  assert.equal(r2.pin, '0123456789abcdef');
  assert.equal(tidyBook(again.list).find((x) => x.id === r2.id)!.pin, '0123456789abcdef', 'the tidy keeps it');
  // a record written with paired_at reset (a re-pair that stamps now) gets the first one back on write
  const b = tmpBook();
  try {
    writePeers([...book.slice(0, 2), { ...book[2], paired_at: '2026-11-24T00:00:00.000Z' }, book[3]], b.file);
    assert.equal(readPeers(b.file).find((x) => x.id === 'wid-aaaa-0001')?.paired_at, '2026-11-02T09:00:00.000Z');
  } finally { b.done(); }
});

test('K4: another certificate at a known address is not adopted', () => {
  const book = realShape();
  // someone else answers at phone A's old wi-fi address with another certificate
  const stranger = parsePeerText(JSON.stringify({ k: 'kula-peer', v: 3, id: '10.0.0.11:50551', name: 'other', host: '10.0.0.11', port: 50551, fp: FP_X, pin: 'feedfacefeedface' }));
  const { list } = upsertPeer(book, stranger);
  const s = list.find((x) => x.id === '10.0.0.11:50551')!;
  assert.equal(s.paired_at, null);
  assert.equal(s.pin, 'feedfacefeedface', 'it still has to pair with its own code');
  const tidy = tidyBook(list);
  assert.equal(tidy.length, 5, 'not merged into the record at the same address');
  assert.equal(tidy.find((x) => x.id === 'wid-aaaa-0001')?.fp, FP_A, 'the pinned certificate is unchanged');
  assert.equal(tidy.find((x) => x.id === '10.0.0.11:50551')?.paired_at, null);
  assert.equal(groupPeers(tidy).length, 3, 'a row of its own');
  // under the known id itself, another certificate: no paired_at from the old record
  const swap = upsertPeer(book, { ...book[2], fp: FP_X, pin: 'feedfacefeedface', paired_at: null });
  const w = swap.list.find((x) => x.id === 'wid-aaaa-0001')!;
  assert.equal(w.paired_at, null);
  assert.equal(w.pin, 'feedfacefeedface');
  // and a worker id shared with another certificate carries no trust in the tidy either
  const t = tidyBook([book[2], rec({ id: 'x', fp: FP_X, wid: 'wid-aaaa-0001', host: '10.0.0.99', paired_at: null, pin: 'feedfacefeedface' })]);
  assert.equal(t[1].paired_at, null);
  assert.equal(t[1].pin, 'feedfacefeedface');
});

test('v1 records (no fingerprint) are untouched, even two at the same address', () => {
  const v1a = rec({ id: '10.0.0.30:50551', fp: null, secret: '0123456789abcdef', host: '10.0.0.30', paired_at: null, ring: 'circle' });
  const v1b = rec({ id: 'other-v1', fp: null, secret: 'fedcba9876543210', host: '10.0.0.30', paired_at: null });
  const list = [v1a, v1b, ...realShape()];
  const tidy = tidyBook(list);
  assert.equal(tidy.length, 6);
  assert.equal(tidy[0], v1a);
  assert.equal(tidy[1], v1b);
  assert.equal(tidy[1].ring, undefined, 'no ring carried between v1 records');
  assert.equal(groupPeers(tidy).length, 4, 'each v1 record its own row');
});

test('null paths: an empty book, a record with no host, a worker id naming a record that is gone, junk in the list', () => {
  assert.deepEqual(tidyBook([]), []);
  assert.deepEqual(tidyBook(undefined as unknown as Peer[]), []);
  const nohost = rec({ id: 'anchor:c3c3c3c3', host: '', port: 0, fp: FP_X, route: { via: 'anchor', anchor: 'self' } as Peer['route'] });
  assert.deepEqual(tidyBook([nohost]), [nohost]);
  const orphan = rec({ id: 'cable:S9', host: '127.0.0.1', port: 41009, cable: { serial: 'S9' }, wid: 'gone-id' });
  const t = tidyBook([orphan]);
  assert.equal(t[0], orphan);
  assert.equal(groupPeers(t).length, 1);
  const junk = [null, 7, orphan] as unknown as Peer[];
  assert.equal(tidyBook(junk).length, 3, 'what is not a record is kept as it is, never thrown on');
  const b = tmpBook();
  try {
    writePeers([], b.file);
    assert.deepEqual(readPeers(b.file), []);
  } finally { b.done(); }
});
