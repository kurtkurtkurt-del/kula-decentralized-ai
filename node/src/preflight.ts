// Before a load (docs/BAGLANTI.md, "uygulamanın içindeki kontroller", D1 and D4): four checks
// and the decisions a human must accept, from facts the engine gathered. Pure: no files, no
// network, no clock; the same facts give the same answer. After the load (D3) a short test
// question, and the judge of its answer.
//
// Checks (D1): `file` every device that has the model file has the expected sha256; `same`
// every device ends up with the same file (no two fingerprints differ, and a device without it
// has somewhere to fetch it from); `engine` every device runs the same llama.cpp tag; `road`
// every device has a road that answers. Each carries one plain line that names the device.
//
// Decisions (D4): `download:<id>` whenever a device has to download the model itself;
// `wire:<id>` when more than 50 MB is predicted to cross the network to a device off the lan;
// `slow:<id>` for a road through an anchor or a link under 1 MB/s.
import type { AddrVia, PeerKind } from './peers.js';

const MB = 1024 * 1024;
const GB = 1024 * MB;
/** more than this predicted over the wire to a device off the lan asks first */
export const WIRE_ASK_BYTES = 50 * MB;
/** a link slower than this (MB/s, as link.ts measures) asks first */
export const SLOW_MBPS = 1;

/** how a device is reached: this computer itself, an address (peers.ts AddrVia), an anchor (road.ts), or no road that answers */
export type RoadKind = 'here' | AddrVia | 'anchor';

export interface DeviceFacts {
  id: string;
  name: string;
  kind: PeerKind;
  here?: boolean;                                  // this computer
  file: { present: boolean; sha256?: string | null; size?: number | null };
  llama?: string | null;                           // its llama.cpp tag (llama.ts TAG), e.g. b11157
  road: { kind: RoadKind | null; mbps?: number | null };  // mbps: MB/s, link.ts
  predictedWireBytes?: number | null;              // bytes the load is predicted to send it
}

export interface ModelFacts { name: string; sha256?: string | null; size?: number | null; url?: string | null }

export interface PreflightFacts { model: ModelFacts; devices: DeviceFacts[] }

export type CheckId = 'file' | 'same' | 'engine' | 'road';
export interface Check { id: CheckId; ok: boolean; line: string; devices: string[] }  // devices: ids it names as wrong

// bytes: what the yes is for (the download, the bytes over the wire; 0 when it is no amount).
// yes: what the page sends back in `agreed`: the id, this model and this amount, so a yes never
// covers another model or a much bigger amount (unagreed)
export interface Decision { id: string; device: string; line: string; accept: string; bytes: number; yes: string }

export interface Preflight { checks: Check[]; decisions: Decision[]; ok: boolean }

const who = (d: DeviceFacts): string => (d.here ? 'this computer' : d.name?.trim() || d.id);
const names = (ds: DeviceFacts[]): string => {
  const n = ds.map(who);
  return n.length <= 1 ? n.join('') : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
};
const known = (s: string | null | undefined): s is string => typeof s === 'string' && s.length > 0;
const num = (x: number | null | undefined): x is number => typeof x === 'number' && Number.isFinite(x);

/** a size for people: "1.8 GB", "640 MB", or "an unknown size" */
export function sizeWords(bytes: number | null | undefined): string {
  if (!num(bytes) || bytes <= 0) return 'an unknown size';
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / MB))} MB`;
}

/** the most common value, ties broken by first seen */
function mostCommon(xs: string[]): string | null {
  const count = new Map<string, number>();
  for (const x of xs) count.set(x, (count.get(x) ?? 0) + 1);
  let best: string | null = null, n = 0;
  for (const [x, c] of count) if (c > n) { best = x; n = c; }
  return best;
}

function fileCheck(f: PreflightFacts): Check {
  const want = f.model.sha256;
  const unchecked: DeviceFacts[] = [], wrong: DeviceFacts[] = [], blind: DeviceFacts[] = [];
  for (const d of f.devices) {
    if (!d.file?.present) continue;  // it downloads the file and checks it then (a decision)
    if (!known(d.file.sha256)) unchecked.push(d);
    else if (!known(want)) blind.push(d);
    else if (d.file.sha256.toLowerCase() !== want.toLowerCase()) wrong.push(d);
  }
  const bad = [...wrong, ...unchecked, ...blind];
  if (!bad.length) return { id: 'file', ok: true, line: `every copy of ${f.model.name} has the right fingerprint.`, devices: [] };
  const parts: string[] = [];
  if (wrong.length) parts.push(`${names(wrong)} ${wrong.length > 1 ? 'have' : 'has'} a copy of ${f.model.name} that is not the right file: delete it there and let it download again.`);
  if (unchecked.length) parts.push(`${names(unchecked)} ${unchecked.length > 1 ? 'have' : 'has'} ${f.model.name} but its fingerprint was never checked: let kula check the file there, then try again.`);
  if (blind.length) parts.push(`the right fingerprint of ${f.model.name} is not known, so the copy on ${names(blind)} cannot be checked: pick the model again from the list.`);
  return { id: 'file', ok: false, line: parts.join(' '), devices: bad.map((d) => d.id) };
}

function sameCheck(f: PreflightFacts): Check {
  const holders = f.devices.filter((d) => d.file?.present && known(d.file.sha256));
  const want = known(f.model.sha256) ? f.model.sha256.toLowerCase() : mostCommon(holders.map((d) => d.file.sha256!.toLowerCase()));
  const odd = want === null ? [] : holders.filter((d) => d.file.sha256!.toLowerCase() !== want);
  const stranded = known(f.model.url) ? [] : f.devices.filter((d) => !d.file?.present);
  if (!odd.length && !stranded.length) return { id: 'same', ok: true, line: 'every device will use the same file.', devices: [] };
  const parts: string[] = [];
  if (odd.length) parts.push(`${names(odd)} ${odd.length > 1 ? 'hold' : 'holds'} a different file from the other devices: let ${odd.length > 1 ? 'them' : 'it'} download ${f.model.name} again so all match.`);
  if (stranded.length) parts.push(`${names(stranded)} ${stranded.length > 1 ? 'do' : 'does'} not have ${f.model.name} and there is nowhere to fetch it from: put the file on this computer or pick a model from the list.`);
  return { id: 'same', ok: false, line: parts.join(' '), devices: [...odd, ...stranded].map((d) => d.id) };
}

function engineCheck(f: PreflightFacts): Check {
  const silent = f.devices.filter((d) => !known(d.llama));
  const tagged = f.devices.filter((d) => known(d.llama));
  const here = tagged.find((d) => d.here);
  const want = here ? here.llama! : mostCommon(tagged.map((d) => d.llama!));
  const odd = want === null ? [] : tagged.filter((d) => d.llama !== want);
  if (!odd.length && !silent.length) return { id: 'engine', ok: true, line: want ? `every device runs llama.cpp ${want}.` : 'no device to compare.', devices: [] };
  const parts: string[] = [];
  if (odd.length) parts.push(`${names(odd)} ${odd.length > 1 ? 'run' : 'runs'} a different llama.cpp (${[...new Set(odd.map((d) => d.llama))].join(', ')}) from ${here ? 'this computer' : 'the others'} (${want}): update kula on ${odd.length > 1 ? 'them' : 'it'} so they match.`);
  if (silent.length) parts.push(`${names(silent)} did not say which llama.cpp ${silent.length > 1 ? 'they run' : 'it runs'}: update kula there and try again.`);
  return { id: 'engine', ok: false, line: parts.join(' '), devices: [...odd, ...silent].map((d) => d.id) };
}

function roadCheck(f: PreflightFacts): Check {
  if (!f.devices.length) return { id: 'road', ok: false, line: 'there is no device to load on: pick this computer or a device first.', devices: [] };
  const lost = f.devices.filter((d) => !d.here && !d.road?.kind);
  if (!lost.length) return { id: 'road', ok: true, line: 'every device answers.', devices: [] };
  return { id: 'road', ok: false, line: `${names(lost)} cannot be reached right now: open kula on ${lost.length > 1 ? 'them' : 'it'}, keep ${lost.length > 1 ? 'them' : 'it'} online, then try again.`, devices: lost.map((d) => d.id) };
}

type Asked = Omit<Decision, 'yes'>;
const withYes = (model: string, d: Asked): Decision => ({ ...d, yes: `${d.id}|${model}|${Math.round(d.bytes)}` });
/** the model a yes is for: its fingerprint, else its name (never a "|") */
export const modelKey = (m: ModelFacts): string => (known(m.sha256) ? m.sha256.toLowerCase() : m.name).replace(/\|/g, ' ');

/** the wire decision for one device, or null when nothing has to be asked: at home, or not much */
export function wireDecision(model: ModelFacts, d: { id: string; name: string; road: RoadKind | null }, bytes: number | null | undefined): Decision | null {
  if (d.road === 'here' || d.road === 'lan' || !num(bytes) || bytes <= WIRE_ASK_BYTES) return null;
  return withYes(modelKey(model), {
    id: `wire:${d.id}`, device: d.id, bytes,
    line: `about ${sizeWords(bytes)} of the model will cross the internet to ${d.name}.`,
    accept: `the load sends about ${sizeWords(bytes)} over ${d.name}'s internet connection, which takes longer and may use paid data.`,
  });
}

function decisionsOf(f: PreflightFacts): Decision[] {
  const out: Asked[] = [];
  const size = sizeWords(f.model.size);
  for (const d of f.devices) {
    const n = who(d);
    if (!d.file?.present) out.push({
      id: `download:${d.id}`, device: d.id, bytes: num(f.model.size) ? f.model.size : 0,
      line: `${n} has to download ${f.model.name} itself (${size}).`,
      accept: `${n} uses ${size} of its internet and storage; on mobile data this can cost money.`,
    });
    const road = d.here ? 'here' : d.road?.kind ?? null;
    const wire = wireDecision(f.model, { id: d.id, name: n, road }, d.predictedWireBytes);
    if (wire) out.push(wire);
    const mbps = d.road?.mbps;
    const slowLink = road !== 'here' && num(mbps) && mbps < SLOW_MBPS;
    if (road === 'anchor' || slowLink) out.push({
      id: `slow:${d.id}`, device: d.id, bytes: 0,
      line: road === 'anchor'
        ? `${n} is reached only through another computer (an anchor), which is slow.`
        : `the link to ${n} is slow (${mbps!.toFixed(1)} MB/s).`,
      accept: `loading takes longer and answers come more slowly while ${n} is part of this chat.`,
    });
  }
  return out.map((d) => withYes(modelKey(f.model), d));
}

/** the checks and decisions for one load, from facts only */
export function preflight(facts: PreflightFacts): Preflight {
  const f: PreflightFacts = { model: facts?.model ?? { name: 'the model' }, devices: Array.isArray(facts?.devices) ? facts.devices : [] };
  const checks = [fileCheck(f), sameCheck(f), engineCheck(f), roadCheck(f)];
  return { checks, decisions: decisionsOf(f), ok: checks.every((c) => c.ok) };
}

/** a later amount may be this much above the one agreed to: two looks never predict the same byte */
export const YES_SLACK = 1.25;
/** the decision ids not yet agreed to: a yes (Decision.yes) counts for its device, its kind, its
 *  model and up to its amount */
export function unagreed(decisions: Decision[], agreed: Iterable<string> | null | undefined): string[] {
  const yes = [...(agreed ?? [])].map((y) => /^(.*)\|([^|]*)\|(\d+)$/s.exec(String(y))).filter((m): m is RegExpExecArray => !!m);
  const covered = (d: Decision) => yes.some((m) => {
    const mine = /\|([^|]*)\|\d+$/.exec(d.yes);
    return m[1] === d.id && m[2] === mine?.[1] && d.bytes <= Number(m[3]) * YES_SLACK + 1;
  });
  return decisions.filter((d) => !covered(d)).map((d) => d.id);
}


// D3: after the load, three common words to repeat back.
export const TEST_WORDS = [
  'apple', 'river', 'cloud', 'house', 'green', 'table', 'water', 'stone', 'bread', 'light',
  'chair', 'music', 'paper', 'horse', 'garden', 'window', 'yellow', 'summer', 'winter', 'orange',
  'bottle', 'forest', 'mountain', 'pencil', 'flower', 'button', 'silver', 'candle', 'rabbit', 'tiger',
] as const;

/** a small seeded generator (mulberry32): same seed, same words */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface TestQuestion { prompt: string; words: [string, string, string] }

/** three different common words and the prompt that asks for them back; a seed fixes the words */
export function testQuestion(seed: number = Math.floor(Math.random() * 2 ** 32)): TestQuestion {
  const r = rng(Number.isFinite(seed) ? seed : 0);
  const pool: string[] = [...TEST_WORDS];
  const words: string[] = [];
  while (words.length < 3) words.push(pool.splice(Math.floor(r() * pool.length), 1)[0]);
  const w = words as [string, string, string];
  return { prompt: `Repeat these three words exactly and nothing else: ${w.join(' ')}`, words: w };
}

/** the answer without its thinking: closed blocks, a block never closed, a lone closing tag's lead */
export function stripThink(answer: string): string {
  let s = String(answer ?? '').replace(/<think>[\s\S]*?<\/think>/giu, ' ');
  s = s.replace(/<think>[\s\S]*$/iu, ' ');
  const close = s.toLowerCase().lastIndexOf('</think>');
  if (close >= 0) s = s.slice(close + '</think>'.length);
  return s;
}

export interface Judgement { ok: boolean; line: string }

/** passes when the three words appear in order (any case, punctuation ignored) after the thinking */
export function judge(answer: string | null | undefined, words: readonly string[]): Judgement {
  const said = stripThink(answer ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const want = (words ?? []).map((w) => String(w).toLowerCase());
  let i = 0;
  for (const t of said) if (i < want.length && t === want[i]) i++;
  if (want.length && i === want.length) return { ok: true, line: `it works: the model repeated "${want.join(' ')}".` };
  if (!said.length) return { ok: false, line: 'it does not work: the model gave no answer.' };
  const missing = want.filter((w) => !said.includes(w));
  return {
    ok: false,
    line: missing.length
      ? `it does not work: the model did not say "${missing.join('", "')}" when asked to repeat "${want.join(' ')}".`
      : `it does not work: the model said the words out of order when asked to repeat "${want.join(' ')}".`,
  };
}
