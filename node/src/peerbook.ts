// The peer book's invariants (24.11.2026, docs/BAGLANTI.md K1-K5). peers.json stays what it was:
// a Peer[] with one record per road (the cable, the wi-fi, a relay), read at many places by record
// id. A device is its certificate (K1), so the records that show one fingerprint are one device
// (K2) and what belongs to the device, not to the road, is made equal across them:
//
//   - the ring: the widest any record has (K5: a ring set on one road holds for the device);
//   - the name the person gave (named), when one record has it;
//   - a "mine" claim still waiting for an answer;
//   - the worker id (wid);
//   - paired_at: the earliest. Trust is given once (K3): a record of a paired certificate is
//     paired too. A one-time code on it stays for the gate to ask for (peers.ts upsertPeer).
//
// Only the fingerprint joins records here: a worker id or an address never carries trust to
// another certificate (K4). Records without a fingerprint (protocol v1, a secret) are left alone.
//
// An exact duplicate road (the same fingerprint and the same cable serial, or the same
// fingerprint and the same host:port) is one record: the newer ones merge into the oldest, which
// keeps its id; the ids merged away are kept in its `aka`, so a lookup by one still finds it
// (peers.ts findPeer, ui/devices.ts groupOf). No other record id ever changes.
import fs from 'node:fs';
import path from 'node:path';
import type { Peer, Ring } from './peers.js';

const RANK: Ring[] = ['home', 'circle', 'world'];
const ringOf = (p: Peer): Ring => (RANK.includes(p.ring as Ring) ? (p.ring as Ring) : 'home');
const isRecord = (p: unknown): p is Peer => !!p && typeof p === 'object' && typeof (p as Peer).id === 'string';
const fpOf = (p: Peer): string => (typeof p.fp === 'string' ? p.fp.toLowerCase() : '');
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const earliest = (xs: (string | null | undefined)[]): string | null =>
  xs.filter((x): x is string => typeof x === 'string' && x !== '').sort()[0] ?? null;
const latest = (xs: (string | null | undefined)[]): string | null =>
  xs.filter((x): x is string => typeof x === 'string' && x !== '').sort().at(-1) ?? null;

// The road a record is, for finding exact duplicates: null when it has none to compare (no
// fingerprint, a relay, no address).
export function roadKey(p: Peer): string | null {
  const fp = fpOf(p);
  if (!fp) return null;
  if (p.cable && typeof p.cable.serial === 'string' && p.cable.serial) return `${fp}|cable|${p.cable.serial}`;
  if (p.relay) return null;
  const host = typeof p.host === 'string' ? p.host.replace(/^\[|\]$/g, '').toLowerCase() : '';
  if (!host || !p.port) return null;
  return `${fp}|${host}:${p.port}`;
}

// the newer record's road facts over the older one's; the id, added_at and the device's trust
// stay the older one's
function mergeRoad(old: Peer, newer: Peer): Peer {
  const out: Record<string, unknown> = { ...old };
  for (const [k, v] of Object.entries(newer)) {
    if (k === 'id' || k === 'added_at' || k === 'aka' || v === null || v === undefined) continue;
    if (k === 'last_ok') out.last_ok = latest([old.last_ok, v as string]);
    else if (k === 'ring') out.ring = RANK.indexOf(ringOf(newer)) > RANK.indexOf(ringOf(old)) ? newer.ring : ringOf(old);   // a merge never makes a friend's device mine (K5)
    else if (k === 'paired_at') out.paired_at = earliest([old.paired_at, v as string]);
    else if ((k === 'name' || k === 'named') && old.named) continue;
    else out[k] = v;
  }
  const aka = [...(old.aka ?? []), newer.id, ...(newer.aka ?? [])].filter((x, i, a) => x !== old.id && a.indexOf(x) === i);
  out.aka = aka;
  return out as unknown as Peer;
}

/** The book with its invariants: pure, the input is never changed, and a record that needs no
 *  change is returned as the same object. Book order is kept; a merged record stays where the
 *  oldest of its duplicates was. Running it on its own output changes nothing. */
export function tidyBook(list: Peer[]): Peer[] {
  if (!Array.isArray(list)) return [];
  // 1. exact duplicate roads into the oldest
  const byRoad = new Map<string, number[]>();
  list.forEach((p, i) => {
    if (!isRecord(p)) return;
    const k = roadKey(p);
    if (k) byRoad.set(k, [...(byRoad.get(k) ?? []), i]);
  });
  const out: Peer[] = [...list];
  const gone = new Set<number>();
  for (const idx of byRoad.values()) {
    if (idx.length < 2) continue;
    // oldest by added_at, then by book order
    const order = [...idx].sort((a, b) => String(list[a].added_at ?? '\u{FFFF}').localeCompare(String(list[b].added_at ?? '\u{FFFF}')) || a - b);
    let kept = list[order[0]];
    for (const j of order.slice(1)) { kept = mergeRoad(kept, list[j]); gone.add(j); }
    out[order[0]] = kept;
  }
  const merged = out.filter((_, i) => !gone.has(i));

  // 2. what belongs to the device, equal over its records (one fingerprint, one device)
  const byFp = new Map<string, Peer[]>();
  for (const p of merged) {
    if (!isRecord(p)) continue;
    const fp = fpOf(p);
    if (fp) byFp.set(fp, [...(byFp.get(fp) ?? []), p]);
  }
  const fix = new Map<Peer, Partial<Peer>>();
  for (const g of byFp.values()) {
    const ring = g.map(ringOf).reduce((a, b) => (RANK.indexOf(b) > RANK.indexOf(a) ? b : a), 'home' as Ring);
    const named = g.find((p) => p.named === true && typeof p.name === 'string' && p.name);
    const claim = g.map((p) => p.claim).filter((c): c is NonNullable<Peer['claim']> => !!c && typeof c === 'object')
      .sort((a, b) => String(a.at).localeCompare(String(b.at)))[0] ?? null;
    const ids = new Set(g.map((p) => p.id));
    const wids = g.map((p) => p.wid).filter((w): w is string => typeof w === 'string' && w !== '');
    const wid = wids.find((w) => ids.has(w)) ?? wids[0] ?? null;
    const paired = earliest(g.map((p) => p.paired_at));
    for (const p of g) {
      const d: Partial<Peer> = {};
      if (ringOf(p) !== ring) d.ring = ring;
      if (named && (p.name !== named.name || p.named !== true)) { d.name = named.name; d.named = true; }
      if (claim && !same(p.claim, claim)) d.claim = { ...claim };
      if (wid && p.wid !== wid) d.wid = wid;
      if (paired && p.paired_at !== paired) d.paired_at = paired;
      if (Object.keys(d).length) fix.set(p, d);
    }
  }
  return merged.map((p) => (fix.has(p) ? { ...p, ...fix.get(p) } : p));
}

// Written to a temp file first, then renamed; mode 600 on both (the secrets are in it).
export function writeBookFile(list: Peer[], file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
}

export interface Migrated { ok: boolean; backup: string | null; changed: boolean; merged: number; message: string }

/** The book on disk brought to the invariants once: a copy is kept as `<file>.bak-<date>` the
 *  first time (an existing backup is never overwritten, and none is written while one exists),
 *  then the tidied book is written when it differs. A second run changes nothing. A missing or
 *  unreadable book is left alone and said so; this never throws. */
export function migrateBook(file: string, now: Date = new Date()): Migrated {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch {
    return { ok: false, backup: null, changed: false, merged: 0, message: `no peer book at ${file}: nothing to tidy` };
  }
  let list: unknown;
  try { list = JSON.parse(text); } catch { list = null; }
  if (!Array.isArray(list)) return { ok: false, backup: null, changed: false, merged: 0, message: `the peer book at ${file} is not a list: left as it is` };
  let backup: string | null = null;
  try {
    const dir = path.dirname(file);
    const base = path.basename(file);
    const had = fs.readdirSync(dir).some((n) => n.startsWith(`${base}.bak-`));
    if (!had) {
      const name = `${file}.bak-${now.toISOString().slice(0, 10)}`;
      fs.writeFileSync(name, text, { mode: 0o600, flag: 'wx' });
      backup = name;
    }
  } catch (e) {
    return { ok: false, backup: null, changed: false, merged: 0, message: `could not keep a copy of the peer book (${(e as Error).message}): left as it is` };
  }
  const tidy = tidyBook(list as Peer[]);
  const merged = (list as unknown[]).length - tidy.length;
  if (same(tidy, list)) return { ok: true, backup, changed: false, merged: 0, message: 'the peer book was already tidy' };
  try { writeBookFile(tidy, file); } catch (e) {
    return { ok: false, backup, changed: false, merged: 0, message: `could not write the peer book (${(e as Error).message}): left as it is` };
  }
  return { ok: true, backup, changed: true, merged, message: merged ? `the peer book is tidy: ${merged} duplicate way${merged === 1 ? '' : 's'} merged` : 'the peer book is tidy' };
}
