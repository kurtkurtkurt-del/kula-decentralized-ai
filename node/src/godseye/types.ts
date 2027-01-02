// god's eye (8.11.2026): the brain of kula, as its own program in waiting. It watches the work
// from above and never takes part in it: every few seconds it is handed a snapshot (plain data,
// a copy), each of its twelve branches thinks about it with its own simple rules and keeps its
// own notes, and anyone may ask for its view. It does not import kula's engine, chat or devices,
// it never calls them, never touches a phone, never loads or stops a model and sends nothing on
// the network. Today kula-node feeds it in-process (ui/godseye-feed.ts); later the same snapshot
// can come over a pipe or a socket and god's eye runs as a program of its own.
//
// The twelve branches are the twelve of the brain map (https://claude.ai/artifact/XdUbnR74Y1gTzeBfcZCe7K).

import type { EyeKeys } from './platform.js';

export type BranchId =
  | 'senses' | 'memory' | 'forecast' | 'learning' | 'connections' | 'planner'
  | 'executor' | 'trust' | 'limits' | 'models' | 'review' | 'advisor';

export interface BranchMeta { n: number; id: BranchId; name: string; what: string }

/** The map's order, names and the one line on what each branch is for. */
export const BRANCHES: BranchMeta[] = [
  { n: 1, id: 'senses', name: 'senses', what: 'it sees every device: is it there, how much memory is free, how fast it answers.' },
  { n: 2, id: 'memory', name: 'memory', what: 'what happened and why, kept on this computer: the decision log. the phones keep their own signed ledgers.' },
  { n: 3, id: 'forecast', name: 'forecast', what: 'will guess when each device is free and how fast it will be tonight, from what it saw before.' },
  { n: 4, id: 'learning', name: 'learning loop', what: 'will compare each guess with what really happened in the morning and tune itself.' },
  { n: 5, id: 'connections', name: 'connections', what: 'how each device is reached: a usb cable, the wi-fi, straight over the internet or through an anchor of your own circle. no server outside.' },
  { n: 6, id: 'planner', name: 'planner', what: 'where the model sits: one phone, a copy on each (apart) or one model across them (split), and why.' },
  { n: 7, id: 'executor', name: 'executor', what: 'who is answering now and how fast; in apart mode the fastest free device answers.' },
  { n: 8, id: 'trust', name: 'trust and verification', what: 'one answer for the whole cluster: is every link tls with the certificate pinned, does each device prove who it is, what did its gate refuse, does its signed ledger hold together.' },
  { n: 9, id: 'limits', name: 'limits', what: 'will keep phones cool and charged: heat, battery and energy rules a device may set for itself.' },
  { n: 10, id: 'models', name: 'models and device care', what: 'which model fits which device, files checked by sha256, what each device holds right now.' },
  { n: 11, id: 'review', name: 'request review', what: 'will look at a job before it runs: is it allowed, is it safe to send to someone else’s phone.' },
  { n: 12, id: 'advisor', name: 'advisor', what: 'will suggest: which model, which devices, which night, before you ask.' },
];
export const BRANCH_IDS: BranchId[] = BRANCHES.map((b) => b.id);

// ---- the snapshot: everything god's eye may know, as plain data of its own shape

export interface EyeDevice {
  id: string;
  name: string;
  kind: string;                    // phone, pc, …
  // internet: its gate answered only at a global ipv6 address or its router's port; anchor
  // (16.11.2026): reached through an always-on computer of the circle that passes the bytes on
  // (tls end to end, it carries ciphertext only); relay stays the hosted relay
  via: 'cable' | 'wifi' | 'relay' | 'internet' | 'anchor';
  through?: string | null;         // via 'anchor': the anchor's device id, 'self' when this computer is the anchor; null: not in the peer book; absent: an older look
  throughName?: string | null;     // via 'anchor': the anchor's name ('this computer' for 'self'); null: not said; absent: an older look
  anchor?: boolean;               // this device offers the anchor role; absent: an older look
  // the roads this computer has to it (17.11.2026, road.ts roads() over its records, cable and relay
  // records left out), counted: distinct lan addresses, distinct addresses outside the lan (a
  // global ipv6 address, a router's mapped port) and distinct anchors ('self' included). Counts
  // only, never an address. null: could not say; absent: an older look
  roads?: { lan: number; direct: number; anchors: number } | null;
  // the network to it as measured from this computer (link.ts: one request and its answer on an
  // open connection, the median, both legs together through an anchor), ms, and when (ms). Only
  // when the device was measured; null: the measure gave no round trip (it failed, or an anchor
  // held it back). Absent: never measured, or an older look
  linkRttMs?: number | null;
  linkAt?: number | null;
  where: string;                  // how it is reached, in words (an address, "usb cable", …)
  // which kind of address its pinned certificate answered at (docs/INTERNET.md): its lan
  // address, a global ipv6 address, or a port its router mapped; null on a cable or a relay.
  // Left out of a snapshot from before 11.11.2026.
  reachedBy?: 'lan' | 'ipv6' | 'mapped' | null;
  reachable: boolean | null;       // null: not looked at yet
  reachMs: number | null;
  reason: string | null;           // why not reachable
  checkedAt: number | null;        // ms, when it was last looked at
  lastOk: string | null;           // iso time it last answered
  ramMb: number | null;            // free memory it said it has
  bwGBs: number | null;            // memory bandwidth it measured
  gpu: string | null;
  tls: boolean;                    // tls with a pinned certificate
  waitingPair: boolean;            // waiting for its one-time code
  plugged: boolean | null;         // on a cable: is it plugged in now (null: unknown)
  holds: string | null;            // the model file it has loaded
  trust: EyeTrust | null;          // what the device said about itself (GET /trust); null: never asked
  ring?: Ring;                     // how far the person trusts it; absent: home (every device paired before 11.11.2026)
  // its own health (12.11.2026): the newest reading of the signed health lines its worker writes
  // to its ledger every minute or when its warnings change (WorkerService.kt, Auditor.kt
  // onHealth), read from trust.lines (ui/godseye-feed.ts healthOf). at: the line's t, the phone's
  // clock; tempC: its battery's °C; battery: percent; charging: no worker says it yet (null);
  // null: no reading in the lines; absent: a snapshot from before 12.11.2026
  health?: EyeHealth | null;
  // its worker's own GET /status at the last probe (13.11.2026, scan D M2 M1): an observation,
  // numbers and flags only, never prompt text. at: when the answer came (this computer's clock);
  // busy: it is answering someone (us or another master); tokensUsed of ctx: how full its context
  // is; ramFreeMb: its live free memory (a worker from the apk after 13.11.2026; older: null).
  // ramMb above stays what it advertised at pairing. absent: never answered a /status here
  worker?: EyeWorker | null;
}

export interface EyeWorker { at: number; busy: boolean | null; tokensUsed: number | null; ctx: number | null; ramFreeMb: number | null }

export interface EyeHealth { at: number; tempC: number | null; battery: number | null; charging: boolean | null; throttled: boolean | null }

/** The three rings (11.11.2026): home is the person's own devices (everything may go there, a private
 *  chat included), circle a friend's (work the person trusts them with), world a stranger's (only
 *  pieces with nothing private: a stranger's phone sees the prompt in plain text while it runs). */
export type Ring = 'home' | 'circle' | 'world';

/** A device's own account of its security (the worker's GET /trust, docs/GATE.md), as kula's engine
 *  received it. Nothing in it is taken on faith: the trust branch checks the certificate against the
 *  pinned fingerprint and every ledger line's chain and signature itself. */
export interface EyeTrust {
  at: number;                      // ms, when the last answer (or failure) came
  error: string | null;            // why there is no answer: an older worker without /trust, a timeout, …
  id: string | null;               // the device id it claims (32 hex)
  alg: string | null;              // its ledger key: ed25519 or p256
  pub: string | null;              // the ledger key's public half, base64 spki
  store: string | null;            // where that key lives: keystore or file
  cert: string | null;             // its gate certificate, base64 der
  certPinned: boolean | null;      // kula compared it with the fingerprint pinned from the qr (the pin itself stays out)
  v1: boolean | null;              // would it still accept the old plain-text protocol
  paired: number | null;           // how many certificates it has paired
  self: string | null;             // ok, broken or empty: its own check of its ledger
  count: number | null;            // lines in its ledger
  head: string | null;             // sha256 of its last ledger line
  lines: string[];                 // ledger lines received, oldest first, a window of the last few hundred
  restartedAt: number | null;      // when its ledger last no longer held the line seen before
  rejectsDay: Record<string, number>;               // refusals of the last 24 h, by reason
  rejectsLast: { t: number; why: string; peer: string }[];
  // owner-blind (attest.ts): whether its owner cannot see the work, as its hardware proved when
  // last asked (this computer checked the proof when it came); null: never asked. `why` is
  // attest.ts's Why, `ok` null where nothing can be proven (a computer, an older kula)
  attest?: { at: number; ok: boolean | null; why: string; text: string } | null;
}

/** The trust branch's one screen: one verdict over every device, and each device's checks. */
export type Verdict = 'ok' | 'bad' | 'unknown';
export interface TrustCheck { k: string; ok: boolean | null; text: string }
export interface TrustReport {
  verdict: Verdict;
  headline: string;
  at: number;
  host: { name: string; checks: TrustCheck[] };
  devices: { id: string; name: string; verdict: Verdict; checks: TrustCheck[]; refused: string; accept: boolean }[];
}

export interface EyeWork {
  loaded: null | {
    mode: string;                  // phone, apart, split, here
    model: { id: string; name: string; file: string; size: number };
    ctx: number;
    since: number;
    devices: { id: string; name: string; local: boolean; busy: boolean; tps: number | null; done: number }[];
    parts?: { id: string; name: string; local: boolean; mb: number; layers: number }[];
  };
  loading: null | { mode: string; model: string; since: number; line: string };
  chatting: number;                // answers being written now
  plan: string[];                  // why the model sits where it sits
  decisions: { at: number; text: string }[];
  llama: boolean;                  // this computer can run llama.cpp itself
  photos?: { n: number; unseen: number; at: number | null };   // photos sent in chats since kula-node started; unseen: refused, nothing here sees them
  /** answers stopped because the model wrote the same block over and over (ui/loop.ts), since kula-node
   *  started: how many, when the last, and the model id it was (19.11.2026); a count, never the text.
   *  absent: an engine that does not count it */
  loops?: { n: number; at: number | null; model: string | null };
  /** the page's answer thinking now (ui/ruminate.ts, 19.11.2026), the earliest if several: when it
   *  started (its id for a stop), its model id, its thinking's words and ms, the share of its last
   *  300 words that repeat word triples it already thought (0..1), and whether it goes in circles.
   *  Numbers only, never the text. null: none is thinking; absent: an engine that does not say it */
  answering?: { since: number; model: string; thinkWords: number; thinkMs: number; reuse: number; circling: boolean } | null;
}

export interface EyeModel {
  id: string; name: string; file: string; size: number; quant: string | null; params_b: number | null;
  catalog: boolean;                // phones can fetch it
  here: boolean;                   // the file is on this computer
  needMb: number;                  // what running it whole takes at 4k context
  active_b?: number | null;        // a mixture of experts: the parameters one token reads
  vision?: boolean;                // it sees photos (an image encoder in the catalog)
  unusedSince?: number | null;     // ms: here and not used since (modeluse.ts); null: kula cannot say; absent: not here, or an older look
  score?: number | null;           // how capable, out of 100: kula's reading of public tests (lineup.ts SCORE); absent: not known
  exam?: { right: number; of: number } | null;   // kula's own questions (npm run exam), thinking off; absent: never sat them
}

export interface EyeProject {
  id: string; title: string; request: string; start: number; end: number; state: string;
  mode: string; model: string; peers: string[]; parts?: number; done?: number; line?: string; error?: string;
}

export interface Snapshot {
  at: number;                      // ms, the clock of the computer that took it
  host: {
    name: string; freeMb: number | null; ledger?: { ok: boolean; count: number; problem: string | null } | null;
    /** the host's own battery and heat, when it has them (a phone: app/src/eye/snapshot.ts); a computer leaves it out */
    power?: { battery: number | null; charging: boolean | null; hot: boolean | null } | null;
    /** free disk where this computer fetches models, MB (13.11.2026, scan D M3); null: could not say; absent: an older look */
    diskFreeMb?: number | null;
    /** this computer as an anchor of the circle (16.11.2026), the engine's live counters: on (it
     *  offers the role), reachable (its gate answered from outside; null: not known), links (devices
     *  holding a link to it now), bytesDay (bytes it passed on in the last day, ciphertext, every member
     *  together, the owner's own devices too), capDay (the daily limit of one friend's device, circle or
     *  world, in bytes, set by the anchor's owner; the owner's own devices have none; null: none),
     *  memberMaxDay (the most bytes any single friend's device passed today; null: not said; absent: an
     *  engine that does not count it; without it the brain makes no cap card).
     *  null: could not say; absent: an engine without anchors.
     *  17.11.2026 (absent: an engine that does not say it): since (ms, when the anchor last started:
     *  every count here is since then and at most today, UTC), refused (today's refusals to members
     *  and to this computer's own dials, by a word of ANCHOR_REFUSALS; null: not said), removed
     *  (members whose access was removed today), memberMaxName (the name of the friend's device
     *  behind memberMaxDay, cut to 80; in the cap cards' title and why, so in the accept, reject and
     *  undo feed lines that quote the title, scrubbed from the box (secretScan); never a note;
     *  null: none or not known) */
    anchor?: {
      on: boolean; reachable: boolean | null; links: number; bytesDay: number; capDay: number | null; memberMaxDay?: number | null;
      since?: number | null; refused?: Partial<Record<AnchorRefusal, number>> | null; removed?: number | null; memberMaxName?: string | null;
    } | null;
    /** this computer's own gate refusals, from the reject lines of its own signed ledger
     *  (ui/godseye-feed.ts hostGate); null: no ledger read yet; absent: an older look */
    gate?: EyeGate | null;
  };
  devices: EyeDevice[];
  work: EyeWork;
  models: EyeModel[];
  projects: EyeProject[];
}

/** The words an anchor's refusals are counted under (17.11.2026; node/src/anchor.ts
 *  ANCHOR_REASON_WORDS is the same list): any other reason is 'other', so no free text reaches a card. */
export const ANCHOR_REFUSALS = ['too many dials', 'byte limit', 'too many streams', 'full', 'not here', 'did not accept', 'dialer gone', 'target gone', 'other'] as const;
export type AnchorRefusal = typeof ANCHOR_REFUSALS[number];

/** This computer's gate as its own ledger saw it (16.11.2026). Counts only: no address of anyone
 *  who knocked ever reaches the eye. */
export interface EyeGate {
  // UTC hours, oldest first, at most 26, the last one still running. by: refusals by reason
  // (every 'rpc guard: …' reason counted under 'rpc guard'); far: refusals from an address that
  // is not private (not lan, loopback, link-local or carrier-grade nat)
  hours: { start: number; by: Record<string, number>; far: number }[];
  nets: number;                         // distinct public source networks in those hours (ipv4 /24, ipv6 /48), a count only
  guard: { t: number; why: string }[];  // the last 5 rpc guard refusals, oldest first
}

// ---- what a branch shows and how it lives

/** A branch's view: a few words for its tile, a 0..100 gauge, and its page. */
export interface BranchView {
  built: boolean;                  // false: the tile stays dark
  stat: string;                    // the tile's line, a few words
  gauge: number | null;            // 0..100, or null for no bar
  rows: [string, string][];        // its page: key / value
  lines: string[];                 // its page: a list, newest or most important first
  note?: string;                   // its page: one line under the list
  what?: string;                   // overrides the map's line once the branch says more
  report?: TrustReport;            // the trust branch's one screen
  suggestions?: Suggestion[];      // cards for the brain panel; at most 5 per branch are shown
  pairs?: { id: string; name: string; scored: [number, number, number, number, number, number][] }[];  // forecast → learning: [t, p, lo, hi, p0, x] per finished hour, oldest first
  hints?: DeviceHint[];            // what a branch tells the deciding branches about each device (peek only, never in a view)
}

/** A branch's word on one device for the deciding branches (11.11.2026): forecast says tonight and
 *  the speeds it measured, limits says no to a device that should rest, senses says its link's usual
 *  round trip. Data, not drawn. */
export interface DeviceHint {
  id: string;                      // a device id from the snapshot, or "local" for this computer
  no?: string;                     // why no work should go to it now, in a few words
  tonight?: { guess: 'likely' | 'maybe' | 'unlikely' | 'unknown'; p: number; hours: number[] };   // hours: the chance per hour 22:00..06:00
  tps?: { file: string; tps: number; n: number; at?: number }[];   // measured tok/s per model file, n answers behind it, at: when it was last folded (ms)
  link?: { srtt: number; rttvar: number };   // senses: its link's usual round trip and variation, ms (RFC 6298)
  loss?: { hi: number };           // connections: the upper end of the 80% Wilson interval of its missed probe share, 0..1
}

/** A line a branch wants in the live feed. */
export interface BranchEvent { at: number; text: string }

/** One branch: told about every look (now and the one before), asked for its view. Both quick;
 *  a branch that throws is stopped and shown as broken, the others carry on. */
/** What the person may do about a card (11.11.2026). The eye never does it: a tap on the card asks
 *  kula's engine to, the same way the person's own buttons do. `devices` are device ids from the snapshot.
 *  load, unload, fetch, cap, anchor, cancel and stop are changes (accept / reject, change.ts); probe and
 *  open only look. */
export type SuggestAction =
  | { do: 'load'; model: string; mode: 'phone' | 'apart' | 'split' | 'here'; devices: string[]; ctx?: number; here?: false }  // here:false only with apart: this computer stays out
  | { do: 'unload' }
  | { do: 'fetch'; model: string }                  // a catalog model onto this computer
  | { do: 'probe'; devices: string[] }               // look at these devices again
  | { do: 'open'; panel: 'devices' | 'models' | 'settings' | 'branch'; branch?: BranchId }  // only moves the page
  // 17.11.2026 (DECISIONS 5): the brain's change cards, carried out only on the person's accept
  | { do: 'cap'; gb: number; from: number }          // a friend's daily GB through this anchor; from: the cap the card saw, in GB
  | { do: 'anchor'; on: true }                       // make this computer an anchor (it faces the internet): confirm first
  | { do: 'cancel'; project: string }                // a waiting night project, by id: confirm first
  // 19.11.2026 (ruminate.ts): stop the answer being written now, by when it started (work.answering.since)
  | { do: 'stop'; answer: number };

/** What an accepted card's undo carries out (17.11.2026): the change back, captured by kula's engine
 *  before the change. fetch and cancel have none. */
export type UndoAction =
  | Extract<SuggestAction, { do: 'load' | 'unload' | 'cap' }>
  | { do: 'anchor'; on: false };

/** A branch's suggestion or warning, drawn as a card on the brain panel. */
export interface Suggestion {
  id: string;                      // stable while its reason holds, "<branch>:<topic>": the same id is the same card
  kind: 'suggest' | 'warn';
  title: string;                   // one line
  why: string;                     // a sentence or two: what the branch saw
  action: SuggestAction | null;    // null: something to know, nothing to apply
  label?: string;                  // the button's word ("load", "fetch"); a default per action otherwise
  weight?: 1 | 2 | 3;              // how much it matters; 3 first (default 2)
}

export interface Branch {
  id: BranchId;
  observe(now: Snapshot, before: Snapshot | null): void;
  view(): BranchView;
  /** something the person decided on the branch's page (the trust branch: "I cleared it"); a word back, or null */
  act?(action: string, arg: string): string | null;
}

/** What a branch lives on: a clock, its own notes file, the feed, the others' views (read only). */
export interface BranchCtx {
  now(): number;
  load<T>(fallback: T): T;         // <dir>/<id>.json, or the fallback
  save(data: unknown): void;       // the same file, written whole, mode 600
  emit(text: string): void;        // a line in the live feed
  peek(id: BranchId): BranchView | null;
  /** signatures and certificates where the platform has them (platform.ts); null or absent: none */
  keys?: EyeKeys | null;
}

export type BranchMaker = (ctx: BranchCtx) => Branch;

export const dark = (stat = 'not built yet'): BranchView => ({ built: false, stat, gauge: null, rows: [], lines: [] });
