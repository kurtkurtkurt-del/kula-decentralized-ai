// ui/loop.ts (19.11.2026): a model writing the same lines over and over is caught; ordinary text,
// lists, tables and code are not.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { loopBlock, loopGuard, MIN_SPAN } = await import('../src/ui/loop.ts');

const BLOCK = `* Okay, I think the user is just asking "what's up?" with a typo.\n* Wait, "naber" -> "naber".\n`;

test('the screenshot loop: two thinking lines again and again', () => {
  const g = loopGuard();
  let at = -1, text = 'the user wrote naber. ';
  for (let i = 0; i < 40 && at < 0; i++) for (const piece of BLOCK.match(/.{1,5}/gs)!) { text += piece; if (g.push(piece)) { at = text.length; break; } }
  assert.ok(at > 0, 'never caught');
  assert.ok(at < MIN_SPAN + 3 * BLOCK.length + 200, `caught late: ${at} chars`);
  assert.equal(g.tripped(), BLOCK.length);
  assert.equal(g.push('more'), true, 'stays tripped');
});

test('ordinary answers are not loops', () => {
  const cases = [
    Array.from({ length: 60 }, (_, i) => `${i + 1}. step number ${i + 1} of the plan, with its own words ${i * 7}`).join('\n'),
    '| name | size |\n|---|---|\n' + Array.from({ length: 80 }, (_, i) => `| file${i}.txt | ${i * 13} kb |`).join('\n'),
    Array.from({ length: 50 }, (_, i) => `  const x${i} = compute(${i}, values[${i}]);`).join('\n'),
    'ha '.repeat(100),
    'lorem ipsum dolor sit amet, '.repeat(3) + 'and then something else entirely.',
  ];
  for (const c of cases) {
    const g = loopGuard();
    let hit = false;
    for (const piece of c.match(/.{1,4}/gs)!) if (g.push(piece)) { hit = true; break; }
    assert.equal(hit, false, c.slice(0, 40));
  }
});

test('loopBlock: the period of a looping end, 0 otherwise', () => {
  assert.equal(loopBlock('intro. ' + 'abcdefghijklmnopqrst'.repeat(60)), 20);
  assert.equal(loopBlock('short'), 0);
  assert.equal(loopBlock('x'.repeat(5000)), 16, 'one character over and over: caught at the smallest block');
});
