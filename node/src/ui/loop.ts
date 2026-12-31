// A model stuck in a loop (a small one thinking at a low temperature, say) writes the same lines
// again and again until the length limit. The guard watches the streamed text and says when its
// end is one block written over and over, so the answer can be stopped there instead.
//
// A loop here: the last stretch of text is a block of MIN_BLOCK..MAX_BLOCK characters written at
// least MIN_TIMES times in a row and covering at least MIN_SPAN characters. Ordinary text (a list,
// a table, "ha ha ha") is far from that; a model writing the same two lines twenty times is not.

export const MIN_BLOCK = 16;
export const MAX_BLOCK = 1200;
export const MIN_TIMES = 4;
export const MIN_SPAN = 800;
const EVERY = 128;          // check again after this many new characters
const KEEP = 8000;          // how much of the end is kept to look at

// the length of the block the end of `s` repeats, or 0 when it does not loop
export function loopBlock(s: string): number {
  for (let p = MIN_BLOCK; p <= MAX_BLOCK; p++) {
    const span = Math.max(p * MIN_TIMES, MIN_SPAN);
    const need = Math.ceil(span / p) * p;          // whole blocks only
    if (need > s.length) continue;
    const end = s.length;
    let ok = true;
    for (let i = end - need + p; i < end; i++) {
      if (s.charCodeAt(i) !== s.charCodeAt(i - p)) { ok = false; break; }
    }
    if (ok) return p;
  }
  return 0;
}

export function loopGuard(): { push: (t: string) => boolean; tripped: () => number } {
  let tail = '';
  let since = 0;
  let block = 0;
  return {
    // true once the text loops (and from then on)
    push(t: string): boolean {
      if (block) return true;
      tail += t;
      since += t.length;
      if (tail.length > KEEP) tail = tail.slice(tail.length - KEEP);
      if (since < EVERY) return false;
      since = 0;
      block = loopBlock(tail);
      return block > 0;
    },
    tripped: () => block,
  };
}
