// 10 models and device care: which model on which device, what is held where, what is on offer.
// It only suggests; a tap asks kula's engine to load or fetch, it never does either. Cards:
//   pick     nothing loaded: the best model that runs whole somewhere (unless the planner already
//            has a card for it)
//   bigger   loaded: a clearly better model (stepUp) fits every place it runs on
//   tight    loaded: memory dropped since it loaded and it no longer fits a place it runs on
//            (needs more than the share kula would give it now): a smaller one, or unload
//   fetch    a catalog model clearly better than the best one here fits this computer and is not
//            here yet
//   vision   photos came that nothing here could see: fetch the smallest model that sees photos
//   loop     kula stopped an answer of the loaded model because it kept writing the same lines
//            (ui/loop.ts, work.loops): a bigger model that fits where it runs, or a warning when
//            none does (19.11.2026)
//   unused   this computer's disk is nearly full and a catalog model here was not used for a month:
//            the biggest such, with the list where the person may delete it. The brain deletes nothing.
//   circling the answer being written now goes in circles while thinking (ui/ruminate.ts,
//            work.answering): a weight-3 warning with a stop, any mode, live (not held by Steady)
// Better (1.1.2027, until then: bigger): the model's score from public tests, kula's own questions
// where two near scores both sat them, and not too slow to talk to. Without scores (the phone's look,
// the person's own files) size still decides, as before.
// A model that is not here is offered onto this computer only when its disk has room for it (2.1.2027).
// Places, fits and speeds are decide.ts's; a device limits or trust says no to is never suggested.
// Each card holds SHOW looks before it shows and goes HIDE looks after, with SLACK to stay.
// Notes: when photos last came, and when one could not be seen (the engine's counts restart with it).
import type { Branch, BranchCtx, BranchView, EyeModel, Snapshot, SuggestAction, Suggestion } from '../types.js';
import { SLACK, Steady, alone, canAlone, canApart, cardId, field, gb1, heldHere, loadAction, modelOf, seatName, tpsOn, tpsWord, type Field, type Place, type Seat } from './decide.js';
import { seatedIds } from './planner.js';

export const BIGGER = 1.3;          // a model this much bigger (memory) is worth the change
export const PHOTOS_RECENT = 7 * 24 * 3600_000;   // photos within this long ago count as used
const DROP = 0.75;                  // memory must have dropped under this share of what it was at load
export const LOOP_RECENT = 24 * 3600_000;   // a loop within this long ago still counts

interface Notes { v: 1; photoAt: number | null; unseenAt: number | null; loopAt?: number | null; loopModel?: string | null; loopN?: number }
const sane = (x: unknown): Notes => {
  const n = x as Partial<Notes> | null;
  const t = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const lm = typeof n?.loopModel === 'string' && n.loopModel.length <= 200 ? n.loopModel : null;
  const ln = typeof n?.loopN === 'number' && Number.isInteger(n.loopN) && n.loopN >= 0 && n.loopN < 1e6 ? n.loopN : 0;
  return { v: 1, photoAt: t(n?.photoAt), unseenAt: t(n?.unseenAt), loopAt: t(n?.loopAt), loopModel: lm, loopN: ln };
};

const bySize = (a: EyeModel, b: EyeModel) => b.needMb - a.needMb;

export const SCORE_SLACK = 5;       // the scores are a reading with about ±5: less apart is no difference
export const NEAR = 2 * SCORE_SLACK;   // two scores this close may be the other way round: the exam may say so
export const EXAM_GAP = 3;          // …when it is at least this many questions apart
export const SLOW = 4;              // tok/s, about 3 words a second: under it the words come slower than most people read
const scored = (m: EyeModel): m is EyeModel & { score: number } => typeof m.score === 'number';

/** best first: the score, then the size. A model with no score (the person's own file) counts as
 *  the best scored one not bigger than it; with no score anywhere this is the order by size */
export function ranked(models: EyeModel[]): EyeModel[] {
  const known = models.filter(scored);
  const of = (m: EyeModel) => (scored(m) ? m.score : Math.max(-1, ...known.filter((k) => k.needMb <= m.needMb).map((k) => k.score)));
  return models.map((m) => ({ m, q: of(m) })).sort((a, b) => b.q - a.q || bySize(a.m, b.m)).map((x) => x.m);
}

/** the one to offer out of a best-first list: the quick ones first (one known to be SLOW only when
 *  nothing else is there), then the top one, unless a near score did clearly better in kula's own questions */
export function bestOf(list: EyeModel[], tps: (m: EyeModel) => number | null): EyeModel | null {
  const quick = list.filter((m) => (tps(m) ?? SLOW) >= SLOW);
  const from = quick.length ? quick : list;
  const top = from[0] ?? null;
  if (!top || !scored(top) || !top.exam) return top;
  const rate = (m: EyeModel) => (m.exam ? m.exam.right / m.exam.of : 0);
  const rival = from.filter((m) => scored(m) && !!m.exam && m.exam.of === top.exam!.of && m.score >= top.score - NEAR && m.exam.right >= top.exam!.right + EXAM_GAP)
    .sort((a, b) => rate(b) - rate(a))[0];
  return rival ?? top;
}

/** is m clearly better than cur: both scored, more than the scores' slack apart and not behind in
 *  kula's own questions; else, as before, BIGGER × its memory */
export function stepUp(cur: EyeModel, m: EyeModel): boolean {
  if (!scored(cur) || !scored(m)) return m.needMb >= cur.needMb * BIGGER;
  if (cur.exam && m.exam && m.exam.of === cur.exam.of && m.exam.right <= cur.exam.right) return false;
  return m.score > cur.score + SCORE_SLACK;
}

/** what a model is judged by, in words */
const judged = (m: EyeModel) => (scored(m) ? `${m.score} of 100 in kula's reading of public tests${m.exam ? `, ${m.exam.right} of ${m.exam.of} in kula's own questions` : '; kula has not tried it itself'}` : null);
/** free disk a download must leave, MB: policy.ts KEEP_FREE_BYTES, which stops one that would not */
export const KEEP_DISK_MB = 512;
/** is there disk here for a model that is not here yet: the download's own rule. a disk nobody could
 *  read stops nothing. slack (SLACK, over 1) lets a card that shows stay while the free disk wobbles */
export function diskFor(s: Snapshot, m: EyeModel, slack = 1): boolean {
  const free = s.host.diskFreeMb;
  return m.here || free == null || m.size / 1048576 + KEEP_DISK_MB <= free * slack;
}
export const DISK_LOW_MB = 5 * 1024;   // under this much free the disk counts as nearly full
export const UNUSED_MS = 30 * 24 * 3600_000;   // a model not used for this long may go

/** a load on this computer of a model not here downloads it first (kula's engine): say so and how big */
const fetchedFirst = (m: EyeModel, seats: Seat[]) => (!m.here && seats.some((x) => x.local) ? `it is fetched first (${gb1(m.size / 1048576)})` : null);

/** a model's speed where it would run: its slowest known place (null: none known) */
const slowest = (seats: Seat[], m: EyeModel): number | null => {
  const known = seats.map((x) => tpsOn(x, m)).filter((x): x is number => x != null);
  return known.length ? Math.min(...known) : null;
};

/** circling (ui/ruminate.ts, work.answering): the answer being written now goes in circles while it
 *  thinks. Any mode (a split too), on the first look that says so, gone on the first that does not;
 *  a warning with a stop, never an automatic one. Numbers and the model's name only. */
export function circlingCards(s: Snapshot): Suggestion[] {
  const a = s.work.answering;
  if (!a || !a.circling) return [];
  const L = s.work.loaded;
  const name = L && (L.model.id === a.model || L.model.file === a.model) && L.model.name ? L.model.name : modelOf(s, a.model)?.name ?? a.model;
  const min = Math.round(a.thinkMs / 60_000);
  const mins = min < 1 ? 'less than a minute' : min === 1 ? 'a minute' : `${min} minutes`;
  return [{
    id: cardId('models', 'circling', a.model), kind: 'warn', weight: 3, label: 'stop',
    action: { do: 'stop', answer: a.since },
    title: `${name} is going in circles while thinking`,
    why: `it has thought for ${mins}, ${a.thinkWords} words, and about ${Math.round(a.reuse * 100)}% of its last 300 words repeat what it already thought. stop and ask again, or let it go on: it may still answer.`,
  }];
}

export function create(ctx: BranchCtx): Branch {
  const notes = sane(ctx.load<unknown>(null));
  let snap: Snapshot | null = null;
  let f: Field | null = null;
  let before: { n: number; unseen: number } | null = null;
  let base: { key: string; ram: Map<string, number> } | null = null;   // each place's memory at load
  let shown: Suggestion[] = [];
  const steady = new Steady();

  /** the places the loaded model runs on, as seats (null: one of them is not a seat now) */
  function seatsNow(s: Snapshot, fl: Field): Seat[] | null {
    const ids = seatedIds(s);
    const seats = fl.seats.filter((x) => ids.has(x.id));
    return seats.length === ids.size ? seats : null;
  }

  function cards(s: Snapshot, fl: Field, strict: boolean): Suggestion[] {
    const slack = strict ? 1 : SLACK;
    const out: Suggestion[] = [];
    const L = s.work.loaded;
    const all = [...s.models].sort(bySize);
    // a model made for photos is no step up for a chat: offered only when photos came, or in place of
    // another one (31.12.2026: SmolVLM2 2.2B was offered instead of Qwen3.5 2B for being bigger)
    const seesNow = !!L && !!(modelOf(s, L.model.id) ?? modelOf(s, L.model.file))?.vision;
    const models = seesNow ? all : all.filter((m) => !m.vision);
    const host = fl.seats.find((x) => x.local) ?? null;
    const order = ranked(models);
    // a load that runs here fetches a model that is not here: no disk for it, no card (a phone fetches onto its own)
    const room = (seats: Seat[], m: EyeModel) => !seats.some((x) => x.local) || diskFor(s, m, slack);

    if (!L && !s.work.loading) {
      // pick: the best model that runs whole somewhere
      const m = bestOf(order.filter((x) => { const a = alone(fl, x, slack); return !!a && room(a.seats, x); }), (x) => alone(fl, x, slack)?.tps ?? null);
      const p = m ? alone(fl, m, slack) : null;
      const planner = ctx.peek('planner')?.suggestions ?? [];
      const tail = cardId('', m?.id ?? '');   // ":<model id>", how the planner's card ids end
      if (m && p && !planner.some((c) => c.id.endsWith(tail))) {
        out.push({
          id: cardId('models', 'pick', m.id), kind: 'suggest', weight: 2, action: p.action, label: 'load',
          title: `${m.name} is the ${scored(m) ? 'best' : 'biggest'} model that fits ${p.seats[0].local ? seatName(s, p.seats[0]) : p.seats[0].name}`,
          why: `it needs about ${gb1(m.needMb)} of the ${gb1(p.seats[0].capMb)} there, ${tpsWord(p.tps)}.${judged(m) ? ` ${judged(m)}.` : ''}${m.catalog && !m.here && p.seats[0].local ? ' it is fetched first.' : ''}`,
        });
      }
    }

    if (L && !s.work.loading && L.mode !== 'split') {
      const cur = modelOf(s, L.model.id) ?? modelOf(s, L.model.file);
      const seats = seatsNow(s, fl);
      if (cur && seats?.length) {
        const fits = (m: EyeModel) => room(seats, m) && seats.every((x) => (L.mode === 'apart' ? canApart(x, m, slack) : canAlone(x, m, slack)));
        // bigger: a step up that fits every place it runs on
        const big = bestOf(order.filter((m) => m.id !== cur.id && stepUp(cur, m) && fits(m)), (m) => slowest(seats, m));
        if (big) {
          const fetch = fetchedFirst(big, seats);
          const t0 = seats.map((x) => tpsOn(x, cur)), t1 = seats.map((x) => tpsOn(x, big));
          const slower = t0[0] != null && t1[0] != null ? ` it answers slower: ~${t1[0]} tok/s instead of ~${t0[0]} on ${seatName(s, seats[0])}.` : '';
          out.push({
            id: cardId('models', 'bigger', big.id), kind: 'suggest', weight: 1, label: 'load',
            action: loadAction(big, L.mode as Place['mode'], seats),
            title: `${big.name} fits where ${cur.name} runs now`,
            why: `it needs about ${gb1(big.needMb)} (${cur.name} ${gb1(cur.needMb)}); ${seats.map((x) => `${seatName(s, x)} offers ${gb1(x.capMb)}`).join(', ')}. ${scored(cur) && scored(big) ? `it should answer better: ${judged(big)}; ${cur.name} ${judged(cur)}` : 'a bigger model usually answers better'}.${slower}${fetch ? ` ${fetch}.` : ''}`,
          });
        }
      }
      // loop: kula stopped an answer of this model because it kept repeating itself
      if (cur && notes.loopAt != null && s.at - notes.loopAt <= LOOP_RECENT && (notes.loopModel === cur.id || notes.loopModel === L.model.id || notes.loopModel === L.model.file)) {
        // a real step up (BIGGER × its memory) that fits every place it runs on; one already here
        // first (no download for a fix), the smallest such; else the smallest that fits (models is biggest first)
        const fit = seats?.length ? models.filter((m) => m.id !== cur.id && m.needMb >= cur.needMb * BIGGER && room(seats, m) && seats.every((x) => (L.mode === 'apart' ? canApart(x, m, slack) : canAlone(x, m, slack)))) : [];
        const fitHere = fit.filter((m) => m.here);
        const up = fitHere[fitHere.length - 1] ?? fit[fit.length - 1] ?? null;
        const times = (notes.loopN ?? 0) > 1 ? `${notes.loopN} times` : 'once';
        // the same load as a bigger card would offer: the loop card says it (and a reject holds it)
        if (up) { const dup = out.findIndex((c) => c.id === cardId('models', 'bigger', up.id)); if (dup >= 0) out.splice(dup, 1); }
        out.push(up && seats ? {
          id: cardId('models', 'loop', up.id), kind: 'suggest', weight: 3, label: 'load',
          action: loadAction(up, L.mode as Place['mode'], seats),
          title: `${cur.name} got stuck repeating itself: load ${up.name}`,
          why: `kula stopped ${times} an answer of ${cur.name} that kept writing the same lines over and over. small models do this, mostly while thinking; ${up.name} (${gb1(up.needMb)}) fits where it runs now and gets stuck less.${fetchedFirst(up, seats) ? ` ${fetchedFirst(up, seats)}.` : ''}`,
        } : {
          id: cardId('models', 'loop', cur.id), kind: 'warn', weight: 2, action: null,
          title: `${cur.name} got stuck repeating itself`,
          why: `kula stopped ${times} an answer of ${cur.name} that kept writing the same lines over and over. no bigger model fits where it runs now: ask again, or add a device so a bigger one fits.`,
        });
      }
      // tight: memory dropped since the load and it no longer fits a place it runs on
      if (cur && base) {
        for (const x of fl.seats) {
          const was = base.ram.get(x.id);
          if (was == null || !seatedIds(s).has(x.id)) continue;
          const over = strict ? cur.needMb > x.capMb : cur.needMb * SLACK > x.capMb;
          const dropped = strict ? x.ramMb < was * DROP : x.ramMb < was * (DROP + (1 - DROP) / 2);
          if (!over || !dropped) continue;
          const seatsAll = seatsNow(s, fl) ?? [x];
          const fitsAll = (m: EyeModel) => m.needMb < cur.needMb && m.needMb > 0 && room(seatsAll, m) && seatsAll.every((y) => (L.mode === 'apart' ? canApart(y, m) : canAlone(y, m)));
          // on this computer, one already here first: the fix for a memory warning is not a download
          const local = seatsAll.some((y) => y.local);
          const speed = (m: EyeModel) => slowest(seatsAll, m);
          const smaller = (local ? bestOf(order.filter((m) => m.here && fitsAll(m)), speed) : null) ?? bestOf(order.filter(fitsAll), speed);
          const fetch = smaller ? fetchedFirst(smaller, seatsAll) : null;
          const act: SuggestAction = smaller ? loadAction(smaller, L.mode as Place['mode'], seatsAll) : { do: 'unload' };
          out.push({
            id: cardId('models', 'tight', x.id), kind: 'warn', weight: 3, action: act, label: smaller ? `load ${smaller.name}`.slice(0, 24) : 'unload',
            title: `${cur.name} no longer fits ${seatName(s, x)}: ${gb1(x.ramMb)} free now, ${gb1(was)} when it loaded`,
            why: `it needs about ${gb1(cur.needMb)}, more than the ${gb1(x.capMb)} kula would give it now: answers may crawl or fail.${smaller ? ` ${smaller.name} (${gb1(smaller.needMb)}) fits${fetch ? `; ${fetch}` : ''}.` : ''}`,
          });
        }
      }
    }

    // fetch: a catalog model clearly better than anything here that fits this computer
    if (host && !s.work.loading) {
      const speed = (m: EyeModel) => tpsOn(host, m);
      const hereBest = bestOf(order.filter((m) => m.here && canAlone(host, m, slack)), speed);
      const want = bestOf(order.filter((m) => m.catalog && !m.here && diskFor(s, m, slack) && canAlone(host, m, slack) && (!hereBest || stepUp(hereBest, m))), speed);
      const picked = out.some((c) => c.action?.do === 'load' && c.action.model === want?.id);
      if (want && !picked) {
        out.push({
          id: cardId('models', 'fetch', want.id), kind: 'suggest', weight: 1, action: { do: 'fetch', model: want.id }, label: 'fetch',
          title: `${want.name} would fit ${seatName(s, host)} and is not here yet`,
          why: `it needs about ${gb1(want.needMb)} of the ${gb1(host.capMb)} free here${hereBest ? `; the ${scored(hereBest) ? 'best' : 'biggest'} here is ${hereBest.name} (${gb1(hereBest.needMb)})` : '; no model that fits is here'}.${judged(want) ? ` ${judged(want)}.` : ''} fetching takes ${gb1(want.size / 1048576)} of disk and checks its sha256.`,
        });
      }
    }

    // unused: the disk is nearly full and a model here has not been used for a month. Only one that can
    // be fetched again, never the only one here, nor one a load or a night project still needs
    const free = s.host.diskFreeMb;
    if (free != null && free < DISK_LOW_MB * slack) {
      const needed = new Set([L?.model.id, L?.model.file, s.work.loading?.model, ...s.projects.filter((p) => p.state === 'waiting' || p.state === 'running').map((p) => p.model)]);
      const here = s.models.filter((m) => m.here);
      const idle = here.filter((m) => m.catalog && m.unusedSince != null && s.at - m.unusedSince >= UNUSED_MS && !needed.has(m.id) && !needed.has(m.file) && !needed.has(m.name))
        .sort((a, b) => b.size - a.size)[0];
      if (idle && here.length > 1) {
        out.push({
          id: cardId('models', 'unused', idle.id), kind: 'suggest', weight: 1, action: { do: 'open', panel: 'models' }, label: 'my models',
          title: `${idle.name} takes ${gb1(idle.size / 1048576)} and was not used for ${Math.floor((s.at - idle.unusedSince!) / 86_400_000)} days`,
          why: `this computer's disk has ${gb1(free)} free. kula deletes nothing by itself: × beside it in my models does, and it can be fetched again.`,
        });
      }
    }

    // vision: photos came that nothing here could see
    const seesHere = s.models.some((m) => m.vision && m.here);
    if (!seesHere && notes.unseenAt != null && s.at - notes.unseenAt <= PHOTOS_RECENT) {
      const v = [...s.models].filter((m) => m.vision && m.catalog && diskFor(s, m, slack)).sort((a, b) => a.needMb - b.needMb)[0];
      if (v) {
        out.push({
          id: cardId('models', 'vision', v.id), kind: 'suggest', weight: 3, action: s.work.llama ? { do: 'fetch', model: v.id } : { do: 'open', panel: 'settings' }, label: s.work.llama ? 'fetch' : 'settings',
          title: `photos came but nothing here sees them: fetch ${v.name} (${gb1(v.size / 1048576)})`,
          why: `a chat sent photos and kula had no model on this computer that reads them, so they were refused. ${v.name} is the smallest that sees photos${s.work.llama ? '' : '; it needs llama.cpp here first (kula-node setup)'}.`,
        });
      }
    }
    return out;
  }

  return {
    id: 'models',
    observe(now) {
      snap = now;
      // photos: the engine's counts since it started; a rise is a photo seen now
      const p = now.work.photos;
      if (p && p.at != null) {
        let changed = false;
        if (notes.photoAt == null || p.at > notes.photoAt) { notes.photoAt = p.at; changed = true; }
        if (p.unseen > (before?.unseen ?? 0)) { notes.unseenAt = p.at; changed = true; }
        before = { n: p.n, unseen: p.unseen };
        if (changed) ctx.save(notes);
      }
      // loops: the engine's count since it started; a rise is a loop stopped now
      const lp = now.work.loops;
      if (lp && lp.at != null && (notes.loopAt == null || lp.at > notes.loopAt)) {
        notes.loopN = notes.loopModel === lp.model && notes.loopAt != null && lp.at - notes.loopAt <= LOOP_RECENT ? (notes.loopN ?? 0) + 1 : 1;
        notes.loopAt = lp.at; notes.loopModel = lp.model;
        ctx.save(notes);
      }
      f = field(now, ctx);
      // each place's memory when the model loaded: the first look with it
      const L = now.work.loaded;
      const key = L ? `${L.model.file}|${L.mode}|${L.since}` : null;
      if (!key) base = null;
      else if (base?.key !== key) base = { key, ram: new Map(f.seats.filter((x) => seatedIds(now).has(x.id)).map((x) => [x.id, x.ramMb])) };
      // circling is live: outside Steady (it shows on the first look and goes on the first without it)
      shown = [...circlingCards(now), ...steady.step(cards(now, f, true), cards(now, f, false))];
    },
    view(): BranchView {
      const s = snap;
      const held = (s?.devices ?? []).filter((d) => d.holds);
      const models = s?.models ?? [];
      const L = s?.work.loaded;
      const rows: [string, string][] = [['held now', held.length ? held.map((d) => `${d.name}: ${d.holds}`).join(' · ') : 'no device holds a model']];
      if (s && f) {
        // per place: the best model it runs whole
        for (const x of f.seats) {
          const m = bestOf(ranked(models.filter((y) => canAlone(x, y))), (y) => tpsOn(x, y));
          rows.push([seatName(s, x), m ? `${m.name} · ${gb1(m.needMb)} of ${gb1(x.capMb)} · ${tpsWord(tpsOn(x, m))}` : `no model fits ${gb1(x.capMb)}`]);
        }
        if (L && heldHere(s)) rows.push(['here now', `${L.model.name} holds about ${gb1(heldHere(s))} of this computer's memory`]);
        if (s.host.diskFreeMb != null) rows.push(['disk here', `${gb1(s.host.diskFreeMb)} free${models.some((m) => m.catalog && !m.here) && !models.some((m) => m.catalog && !m.here && diskFor(s, m)) ? ', too little to fetch another model' : ''}`]);
        rows.push(['photos', s.work.photos ? `${s.work.photos.n} since kula-node started${s.work.photos.unseen ? `, ${s.work.photos.unseen} nothing could see` : ''}` : 'not counted yet']);
      }
      return {
        built: true,
        stat: L ? `${L.model.name} loaded${shown.length ? ` · ${shown.length} idea${shown.length === 1 ? '' : 's'}` : ''}` : `${models.length} models · ${held.length} held${shown.length ? ` · ${shown.length} idea${shown.length === 1 ? '' : 's'}` : ''}`,
        gauge: null,
        rows,
        lines: [...shown.map((c) => `${c.kind === 'warn' ? 'warning' : 'idea'}: ${c.title}`), ...models.slice(0, 12).map((m) => `${m.name}${m.size ? ` · ${(m.size / 1e9).toFixed(2)} GB` : ''}${m.vision ? ' · sees photos' : ''}${m.here ? ' · on this computer' : ''}`)],
        note: 'suggestions only: a tap asks kula to load or fetch; this branch never does.',
        suggestions: shown,
      };
    },
  };
}
