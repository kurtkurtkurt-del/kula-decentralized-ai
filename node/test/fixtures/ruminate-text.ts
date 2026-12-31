// Synthetic thinking for ui/ruminate.ts's tests (19.11.2026), written for them: never a person's chat.
// rumination(): the shape of the "how tall is mia" thinking (wait, could it be <name> from <place>?
// no. okay, writing now.) with a new made-up name each round and a fresh sentence now and then;
// prose(): ordinary thinking that does not repeat itself; exactLoop(): one block over and over.

/** a small seeded random (mulberry32): the same text every run */
export function rand(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SYL = ['zor', 'vel', 'qui', 'drav', 'mon', 'tey', 'lak', 'fen', 'osk', 'rua', 'brix', 'kel', 'nap', 'sio', 'gur', 'wex', 'plo', 'tiv', 'yar', 'xul'];
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

/** made-up names that are no real word, unique within one text: every one is a fixture word */
function namer(r: () => number, used: Set<string>, ending = ''): () => string {
  return () => {
    for (;;) {
      const n = 2 + Math.floor(r() * 2);
      let w = '';
      for (let i = 0; i < n; i++) w += SYL[Math.floor(r() * SYL.length)];
      w += ending;
      if (!used.has(w)) { used.add(w); return cap(w); }
    }
  };
}

const ADJ = ['quiet', 'tall', 'narrow', 'early', 'careful', 'bright', 'heavy', 'rough', 'plain', 'loose', 'steady', 'distant', 'sharp', 'warm', 'thin', 'broad', 'patient', 'odd', 'cheap', 'fresh', 'gentle', 'brief', 'dense', 'rare', 'wide', 'pale', 'stiff', 'humble', 'proud', 'clever', 'hollow', 'silent', 'crisp', 'eager', 'faint', 'grim', 'jolly', 'keen', 'lean', 'mild', 'neat', 'polite', 'quick', 'rapid', 'sober', 'tidy', 'vivid', 'wary', 'young', 'zesty', 'ancient', 'bold', 'calm', 'dusty', 'empty', 'fierce', 'golden', 'hasty', 'icy', 'jagged'];
const NOUN = ['river', 'ladder', 'window', 'teacher', 'garden', 'engine', 'letter', 'market', 'bridge', 'candle', 'harbor', 'kettle', 'lantern', 'mirror', 'needle', 'orchard', 'pocket', 'quarry', 'saddle', 'tunnel', 'valley', 'wagon', 'anchor', 'basket', 'cabin', 'desert', 'feather', 'glacier', 'hammer', 'island', 'jacket', 'kitchen', 'meadow', 'notebook', 'pillow', 'rocket', 'shadow', 'ticket', 'umbrella', 'violin', 'whistle', 'blanket', 'compass', 'drawer', 'fountain', 'helmet', 'journal', 'lighthouse', 'magnet', 'nest', 'pebble', 'puzzle', 'ribbon', 'sponge', 'tower', 'village', 'workshop', 'canyon', 'barrel', 'forest', 'theory', 'measure', 'number', 'question', 'answer', 'reason', 'detail', 'pattern', 'record', 'signal'];
const VERB = ['checks', 'carries', 'builds', 'finds', 'moves', 'paints', 'reads', 'holds', 'opens', 'counts', 'follows', 'lifts', 'shapes', 'turns', 'washes', 'covers', 'fixes', 'gathers', 'hides', 'joins', 'keeps', 'marks', 'names', 'passes', 'raises', 'sorts', 'tests', 'weighs', 'bends', 'calls', 'draws', 'earns', 'fills', 'guides', 'hears', 'lends', 'meets', 'notes', 'orders', 'pulls'];
const PREP = ['near', 'under', 'beside', 'behind', 'across', 'inside', 'past', 'over', 'around', 'along', 'toward', 'beyond'];
const DET = ['the', 'a', 'one', 'that', 'this', 'every', 'some', 'its'];
const pick = <T>(r: () => number, a: T[]) => a[Math.floor(r() * a.length)];

/** one ordinary sentence of about 9–12 words */
function sentence(r: () => number): string {
  const np = () => `${pick(r, DET)} ${pick(r, ADJ)} ${pick(r, NOUN)}`;
  const s = `${np()} ${pick(r, VERB)} ${np()} ${pick(r, PREP)} ${np()}.`;
  return cap(s);
}

const words = (s: string) => (s.match(/[\p{L}\p{N}]+/gu) ?? []).length;

/** ordinary thinking that does not go in circles, about `n` words */
export function prose(n: number, seed = 7): string {
  const r = rand(seed);
  const out: string[] = [];
  let w = 0;
  while (w < n) { const s = sentence(r); out.push(s); w += words(s); }
  return out.join(' ');
}

/** thinking in circles: a new made-up name and place each round, at least `n` words; `names` gets every made-up word */
export function rumination(n: number, seed = 11, names: string[] = []): string {
  const r = rand(seed);
  const used = new Set<string>();
  const who = namer(r, used), where = namer(r, used, 'ton');
  const rounds = [
    (a: string, b: string) => `Wait, could it be ${a} from ${b}? No. Okay, writing now.`,
    (a: string, b: string) => `Wait, one more thing: ${a} from ${b}? No. Okay, go.`,
    (a: string, b: string) => `Actually, maybe ${a} of ${b}? Hmm, no. Okay, writing the answer now.`,
    (a: string, b: string) => `But what about ${a}, the one in ${b}? No, not that one. Okay.`,
  ];
  const out: string[] = ['The user asks how tall someone is. I should check who is meant.'];
  let w = words(out[0]);
  while (w < n) {
    const a = who(), b = where();
    names.push(a, b);
    const s = pick(r, rounds)(a, b) + (r() < 0.8 ? ` ${sentence(r)}` : '');
    out.push(s);
    w += words(s);
  }
  return out.join('\n');
}

/** one block of thinking written over and over, at least `n` words */
export function exactLoop(n: number): string {
  const block = 'Okay, the user wants the height. I will say the height and stop here.';
  const out: string[] = [];
  let w = 0;
  while (w < n) { out.push(block); w += words(block); }
  return out.join('\n');
}

/** text in pieces of 1..`max` characters (a model streams a few characters at a time) */
export function pieces(text: string, max = 6, seed = 3): string[] {
  const r = rand(seed);
  const out: string[] = [];
  for (let i = 0; i < text.length;) { const k = 1 + Math.floor(r() * max); out.push(text.slice(i, i + k)); i += k; }
  return out;
}
