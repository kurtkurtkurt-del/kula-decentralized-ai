// ui/ruminate.ts (19.11.2026): thinking that goes in circles without writing anything twice word for
// word is told; ordinary thinking, answers outside <think> and short thinking never are. Every
// text here is synthetic (test/fixtures/ruminate-text.ts), never a person's chat.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { circleGuard, MIN_WORDS, EVERY, HOT_CHECKS } = await import('../src/ui/ruminate.ts');
const { rumination, prose, exactLoop, pieces } = await import('./fixtures/ruminate-text.ts');

/** push `parts` through a fresh guard: when it first said so (the thinking's words then), how often, and the end */
function run(parts: string[], now?: () => number) {
  const g = circleGuard(now);
  let first: number | null = null, told = 0, maxReuse = 0;
  for (const p of parts) {
    if (g.push(p)) { told++; if (first === null) first = g.state().words; }
    maxReuse = Math.max(maxReuse, g.state().reuse);
  }
  return { g, first, told, maxReuse, end: g.state() };
}
const think = (t: string, after = ' and here is the answer.') => `<think>${t}</think>${after}`;

test('the rumination is told, never before 600 words of thinking, and it latches on hot checks in a row', () => {
  const text = rumination(1600);
  // while it still thinks: no closing tag yet
  const r = run(pieces(`<think>${text}`));
  assert.ok(r.first !== null, `never told (max reuse ${r.maxReuse})`);
  assert.ok(r.first! >= MIN_WORDS, `told at ${r.first} words, before ${MIN_WORDS}`);
  assert.equal(r.first, r.g.circledAt());
  assert.ok(r.first! <= MIN_WORDS + EVERY * (HOT_CHECKS + 4), `told late: ${r.first}`);
  assert.ok(r.told > 1, 'told again at later checks while it still thinks');
  assert.equal(r.end.thinking, true);
  assert.equal(r.end.circling, true);
  assert.ok(r.end.reuse >= 0.2 && r.end.reuse <= 1, String(r.end.reuse));
  assert.equal(r.end.reuse, Math.round(r.end.reuse * 100) / 100, 'two decimals');
  // after </think>: no longer thinking, no longer circling, but it did circle
  const done = run(pieces(think(text)));
  assert.equal(done.end.thinking, false);
  assert.equal(done.end.circling, false);
  assert.equal(done.g.circled(), true);
  assert.equal(done.g.push('more words after the answer'), false);
});

test('an exact loop inside the thinking is told too (after 600 words)', () => {
  const r = run(pieces(`<think>${exactLoop(1000)}`));
  assert.ok(r.first !== null && r.first >= MIN_WORDS, String(r.first));
  assert.equal(r.end.reuse, 1);
});

test('ordinary thinking of 450 and 1500 words is never told', () => {
  for (const n of [450, 1500]) {
    const r = run(pieces(think(prose(n, n))));
    assert.equal(r.first, null, `${n} words told at ${r.first}`);
    assert.equal(r.g.circled(), false);
    assert.ok(r.maxReuse < 0.1, `${n}: reuse ${r.maxReuse}`);
    assert.ok(r.end.words >= n, `${n}: counted ${r.end.words}`);
  }
});

test('nothing outside <think> counts: no tags, the answer after </think>, text before <think>', () => {
  const text = rumination(1600);
  const none = run(pieces(text));
  assert.equal(none.first, null);
  assert.equal(none.end.words, 0);
  const after = run(pieces(`<think>short thought.</think>${text}`));
  assert.equal(after.first, null);
  assert.equal(after.end.words, 2);
  const before = run(pieces(`${text}<think>now a short thought`));
  assert.equal(before.first, null);
  assert.ok(before.end.thinking);
  assert.ok(before.end.words <= 4, String(before.end.words));
});

test('tags split across tokens are found, and a word split across tokens is one word', () => {
  const r = run(['<th', 'in', 'k>one tw', 'o thr', 'ee</t', 'hin', 'k>four five']);
  assert.equal(r.end.words, 3);
  assert.equal(r.end.thinking, false);
  const g = circleGuard();
  for (const c of ['<', 't', 'h', 'i', 'n', 'k', '>', 'a', 'b', ' ', 'c']) g.push(c);
  assert.equal(g.state().thinking, true);
  g.push('d<'); g.push('/thi'); g.push('nk'); g.push('>');
  assert.equal(g.state().thinking, false);
  assert.equal(g.state().words, 2, 'ab and cd');
});

test('char by char and the whole text at once give the same result', () => {
  for (const text of [rumination(1600, 5), prose(1500, 9), exactLoop(900), 'Ünïcode wörds, 数字 123 and 😀 emoji; ' + rumination(800, 21)]) {
    const whole = run([`<think>${text}`]);
    const chars = run(Array.from(`<think>${text}`));
    const units = run(`<think>${text}`.split(''));   // UTF-16 units: a surrogate pair cut in two
    for (const x of [chars, units]) {
      assert.equal(x.g.circledAt(), whole.g.circledAt());
      assert.deepEqual({ ...x.end, ms: 0 }, { ...whole.end, ms: 0 });
    }
    const closed = run([think(text)]);
    const closedChars = run(Array.from(think(text)));
    assert.deepEqual({ ...closedChars.end, ms: 0 }, { ...closed.end, ms: 0 });
    assert.equal(closedChars.g.circled(), closed.g.circled());
  }
});

test('ms: from <think> to now while it thinks, to </think> after', () => {
  let t = 1000;
  const g = circleGuard(() => t);
  g.push('<think>a b');
  t = 61_000;
  assert.equal(g.state().ms, 60_000);
  g.push(' c</think>');
  t = 999_000;
  assert.equal(g.state().ms, 60_000);
  assert.deepEqual({ ...g.state() }, { thinking: false, words: 3, ms: 60_000, reuse: 0, circling: false });
});
