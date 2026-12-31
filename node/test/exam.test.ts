// The small exam's checks (tools/exam.mjs): a right answer passes, a wrong or chatty one does not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error a plain .mjs tool
import { QUESTIONS } from '../tools/exam.mjs';

const RIGHT = [
  'Ankara.', 'H₂O', 'Karadeniz ile Marmara Denizi\'ni bağlar.', 'Yaşar Kemal', 'Dört: İlkbahar, yaz, sonbahar, kış.', 'Dar', 'The cat is sleeping under the table.', 'Yarın okula geleceğim.', 'Kitap',
  'Elma\nArmut\nÇilek', 'Tamam.', '10', '200 km', 'Cumartesi', 'Elif',
  'Mars', 'Jane Austen', 'Pacific Ocean', '1945', '```json\n{"name": "kula", "ok": true}\n```', '1, 2, 3, 4, 5', '**BANANA**', '391', '$30.00', 'Ann.', 'Yes, they are.', '42', '10',
  '```js\nconst add = (a, b) => a + b;\n```', '10 am',
];
const WRONG = [
  'İstanbul', 'CO2', 'Ege ile Akdeniz', 'Orhan Pamuk', 'Dört mevsim vardır.', 'Büyük', 'The dog runs.', 'Yarın okula gelicem.', 'Kitaplar',
  'Elma, armut, çilek', 'Tamam, başka bir isteğiniz var mı?', '14', '160', 'Cuma', 'Can',
  'Venus', 'Charlotte Brontë', 'Atlantic', '1944', '{"name": "kula"}', '1 2 3 4 5', 'banana', '381', '10', 'Sam', 'No', '40', '5',
  'const add = (a, b) => a - b;', '3 pm',
];
test('30 questions, half Turkish; each check takes the right answer and refuses the wrong and the empty one', () => {
  assert.equal(QUESTIONS.length, 30);
  assert.equal(QUESTIONS.filter((q: any) => q[0] === 'tr').length, 15);
  QUESTIONS.forEach(([, , q, ok]: any, i: number) => {
    assert.equal(!!ok(RIGHT[i]), true, `${q} ← ${RIGHT[i]}`);
    assert.equal(!!ok(WRONG[i]), false, `${q} ← ${WRONG[i]}`);
    assert.equal(!!ok(''), false, `${q} ← nothing`);
  });
  const by = (start: string) => QUESTIONS.find((q: any) => q[2].startsWith(start))[3];
  assert.equal(by('Metin:')('Perşembe günü İzmir\'e giden kişi **Elif**\'dir.'), true, 'a sentence that says it is right');
  assert.equal(by('Tom is')('Ann is the shortest.'), true);
  assert.equal(by('Bir yılda')('Bahar, yaz, sonbahar ve kış.'), true);
  assert.equal(by('Bir yılda')('Yaz, sonbahar ve kış.'), false);
  assert.equal(by('Bir yılda')('Bir yılda **4 mevsim** vardır: ilkbahar, yaz, sonbahar, kış.'), true);
  assert.equal(by('Bir yılda')('Yılın toplam **12 mevsimi** vardır: kış, yaz, ilkbahar, sonbahar.'), false);
  assert.equal(by('Tom is')('Sam, or maybe Ann'), false);
  assert.equal(by('Yalnız "tamam"')('Tabii: tamam'), false, 'where the form is the question, the form counts');
});
