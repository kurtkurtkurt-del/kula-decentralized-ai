// preflight.ts: the four checks before a load, the decisions a human must accept, and the
// test question after it with its judge. All pure: facts in, answer out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  preflight, unagreed, testQuestion, judge, stripThink, sizeWords, TEST_WORDS,
  WIRE_ASK_BYTES, SLOW_MBPS, type DeviceFacts, type PreflightFacts, type CheckId,
} from '../src/preflight.ts';

const MB = 1024 * 1024;
const SHA = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const TAG = 'b11157';
const model = { name: 'Qwen3 1.7B', sha256: SHA, size: Math.round(1.8 * 1024 * MB), url: 'https://huggingface.co/x/y.gguf' };

const here = (o: Partial<DeviceFacts> = {}): DeviceFacts => ({
  id: 'self', name: 'Mac', kind: 'pc', here: true, file: { present: true, sha256: SHA, size: model.size }, llama: TAG, road: { kind: 'here' }, ...o,
});
const phone = (o: Partial<DeviceFacts> = {}): DeviceFacts => ({
  id: 'p1', name: 'Pixel', kind: 'phone', file: { present: true, sha256: SHA, size: model.size }, llama: TAG, road: { kind: 'lan', mbps: 40 }, predictedWireBytes: 3 * MB, ...o,
});
const pc = (o: Partial<DeviceFacts> = {}): DeviceFacts => ({
  id: 'p2', name: 'Berlin PC', kind: 'pc', file: { present: true, sha256: SHA, size: model.size }, llama: TAG, road: { kind: 'ipv6', mbps: 5 }, predictedWireBytes: 3 * MB, ...o,
});
const facts = (devices: DeviceFacts[], m: Partial<PreflightFacts['model']> = {}): PreflightFacts => ({ model: { ...model, ...m }, devices });

const failing = (r: ReturnType<typeof preflight>): CheckId[] => r.checks.filter((c) => !c.ok).map((c) => c.id);
const check = (r: ReturnType<typeof preflight>, id: CheckId) => r.checks.find((c) => c.id === id)!;

test('all checks pass on matching devices, ok, no decisions', () => {
  const r = preflight(facts([here(), phone(), pc()]));
  assert.deepEqual(r.checks.map((c) => c.id), ['file', 'same', 'engine', 'road']);
  assert.deepEqual(failing(r), []);
  assert.equal(r.ok, true);
  assert.deepEqual(r.decisions, []);
  for (const c of r.checks) assert.ok(c.line.length > 0);
});

test('file fails alone: a copy whose fingerprint was never checked names the device', () => {
  // a wrong fingerprint fails `same` too (next test); an unchecked one fails `file` only
  const r = preflight(facts([here(), phone({ file: { present: true, sha256: null, size: model.size } })]));
  assert.deepEqual(failing(r), ['file']);
  assert.equal(r.ok, false);
  assert.match(check(r, 'file').line, /Pixel/);
  assert.match(check(r, 'file').line, /check the file/);
  assert.deepEqual(check(r, 'file').devices, ['p1']);
});

test('file: a copy with the wrong fingerprint is named and told to download again', () => {
  const r = preflight(facts([here(), phone({ file: { present: true, sha256: OTHER } })]));
  assert.ok(failing(r).includes('file'));
  assert.match(check(r, 'file').line, /Pixel has a copy of Qwen3 1\.7B that is not the right file: delete it/);
  assert.equal(r.ok, false);
});

test('same fails alone: a device without the file and nowhere to fetch it from', () => {
  const r = preflight(facts([here(), phone({ file: { present: false } })], { url: null }));
  assert.deepEqual(failing(r), ['same']);
  assert.match(check(r, 'same').line, /Pixel does not have Qwen3 1\.7B and there is nowhere to fetch it from/);
  assert.deepEqual(check(r, 'same').devices, ['p1']);
});

test('same: with no expected fingerprint, the odd copy is named against the others', () => {
  const r = preflight(facts([here(), pc(), phone({ file: { present: true, sha256: OTHER } })], { sha256: null }));
  assert.match(check(r, 'same').line, /Pixel holds a different file/);
  assert.deepEqual(check(r, 'same').devices, ['p1']);
  assert.equal(check(r, 'file').ok, false);   // and none of them can be checked
  assert.match(check(r, 'file').line, /right fingerprint of Qwen3 1\.7B is not known/);
});

test('engine fails alone: a different llama.cpp names the device and the tags', () => {
  const r = preflight(facts([here(), phone({ llama: 'b10000' })]));
  assert.deepEqual(failing(r), ['engine']);
  const line = check(r, 'engine').line;
  assert.match(line, /Pixel runs a different llama\.cpp \(b10000\) from this computer \(b11157\): update kula/);
});

test('engine: a device that did not say its tag is named', () => {
  const r = preflight(facts([here(), phone({ llama: null })]));
  assert.deepEqual(failing(r), ['engine']);
  assert.match(check(r, 'engine').line, /Pixel did not say which llama\.cpp/);
});

test('road fails alone: a device with no road names it', () => {
  const r = preflight(facts([here(), pc({ road: { kind: null } })]));
  assert.deepEqual(failing(r), ['road']);
  assert.match(check(r, 'road').line, /Berlin PC cannot be reached right now: open kula/);
  assert.deepEqual(check(r, 'road').devices, ['p2']);
});

test('lines name several devices together', () => {
  const r = preflight(facts([here(), phone({ road: { kind: null } }), pc({ road: { kind: null } })]));
  assert.match(check(r, 'road').line, /Pixel and Berlin PC cannot be reached/);
});

test('download: always when a device has to fetch the model itself, with the size', () => {
  const r = preflight(facts([here(), phone({ file: { present: false } })]));
  assert.equal(r.ok, true);
  assert.deepEqual(r.decisions.map((d) => d.id), ['download:p1']);
  assert.match(r.decisions[0].line, /Pixel has to download Qwen3 1\.7B itself \(1\.8 GB\)/);
  assert.ok(r.decisions[0].accept.length > 0);
  // this computer too, and on the lan too
  const s = preflight(facts([here({ file: { present: false } })]));
  assert.deepEqual(s.decisions.map((d) => d.id), ['download:self']);
  assert.match(s.decisions[0].line, /this computer has to download/);
});

test('wire: over 50 MB off the lan asks; at 50 MB or on the lan does not', () => {
  const ids = (d: DeviceFacts) => preflight(facts([here(), d])).decisions.map((x) => x.id);
  assert.equal(WIRE_ASK_BYTES, 50 * MB);
  assert.deepEqual(ids(pc({ predictedWireBytes: 50 * MB })), []);
  assert.deepEqual(ids(pc({ predictedWireBytes: 50 * MB + 1 })), ['wire:p2']);
  assert.deepEqual(ids(pc({ road: { kind: 'mapped', mbps: 5 }, predictedWireBytes: 900 * MB })), ['wire:p2']);
  assert.deepEqual(ids(phone({ predictedWireBytes: 900 * MB })), []);       // lan: never asks
  const r = preflight(facts([here(), pc({ predictedWireBytes: 900 * MB })]));
  assert.match(r.decisions[0].line, /about 900 MB of the model will cross the internet to Berlin PC/);
});

test('slow: an anchor road or a link under 1 MB/s asks; exactly 1 MB/s does not', () => {
  const ids = (d: DeviceFacts) => preflight(facts([here(), d])).decisions.map((x) => x.id);
  assert.equal(SLOW_MBPS, 1);
  assert.deepEqual(ids(pc({ road: { kind: 'ipv6', mbps: 1 } })), []);
  assert.deepEqual(ids(pc({ road: { kind: 'ipv6', mbps: 0.9 } })), ['slow:p2']);
  assert.deepEqual(ids(phone({ road: { kind: 'lan', mbps: 0.5 } })), ['slow:p1']);
  assert.deepEqual(ids(pc({ road: { kind: 'anchor', mbps: 50 } })), ['slow:p2']);
  assert.deepEqual(ids(pc({ road: { kind: 'anchor' } })), ['slow:p2']);
  const r = preflight(facts([here(), pc({ road: { kind: 'anchor' } })]));
  assert.match(r.decisions[0].line, /Berlin PC is reached only through another computer/);
});

test('decisions add up per device: download, wire and slow at once', () => {
  const r = preflight(facts([here(), pc({ file: { present: false }, road: { kind: 'anchor', mbps: 0.4 }, predictedWireBytes: 400 * MB })]));
  assert.deepEqual(r.decisions.map((d) => d.id), ['download:p2', 'wire:p2', 'slow:p2']);
  for (const d of r.decisions) { assert.equal(d.device, 'p2'); assert.ok(d.line && d.accept); }
});

test('a yes counts for its device, kind, model and amount; none missing, extras fine', () => {
  const of = (wire: number, model = {}) => preflight(facts([here(), pc({ file: { present: false }, road: { kind: 'anchor' }, predictedWireBytes: wire })], model)).decisions;
  const d = of(100 * MB);
  assert.deepEqual(d.map((x) => x.id), ['download:p2', 'wire:p2', 'slow:p2']);
  const yes = d.map((x) => x.yes);
  assert.deepEqual(unagreed(d, yes), []);
  assert.deepEqual(unagreed(d, new Set([...yes, 'wire:x|m|1'])), []);
  assert.deepEqual(unagreed(d, [yes[0]]), ['wire:p2', 'slow:p2']);
  assert.deepEqual(unagreed(d, ['download:p2', 'wire:p2', 'slow:p2']), ['download:p2', 'wire:p2', 'slow:p2'], 'an id alone is no yes');
  for (const none of [null, undefined, [], ['', '|', '||']]) assert.equal(unagreed(d, none).length, 3);
  assert.deepEqual(unagreed([], undefined), []);
  // a little more is the same yes, much more is not, less is
  assert.deepEqual(unagreed(of(120 * MB), yes), []);
  assert.deepEqual(unagreed(of(130 * MB), yes), ['wire:p2']);
  assert.deepEqual(unagreed(of(60 * MB), yes), []);
  // another model
  assert.equal(unagreed(of(100 * MB, { sha256: 'f'.repeat(64) }), yes).length, 3);
});

test('testQuestion: the same seed gives the same three different common words', () => {
  const a = testQuestion(42), b = testQuestion(42);
  assert.deepEqual(a, b);
  assert.equal(new Set(a.words).size, 3);
  for (const w of a.words) assert.ok((TEST_WORDS as readonly string[]).includes(w));
  assert.equal(a.prompt, `Repeat these three words exactly and nothing else: ${a.words.join(' ')}`);
  const seen = new Set([1, 2, 3, 4, 5, 6, 7, 8].map((s) => testQuestion(s).words.join(' ')));
  assert.ok(seen.size > 1, 'different seeds give different words');
  assert.equal(testQuestion().words.length, 3);
  assert.equal(testQuestion(Number.NaN).words.length, 3);
});

test('judge: exact, inside chatter, after thinking, any case and punctuation pass', () => {
  const w = ['apple', 'river', 'cloud'];
  assert.equal(judge('apple river cloud', w).ok, true);
  assert.equal(judge('Sure! Here they are: apple river cloud. Hope that helps.', w).ok, true);
  assert.equal(judge('<think>they want apple then river then cloud</think>\napple river cloud', w).ok, true);
  assert.equal(judge('<think>first</think><THINK>second cloud river apple</THINK>apple river cloud', w).ok, true);
  assert.equal(judge('the user wants cloud river apple...</think> apple river cloud', w).ok, true);
  assert.equal(judge('APPLE, River; "cloud"!', w).ok, true);
  assert.match(judge('apple river cloud', w).line, /^it works/);
});

test('judge: unclosed think, wrong order, missing word, empty fail with a reason', () => {
  const w = ['apple', 'river', 'cloud'];
  const unclosed = judge('<think>I should say apple river cloud', w);
  assert.equal(unclosed.ok, false);
  assert.match(unclosed.line, /gave no answer/);
  const order = judge('cloud river apple', w);
  assert.equal(order.ok, false);
  assert.match(order.line, /out of order/);
  const missing = judge('apple cloud', w);
  assert.equal(missing.ok, false);
  assert.match(missing.line, /did not say "river"/);
  assert.equal(judge('pineapple river cloud', w).ok, false);   // whole words only
  assert.equal(judge('', w).ok, false);
  assert.equal(judge(null, w).ok, false);
  assert.equal(judge('apple river cloud', []).ok, false);
  assert.equal(stripThink('<think>x</think>y').trim(), 'y');
});

test('null paths: missing sha, missing size, no road, no devices, this computer only', () => {
  assert.doesNotThrow(() => preflight(facts([here({ file: { present: true } }), phone({ road: { kind: null } })], { sha256: undefined, size: undefined })));
  const noSize = preflight(facts([here(), phone({ file: { present: false } })], { size: null }));
  assert.match(noSize.decisions[0].line, /an unknown size/);
  const noRoad = preflight(facts([here(), { id: 'x', name: '', kind: 'phone', file: { present: true, sha256: SHA }, llama: TAG, road: { kind: null } }]));
  assert.match(check(noRoad, 'road').line, /^x cannot be reached/);
  const empty = preflight(facts([]));
  assert.equal(empty.ok, false);
  assert.deepEqual(failing(empty), ['road']);
  assert.match(check(empty, 'road').line, /no device to load on/);
  assert.deepEqual(empty.decisions, []);
  assert.doesNotThrow(() => preflight({} as PreflightFacts));
  assert.doesNotThrow(() => preflight(null as unknown as PreflightFacts));
  const alone = preflight(facts([here({ road: { kind: null } })]));
  assert.equal(alone.ok, true);
  assert.deepEqual(alone.decisions, []);
  const aloneFetch = preflight(facts([here({ file: { present: false }, predictedWireBytes: 0 })], { url: undefined, sha256: undefined, size: undefined }));
  assert.equal(check(aloneFetch, 'same').ok, false);
  assert.deepEqual(aloneFetch.decisions.map((d) => d.id), ['download:self']);
  assert.equal(sizeWords(undefined), 'an unknown size');
  assert.equal(sizeWords(640 * MB), '640 MB');
});
