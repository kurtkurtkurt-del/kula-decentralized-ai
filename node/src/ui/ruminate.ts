// A model can think in circles without writing anything twice word for word: "wait, could it be X
// from Y? no. okay, writing now. wait, one more: X from Z?", a new name each round (19.11.2026,
// the "how tall is mia" chat). loop.ts needs exact repeats and never sees it. This guard counts the
// thinking's words, inside <think> … </think> only, and how much of its last stretch repeats word
// triples it already thought: rumination reached 0.31 of the last 300 words, normal thinking 0.09 or
// less. It only says so: kula warns (the page's line, the brain's card) and never stops on it.
//
// Numbers only leave it (words, ms, reuse share, circling): never the text.

export const MIN_WORDS = 600;      // thinking shorter than this never counts as circling
export const HOT = 0.2;            // reuse at or above this is a hot check
export const WINDOW = 300;         // the last this many words are looked at
export const EVERY = 25;           // a check after this many words
export const HOT_CHECKS = 3;       // this many hot checks in a row: circling
export const SEEN_MAX = 30000;     // word triples remembered (a cap on memory, not on the answer)
const OPEN = '<think>';
const CLOSE = '</think>';
const CARRY = 8;                   // the longest tag: a tag split across tokens is still found

export interface CircleState { thinking: boolean; words: number; ms: number; reuse: number; circling: boolean }

export interface CircleGuard {
  /** feed a streamed piece; true when the caller should say so: at the latch, and at each later check while it still thinks */
  push(t: string): boolean;
  state(): CircleState;
  /** it latched at some point of this answer */
  circled(): boolean;
  /** the thinking's word count at the latch, null when it never latched */
  circledAt(): number | null;
}

const WORD = /[\p{L}\p{N}]+/gu;

export function circleGuard(now: () => number = Date.now): CircleGuard {
  let buf = '';              // text not yet looked at: at most CARRY-1 characters between pushes
  let inThink = false;
  let done = false;          // </think> came: nothing more is counted
  let startAt = 0, endAt = 0;
  let partial = '';          // a word that may go on in the next piece
  const last: string[] = []; // the two words before
  const seen = new Set<string>();
  const ring = new Uint8Array(WINDOW);
  let pos = 0, sum = 0;
  let words = 0;
  let hot = 0;
  let circling = false, ever = false;
  let latchAt: number | null = null;
  let signal = false;

  const word = (w: string) => {
    words++;
    if (last.length === 2) {
      const key = `${last[0]} ${last[1]} ${w}`;
      const re = seen.has(key) ? 1 : 0;
      if (!re && seen.size < SEEN_MAX) seen.add(key);
      sum += re - ring[pos];
      ring[pos] = re;
      pos = (pos + 1) % WINDOW;
    }
    last.push(w);
    if (last.length > 2) last.shift();
    if (words % EVERY !== 0) return;
    const isHot = words >= MIN_WORDS && sum / WINDOW >= HOT;
    hot = isHot ? hot + 1 : 0;
    if (!circling && hot >= HOT_CHECKS) { circling = true; ever = true; latchAt = words; signal = true; }
    else if (circling) signal = true;
  };

  // the thinking's text, in order and in any pieces: a word cut at a piece's end waits for the next
  const feed = (s: string, end = false) => {
    const t = partial + s;
    let cut = t.length;
    // half of a surrogate pair at the end: it waits too
    if (!end && cut > 0) { const c = t.charCodeAt(cut - 1); if (c >= 0xd800 && c <= 0xdbff) cut--; }
    const u = t.slice(0, cut);
    const found = [...u.matchAll(WORD)];
    let hold = cut;
    if (!end && found.length) {
      const f = found[found.length - 1];
      if (f.index! + f[0].length === cut) { hold = f.index!; found.pop(); }
    }
    for (const f of found) word(f[0].toLowerCase());
    partial = end ? '' : t.slice(hold);
  };

  return {
    push(t: string): boolean {
      if (done || !t) return false;
      signal = false;
      buf += t;
      for (;;) {
        if (!inThink) {
          const i = buf.indexOf(OPEN);
          if (i >= 0) { buf = buf.slice(i + OPEN.length); inThink = true; startAt = now(); continue; }
          if (buf.length > CARRY - 1) buf = buf.slice(buf.length - (CARRY - 1));
          break;
        }
        const i = buf.indexOf(CLOSE);
        if (i >= 0) {
          feed(buf.slice(0, i), true);
          buf = '';
          inThink = false; done = true; circling = false; endAt = now();
          signal = false;
          break;
        }
        const keep = Math.min(buf.length, CARRY - 1);
        if (buf.length > keep) { feed(buf.slice(0, buf.length - keep)); buf = buf.slice(buf.length - keep); }
        break;
      }
      return signal;
    },
    state(): CircleState {
      const ms = inThink ? now() - startAt : done ? endAt - startAt : 0;
      return { thinking: inThink, words, ms: Math.max(0, ms), reuse: Math.round((sum / WINDOW) * 100) / 100, circling: inThink && circling };
    },
    circled: () => ever,
    circledAt: () => latchAt,
  };
}
