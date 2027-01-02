// What the chat page drives: the peer book, the models on offer, and the one model that is
// loaded somewhere at a time. Four ways to run it:
//   phone  one paired phone runs the model; this computer only relays the chat. The phone is
//          told the model's public Hugging Face url and fetches it itself (sha256-checked), so
//          the worker's rule against private urls never bites.
//   apart  several devices, each with its own copy; a prompt goes to the fastest free one.
//   split  the model on this computer's llama-server, layers spread over phones by --rpc.
//   here   this computer's llama-server alone.
// Every mode ends up as an apart `Cluster` (apart.ts): the same chat, stop and busy flags.
// Nothing here hands out a secret: peers leave through `peerRow`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { openApart, openPeerDevice, readSse, startLlamaServer, type Cluster, type Message, type ModelRef, type Reply, type StartBackend, type WireMessage } from '../apart.js';
import { preflight, unagreed, wireDecision, YES_SLACK, WIRE_ASK_BYTES, testQuestion, judge, stripThink, type Preflight, type DeviceFacts, type RoadKind } from '../preflight.js';
import { migrateBook, type Migrated } from '../peerbook.js';
import { HASH_THRESHOLD, sha256Cached } from '../rpccache.js';
import { rewriteAllowed } from '../rpchash.js';
import { readGguf, type GgufTensor } from '../gguf.js';
import { measureLink, heldBack, type Link } from '../link.js';
import { isAnchorRoad, roadDialer, roads, type PeerAnchor, type RoadContext } from '../road.js';
import type { AnchorHub } from '../anchor.js';
import { joinWithInvite, readJoined, joinedRoads, removeJoined, reachableFromOutside, isWhose, WHOSE_ASK_WORDS, type JoinedAnchor } from '../join.js';
import { readMoves, type Move } from '../addressbook.js';
import { peerTls, readPeers, writePeers, parsePeerText, upsertPeer, findPeer, probePeers, peersFile, whereIs, discover, reachedBy, isRing, ringOf, widestRing, WORLD_CLOSED, type AddrVia, type Peer, type PeerProbe, type Found, type PeerKind, type Ring } from '../peers.js';
import { connectRemote, handshake, peekGate, GateRefused, type GatePeek, FP_MISMATCH, FP_PREFIX_MIN } from '../gate.js';
import { Adb, isSerial, stateHelp, NO_ADB_HELP, type CableDevice } from './cable.js';
import { loadOrCreateIdentity, fingerprint, Paired, type GateIdentity } from '../tls.js';
import { Ledger, sha256Hex } from '../audit/ledger.js';
import { Seen, pairedFile, removePaired } from '../unpair.js';
import { loadOrCreate as loadDeviceKey } from '../audit/key.js';
import { ownerBlind, loadAttestConfig, loadStatusList, type AttestPolicy, type Why } from '../attest.js';
import { home, repoRoots } from '../paths.js';
import { readUse, unusedSince } from '../modeluse.js';
import { Ready, type ReadyDeps, type ReadyView } from './ready.js';
import { findLlama, sha256File, TAG, type LlamaBinaries } from '../llama.js';
import { download, sha256Of } from '../download.js';
import { hasLocalGpu, planForSplit, openSplit, startSplitServer, type MakeTunnel, type SlotRange, type SplitPlanned, type SplitSetup } from '../split.js';
import { explainPlan, TooBig, workerSide, type Plan } from '../planner.js';
import { learnDevice, learnSplit, readSpeeds, splitKey, splitScale, MIN_TOKENS } from '../learn.js';
import { effFromTps, type SimModel } from '../sim.js';
import { readGgufMeta, simModelOf } from '../gguf.js';
import { publicName } from '../devicenames.js';
import { freeRamMB, totalRamMB, measureBandwidth, sourceAddressTo, lanIPv4 } from '../sysinfo.js';
import { serveModel } from '../modelserve.js';
import type { KeepAwake } from '../awake.js';
import { modelUrl, type UiModel } from './catalog.js';
import { readHeads, writeHeads, startOf, nextHead } from './trust-heads.js';
import { FULL_CATALOG, lineupView, type LineupView } from './lineup.js';
import { Usage, type Use } from './usage.js';
import { loopGuard } from './loop.js';
import { circleGuard, type CircleGuard, type CircleState } from './ruminate.js';
import { routePhotos, describePrompt, seenNote, partsOf, checkPhotos, DESCRIBE_CTX, DESCRIBE_TOKENS, type PhotoNote } from './vision.js';
import { groupPeers, groupOf, bestRoute, viaOf, hostQr, newHostPin, HOST_PIN_TTL_MS, type Via, type RouteState } from './devices.js';

export type Mode = 'phone' | 'apart' | 'split' | 'here';
export const MODES: Mode[] = ['phone', 'apart', 'split', 'here'];
const MB = 1024 * 1024;

export interface Reach { ok: boolean; ms?: number; reason?: string }

// What a device said about its own security (its GET /trust, docs/GATE.md), kept per device. The
// ledger lines are a window: each look asks only for the lines after the last one received, and
// the window keeps the newest TRUST_WINDOW for god's eye's trust branch, which checks them. Every
// line taken in after a since must link to the one before it (foldTrust); a look takes at most
// TRUST_ROUNDS rounds of TRUST_LINES, so the window still holds the last line of the look before.
// Across kula-node restarts only one hash per device is kept (trust-heads.ts): the upTo of the look
// before the last, so the first look after a restart asks since it and needs no accept.
export interface TrustLook {
  at: number; error: string | null;
  id: string | null; alg: string | null; pub: string | null; store: string | null; cert: string | null;
  certPinned: boolean | null;         // the certificate it shows is the one pinned from its qr (the pin itself stays here)
  v1: boolean | null; paired: number | null;
  self: string | null; count: number | null; head: string | null;
  upTo: string | null;                // sha256 of the last line received: where the next look starts
  lines: string[]; restartedAt: number | null;
  rejectsDay: Record<string, number>; rejectsLast: { t: number; why: string; peer: string }[];
  attest: AttestLook | null;          // owner-blind: the last proof asked for (attest.ts); null: never asked
}
export const TRUST_WINDOW = 500;
export const TRUST_LINES = 200;      // lines one /trust answer carries at most (GATE.md)
// rounds a look asks at most: 2 x 200 new lines leave the line before them in the window of 500
export const TRUST_ROUNDS = Math.floor((TRUST_WINDOW - 1) / TRUST_LINES);

// Owner-blind (11.11.2026, attest.ts): once an hour a look asks the device to prove that its owner
// cannot see the work (GET /trust?challenge=, a fresh random question each time); the proof is
// checked here when it comes and only the outcome is kept, with when it was asked.
// for: the device id the proof was made for; kept only while later answers come from that id (6.1)
export interface AttestLook { at: number; ok: boolean | null; why: Why; text: string; for?: string | null }
export const ATTEST_EVERY = 3_600_000;
export const attestDue = (look: TrustLook | null, now: number) => !look?.attest || now - look.attest.at >= ATTEST_EVERY || now < look.attest.at;

/** The `attest` field of one /trust answer to [challenge], checked (exported for tests). */
export function foldAttest(b: any, challenge: string, at: number, policy: Partial<AttestPolicy> = {}): AttestLook {
  const cfg = policy.signers && policy.pkg ? { signers: policy.signers, pkg: policy.pkg } : loadAttestConfig();
  const r = ownerBlind(
    { attest: b && typeof b === 'object' && 'attest' in b ? b.attest : undefined, challenge, id: str(b?.id, 64), alg: str(b?.key?.alg, 16), pub: str(b?.key?.pub) },
    { now: at, signers: cfg.signers, pkg: cfg.pkg, ...policy, status: policy.status === undefined ? loadStatusList() : policy.status },
  );
  return { at, ok: r.ok, why: r.why, text: r.text, for: str(b?.id, 64) };
}
export const OLD_WORKER = 'an older kula without the security report: update it';
const str = (v: unknown, max = 4096): string | null => (typeof v === 'string' && v.length <= max ? v : null);
const HEX64 = /^[0-9a-f]{64}$/;

/** One /trust answer folded into what was kept before (exported for tests). [pin]: the fingerprint
 *  this computer pinned for the device; only whether the shown certificate matches it goes on. */
export function foldTrust(was: TrustLook | null, b: any, at: number, pin: string | null = null): TrustLook {
  const lg = b?.ledger ?? {};
  const got: string[] = Array.isArray(lg.lines) ? lg.lines.filter((l: unknown) => typeof l === 'string' && l.length <= 64 * 1024).slice(0, TRUST_LINES) : [];
  let lines: string[];
  let restartedAt = was?.restartedAt ?? null;
  // askTrust sends since=was.upTo whenever there is one: an answer to it that does not say found
  // true (left out, null, anything else) cannot show the chain goes on, so it started over
  if (lg.found === true && was) {
    // found true is the device's word: the lines must show it. the first one links to the line
    // asked for, each next one to the line before it; the first broken link is a ledger that
    // started over (cleared or rewritten), and the window starts again from that line. `prev` is
    // read as the trust branch's lineProblem reads it; a line that cannot be read is a broken link.
    // no upTo (nothing received, so nothing was asked since): the first line is joined to nothing
    let j = -1;
    for (let i = 0; i < got.length && j < 0; i++) {
      let prev: unknown;
      try { const o = JSON.parse(got[i]); prev = o && typeof o === 'object' ? (o as { prev?: unknown }).prev : undefined; } catch { prev = undefined; }
      const want = i === 0 ? was.upTo : sha256Hex(got[i - 1]);
      if (typeof prev !== 'string' || (want !== null && prev !== want)) j = i;
    }
    if (j < 0) lines = [...was.lines, ...got].slice(-TRUST_WINDOW);
    else { lines = got.slice(j); restartedAt = at; }
  } else { lines = got; if (lg.found === false || was?.upTo) restartedAt = at; }
  const day: Record<string, number> = {};
  if (b?.rejects?.day && typeof b.rejects.day === 'object') for (const [w, n] of Object.entries(b.rejects.day)) if (typeof n === 'number' && Number.isFinite(n)) day[String(w).slice(0, 40)] = n;
  const last = Array.isArray(b?.rejects?.last) ? b.rejects.last.slice(0, 5).map((r: any) => ({ t: Number(r?.t) || 0, why: String(r?.why ?? '').slice(0, 40), peer: String(r?.peer ?? '').slice(0, 80) })) : [];
  const cert = str(b?.cert, 8192);
  let certPinned: boolean | null = null;
  if (cert && pin) certPinned = fingerprint(Buffer.from(cert, 'base64')) === pin.toLowerCase();
  return {
    at, error: null,
    id: str(b?.id, 64), alg: str(b?.key?.alg, 16), pub: str(b?.key?.pub), store: str(b?.key?.store, 16), cert, certPinned,
    v1: typeof b?.gate?.v1 === 'boolean' ? b.gate.v1 : null, paired: typeof b?.gate?.paired === 'number' ? b.gate.paired : null,
    self: str(lg.self, 16), count: typeof lg.count === 'number' ? lg.count : null, head: typeof lg.head === 'string' && HEX64.test(lg.head) ? lg.head : null,
    // not the head: with `more` the answer stopped before it
    upTo: got.length ? sha256Hex(got[got.length - 1]) : lg.found === true ? was?.upTo ?? null : null,
    lines, restartedAt, rejectsDay: day, rejectsLast: last,
    // a proof counts only for the id it was made for: a device that answered one round as another
    // phone (with that phone's proof) and the next as itself does not keep it (security review 6.1)
    attest: !was?.attest ? null : (was.attest.for ?? null) === str(b?.id, 64) ? was.attest
      : { ...was.attest, ok: false, why: 'bound', text: 'its proof was made for another device: not counted' },
  };
}

export interface PeerRow {
  id: string; name: string; kind: string; where: string; far: boolean; tls: boolean; waitingPair: boolean;
  ram: number | null; bw: number | null; gpu: string | null; last_ok: string | null;
  link: Link | null;               // the last measured network to it (link.ts)
  reach: Reach | null; probedAt: number | null;
  cable: { serial: string; plugged: boolean | null } | null;   // on a usb cable; plugged: null until adb was asked
  holds: string | null;               // the model file the phone has loaded, as its /status said at the last probe
  // one device, one row (devices.ts): every way it is reached side by side, the one used now
  // (`via`, whose address and reach the fields above are), its records' ids, and when mdns
  // last heard it on this network
  via: Via;
  ways: Ways;
  routes: string[];
  heardAt: number | null;
  // the other direction (10.11.2026): this device is paired with this computer's own gate
  // (`kula-node share`, ~/.kula-node/paired) and may use this computer without a code. Forget
  // (removePeer) stops this computer using it; removing its access (unpairPeer) stops it using
  // this computer. Two different things, two buttons on the page.
  usesThisComputer: boolean;
  // the kind of address the record in use answered at (peers.ts reachedBy); null: cable, relay,
  // an anchor
  reachedBy: AddrVia | null;
  // via 'anchor' (16.11.2026, docs/ANCHOR.md): the anchor's row id, 'self' when this computer is
  // the anchor, null when the anchor is not in the peer book; throughName is its name for the page
  through?: string | null;
  throughName?: string | null;
  // this device offers the anchor role (its code said so, or a record names it as an anchor)
  anchor?: boolean;
  // only in the answer to an anchor's invite: this computer had joined that anchor before
  joinedBefore?: boolean;
  // how far the person trusts it (11.11.2026): home (their own), circle (a friend's), world (a
  // stranger's); the widest over its records. God's eye's request review reads it.
  ring: Ring;
  // its anchor's invite said "mine" and the person has not answered yet (17.11.2026): when it
  // paired back, the address it registered from and the start of its certificate (what the joiner
  // cannot choose, beside the name it can). For the page only: never in the brain's devices.
  claim?: { at: string; from: string; fp: string };
  // its worker's own GET /status at the last probe that got one (13.11.2026, scan D M2 M1):
  // numbers and flags only, never prompt text; at is when it came. Absent until a /status answered.
  worker?: WorkerLook;
}
export interface WorkerLook { at: number; busy: boolean | null; tokensUsed: number | null; ctx: number | null; ramFreeMb: number | null }

// a worker's /status as numbers and flags: anything else in it, or of another type, is left out
const countOf = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : null);
function workerLook(st: unknown, at: number): WorkerLook | null {
  if (!st || typeof st !== 'object' || Array.isArray(st)) return null;
  const o = st as Record<string, unknown>;
  return { at, busy: typeof o.busy === 'boolean' ? o.busy : null, tokensUsed: countOf(o.tokensUsed), ctx: countOf(o.ctx), ramFreeMb: countOf(o.ramFreeMb) };
}
export interface Way { id: string; where: string; ok: boolean | null; ms: number | null; reason: string | null }
export interface Ways {
  cable: (Way & { serial: string; plugged: boolean | null }) | null;
  wifi: Way | null;
  relay: Way | null;
}

// What the background look heard on this network (mdns), each with what it is to this computer:
//   ready    paired, and its wi-fi answered the handshake just now
//   paired   paired, but its wi-fi did not answer (yet)
//   code     a kula phone with a pairing code open, not paired here: scan this computer's qr,
//            or type its code
//   knows    it says it trusts this computer, but this computer has no record of it
//   new      a kula device that does not know this computer
//   silent   announced, but nothing answers at its address
export type NearState = 'ready' | 'paired' | 'code' | 'knows' | 'new' | 'silent';
export interface NearbyRow { name: string; host: string; port: number; kind: string | null; state: NearState; peer: string | null; ram?: number | null; bw?: number | null; gpu?: string | null; vram?: number | null }
export interface HostPairView {
  open: boolean;                     // a qr is up and its code unused
  exp: number | null; left: number;  // when it stops (ms epoch), ms left
  expired: boolean;
  name: string;                      // this computer, as the qr names it
  fp: string;                        // the start of this computer's certificate, to compare on the phone
  paired: { id: string; name: string } | null;   // the device that paired with this qr
}
export interface NearbyView { at: number | null; looking: boolean; list: NearbyRow[]; pair: HostPairView }
export interface WakeRow { id: string; name: string; via: Via | null; where: string | null; why: string | null }

// A kula device that announces itself on this network (mdns _kula._tcp), as the connect sheet
// lists it. Nothing secret is in an announcement; `paired` is the peer it already is, if any.
export interface FoundRow { name: string; host: string; port: number; kind: string | null; v: string | null; paired: string | null }
type BonjourLike = Parameters<typeof discover>[1];

// A phone on the cable as the connect sheet shows it, and what "use" is doing with it.
export type CableStep = 'forwarding' | 'looking' | 'waiting' | 'code' | 'pairing' | 'paired' | 'error';
export interface CableJobView { step: CableStep; lines: string[]; error: string | null; peerId: string | null; needCode: boolean; busy: boolean }
export interface CableRow {
  serial: string; name: string; model: string | null;
  state: string;                      // device, unauthorized, offline, … or unplugged (a paired phone adb no longer sees)
  help: string | null;                // what to do about that state
  installed: boolean | null;          // kula on it (null: not asked yet, or adb cannot ask)
  peer: { id: string; name: string } | null;   // already paired as this peer
  job: CableJobView | null;
}
export interface CableView { adb: boolean; help: string | null; error: string | null; devices: CableRow[] }
interface CableJob { serial: string; step: CableStep; lines: string[]; error: string | null; peerId: string | null; port: number | null; fp: string | null; busy: boolean; done: Promise<void> | null }

export interface ModelRow {
  id: string;                 // a catalog id, or "local:<file name>"
  name: string;
  file: string;
  size: number;
  quant: string | null;
  params_b: number | null;
  active_b: number | null;    // a mixture of experts: the parameters one token uses
  blurb: string;
  catalog: boolean;           // phones can fetch it (public url + sha256)
  here: boolean;              // the file is on this computer
  needMb: number;             // about what running it whole takes at ctx 4096
  vision: boolean;            // it sees photos (it has an image encoder, mmproj, in the catalog)
  unusedSince?: number | null;   // ms: here and not used since (modeluse.ts); null: kula cannot say; absent: not here
}

// The "vision model" setting (settings › model): which model reads photos on this computer.
export interface VisionRow { id: string; name: string; size: number; here: boolean; mmprojHere: boolean }
export interface VisionView { setting: string | null; chosen: string | null; list: VisionRow[]; llama: boolean }

export const NO_VISION = 'no model on this computer sees photos: fetch one in settings › model › vision model (SmolVLM 500M is the smallest, 0.5 GB), or load one from the model list, under "sees photos".';
export const VISION_NEEDS_SETUP = 'this computer is not ready to read photos yet: press “start a chat” to get it ready, then send the photo again.';

export interface DeviceRow { id: string; name: string; local: boolean; busy: boolean; tps: number | null; done: number }
// parts: in split mode, who holds which share of the model (this computer first); the phones in it are active
// road (24.11.2026, docs/BAGLANTI.md Y4): how the part is reached ('here' for this computer's);
// wireMb (D2): the MB this computer sent to that device while the model loaded (null: this computer)
export interface Part { id: string; name: string; local: boolean; mb: number; layers: number; road?: RoadKind | null; wireMb?: number | null }
// thinks: the model can think before it answers and takes the switch for it (chat's `think`), and the
// device that answers is one that knows the switch; absent otherwise
// sees: photos go straight to the loaded model (a vision model loaded "here" with its image encoder)
export interface Loaded { mode: Mode; model: { id: string; name: string; file: string; size: number }; ctx: number; devices: DeviceRow[]; since: number; parts?: Part[]; sees?: boolean; thinks?: boolean }
// D3: the test question after a load, in one line. ok: true it works, false it does not, null
// it could not be confirmed (no answer in time)
export interface LoadCheck { ok: boolean | null; line: string }
// D1 and D4: a split's preflight as the page draws it: the four checks, the decisions (cards),
// which of them are not agreed yet, and the line a load was refused with (null: not refused).
// devices: each used device, its road, its file there and the MB predicted to cross to it.
export type FileState = 'ready' | 'missing' | 'different' | 'old app' | 'error' | 'here' | 'not here';
export interface PreflightView extends Preflight {
  at: number;
  mode: Mode;
  model: string;
  unagreed: string[];
  refused: string | null;
  devices: { id: string; name: string; road: RoadKind | null; file: FileState; wireMb: number | null }[];
}
export interface Status {
  loaded: Loaded | null;
  loading: { mode: Mode; model: string; id?: string; since: number; line: string; frac?: number | null } | null;
  chatting: number;
  plan: string[];                              // why the model sits where it sits, in plain words
  decisions: { at: number; text: string }[];   // the last things that happened, newest last
  llama: boolean;                              // llama-server is here (split and here need it)
  ready: ReadyView;                            // getting llama.cpp here, from the page (ready.ts)
  check: LoadCheck | null;                     // the loaded model's test question (D3); null: none asked yet
  preflight: PreflightView | null;             // the last split preflight (D1, D4); null: none since start
  asks: LoadAsk | null;                        // a load nobody's dialog was waiting for needs a yes; null: none
  waitingFor: string | null;                   // the device a split cannot do without and waits for (comesBack); null: none
}
// A load that did not come from the page's own load button (a brain card, a split that lost a
// device) and was refused because a decision needs the person's yes: the request, for the page to
// ask and load with it. Nothing here loads it.
// view: what that load was refused with; the page asks from it, never from a later look at another model.
export interface LoadAsk { at: number; by: 'card' | 'recover'; req: LoadRequest; view: PreflightView }

export type LoadEvent =
  | { phase: string; device?: string; got?: number; total?: number; line: string }
  | { done: true; status: Status };

// The catalog entry with an optional url instead of Hugging Face (tests serve files locally).
export type CatalogEntry = UiModel & { url?: string; mmprojUrl?: string };

export interface EngineOptions {
  // keeps this computer awake while a model is loaded (awake.ts; kula-node ui hands it in, tests do not)
  awake?: () => KeepAwake;
  peersFile?: string;
  measureLink?: typeof measureLink;     // the network test (link.ts); tests hand in a fake
  catalog?: CatalogEntry[];
  modelDirs?: string[];                  // where local .gguf files are looked for; the first is where downloads go
  llama?: LlamaBinaries | null | (() => LlamaBinaries | null);
  ready?: ReadyDeps;                     // tests: getting llama.cpp without the network
  identity?: GateIdentity;
  probeMs?: number;
  comeBackMs?: number;                   // how long a split waits for a device it cannot do without (COME_BACK_MS)
  log?: (s: string) => void;
  // tests: a fake llama-server for 'here' (told the image encoder too, for a vision model)
  startBackend?: StartBackend;
  // tests: the short-lived llama-server a vision model reads photos in (model, mmproj, ctx)
  startVision?: (model: string, mmproj: string, ctx: number) => Promise<{ port: number; stop(): Promise<void> }>;
  freeMb?: () => number;                 // tests: this computer's free memory; default freeRamMB
  settingsFile?: string;                 // the computer's chat settings (the vision model); default ~/.kula-node/ui-settings.json
  bandwidth?: () => Promise<number>;
  adb?: Adb;                             // phones on a cable; default: adb found on this computer
  cableWaitMs?: number;                  // how long "use" waits for a phone to start sharing; 60 s
  cablePollMs?: number;                  // how often it looks meanwhile; 1 s
  bonjour?: () => BonjourLike;           // tests: a fake mdns browser for discover
  discoverMs?: number;                   // how long discover listens; 2.5 s
  statusMs?: number;                     // how long a probe waits for a phone's /status; 2.5 s
  watch?: boolean;                       // look on mdns in the background while the page is open (kula-node ui); off in tests
  lookMs?: number;                       // how often that look is; 12 s (2.5 s while this computer's qr is up)
  watchIdleMs?: number;                  // the page silent this long: the looking stops; 45 s
  healthMs?: number;                     // a device in use is asked for its /trust (its health lines) at most this often; 60 s
  peekMs?: number;                       // how long a look at an unknown device's gate waits; 2 s
  hostId?: string;                       // the id in this computer's qr; default: the device key's id
  now?: () => number;                    // tests: the clock the qr's code expires by
  usage?: Usage;                         // where answers are counted; default: ~/.kula-node/usage.json
  pairedFile?: string;                   // this computer's own gate's paired list; default ~/.kula-node/paired (ledger and seen.json beside it)
  trustHeadsFile?: string;               // one ledger hash per device kept across restarts (trust-heads.ts); default trust-heads.json beside pairedFile
  // this computer's own anchor while share runs with it on (docs/ANCHOR.md): devices registered
  // there are reached in one hop ('self' roads), and engine.anchor() reads its counters
  anchorHub?: () => AnchorHub | null;
  // the anchors this computer is registered with: the last roads to every device. Default: the
  // store of joined anchors (join.ts), `joinedFile`
  anchors?: () => PeerAnchor[];
  // the store of anchors this computer joined; default anchors.json beside peersFile (~/.kula-node)
  joinedFile?: string;
  // the circle's address book (addressbook.ts); default addrbook.json beside peersFile. A device
  // that moved (its signed record came through an anchor) is one note line
  addressBookFile?: string;
  // D3: the test question after every load (temperature 0, a fresh context, never counted and
  // never in a chat). Default on; false leaves it out (a fake backend that cannot answer)
  check?: boolean;
  checkMs?: number;                      // how long the test question may take; 120 s
  wireMs?: number;                       // how often what crossed is looked at while a split loads; 1 s
  prepareMs?: number;                    // how long a worker's /prepare may stay silent; 60 s
  // tests: how a split's rpc tunnels are made (split.ts MakeTunnel); default gate.ts's Tunnel
  splitTunnel?: MakeTunnel;
}

// This computer as an anchor, its live counters (the brain reads them: godseye host.anchor):
// on (it offers the role now), reachable (a member registered from an address that is not
// private, so the gate answers from outside; null: not known), links (members holding their
// link to it now), bytesDay (what it passed on today, ciphertext, every member together) and
// capDay (a friend's device's daily limit in bytes; the person's own devices have none),
// memberMaxDay (the most one capped member passed today, to hold against capDay).
// While on (17.11.2026): since (when the anchor last started; the counts are since then, at most
// today), refused (today's refusals to members and to this computer's own dials, by anchor.ts's
// reason words), removed (members removed today), memberMaxName (whose bytes memberMaxDay is; null:
// none or not known).
export interface AnchorView {
  on: boolean; reachable: boolean | null; links: number; bytesDay: number; capDay: number | null; memberMaxDay: number;
  since?: number; refused?: Record<string, number>; removed?: number; memberMaxName?: string | null;
}

// What a model takes in memory, run whole: the file, the kv cache for ctx, some slack.
export function needMb(size: number, kvMbPer1k: number, ctx: number): number {
  return Math.round((size / MB) * 1.05 + (kvMbPer1k * ctx) / 1024 + 300);
}

export const PRIVATE_URL_NOTE = 'a file that is only on this computer reaches other devices only over the wi-fi (they fetch it from this computer\'s own address); pick devices on the wi-fi, a model from the list, or use "here" or "split" for this file.';

// A load as the page asks for it. agreed (D4): the decision ids the person accepted
// ('download:<id>', 'wire:<id>', 'slow:<id>', preflight.ts); a split loads only when they cover
// every decision its preflight has.
export interface LoadRequest { model?: unknown; mode?: unknown; peers?: unknown; ctx?: unknown; all?: unknown; here?: unknown; agreed?: unknown }
interface Resolved {
  mode: Mode; cat: CatalogEntry | null; localOnly: { file: string; name: string; size: number } | null; ctx: number;
  llama: LlamaBinaries | null; peers: Peer[]; reached: string[]; exact: boolean; hereToo: boolean;
}

// ---- the split's chain (24.11.2026, docs/BAGLANTI.md D1-D4): the words the page shows

/** a split refused because a check failed: the failing checks' lines follow */
export const REFUSED_CHECKS = 'not loaded:';
/** a split refused until the person agrees: the decisions' lines follow */
export const REFUSED_ASK = 'not loaded yet, it needs your yes:';
/** the line a load is refused with: the checks that fail, else the decisions without a yes; null: it may load */
function refusalOf(v: PreflightView): string | null {
  if (!v.ok) return `${REFUSED_CHECKS} ${v.checks.filter((c) => !c.ok).map((c) => c.line).join(' ')}`;
  if (v.unagreed.length) return `${REFUSED_ASK} ${v.decisions.filter((d) => v.unagreed.includes(d.id)).map((d) => d.line).join(' ')}`;
  return null;
}
/** a worker whose kula has no /prepare (the phone app, an older kula-node): the old way */
export const OLD_APP_LINE = 'its app cannot load from its own file yet: its part crosses the network';
/** the plan line when a split with the rewrite failed and loaded again without it */
export const shortWayFailed = (reason: string, mb: string): string => `the short way failed (${reason}): loaded the old way, ${mb} MB crossed.`;
/** a file only this computer has and a device reached over the internet that lacks it (H1) */
export const farFileLine = (name: string, model: string): string =>
  `${name} is reached over the internet and ${model} is only on this computer: a model file is never sent over the internet. Put the file on ${name}, pick devices on this wi-fi, or pick a model from the list.`;

/** bytes as the D2 lines say them: one decimal under 10 MB, whole MB above */
export function mbText(bytes: number): string {
  const mb = Math.max(0, bytes) / MB;
  return mb < 10 ? (Math.round(mb * 10) / 10).toFixed(1) : String(Math.round(mb));
}

const BLK_NAME = /^blk\.(\d+)\./;
const OUTPUT_NAME = /^output(_norm)?\./;
// a worker's part from the gguf's tensor table: its bytes, and the bytes of its pieces at or under
// 10 MB (the stock engine sends those whole every time; ggml-rpc.cpp HASH_THRESHOLD)
export function partBytes(tensors: Pick<GgufTensor, 'name' | 'bytes' | 'exact'>[], r: SlotRange, nLayers: number): { part: number; small: number } {
  let part = 0, small = 0;
  // tied embeddings: without an output.weight llama.cpp loads the output from token_embd (rpccache.ts tiedOf)
  const tied = !tensors.some((t) => t.name === 'output.weight');
  for (const t of tensors) {
    const m = BLK_NAME.exec(t.name);
    const mine = m ? r.from !== null && r.to !== null && Number(m[1]) >= r.from && Number(m[1]) <= Math.min(r.to, nLayers - 1) : r.output && (OUTPUT_NAME.test(t.name) || (tied && t.name === 'token_embd.weight'));
    if (!mine) continue;
    const b = t.exact ?? t.bytes;
    part += b;
    if (b <= HASH_THRESHOLD) small += b;
  }
  return { part, small };
}

/** whether this model's own chat template has the switch for thinking before the answer (llama.cpp's
 *  enable_thinking); a file that cannot be read has none */
export function thinkSwitch(file: string): boolean {
  try { return /\benable_thinking\b/.test(String(readGgufMeta(file)['tokenizer.chat_template'] ?? '')); } catch { return false; }
}

// how a worker is reached, in preflight.ts's words
function roadKindOf(p: Peer): RoadKind | null {
  if (p.cable) return 'lan';
  if (isAnchorRoad(p.route)) return 'anchor';
  return reachedBy(p);
}

// one used worker of a split, as its facts came in
interface WorkerFacts {
  peer: Plan['used'][number];
  name: string;
  road: RoadKind | null;
  mbps: number | null;
  llama: string | null;
  state: FileState;
  unfilled?: boolean;          // it has the file but would not keep the pieces for this device (api.ts mayFill)
  looked?: boolean;            // it only looked (look: true): its pieces are written once the load is agreed
  small: boolean;              // its /prepare said it has the small pieces too (the rewrite may ask)
  why: string | null;          // why its /prepare did not say ready
  range: SlotRange;
  part: number;                // bytes of its part
  smallBytes: number | null;   // of which in pieces at or under 10 MB (null: no tensor table)
  prepWire: number | null;     // the wire its /prepare predicted
  predicted: number | null;    // the wire predicted for it (D4's wire decision)
}

interface SplitFacts {
  modelName: string;
  fileHere: string | null;
  size: number;
  sha256: string | null;
  url: string | null;
  bw: number;
  bwMeasured: boolean;
  near: Peer[];
  learnKey: string;
  planned: SplitPlanned;
  workers: WorkerFacts[];
  view: PreflightView;
}

export function defaultModelDirs(): string[] {
  const dirs = [path.join(home(), 'models')];
  for (const r of repoRoots()) dirs.push(path.join(r, '.llama', 'models'));
  return [...new Set(dirs)];
}

// Passes on the tokens after `prefix`: while the stream repeats the prefix (in pieces or at once)
// nothing goes out; once it is past, or the stream turns out not to repeat it, everything does.
export function prefixSkipper(prefix: string, out: (t: string) => void): { push: (t: string) => void; passed: () => number } {
  let left = prefix;
  let n = 0;
  const push = (t: string) => {
    if (left) {
      if (left.startsWith(t)) { left = left.slice(t.length); return; }
      if (t.startsWith(left)) { t = t.slice(left.length); left = ''; if (!t) return; }
      else left = '';
    }
    n++;
    out(t);
  };
  return { push, passed: () => n };
}

export function peerRow(p: Peer, probe?: Reach | null, probedAt: number | null = null, plugged: boolean | null = null, holds: string | null = null): PeerRow {
  return {
    id: p.id, name: p.named ? p.name : publicName(p.name), kind: p.kind, where: whereIs(p), far: !!p.relay, tls: !!p.fp, waitingPair: !p.fp && !!p.pin,
    ram: p.ram ?? null, bw: p.bw ?? null, gpu: p.gpu ?? null, last_ok: p.last_ok ?? null, link: p.link ?? null,
    reach: probe ?? null, probedAt,
    cable: p.cable ? { serial: p.cable.serial, plugged } : null,
    holds,
    via: viaOf(p), ways: { cable: null, wifi: null, relay: null }, routes: [p.id], heardAt: null, usesThisComputer: false,
    reachedBy: p.cable || p.relay ? null : reachedBy(p),
    ...(isAnchorRoad(p.route) ? { through: p.route.anchor === 'self' ? 'self' : null, throughName: p.route.anchor === 'self' ? 'this computer' : null } : {}),
    ...(p.anchor ? { anchor: true } : {}),
    ring: ringOf(p),
  };
}

const VIA_WORDS: Record<Via, string> = { cable: 'the usb cable', wifi: 'wi-fi', relay: 'the relay', anchor: 'an anchor' };
export const viaWords = (via: Via, where?: string | null): string => (via === 'cable' ? `on ${VIA_WORDS.cable}` : via === 'wifi' ? `over wi-fi${where ? ` (${where})` : ''}` : via === 'anchor' ? (where || `through ${VIA_WORDS.anchor}`) : `through ${VIA_WORDS.relay}`);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const UNPLUGGED = 'unplugged: plug the cable in';
/** how long a split that does not fit without a device waits for it to come back */
export const COME_BACK_MS = 45_000;
const NOT_INSTALLED = 'kula is not installed on this phone: install the kula app on it first.';

const HOST_PORT = /^(\[[^\]]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/;

export class Engine {
  private cluster: Cluster | null = null;
  private awakeHold: KeepAwake | null = null;
  private loaded: Loaded | null = null;
  private loading: Status['loading'] = null;
  private loadAbort: AbortController | null = null;
  private plan: string[] = [];
  private decisions: { at: number; text: string }[] = [];
  private reach = new Map<string, { r: Reach; at: number }>();
  private chats = new Set<AbortController>();
  // photos sent in chats since start, and those nothing here could see (god's eye's models branch)
  private photoCount: { n: number; unseen: number; at: number | null } = { n: 0, unseen: 0, at: null };
  // answers stopped because the model wrote the same block over and over (loop.ts), since kula-node
  // started: the brain's models branch reads it (a count and the model, never the text)
  private loopCount: { n: number; at: number | null; model: string | null } = { n: 0, at: null, model: null };
  // the answers being written now (ruminate.ts, 19.11.2026): when each started, its model, who asked,
  // its thinking's circle guard, and whether the brain's card stopped it (halted)
  private live = new Map<AbortController, { since: number; model: string; use: Use; guard: CircleGuard; halted: boolean }>();
  private extraClose: (() => Promise<void>)[] = [];
  private ident: GateIdentity | null;
  private adbTool: Adb | null = null;
  private seen: { at: number; list: CableDevice[]; error: string | null } | null = null;
  private seeing: Promise<CableDevice[]> | null = null;
  private installedBy = new Map<string, boolean>();
  private jobs = new Map<string, CableJob>();
  private held = new Map<string, string | null>();
  // each record's last worker /status (holds), by record id
  private workers = new Map<string, WorkerLook>();
  // each device's security report (its GET /trust), by device (its first record's id)
  private trusts = new Map<string, TrustLook>();
  // where each device's next look starts after a restart (trust-heads.ts), read at the first askTrust
  private heads: { map: Map<string, string>; file: string; dirty: boolean; wroteAt: number } | null = null;
  // when the look last asked a device in use for its /trust (refreshInUse), by device
  private healthAskedAt = new Map<string, number>();
  private discovering: Promise<FoundRow[]> | null = null;
  // a paired wi-fi phone that mdns heard at another address than the peer book has (it got a
  // new ip on this network): tried by the next probe when the saved address does not answer,
  // and kept only when the handshake there proves it is that phone
  private heard = new Map<string, { host: string; port: number }>();
  // when mdns last heard each record's device, by record id
  private heardAt = new Map<string, number>();
  // the background look (look()): what it heard, its timer, and gate looks at unknown devices
  private near: { at: number | null; list: NearbyRow[] } = { at: null, list: [] };
  private looking: Promise<NearbyView> | null = null;
  private hearing: Promise<Found[]> | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private watchedAt = 0;
  private closed = false;
  private peeks = new Map<string, { at: number; peek: GatePeek }>();
  // this computer's qr (kula-host v1): its one-time code, until when, and who paired with it
  // what the model was loaded with last: a split that lost a device loads again from it, without that device
  private unloads = 0;                    // unloads somebody asked for (not the engine's own steps)
  private waitingFor: string | null = null;   // the device a split that needs it is waiting for (comesBack)
  private lastLoad: Parameters<Engine['load']>[0] | null = null;
  // what an answer teaches (learn.ts): the loaded model's shape, this computer's memory speed, the split's key
  private localBw: number | null = null;
  private localBwAsked = false;
  // split: the plan's estimate and the compute scale it used, for learn.ts splitScale
  private learnCtx: { sim: SimModel; bw: number | null; key: string | null; split?: { perTokenMs: number; netMsPerToken: number; k: number } | null } | null = null;
  private hostPin: { pin: string; exp: number; peerId: string | null; tried: Set<string> } | null = null;
  private hostIdCache: string | null = null;
  readonly catalog: CatalogEntry[];
  // every answer counted (usage.ts): tokens, speed, per model, device, mode, use and day
  readonly usage: Usage;

  // D3 and D1/D4: the last load's test question and the last split preflight (status)
  private check: LoadCheck | null = null;
  private lastPreflight: PreflightView | null = null;
  private asks: LoadAsk | null = null;
  // a preflight the page asked for, running now: a load (or a newer preflight) stops it and waits
  // for it to let the devices go; the stop button stops it too
  private stops = 0;   // how often stop was asked: a load waiting for a look to end sees it
  private preLook: { ac: AbortController; done: Promise<unknown> } | null = null;
  // the peer book's one tidy at start (peerbook.ts migrateBook); null when it could not run
  readonly bookMigration: Migrated | null = null;

  constructor(private readonly opts: EngineOptions = {}) {
    this.catalog = opts.catalog ?? FULL_CATALOG;
    this.usage = opts.usage ?? new Usage({ log: (s) => this.log(s) });
    this.ident = opts.identity ?? null;
    // the peer book's invariants (docs/BAGLANTI.md K2, K3), once, at start: a copy is kept first
    try {
      const m = migrateBook(this.file());
      this.bookMigration = m;
      if (m.changed || m.backup) this.log(`peer book: ${m.message}${m.backup ? ` (a copy kept at ${path.basename(m.backup)})` : ''}`);
      if (m.merged) this.redirectMaps();
    } catch (e) { this.log(`peer book: ${(e as Error).message}`); }
  }

  // Ids merged away (peerbook.ts aka) still keying the engine's maps: moved to the record that
  // holds them now (findPeer resolves aka), so a device's reach, health and looks stay its own.
  private redirectMaps(): void {
    let book: Peer[];
    try { book = readPeers(this.file()); } catch { return; }
    const ids = new Set(book.map((p) => p.id));
    const maps = [this.reach, this.held, this.workers, this.trusts, this.healthAskedAt, this.heard, this.heardAt] as Map<string, unknown>[];
    for (const m of maps) {
      for (const k of [...m.keys()]) {
        if (ids.has(k)) continue;
        const p = findPeer(book, k);
        if (!p || p.id === k) continue;
        if (!m.has(p.id)) m.set(p.id, m.get(k));
        m.delete(k);
      }
    }
  }

  // D3 on? (EngineOptions.check)
  private checkOn(): boolean {
    return this.opts.check !== false;
  }

  private log(s: string) { this.opts.log?.(s); }
  private note(text: string) {
    this.decisions.push({ at: Date.now(), text });
    if (this.decisions.length > 60) this.decisions.splice(0, this.decisions.length - 60);
    this.log(text);
  }
  private identity(): GateIdentity {
    if (!this.ident) this.ident = loadOrCreateIdentity(home(), loadDeviceKey());
    return this.ident;
  }
  private readyOne: Ready | null = null;
  private readyJob(): Ready { return (this.readyOne ??= new Ready({ log: (s) => this.log(s), ...this.opts.ready })); }
  /** the page's "get it ready": llama.cpp on this computer; already here: nothing to do */
  getReady(yes: boolean): ReadyView { return this.llama() ? this.readyJob().view() : this.readyJob().start(yes); }
  private llama(): LlamaBinaries | null {
    if (this.readyOne?.view().running) return null;   // unpacked is not ready yet: it is started once first
    const l = this.opts.llama;
    if (typeof l === 'function') return l();
    return l === undefined ? findLlama() : l;
  }
  private file(): string { return this.opts.peersFile ?? peersFile(); }
  // the devices paired with this computer's own gate (kula-node share): read again whenever the file changes
  private pairedBook: Paired | null = null;
  private paired(): Paired { return (this.pairedBook ??= new Paired(this.opts.pairedFile ?? pairedFile())); }
  private dirs(): string[] { return this.opts.modelDirs ?? defaultModelDirs(); }

  /** free disk, MB, where a fetched model goes (fetchChecked: the first model dir, or the nearest
   *  folder above it that exists yet), the way download.ts measures it (statfs, bavail); null when
   *  it cannot be said. God's eye's host.diskFreeMb (scan D M3): read only. */
  diskFreeMb(): number | null {
    let dir = this.dirs()[0];
    if (!dir) return null;
    for (;;) {
      try { const s = fs.statfsSync(dir); return Math.floor((Number(s.bavail) * Number(s.bsize)) / MB); } catch {}
      const up = path.dirname(dir);
      if (up === dir) return null;
      dir = up;
    }
  }

  // ---- peers: one row per device (devices.ts), its ways side by side

  peers(): PeerRow[] {
    const all = readPeers(this.file());
    const groups = groupPeers(all);
    // the roads and the anchors' fingerprints once per call, not once per row (anchors.json is read once)
    const pre = this.rowContext(groups);
    return groups.map((g) => this.deviceRow(g, groups, pre));
  }

  // what every row of one peers() call shares: the road context, and the fingerprints of every
  // anchor a record names or this computer is registered with
  private rowContext(groups: Peer[][]): { ctx: RoadContext; anchorFps: Set<string> } {
    const ctx = this.roads();
    const anchorFps = new Set<string>([...groups.flat().flatMap((p) => (p.anchors ?? []).map((a) => a.fp.toLowerCase())), ...(ctx.anchors ?? []).map((a) => a.fp.toLowerCase())]);
    return { ctx, anchorFps };
  }

  // The roads this computer has besides addresses: its own anchor (share with the anchor on) and
  // the anchors it is registered with (road.ts).
  private roads(): RoadContext {
    let hub: AnchorHub | null = null;
    try { hub = this.opts.anchorHub?.() ?? this.hub?.() ?? null; } catch {}
    let anchors: PeerAnchor[] = [];
    try { anchors = this.opts.anchors ? this.opts.anchors() : joinedRoads(readJoined(this.joinedFile())); } catch {}
    return { identity: this.identity(), hub, anchors };
  }
  private hub: (() => AnchorHub | null) | null = null;
  private joinedFile(): string { return this.opts.joinedFile ?? path.join(path.dirname(this.file()), 'anchors.json'); }

  /** The page's share (ui/sharehere.ts) hands in its anchor here when it runs with one. */
  attachAnchor(get: () => AnchorHub | null): void { this.hub = get; }

  /** Told when this computer joined an anchor (the page then shares, so it can register there). */
  attachJoin(f: (a: JoinedAnchor) => void): void { this.onJoin = f; }
  private onJoin: ((a: JoinedAnchor) => void) | null = null;

  /** This computer as an anchor of the circle: its live counters (AnchorView). `detail` (the
   *  brain's feed asks for it) adds since, refused, removed and memberMaxName while on. */
  anchor(opts: { detail?: boolean } = {}): AnchorView {
    const hub = this.roads().hub as AnchorHub | null;
    if (!hub || typeof hub.stats !== 'function') return { on: false, reachable: null, links: 0, bytesDay: 0, capDay: null, memberMaxDay: 0 };
    const members = hub.members();
    const st = hub.stats();
    const day = Object.values(st.bytesToday);
    // capDay is a friend's daily cap: memberMaxDay is the most a capped member (ring circle) passed
    // today; the person's own devices (ring home) and this computer's own dials are never capped
    const own = this.identity().fp;
    const capped = (fp: string) => fp !== own && (typeof hub.capped === 'function' ? hub.capped(fp) : true);
    const perMember = Object.entries(st.bytesToday).filter(([fp]) => capped(fp));
    const top = perMember.reduce<[string, number] | null>((a, x) => (!a || x[1] > a[1] ? x : a), null);
    // whose bytes those are: its name in the peer book, else the name it registered with here
    let memberMaxName: string | null = null;
    if (opts.detail && top && top[1] > 0) {
      try { memberMaxName = this.deviceByFp(groupPeers(readPeers(this.file())), top[0])?.name ?? null; } catch {}
      memberMaxName ??= members.find((m) => m.fp === top[0])?.name || null;
    }
    // reached from outside is said only when a member came in from an address that is not private
    return {
      on: true, reachable: reachableFromOutside(members) ? true : null, links: members.length, bytesDay: day.reduce((a, b) => a + b, 0), capDay: hub.caps.bytesPerDay ?? null, memberMaxDay: top ? top[1] : 0,
      ...(opts.detail && typeof st.since === 'number' ? { since: st.since, refused: { ...(st.refusedToday ?? {}) }, removed: st.removedToday ?? 0, memberMaxName } : {}),
    };
  }

  // the device a certificate belongs to in the peer book: its row id and name
  private deviceByFp(groups: Peer[][], fp: string): { id: string; name: string } | null {
    const g = groups.find((x) => x.some((p) => p.fp?.toLowerCase() === fp));
    if (!g) return null;
    const named = g.find((p) => p.named);
    return { id: g[0].id, name: named ? named.name : g[0].named ? g[0].name : publicName(g[0].name) };
  }

  private routeState = (p: Peer): RouteState => {
    const x = this.reach.get(p.id);
    return { plugged: this.plugged(p), ok: x ? x.r.ok : null, at: x?.at ?? null };
  };

  // the device a record belongs to, by its id (the device's first record): what the page knows
  groupId(id: string): string {
    const g = groupOf(groupPeers(readPeers(this.file())), id);
    return g ? g[0].id : id;
  }

  private deviceRow(g: Peer[], groups: Peer[][] = [g], pre: { ctx: RoadContext; anchorFps: Set<string> } = this.rowContext(groups)): PeerRow {
    const best = bestRoute(g, this.routeState);
    // the anchor network: through which anchor its road goes, and whether it offers the role itself
    const { ctx, anchorFps } = pre;
    const offers = g.some((p) => p.anchor === true || (!!p.fp && anchorFps.has(p.fp.toLowerCase())));
    // its roads (road.ts roads()) over its records, counted: distinct lan addresses, distinct
    // addresses outside the lan, distinct anchors; a cable or a relay record is no road here
    const lan = new Set<string>(), direct = new Set<string>(), anchorRoads = new Set<string>();
    for (const p of g) {
      if (p.cable || p.relay) continue;
      for (const r of roads(p, ctx)) {
        if (isAnchorRoad(r)) anchorRoads.add(r.anchor);
        else (r.via === 'lan' ? lan : direct).add(`${r.host}|${r.port}`);
      }
    }
    let through: Pick<PeerRow, 'through' | 'throughName'> = {};
    if (isAnchorRoad(best.route)) {
      const fp = best.route.anchor;
      if (fp === 'self') through = { through: 'self', throughName: 'this computer' };
      else {
        const d = this.deviceByFp(groups, fp);
        const named = [...(best.anchors ?? []), ...(ctx.anchors ?? [])].find((a) => a.fp === fp)?.name ?? null;
        through = { through: d?.id ?? null, throughName: d?.name ?? named ?? `${fp.slice(0, 8)}…` };
      }
    }
    // a device reached through an anchor has no address of its own to show; a direct one keeps its address
    const where = through.throughName ? (through.through === 'self' ? 'through this computer (its anchor)' : `through anchor ${through.throughName}`) : null;
    const x = this.reach.get(best.id);
    const pick = (list: Peer[]) => (list.length ? bestRoute(list, this.routeState) : null);
    const cab = pick(g.filter((p) => p.cable));
    const wifi = pick(g.filter((p) => !p.cable && !p.relay));
    const relay = pick(g.filter((p) => p.relay));
    const way = (p: Peer): Way => {
      const s = this.reach.get(p.id);
      return { id: p.id, where: whereIs(p), ok: s ? s.r.ok : null, ms: s?.r.ms ?? null, reason: s && !s.r.ok ? s.r.reason ?? null : null };
    };
    const row = peerRow(best, x?.r ?? null, x?.at ?? null, cab ? this.plugged(cab) : null, null);
    const named = g.find((p) => p.named);
    const first = g[0];
    const known = <T>(f: (p: Peer) => T | null | undefined): T | null => { const b = f(best); if (b != null) return b; for (const p of g) { const v = f(p); if (v != null) return v; } return null; };
    const lastOk = g.map((p) => p.last_ok ?? '').sort().pop() || null;
    const heardAt = Math.max(0, ...g.map((p) => this.heardAt.get(p.id) ?? 0)) || null;
    // the newest worker /status over its records
    const worker = g.map((p) => this.workers.get(p.id)).reduce<WorkerLook | undefined>((a, w) => (w && (!a || w.at > a.at) ? w : a), undefined);
    const claimed = g.find((p) => p.claim && typeof p.claim.at === 'string' && typeof p.claim.from === 'string');
    return {
      ...row,
      ...(where ? { where } : {}),
      id: first.id,
      name: named ? named.name : first.named ? first.name : publicName(first.name),
      kind: first.kind,
      tls: !!best.fp,
      waitingPair: g.some((p) => !p.fp && !!p.pin),
      ram: known((p) => p.ram), bw: known((p) => p.bw), gpu: known((p) => p.gpu),
      last_ok: lastOk,
      cable: cab ? { serial: cab.cable!.serial, plugged: this.plugged(cab) } : null,
      holds: g.map((p) => this.held.get(p.id)).find((h) => !!h) ?? null,
      via: viaOf(best),
      ways: {
        cable: cab ? { ...way(cab), serial: cab.cable!.serial, plugged: this.plugged(cab) } : null,
        wifi: wifi ? way(wifi) : null,
        relay: relay ? way(relay) : null,
      },
      routes: g.map((p) => p.id),
      heardAt,
      ...through,
      ...(offers ? { anchor: true } : {}),
      // counts only, never an address (the brain reads them: godseye devices[].roads)
      ...{ roads: { lan: lan.size, direct: direct.size, anchors: anchorRoads.size } },
      usesThisComputer: g.some((p) => !!p.fp && this.paired().has(p.fp)),
      ring: widestRing(g),
      ...(claimed ? { claim: { at: claimed.claim!.at, from: claimed.claim!.from, fp: (claimed.fp ?? '').toLowerCase().slice(0, 16) } } : {}),
      ...(worker ? { worker: { ...worker } } : {}),
    };
  }

  // a device's ids (any of its records', or its name) as the ids of all its records
  private expand(ids?: string[]): string[] | undefined {
    if (!ids?.length) return ids;
    const all = readPeers(this.file());
    const gs = groupPeers(all);
    return [...new Set(ids.flatMap((id) => { const p = findPeer(all, id); const g = p ? groupOf(gs, p.id) : null; return g ? g.map((x) => x.id) : [id]; }))];
  }

  private plugged(p: Peer): boolean | null {
    if (!p.cable || !this.seen || this.seen.error) return null;
    return this.seen.list.some((d) => d.serial === p.cable!.serial && d.state === 'device');
  }

  private stamp(stamped: Peer[]) {
    if (!stamped.length) return;
    const file = this.file();
    writePeers(readPeers(file).map((p) => stamped.find((s) => s.id === p.id) ?? p), file);
  }

  // The api channel of every device (or the ones named: every way of each), 2 s each; a v3
  // peer pairs here.
  async probe(ids?: string[]): Promise<PeerRow[]> {
    await this.probeExact(this.expand(ids));
    return this.peers();
  }

  // the probe of exactly these records (all: none named)
  private async probeExact(ids?: string[]): Promise<void> {
    let all = readPeers(this.file());
    const asked = (p: Peer) => !ids?.length || ids.includes(p.id);
    if (all.some((p) => p.cable && asked(p))) all = await this.refreshCables(all.filter(asked));
    const wanted = all.filter((p) => asked(p) && !(p.cable && this.reach.get(p.id)?.r.reason === UNPLUGGED));
    if (wanted.length) {
      const results: PeerProbe[] = await probePeers(wanted, this.opts.probeMs ?? 2000, ['api'], undefined, this.roads());
      // the saved address is silent but mdns heard the phone elsewhere: the handshake there
      // (its pinned certificate or the shared secret) decides whether the new address is kept
      const moved = results.filter((r) => !r.api.ok && this.heard.has(r.peer.id))
        .map((r) => ({ ...r.peer, ...this.heard.get(r.peer.id)! }));
      for (const p of moved) this.heard.delete(p.id);
      if (moved.length) {
        const again = await probePeers(moved, this.opts.probeMs ?? 2000, ['api'], undefined, this.roads());
        for (const r of again) {
          if (!r.api.ok) continue;
          const i = results.findIndex((x) => x.peer.id === r.peer.id);
          this.note(`${r.peer.name} answered at its new address (${whereIs(r.peer)})`);
          results[i] = r;
        }
      }
      const at = Date.now();
      for (const r of results) this.reach.set(r.peer.id, { r: r.api as Reach, at });
      this.stamp(results.map((r) => r.peer));
      // what a reachable phone has loaded: the connect sheet offers that model first
      const fresh = readPeers(this.file());
      await Promise.all(results.filter((r) => r.api.ok).map(async (r) => {
        const p = fresh.find((x) => x.id === r.peer.id);
        if (p) this.held.set(p.id, await this.holds(p));
      }));
    }
  }

  // The worker's GET /status through a tunnel to its api channel: the file it has loaded, or
  // null (nothing loaded, an old worker, no answer in time). The model that this computer
  // loaded on it counts too.
  private async holds(p: Peer): Promise<string | null> {
    const mine = this.loaded && this.cluster?.devices.some((d) => d.id === p.id) ? this.loaded.model.file : null;
    let dev: Awaited<ReturnType<typeof openPeerDevice>> | null = null;
    const ms = this.opts.statusMs ?? 2500;
    try {
      const open = openPeerDevice(p, this.roads());
      dev = await Promise.race([open, sleep(ms).then(() => { open.then((d) => d.close()).catch(() => {}); return null; })]);
      if (!dev) return mine;
      let held = mine;
      try {
        const r = await fetch(`http://127.0.0.1:${dev.apiPort}/status`, { signal: AbortSignal.timeout(ms) });
        const st = (await r.json()) as { loaded?: unknown; model?: unknown } | null;
        // its busy, tokensUsed, ctx and ramFreeMb for god's eye (scan D M2 M1): observed, nothing acts on them
        const w = workerLook(st, Date.now());
        if (w) this.workers.set(p.id, w);
        this.learnFacts(p.id, st);
        if (st && st.loaded === true && typeof st.model === 'string' && st.model) held = path.basename(st.model).slice(0, 200);
      } catch {}
      // the same tunnel carries the device's security report
      await this.askTrust(p, dev.apiPort, ms);
      return held;
    } catch { return mine; } finally { await dev?.close().catch(() => {}); }
  }

  // GET /status through a tunnel, only for what the device says it is (learnFacts)
  private async askFacts(p: Peer): Promise<void> {
    const ms = this.opts.statusMs ?? 2500;
    const open = openPeerDevice(p, this.roads());
    const dev = await Promise.race([open, sleep(ms).then(() => { open.then((d) => d.close()).catch(() => {}); return null; })]);
    if (!dev) return;
    try {
      const r = await fetch(`http://127.0.0.1:${dev.apiPort}/status`, { signal: AbortSignal.timeout(ms) });
      this.learnFacts(p.id, await r.json());
    } catch {} finally { await dev.close().catch(() => {}); }
  }

  // A sharing computer says what it is in GET /status (16.11.2026): memory, memory speed, graphics
  // card. A computer paired by its typed address was never heard on mdns and was kept as a phone
  // with no memory known, so the planner gave it a phone's 2 GB and no card. Kept on its record
  // when something changed; a name the person chose is never replaced.
  private learnFacts(id: string, st: unknown): void {
    const d = st && typeof st === 'object' ? (st as { device?: unknown }).device : null;
    if (!d || typeof d !== 'object') return;
    const o = d as Record<string, unknown>;
    if (o.kind !== 'pc') return;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : null);
    const ram = num(o.ram);
    const bw = num(o.bw);
    const vram = num(o.vram);
    const gpu = typeof o.gpu === 'string' && o.gpu.trim() ? o.gpu.trim().slice(0, 60) : null;
    const file = this.file();
    const list = readPeers(file);
    const p = findPeer(list, id);
    if (!p) return;
    const name = !p.named && typeof o.name === 'string' && o.name.trim() && /^(phone|tablet|computer) /.test(p.name) ? o.name.trim().slice(0, 60) : p.name;
    const next = { ...p, kind: 'pc' as const, name, ram: ram ?? p.ram, bw: bw ?? p.bw, gpu: gpu ?? p.gpu ?? null, vram: vram ?? p.vram ?? null };
    if (next.kind === p.kind && next.name === p.name && next.ram === p.ram && next.bw === p.bw && next.gpu === (p.gpu ?? null) && next.vram === (p.vram ?? null)) return;
    writePeers(upsertPeer(list, next).list, file);
    if (p.kind !== 'pc') this.note(`${name}: a computer${gpu ? ` with ${gpu}` : ''}${ram ? `, ${Math.round(ram / 1024)} GB free` : ''} (it said so itself)`);
  }

  // GET /trust through a tunnel already open: only the ledger lines after the last one received,
  // at most TRUST_ROUNDS rounds, so the window keeps the line this look joined to (a device further
  // behind catches up over the next looks). A failed look keeps what was known; a worker without
  // the route says so. With nothing in memory (kula-node restarted, or the last look failed) the
  // look starts from the hash kept on disk (trust-heads.ts); that seed never becomes trustOf.
  private async askTrust(p: Peer, apiPort: number, ms: number): Promise<void> {
    const id = this.groupId(p.id);
    let look = this.trusts.get(id) ?? null;
    if (!this.heads) {
      const file = this.opts.trustHeadsFile ?? path.join(path.dirname(this.opts.pairedFile ?? pairedFile()), 'trust-heads.json');
      this.heads = { map: readHeads(file), file, dirty: false, wroteAt: 0 };
    }
    const heads = this.heads;
    const start = startOf(look, heads.map.get(id) ?? null);
    // the first round of a look asks for the owner-blind proof too, when it is due; making it
    // costs the phone a keystore key, so not every look
    const challenge = attestDue(look, Date.now()) ? randomBytes(32).toString('hex') : null;
    try {
      for (let round = 0; round < TRUST_ROUNDS; round++) {
        const from = look && !look.error ? look : start;
        const q = [from?.upTo ? `since=${from.upTo}` : '', round === 0 && challenge ? `challenge=${challenge}` : ''].filter(Boolean).join('&');
        const r = await fetch(`http://127.0.0.1:${apiPort}/trust${q ? `?${q}` : ''}`, { signal: AbortSignal.timeout(ms) });
        if (r.status === 404) { look = { ...(look ?? foldTrust(null, {}, Date.now())), at: Date.now(), error: OLD_WORKER }; break; }
        if (!r.ok) throw new Error(`it answered ${r.status}`);
        const b = await r.json();
        look = foldTrust(from, b, Date.now(), p.fp ?? null);
        if (round === 0 && challenge) look.attest = foldAttest(b, challenge, Date.now());
        if (b?.ledger?.more !== true) break;
      }
    } catch (e) {
      if (!look) look = { ...foldTrust(null, {}, Date.now()), error: `no answer: ${(e as Error).message}` };
    }
    if (look) {
      this.trusts.set(id, look);
      const h = nextHead(start, look);
      if (typeof h === 'string' && heads.map.get(id) !== h) { heads.map.set(id, h); heads.dirty = true; }
      else if (h === null && heads.map.delete(id)) heads.dirty = true;
      if (heads.dirty && Date.now() - heads.wroteAt >= 60_000 && writeHeads(heads.file, heads.map)) { heads.dirty = false; heads.wroteAt = Date.now(); }
    }
  }

  /** What a device last said about its security (GET /trust), or null when never asked. */
  trustOf(deviceId: string): TrustLook | null {
    return this.trusts.get(this.groupId(deviceId)) ?? null;
  }

  // Kula devices announcing themselves on this network (mdns), for the wi-fi steps. One look
  // at a time however many ask; a device already in the peer book says which peer it is.
  discover(): Promise<FoundRow[]> {
    if (this.discovering) return this.discovering;
    this.discovering = this.hear().then((found: Found[]) => {
      const peers = readPeers(this.file());
      const gs = groupPeers(peers);
      return found.map((f) => {
        const p = this.matchFound(peers, f);
        const g = p ? groupOf(gs, p.id) : null;
        return { name: String(f.name).slice(0, 60), host: f.host, port: f.port, kind: f.kind, v: f.v, paired: g ? g[0].id : null };
      });
    }).finally(() => { this.discovering = null; });
    return this.discovering;
  }

  // One mdns listen however many ask (discover, the background look). A paired device heard
  // at another address than its wi-fi record has is noted for the next probe (`heard`).
  private hear(): Promise<Found[]> {
    if (this.hearing) return this.hearing;
    const bonjour = this.opts.bonjour?.();
    this.hearing = discover(this.opts.discoverMs ?? 2500, bonjour).then((found) => {
      const peers = readPeers(this.file());
      const gs = groupPeers(peers);
      const now = Date.now();
      for (const f of found) {
        const p = this.matchFound(peers, f);
        const g = p ? groupOf(gs, p.id) : null;
        if (!g) continue;
        for (const x of g) this.heardAt.set(x.id, now);
        const w = g.find((x) => !x.relay && !x.cable);
        if (w && (w.host !== f.host || w.port !== f.port)) this.heard.set(w.id, { host: f.host, port: f.port });
      }
      return found;
    }).finally(() => { this.hearing = null; });
    return this.hearing;
  }

  // which record an announcement is: its worker id (a record's id, or the id it learned), else
  // the address of a wi-fi record. Only a hint: the handshake decides (pinned certificate).
  private matchFound(peers: Peer[], f: Found): Peer | null {
    return (f.id ? peers.find((x) => x.id === f.id || x.wid === f.id) : undefined)
      ?? peers.find((x) => x.host === f.host && x.port === f.port && !x.relay && !x.cable) ?? null;
  }

  // The qr json, its base64url code, host:port:secret, or a relay code (+ pin): parsed by the
  // same code as `kula-node peers add`, then probed once so a v3 peer pairs right away.
  async addPeer(text: string, opts: { name?: string; relay?: string; whose?: string } = {}): Promise<PeerRow> {
    const peer = parsePeerText(text, opts.relay || process.env.KULA_RELAY || undefined);
    if (opts.name?.trim()) peer.name = opts.name.trim().slice(0, 60);
    // an anchor's invite (docs/ANCHOR.md "join"): pair with it and join, never kept as a plain peer
    if (peer.anchor && peer.hpin && peer.pin) return this.joinAnchor(peer, null, opts.whose);
    const file = this.file();
    const { list, added } = upsertPeer(readPeers(file), peer);
    writePeers(list, file);
    this.note(`${added ? 'added' : 'updated'} ${peer.name} (${whereIs(peer)})`);
    await this.probe([peer.id]).catch(() => {});
    return this.rowOf(peer.id);
  }

  // What a phone's share screen prints under its qr: the address (192.168.1.20:50551) and the
  // one-time code; optionally the start of the certificate. One tls handshake with the code
  // learns the certificate (the code's proof covers both certificates, so a device in the
  // middle fails it), the start shown on the phone must match, and the peer is kept paired.
  async pairByHand(input: { address: string; pin: string; fp?: string; name?: string; anchor?: boolean; whose?: string }): Promise<PeerRow> {
    const m = HOST_PORT.exec(String(input.address ?? '').trim());
    if (!m) throw new Error('address must look like 192.168.1.20:50551');
    const host = m[1].replace(/^\[|\]$/g, '');
    const port = Number(m[2]);
    if (port < 1 || port > 65535) throw new Error('bad port');
    const pin = String(input.pin ?? '').replace(/[\s-]/g, '').toLowerCase();
    if (!/^[0-9a-f]{8,64}$/.test(pin)) throw new Error('the code is the 16 letters and digits after "code" on the phone');
    const fpStart = String(input.fp ?? '').replace(/[\s-]/g, '').toLowerCase();
    if (fpStart && !/^[0-9a-f]{4,64}$/.test(fpStart)) throw new Error('the certificate is hex (0-9, a-f)');
    // an anchor's invite, typed: its address, its code and the start of its certificate (16 or more)
    if (input.anchor === true) {
      if (fpStart.length < FP_PREFIX_MIN) throw new Error(`an anchor's invite needs the start of its certificate: ${FP_PREFIX_MIN} letters and digits or more`);
      const now = new Date().toISOString();
      const peer: Peer = { id: `${host}:${port}`, name: input.name?.trim().slice(0, 60) || '', host, port, secret: '', fp: null, pin, paired_at: null, relay: null, anchor: true, kind: 'pc', ram: null, bw: null, added_at: now, last_ok: null };
      return this.joinAnchor(peer, fpStart, input.whose);
    }
    const fp = await this.pinPair(host, port, pin, fpStart || null);
    if (fpStart && !fp.startsWith(fpStart)) throw new Error('the certificate does not match what the phone shows: not pairing');
    const now = new Date().toISOString();
    // what mdns heard at this address names it and says what it is (a computer that shares is 'pc')
    const heard = this.near.list.find((r) => r.host === host && r.port === port);
    const kind: PeerKind = heard?.kind === 'pc' || heard?.kind === 'tablet' ? heard.kind : 'phone';
    const peer: Peer = {
      id: `${host}:${port}`, name: input.name?.trim().slice(0, 60) || heard?.name?.slice(0, 60) || `${kind === 'pc' ? 'computer' : kind} ${host}`, host, port, secret: '', fp, pin: null, paired_at: now,
      relay: null, kind, ram: heard?.ram ?? null, bw: heard?.bw ?? null, gpu: heard?.gpu ?? null, vram: heard?.vram ?? null, passport: null, added_at: now, last_ok: now,
    };
    const file = this.file();
    const { list } = upsertPeer(readPeers(file), peer);
    writePeers(list, file);
    this.reach.set(peer.id, { r: { ok: true }, at: Date.now() });
    this.note(`paired with ${peer.name} at ${host}:${port}`);
    // what it is, from itself when mdns did not say (a computer answers with its memory and card)
    if (!heard) await this.askFacts(peer).catch(() => {});
    // measured right away: the planner needs its network before a split (a phone answers GET /blob too)
    await this.measure(peer.id).catch(() => {});
    return this.rowOf(peer.id);
  }

  // Joins an anchor with its invite (join.ts): pairs with its gate with the invite's code, keeps it
  // in the peer book and among the joined anchors; the page's share then registers there and the
  // anchor pairs back. Its roads are this computer's from now on (roads(): the joined anchors).
  // `whose`: the person's answer (17.11.2026, as the phone asks), my computer (ring home here) or a
  // friend's (circle); no answer, no join: refused before anything is dialed or the code is spent.
  private async joinAnchor(peer: Peer, fpPrefix: string | null = null, whose?: string): Promise<PeerRow> {
    if (!isWhose(whose)) throw new Error(WHOSE_ASK_WORDS);
    const j = await joinWithInvite({ peer, fpPrefix, identity: this.identity(), peersFile: this.file(), joinedFile: this.joinedFile(), whose });
    this.reach.set(j.peer.id, { r: { ok: true }, at: Date.now() });
    const at = `${j.at.host.includes(':') ? `[${j.at.host}]` : j.at.host}:${j.at.port}`;
    this.note(j.again ? `the invite of ${j.peer.name} was pasted again: this computer had joined it already` : `joined the anchor ${j.peer.name} at ${at}: this computer registers there while it shares, and the anchor pairs back`);
    try { this.onJoin?.(j.anchor); } catch {}
    return { ...this.rowOf(j.peer.id), ...(j.again ? { joinedBefore: true } : {}) };
  }

  /** The anchors this computer joined (the store, join.ts): name, where, whether the pair-back is still to come. */
  joinedAnchors(): { fp: string; name: string; at: string; waitingBack: boolean }[] {
    return readJoined(this.joinedFile()).map((a) => ({ fp: a.fp.slice(0, 16), name: a.name, at: `${a.host.includes(':') ? `[${a.host}]` : a.host}:${a.port}`, waitingBack: !!a.hpin && (a.hpinExp ?? 0) > Date.now() }));
  }

  // the network to a paired device, measured now (link.ts) and kept on its record
  // o.mb: how much is sent for it (link.ts LINK_MB by default)
  async measure(id: string, o: { mb?: number } = {}): Promise<PeerRow> {
    const file = this.file();
    const p = findPeer(readPeers(file), id);
    if (!p) throw new Error('no such device');
    if (p.relay) throw new Error('a device far away (relay) is not measured: split needs the lan');
    // along its road: through an anchor the numbers are both legs together, what a split pays
    const link = await (this.opts.measureLink ?? measureLink)({ ...p, dial: roadDialer(p, this.roads()) }, peerTls(p, this.identity()), o.mb ? { mb: o.mb } : {});
    // the anchor held the test back: its number would be the wait, not the network; the old link stays
    if (heldBack(link)) {
      this.note(`${p.name}: the network was not measured: ${link.error}`);
      return this.rowOf(p.id);
    }
    const { list } = upsertPeer(readPeers(file), { ...p, link });
    writePeers(list, file);
    this.note(link.error ? `${p.name}: the network could not be measured: ${link.error}` : `${p.name}: ${link.mbps} MB/s, ${link.rttMs} ms over the network`);
    return this.rowOf(p.id);
  }

  // One handshake with the one-time code: learns the phone's certificate (the code's proof
  // covers both certificates, so a device in the middle fails it) and the phone keeps ours.
  private async pinPair(host: string, port: number, pin: string, fpPrefix: string | null = null): Promise<string> {
    let fp: string | null = null;
    const socket = await connectRemote(host, port, 4000).catch((e) => { throw new Error(`cannot reach ${host}:${port}: ${(e as Error).message}`); });
    try {
      const h = await handshake(socket, '', 'api', 6000, undefined, { identity: this.identity(), fp: '', pin, fpPrefix });
      fp = h.fp;
      h.socket.destroy();
    } catch (e) {
      // a typed certificate start that does not match is refused at TLS, before the code is spent
      if ((e as Error).message === FP_MISMATCH && fpPrefix) throw new Error('the certificate does not match what the phone shows: not pairing');
      if (e instanceof GateRefused && e.reason === 'not paired') throw new Error('that device says it already knows this computer, but it did not prove who it is: type the start of the certificate it shows (16 letters and digits or more), or on the device remove this computer and use a new code');
      throw new Error(e instanceof GateRefused ? `the phone said no: ${e.reason}` : (e as Error).message);
    } finally { socket.destroy(); }
    if (!fp) throw new Error('the phone did not show a certificate');
    return fp;
  }

  // A name the person chose for a device (6.11.2026). Kept as typed (trimmed, at most 40
  // characters) and marked, so the public model name never replaces it. Every way of the
  // device gets it.
  renamePeer(id: string, name: string): boolean {
    const clean = String(name ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40);
    if (!clean) throw new Error('give it a name');
    const file = this.file();
    const list = readPeers(file);
    const hit = findPeer(list, id);
    const g = hit ? groupOf(groupPeers(list), hit.id) : null;
    if (!g) return false;
    const p = g[0];
    const was = (g.find((x) => x.named) ?? p).named ? (g.find((x) => x.named) ?? p).name : publicName(p.name);
    for (const x of g) { x.name = clean; x.named = true; }
    writePeers(list, file);
    this.note(`renamed ${was} to ${clean}`);
    return true;
  }

  // How far the person trusts a device (11.11.2026): home, circle or world. Every way of the
  // device gets it; god's eye's request review then says what may go there. False: no such device.
  setRing(id: string, ring: string): boolean {
    if (!isRing(ring)) throw new Error('a ring is home, circle or world');
    if (ring === 'world') throw new Error(WORLD_CLOSED);
    const file = this.file();
    const list = readPeers(file);
    const hit = findPeer(list, id);
    const g = hit ? groupOf(groupPeers(list), hit.id) : null;
    if (!g) return false;
    const was = widestRing(g);
    // a ring the person set answers a "mine" claim too
    for (const x of g) { x.ring = ring; delete x.claim; }
    writePeers(list, file);
    if (was !== ring) this.note(`${this.deviceRow(g).name} is now ${ring} (was ${was})`);
    return true;
  }

  // The person's answer to a "mine" invite (17.11.2026): yes, this device is mine (every record of
  // it goes home, no daily limit); no (it stays circle, a friend's). Only a device with a claim can
  // be answered, so this never lifts a friend's device. null: no such device; false: nothing to answer.
  confirmMine(id: string, yes: boolean): boolean | null {
    const file = this.file();
    const list = readPeers(file);
    const hit = findPeer(list, id);
    const g = hit ? groupOf(groupPeers(list), hit.id) : null;
    if (!g) return null;
    if (!g.some((p) => p.claim)) return false;
    const was = widestRing(g);
    for (const x of g) { if (yes) x.ring = 'home'; delete x.claim; }
    writePeers(list, file);
    const name = this.deviceRow(g).name;
    this.note(yes ? `${name} is yours: now home (was ${was}), no daily limit` : `${name} stays a friend's device (${was}), limited each day`);
    return true;
  }

  // Forgets a device: every way of it (the cable record and the wi-fi record both).
  removePeer(id: string): boolean {
    const file = this.file();
    const list = readPeers(file);
    const hit = findPeer(list, id);
    const g = hit ? groupOf(groupPeers(list), hit.id) : null;
    if (!g) return false;
    const row = this.deviceRow(g);
    writePeers(list.filter((p) => !g.includes(p)), file);
    // an anchor this computer joined: forgetting it leaves it (no more registering there), and
    // takes away the access its pair-back gave it, since its row (and so "unpair") is gone now
    const left = g.filter((p) => !!p.fp && removeJoined(this.joinedFile(), p.fp)).map((p) => p.fp!);
    if (left.length) {
      const cut = this.takeAccess(left);
      this.note(`left the anchor ${row.name}${cut ? ': it can no longer use this computer' : ''}`);
    }
    for (const p of g) {
      this.reach.delete(p.id); this.held.delete(p.id); this.workers.delete(p.id); this.trusts.delete(p.id); this.heard.delete(p.id); this.heardAt.delete(p.id);
      if (p.cable) this.jobs.delete(p.cable.serial);
      // the hash kept for it on disk goes too, read first when no look ran since kula-node started
      if (!this.heads) {
        const file = this.opts.trustHeadsFile ?? path.join(path.dirname(this.opts.pairedFile ?? pairedFile()), 'trust-heads.json');
        this.heads = { map: readHeads(file), file, dirty: false, wroteAt: 0 };
      }
      if (this.heads.map.delete(p.id)) this.heads.dirty = true;
    }
    if (this.heads?.dirty && writeHeads(this.heads.file, this.heads.map)) { this.heads.dirty = false; this.heads.wroteAt = Date.now(); }
    const ways = [row.ways.cable && 'cable', row.ways.wifi && 'wi-fi', row.ways.relay && 'relay'].filter(Boolean);
    this.note(`forgot ${row.name}${ways.length > 1 ? ` (${ways.join(' and ')})` : ''}`);
    return true;
  }

  // Takes a device's access to this computer away (docs/GATE.md "remove a device's access"):
  // its certificate leaves this computer's own paired list, a running `kula-node share` refuses
  // it at once and closes what it has open, one signed ledger line. The peer book is not
  // touched: this computer can still use the device. False when it was not paired here.
  unpairPeer(id: string): boolean {
    const g = groupOf(groupPeers(readPeers(this.file())), id);
    if (!g) return false;
    if (!this.takeAccess(g.map((p) => p.fp).filter((fp): fp is string => !!fp))) return false;
    const row = this.deviceRow(g);
    this.note(`${row.name} can no longer use this computer`);
    return true;
  }

  // Takes these certificates off this computer's own paired list, one signed ledger line each;
  // false when none of them was paired here.
  private takeAccess(certs: string[]): boolean {
    const book = this.paired();
    const fps = [...new Set(certs.map((fp) => fp.toLowerCase()).filter((fp) => book.has(fp)))];
    if (!fps.length) return false;
    const dir = path.dirname(this.opts.pairedFile ?? pairedFile());
    const ledger = new Ledger(path.join(dir, 'ledger.jsonl'), loadDeviceKey());
    const seen = new Seen(path.join(dir, 'seen.json'));
    for (const fp of fps) removePaired(fp, book, seen, ledger);
    return true;
  }

  // the row of the device a record belongs to
  private rowOf(id: string): PeerRow {
    const groups = groupPeers(readPeers(this.file()));
    const g = groupOf(groups, id);
    if (!g) throw new Error(`no such device: ${id}`);
    return this.deviceRow(g, groups);
  }

  private now(): number { return this.opts.now ? this.opts.now() : Date.now(); }
  private hostId(): string {
    if (!this.hostIdCache) this.hostIdCache = this.opts.hostId ?? loadDeviceKey().id;
    return this.hostIdCache;
  }

  // ---- this computer's qr: a phone pairs by scanning it (devices.ts, kula-host v1)
  //
  // "add a device → same wi-fi" shows it. The phone sets the code as its gate's one-time code
  // and starts sharing; the look below hears it on mdns, sees a gate with a code open, and
  // pairs with this code: the usual v3 handshake, whose proof covers both certificates. One
  // code per qr (a new qr makes a new code and the old one is dead), ten minutes, spent by
  // the first pairing. The code leaves this process only inside the qr image.

  openHostPair(): HostPairView {
    const now = this.now();
    this.hostPin = { pin: newHostPin(), exp: now + HOST_PIN_TTL_MS, peerId: null, tried: new Set() };
    this.log('this computer\'s qr is up: a phone that scans it in the next 10 minutes pairs by itself');
    this.touch(true);
    return this.hostPair();
  }

  closeHostPair(): HostPairView {
    if (this.hostPin && !this.hostPin.peerId) this.hostPin = null;
    return this.hostPair();
  }

  private pinOpen(): boolean {
    const h = this.hostPin;
    return !!h && !h.peerId && this.now() < h.exp;
  }

  // the qr's json, while its code is open; null otherwise
  hostPairPayload(): string | null {
    const h = this.hostPin;
    if (!h || !this.pinOpen()) return null;
    return JSON.stringify(hostQr({ id: this.hostId(), name: hostLabel(), fp: this.identity().fp, pin: h.pin, exp: h.exp }));
  }

  hostPair(): HostPairView {
    const h = this.hostPin;
    const now = this.now();
    let paired: HostPairView['paired'] = null;
    if (h?.peerId) { try { const r = this.rowOf(h.peerId); paired = { id: r.id, name: r.name }; } catch {} }
    return {
      open: this.pinOpen(), exp: h?.exp ?? null, left: h && !h.peerId ? Math.max(0, h.exp - now) : 0,
      expired: !!h && !h.peerId && now >= h.exp, name: hostLabel(), fp: this.identity().fp.slice(0, 16), paired,
    };
  }

  // A phone that scanned the qr, by its address: paired with the qr's code now (the look does
  // the same by itself once mdns hears it; this is for a network where mdns does not carry).
  async pairNearby(input: { host?: unknown; port?: unknown; address?: unknown }): Promise<PeerRow> {
    let host = typeof input.host === 'string' ? input.host.trim() : '';
    let port = Number(input.port);
    if (typeof input.address === 'string' && input.address.trim()) {
      const m = HOST_PORT.exec(input.address.trim());
      if (!m) throw new Error('address must look like 192.168.1.20:50551');
      host = m[1].replace(/^\[|\]$/g, ''); port = Number(m[2]);
    }
    if (!host || !/^[0-9A-Za-z.:-]{1,253}$/.test(host)) throw new Error('bad address');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('bad port');
    if (!this.pinOpen()) throw new Error('show this computer\'s qr first (devices → add → same wi-fi) and scan it with the phone, or type the phone\'s code');
    const f = this.near.list.find((r) => r.host === host && r.port === port);
    const peer = await this.pairFound({ id: null, name: f?.name ?? `phone ${host}`, host, port, kind: f?.kind ?? 'phone', ram: null, bw: null, v: null }, this.hostPin!.pin);
    this.spend(peer);
    return this.rowOf(peer.id);
  }

  // one handshake with the qr's code at a heard address; kept like a phone paired by its code
  private async pairFound(f: Found, pin: string): Promise<Peer> {
    const fp = await this.pinPair(f.host, f.port, pin);
    const file = this.file();
    const list = readPeers(file);
    const now = new Date().toISOString();
    const same = groupPeers(list).find((g) => g.some((p) => p.fp === fp)) ?? null;
    const base = same?.[0] ?? null;
    const taken = (id: string) => list.some((p) => p.id === id && p.fp !== fp);
    const id = f.id && !taken(f.id) ? f.id : !taken(`${f.host}:${f.port}`) ? `${f.host}:${f.port}` : `wifi:${fp.slice(0, 12)}`;
    const kind: PeerKind = f.kind === 'tablet' || f.kind === 'pc' ? f.kind : 'phone';
    const peer: Peer = {
      id, wid: f.id ?? null, name: (base ? base.name : f.name || `phone ${f.host}`).slice(0, 60), ...(base?.named ? { named: true } : {}),
      host: f.host, port: f.port, secret: '', fp, pin: null, paired_at: now, relay: null, kind,
      ram: f.ram ?? base?.ram ?? null, bw: f.bw ?? base?.bw ?? null, gpu: base?.gpu ?? null, vram: base?.vram ?? null, passport: null, added_at: now, last_ok: now,
    };
    writePeers(upsertPeer(list, peer).list, file);
    this.reach.set(peer.id, { r: { ok: true }, at: Date.now() });
    this.heardAt.set(peer.id, Date.now());
    return peer;
  }

  private spend(peer: Peer) {
    if (this.hostPin) this.hostPin.peerId = peer.id;
    this.note(`paired with ${peer.named ? peer.name : publicName(peer.name)} over wi-fi (${peer.host}:${peer.port}): it scanned this computer's qr`);
  }

  // ---- the background look (8.11.2026)
  //
  // While the page is open (every request of the owner's page calls touch), mdns is listened
  // to every 12 s, 2.5 s each time. What it hears:
  //   a paired device: noted as heard; its wi-fi is probed when its last answer is old or its
  //     address changed (the probe tries the new address, the pinned certificate decides), so
  //     it shows "ready" without a click;
  //   an unknown one: its gate is looked at (tls: the certificate it proves, and whether it
  //     knows this computer). The certificate of a device paired another way (the cable) makes
  //     this its wi-fi too, one device with both ways. A gate with a code open while this
  //     computer's qr is up is tried with the qr's code: the phone that scanned it pairs. The
  //     rest is "nearby, not paired".
  // Nothing here leaves this network: mdns and the gates of devices on it.

  touch(soon = false): void {
    this.watchedAt = Date.now();
    if (this.closed || this.opts.watch !== true) return;
    if (this.watchTimer && !soon) return;
    if (this.watchTimer) clearTimeout(this.watchTimer);
    const every = this.opts.lookMs ?? 12_000;
    const due = soon || this.near.at === null ? 100 : Math.max(100, this.near.at + every - Date.now());
    this.later(due);
  }

  private later(ms: number) {
    this.watchTimer = setTimeout(() => { void this.tickWatch(); }, ms);
    this.watchTimer.unref?.();
  }

  private async tickWatch(): Promise<void> {
    this.watchTimer = null;
    if (this.closed) return;
    if (Date.now() - this.watchedAt > (this.opts.watchIdleMs ?? 45_000) && !this.pinOpen()) return;
    try { await this.look(); } catch (e) { this.log(`look: ${(e as Error).message}`); }
    if (!this.closed && !this.watchTimer) this.later(this.pinOpen() ? Math.min(2500, this.opts.lookMs ?? 12_000) : this.opts.lookMs ?? 12_000);
  }

  // what the last look heard (and this computer's qr), for GET nearby
  nearby(): NearbyView {
    return { at: this.near.at, looking: !!this.looking, list: this.near.list.map((r) => ({ ...r })), pair: this.hostPair() };
  }

  look(): Promise<NearbyView> {
    if (this.looking) return this.looking;
    this.looking = this.lookOnce().finally(() => { this.looking = null; });
    return this.looking;
  }

  private inUse(id: string): boolean { return !!this.cluster?.devices.some((d) => d.id === id); }

  private async peekFound(f: Found): Promise<GatePeek> {
    const key = `${f.host}:${f.port}`;
    const c = this.peeks.get(key);
    if (c && !this.pinOpen() && Date.now() - c.at < 30_000) return c.peek;
    const peek = await peekGate(f.host, f.port, this.identity(), this.opts.peekMs ?? 2000).catch((e): GatePeek => ({ up: false, reason: (e as Error).message }));
    this.peeks.set(key, { at: Date.now(), peek });
    if (this.peeks.size > 64) this.peeks.delete(this.peeks.keys().next().value!);
    return peek;
  }

  // A device in use (in the cluster) is left out of the look's probe below, so while it worked
  // nothing asked for its /trust unless the brain page was open (its 15 s probe): its health lines
  // (heat, battery, throttled) went stale in god's eye. The look asks each one at most once per
  // healthMs (60 s; a probe's answer counts too), over the api tunnel the cluster already holds to
  // it: never its rpc channel, no new path. The answer is folded like a probe's (askTrust, which
  // asks only for the lines after the last one received). This computer itself is not asked.
  private async refreshInUse(): Promise<void> {
    const remote = this.cluster?.devices.filter((d) => !d.local) ?? [];
    if (!remote.length) return;
    const every = this.opts.healthMs ?? 60_000;
    const peers = readPeers(this.file());
    const now = Date.now();
    await Promise.all(remote.map(async (d) => {
      const p = peers.find((x) => x.id === d.id);
      if (!p) return;
      const id = this.groupId(p.id);
      const last = Math.max(this.healthAskedAt.get(id) ?? 0, this.trusts.get(id)?.at ?? 0);
      if (now >= last && now - last < every) return;   // asked within the minute (a clock that went back asks again)
      this.healthAskedAt.set(id, now);
      await this.askTrust(p, d.apiPort, this.opts.statusMs ?? 2500);
    }));
  }

  private async lookOnce(): Promise<NearbyView> {
    // the devices in use, alongside the look (their api tunnels are already open)
    const health = this.refreshInUse().catch((e) => this.log(`look: ${(e as Error).message}`));
    const found = await this.hear();
    const now = Date.now();
    const wifiOf = (g: Peer[]) => g.find((p) => !p.cable && !p.relay) ?? null;
    // the gates of what is not a paired device's wi-fi yet, all at once
    const first = readPeers(this.file());
    const firstGroups = groupPeers(first);
    const needPeek = found.filter((f) => { const p = this.matchFound(first, f); const g = p ? groupOf(firstGroups, p.id) : null; return !g || !wifiOf(g); });
    const peeked = new Map<Found, GatePeek>();
    await Promise.all(needPeek.map(async (f) => { peeked.set(f, await this.peekFound(f)); }));

    const rows: NearbyRow[] = [];
    const toProbe = new Set<string>();
    // this computer's own gate (its share) answers on mdns too: it is never "nearby"
    const own = this.identity().fp.toLowerCase();
    for (const f of found) {
      const pk = peeked.get(f);
      if (pk?.up && pk.fp.toLowerCase() === own) continue;
      const list = readPeers(this.file());
      const gs = groupPeers(list);
      const m = this.matchFound(list, f);
      let g = m ? groupOf(gs, m.id) : null;
      let state: NearState = 'new';
      if (pk?.up) {
        const same = gs.find((x) => x.some((p) => !!p.fp && p.fp === pk.fp)) ?? null;
        if (same) { this.learnWifi(same, f, pk); g = groupOf(groupPeers(readPeers(this.file())), same[0].id); }
        else if (!g && pk.state === 'pin' && this.pinOpen() && !this.hostPin!.tried.has(pk.fp)) {
          try {
            const peer = await this.pairFound(f, this.hostPin!.pin);
            this.spend(peer);
            g = groupOf(groupPeers(readPeers(this.file())), peer.id);
          } catch (e) {
            this.hostPin?.tried.add(pk.fp);
            this.log(`${f.name} at ${f.host}:${f.port} did not take this computer's code: ${(e as Error).message}`);
          }
        }
        if (!g) state = pk.state === 'pin' ? 'code' : pk.state === 'paired' ? 'knows' : 'new';
      } else if (pk && !g) state = 'silent';
      if (g) {
        for (const p of g) this.heardAt.set(p.id, now);
        const w = wifiOf(g);
        if (w && !this.inUse(w.id)) {
          const r = this.reach.get(w.id);
          if (!r || !r.r.ok || now - r.at > 30_000 || this.heard.has(w.id)) toProbe.add(w.id);
        }
      }
      rows.push({ name: String(f.name).slice(0, 60), host: f.host, port: f.port, kind: f.kind, state: g ? 'paired' : state, peer: g ? g[0].id : null, ram: f.ram, bw: f.bw, gpu: f.gpu ?? null, vram: f.vram ?? null });
    }
    if (toProbe.size) {
      const before = new Map([...toProbe].map((id) => [id, this.reach.get(id)?.r.ok ?? null]));
      await this.probeExact([...toProbe]).catch((e) => this.log(`look: ${(e as Error).message}`));
      for (const [id, was] of before) {
        const ok = this.reach.get(id)?.r.ok ?? null;
        if (ok && was !== true) { try { const r = this.rowOf(id); this.note(`${r.name} is ready over wi-fi (${r.ways.wifi?.where ?? ''})`); } catch {} }
      }
    }
    await health;
    const devices = new Map(this.peers().map((r) => [r.id, r]));
    for (const r of rows) if (r.peer) r.state = devices.get(r.peer)?.ways.wifi?.ok ? 'ready' : 'paired';
    this.near = { at: now, list: rows };
    return this.nearby();
  }

  // A device paired another way (the cable) answered on this wi-fi with the same certificate
  // (tls proves it): its worker id is noted on every record, and it gets a wi-fi record when
  // its gate says it trusts this computer, or its wi-fi record the heard address.
  private learnWifi(g: Peer[], f: Found, pk: Extract<GatePeek, { up: true }>) {
    const file = this.file();
    const list = readPeers(file);
    const ids = new Set(g.map((p) => p.id));
    let changed = false;
    if (f.id) for (const p of list) if (ids.has(p.id) && p.wid !== f.id) { p.wid = f.id; changed = true; }
    const w = list.find((p) => ids.has(p.id) && !p.cable && !p.relay);
    if (w) {
      if (w.host !== f.host || w.port !== f.port) this.heard.set(w.id, { host: f.host, port: f.port });
    } else if (pk.state === 'paired') {
      const first = list.find((p) => p.id === g[0].id) ?? g[0];
      const free = (id: string) => !list.some((p) => p.id === id);
      const id = f.id && free(f.id) ? f.id : free(`${f.host}:${f.port}`) ? `${f.host}:${f.port}` : `wifi:${pk.fp.slice(0, 12)}`;
      const now = new Date().toISOString();
      list.push({
        id, wid: f.id ?? null, name: first.name, ...(first.named ? { named: true } : {}), host: f.host, port: f.port, secret: '', fp: pk.fp, pin: null,
        paired_at: first.paired_at ?? now, relay: null, kind: first.kind, ram: f.ram ?? first.ram, bw: f.bw ?? first.bw, gpu: first.gpu ?? null, vram: first.vram ?? null,
        passport: null, added_at: now, last_ok: null,
      });
      changed = true;
      this.note(`${first.named ? first.name : publicName(first.name)} answered on this wi-fi too (${f.host}:${f.port}): the same phone as on the cable, now reachable both ways`);
    }
    if (changed) writePeers(list, file);
  }

  // ---- waking the devices for a night project: each by the way that works now
  //
  // A device on a plugged-in cable: "use" on it (its share screen opened again if it slept).
  // Else its wi-fi: mdns listened to once if it was not heard lately (a new address), then the
  // handshake. Else a relay. Says which way each was reached; the load picks the same way.
  async wake(ids: string[] = []): Promise<WakeRow[]> {
    const all = readPeers(this.file());
    const gs = groupPeers(all);
    const want = ids.length ? [...new Set(ids.map((id) => { const p = findPeer(all, id); return p ? groupOf(gs, p.id) : null; }))].filter((g): g is Peer[] => !!g) : gs;
    const out: WakeRow[] = [];
    let listened = false;
    for (const g of want) {
      const row = this.deviceRow(g);
      const tried: string[] = [];
      let got: WakeRow | null = null;
      const cab = g.find((p) => p.cable);
      if (cab) {
        const devs = await this.cableDevices(true);
        const d = devs.find((x) => x.serial === cab.cable!.serial);
        if (d?.state === 'device') {
          try {
            this.useCable(cab.cable!.serial);
            const v = await this.cableSettled(cab.cable!.serial);
            if (v?.step === 'paired') got = { id: row.id, name: row.name, via: 'cable', where: null, why: null };
            else tried.push(`cable: ${v?.error ?? 'did not connect'}`);
          } catch (e) { tried.push(`cable: ${(e as Error).message}`); }
        } else tried.push('cable: unplugged');
      }
      const w = g.find((p) => !p.cable && !p.relay);
      if (!got && w) {
        if (!listened && Date.now() - (this.heardAt.get(w.id) ?? 0) > 60_000) { listened = true; await this.hear().catch(() => []); }
        await this.probeExact([w.id]).catch(() => {});
        const r = this.reach.get(w.id)?.r;
        // its road may now go through an anchor of the circle (it answered there)
        if (r?.ok) { const fresh = readPeers(this.file()).find((p) => p.id === w.id) ?? w; got = { id: row.id, name: row.name, via: viaOf(fresh), where: whereIs(fresh), why: null }; }
        else tried.push(`wi-fi: ${r?.reason ?? 'no answer'}`);
      }
      const rl = g.find((p) => p.relay);
      if (!got && rl) {
        await this.probeExact([rl.id]).catch(() => {});
        const r = this.reach.get(rl.id)?.r;
        if (r?.ok) got = { id: row.id, name: row.name, via: 'relay', where: null, why: null };
        else tried.push(`relay: ${r?.reason ?? 'no answer'}`);
      }
      out.push(got ?? { id: row.id, name: row.name, via: null, where: null, why: tried.join('; ') || 'no way to reach it' });
    }
    for (const r of out) this.note(r.via ? `${r.name} reached ${viaWords(r.via, r.where)}` : `${r.name} not reached: ${r.why}`);
    return out;
  }

  // ---- phones on a usb cable (cable.ts)
  //
  // "use" on a phone: an adb forward from a port on 127.0.0.1 to the phone's gate, then a
  // look at the gate (peekGate). Nothing answers: the share screen is opened with start=1 and
  // the gate is looked at every second for up to a minute. The gate already trusts this
  // computer ("paired"): the phone is kept (or found again) at once. It has a code open
  // ("pin"): the page asks for the code on the phone's share screen and `pairCable` does the
  // pin proof. The forward's port can change (unplugged, adb restarted), so every connect
  // makes it again. Nothing here says the code back: job lines are plain progress.

  // adb missing is looked for again every few seconds: installing platform-tools (or Android
  // Studio) while the page is open shows the phone without a restart
  private adbLooked = 0;
  private adb(): Adb {
    if (!this.adbTool || (!this.opts.adb && !this.adbTool.present && Date.now() - this.adbLooked > 3000)) {
      this.adbTool = this.opts.adb ?? new Adb();
      this.adbLooked = Date.now();
    }
    return this.adbTool;
  }

  // `adb devices -l`, at most every 1.5 s however many ask
  private async cableDevices(fresh = false): Promise<CableDevice[]> {
    const adb = this.adb();
    if (!adb.present) { this.seen = { at: Date.now(), list: [], error: NO_ADB_HELP }; return []; }
    if (!fresh && this.seen && Date.now() - this.seen.at < 1500) return this.seen.list;
    if (this.seeing) return this.seeing;
    this.seeing = adb.devices().then((list) => {
      this.seen = { at: Date.now(), list, error: null };
      for (const s of [...this.installedBy.keys()]) if (!list.some((d) => d.serial === s && d.state === 'device')) this.installedBy.delete(s);
      return list;
    }, (e) => { this.seen = { at: Date.now(), list: [], error: (e as Error).message }; return []; }).finally(() => { this.seeing = null; });
    return this.seeing;
  }

  private jobView(j: CableJob | undefined): CableJobView | null {
    if (!j) return null;
    return { step: j.step, lines: j.lines.slice(-8), error: j.error, peerId: j.peerId, needCode: j.step === 'code', busy: j.busy };
  }

  async cable(): Promise<CableView> {
    const adb = this.adb();
    if (!adb.present) return { adb: false, help: NO_ADB_HELP, error: null, devices: [] };
    const list = await this.cableDevices();
    const peers = readPeers(this.file());
    const gs = groupPeers(peers);
    // a cable record is shown as its device (the id and name the devices list has)
    const dev = (p: Peer) => { const g = groupOf(gs, p.id) ?? [p]; const n = g.find((x) => x.named) ?? g[0]; return { id: g[0].id, name: n.named ? n.name : publicName(n.name) }; };
    const rows: CableRow[] = [];
    for (const d of list) {
      if (d.state === 'device' && !this.installedBy.has(d.serial)) {
        try { this.installedBy.set(d.serial, await adb.installed(d.serial)); } catch {}
      }
      const p = peers.find((x) => x.cable?.serial === d.serial);
      const installed = this.installedBy.get(d.serial) ?? null;
      rows.push({
        serial: d.serial, name: p ? dev(p).name : d.model ? publicName(d.model) : `phone ${d.serial.slice(-4)}`, model: d.model, state: d.state,
        help: stateHelp(d.state) ?? (installed === false ? NOT_INSTALLED : null),
        installed, peer: p ? dev(p) : null, job: this.jobView(this.jobs.get(d.serial)),
      });
    }
    for (const p of peers) {
      if (!p.cable || list.some((d) => d.serial === p.cable!.serial)) continue;
      rows.push({ serial: p.cable.serial, name: dev(p).name, model: null, state: 'unplugged', help: 'plug the cable in to use it', installed: null, peer: dev(p), job: this.jobView(this.jobs.get(p.cable.serial)) });
    }
    return { adb: true, help: null, error: this.seen?.error ?? null, devices: rows };
  }

  // Starts "use" for a phone on the cable and returns at once; GET cable shows how it goes.
  useCable(serial: unknown): CableJobView {
    if (!isSerial(serial)) throw new Error('bad serial');
    const running = this.jobs.get(serial);
    if (running?.busy) return this.jobView(running)!;
    const job: CableJob = { serial, step: 'forwarding', lines: [], error: null, peerId: null, port: null, fp: null, busy: true, done: null };
    this.jobs.set(serial, job);
    job.done = this.runCable(job).catch((e) => {
      job.step = 'error';
      job.error = (e as Error).message;
      this.note(`cable ${serial}: ${(e as Error).message}`);
    }).finally(() => { job.busy = false; });
    return this.jobView(job)!;
  }

  // tests: wait for a "use" to settle
  async cableSettled(serial: string): Promise<CableJobView | null> {
    await this.jobs.get(serial)?.done;
    return this.jobView(this.jobs.get(serial));
  }

  private async runCable(job: CableJob): Promise<void> {
    const adb = this.adb();
    const say = (step: CableStep, line?: string) => { job.step = step; if (line) job.lines.push(line); };
    const here = async () => (await this.cableDevices(true)).find((d) => d.serial === job.serial) ?? null;
    if (!adb.present) throw new Error(NO_ADB_HELP);
    const dev = await here();
    if (!dev) throw new Error('that phone is not on the cable any more');
    if (dev.state !== 'device') throw new Error(stateHelp(dev.state)!);
    say('forwarding', 'forwarding a port on this computer to the phone');
    const { port } = await adb.forward(job.serial);
    job.port = port;
    say('looking', `127.0.0.1:${port} reaches the phone's port 50551: looking for kula there`);
    const look = () => peekGate('127.0.0.1', port, this.identity(), 2000);
    const ready = (p: GatePeek): boolean => p.up && p.state !== 'refused';
    const said = (p: GatePeek): string | null => (p.up ? p.reason ?? 'no' : null);
    let peek: GatePeek = await look();
    if (!ready(peek)) {
      if (this.installedBy.get(job.serial) === false) throw new Error(NOT_INSTALLED);
      say('waiting', said(peek) ? `the phone said ${said(peek)}: opening its share screen` : 'nothing answers yet: opening the share screen on the phone');
      try { await adb.openShare(job.serial); } catch (e) { job.lines.push(`could not open it (${(e as Error).message}): on the phone open kula → share this phone and press start`); }
      job.lines.push('waiting for the phone to share');
      const until = Date.now() + (this.opts.cableWaitMs ?? 60_000);
      while (Date.now() < until) {
        await sleep(this.opts.cablePollMs ?? 1000);
        peek = await look();
        if (ready(peek)) break;
        const d = await here();
        if (!d || d.state !== 'device') throw new Error('the phone went away from the cable');
      }
      if (!ready(peek)) {
        throw new Error(said(peek)
          ? `the phone said no: ${said(peek)}. on the phone open kula → share this phone, stop and start again, then press use again`
          : 'the phone did not start sharing within a minute: on the phone open kula → share this phone and press start, then press use again');
      }
    }
    const found = peek as Extract<GatePeek, { up: true }>;
    job.fp = found.fp;
    const peers = readPeers(this.file());
    const mine = peers.find((p) => p.cable?.serial === job.serial) ?? null;
    if (found.state === 'paired') {
      // the phone already trusts this computer's certificate. A peer with this certificate
      // is that phone; with none, the certificate is taken from the cable itself: adb only
      // forwards to the phone this computer's adb key was allowed on.
      if (mine?.fp && mine.fp !== found.fp) throw new Error('this phone shows another certificate than the one it paired with: forget it and pair again');
      const same = mine ?? peers.find((p) => p.fp === found.fp && (p.host === '127.0.0.1' || p.host === 'localhost') && !p.relay && !p.cable) ?? null;
      const peer = this.keepCable(same, job.serial, port, found.fp, dev.model);
      this.reach.set(peer.id, { r: { ok: true }, at: Date.now() });
      job.peerId = this.groupId(peer.id);
      say('paired', same ? `connected to ${peer.name} over the cable` : `${peer.name} already knew this computer: connected over the cable`);
      this.note(`${peer.name} on the cable (127.0.0.1:${port})`);
      return;
    }
    say('code', 'the phone is sharing: type the code from its share screen');
  }

  // A paired phone on the cable kept in the peer book: one that was there updated (its
  // port), or a new one named after its model.
  private keepCable(prev: Peer | null, serial: string, port: number, fp: string, model: string | null): Peer {
    const now = new Date().toISOString();
    const peer: Peer = prev
      ? { ...prev, host: '127.0.0.1', port, fp, pin: null, paired_at: prev.paired_at ?? now, cable: { serial }, last_ok: now }
      : {
        id: `cable:${serial}`, name: (model ? publicName(model) : `phone ${serial.slice(-4)}`).slice(0, 60), host: '127.0.0.1', port, secret: '', fp, pin: null, paired_at: now,
        relay: null, kind: 'phone', ram: null, bw: null, gpu: null, vram: null, passport: null, cable: { serial }, added_at: now, last_ok: now,
      };
    const file = this.file();
    writePeers(upsertPeer(readPeers(file), peer).list, file);
    return peer;
  }

  // The code from the phone's share screen, for the phone "use" left waiting for it.
  async pairCable(serial: unknown, code: unknown): Promise<{ peer: PeerRow; job: CableJobView }> {
    if (!isSerial(serial)) throw new Error('bad serial');
    const job = this.jobs.get(serial);
    if (!job || job.step !== 'code' || job.busy) throw new Error('press "use" on that phone first');
    const pin = String(code ?? '').replace(/[\s-]/g, '').toLowerCase();
    if (!/^[0-9a-f]{8,64}$/.test(pin)) throw new Error('the code is the 16 letters and digits after "code" on the phone');
    job.busy = true;
    job.error = null;
    job.step = 'pairing';
    job.lines.push('pairing with the code');
    try {
      const dev = (await this.cableDevices(true)).find((d) => d.serial === serial);
      if (!dev || dev.state !== 'device') throw new Error('the phone went away from the cable');
      const { port } = await this.adb().forward(serial);
      const fp = await this.pinPair('127.0.0.1', port, pin);
      if (job.fp && fp !== job.fp) throw new Error('the phone showed another certificate than a moment ago: not pairing');
      const mine = readPeers(this.file()).find((p) => p.cable?.serial === serial) ?? null;
      const peer = this.keepCable(mine, serial, port, fp, dev.model);
      this.reach.set(peer.id, { r: { ok: true }, at: Date.now() });
      job.peerId = this.groupId(peer.id);
      job.step = 'paired';
      job.lines.push(`paired with ${peer.name} over the cable`);
      this.note(`paired with ${peer.name} over the cable`);
      return { peer: this.rowOf(peer.id), job: this.jobView(job)! };
    } catch (e) {
      job.step = 'code';
      job.error = (e as Error).message;
      throw e;
    } finally { job.busy = false; }
  }

  // Before every connect: the forward of each cable peer made again (its port may have
  // changed) and written down; one adb does not see is marked unplugged.
  private async refreshCables(list: Peer[]): Promise<Peer[]> {
    const file = this.file();
    const cabled = list.filter((p) => p.cable);
    if (!cabled.length) return readPeers(file);
    const adb = this.adb();
    const devs = adb.present ? await this.cableDevices(true) : [];
    for (const p of cabled) {
      const d = devs.find((x) => x.serial === p.cable!.serial);
      if (!adb.present || !d || d.state !== 'device') { this.reach.set(p.id, { r: { ok: false, reason: adb.present ? UNPLUGGED : 'adb is missing on this computer' }, at: Date.now() }); continue; }
      try {
        const { port } = await adb.forward(p.cable!.serial);
        if (port !== p.port || p.host !== '127.0.0.1') {
          writePeers(readPeers(file).map((x) => (x.id === p.id ? { ...x, host: '127.0.0.1', port } : x)), file);
          this.log(`${p.name}: the cable's forward is 127.0.0.1:${port} now`);
        }
        if (this.reach.get(p.id)?.r.reason === UNPLUGGED) this.reach.delete(p.id);
      } catch (e) { this.reach.set(p.id, { r: { ok: false, reason: (e as Error).message }, at: Date.now() }); }
    }
    return readPeers(file);
  }

  // ---- models

  private findLocal(name: string): string | null {
    for (const d of this.dirs()) {
      const f = path.join(d, name);
      try { if (fs.statSync(f).isFile()) return f; } catch {}
    }
    return null;
  }

  // the model picker's tree (makers, series, models), with this computer's free and total memory
  lineup(): LineupView { return lineupView(freeRamMB(), Math.round(os.totalmem() / MB), this.diskFreeMb()); }

  models(): ModelRow[] {
    const use = readUse();
    const idle = (file: string) => { const at = this.findLocal(file); return at ? { unusedSince: unusedSince(at, use) } : {}; };
    const rows: ModelRow[] = this.catalog.map((m) => ({
      id: m.id, name: m.name, file: m.file, size: m.size, quant: m.quant, params_b: m.params_b, active_b: m.active_b ?? null, blurb: m.blurb,
      catalog: true, here: !!this.findLocal(m.file), needMb: needMb(m.size + (m.mmproj?.size ?? 0), m.kv_mb_per_1k, 4096), vision: !!m.mmproj, ...idle(m.file),
    }));
    const seen = new Set(this.catalog.map((m) => m.file));
    for (const d of this.dirs()) {
      let names: string[] = [];
      try { names = fs.readdirSync(d).filter((f) => f.endsWith('.gguf')).sort(); } catch {}
      for (const n of names) {
        if (seen.has(n)) continue;
        seen.add(n);
        let size = 0;
        try { size = fs.statSync(path.join(d, n)).size; } catch { continue; }
        const quant = /(q\d_[a-z0-9_]+|q\d_\d|f16|bf16)/i.exec(n)?.[1]?.toUpperCase() ?? null;
        rows.push({ id: `local:${n}`, name: n.replace(/\.gguf$/, ''), file: n, size, quant, params_b: null, active_b: null, blurb: 'a file on this computer', catalog: false, here: true, needMb: needMb(size, 64, 4096), vision: false, ...idle(n) });
      }
    }
    return rows;
  }

  // my models (19.11.2026): delete a downloaded model's file(s) from this computer; not the one
  // loaded or loading. Returns the files removed.
  deleteModel(id: string): string[] {
    const row = this.models().find((m) => m.id === id);
    if (!row || !row.here) throw new Error('that model is not on this computer');
    if (this.loaded?.model.id === id) throw new Error('that model is loaded: unload it first');
    if (this.loading?.id === id) throw new Error('that model is loading: stop it first');
    const cat = this.catalog.find((m) => m.id === id);
    const files = [row.file, ...(cat?.mmproj ? [cat.mmproj.file] : [])];
    const gone: string[] = [];
    for (const f of files) {
      let at: string | null;
      while ((at = this.findLocal(f))) { fs.rmSync(at, { force: true }); gone.push(at); }
    }
    if (gone.length) this.note(`deleted ${gone.map((g) => path.basename(g)).join(', ')} from this computer`);
    return gone;
  }

  // ---- status

  // the address book's moves since the last look, one note each (nothing else of it on the page)
  private movesSince = Date.now();
  private pullMoves() {
    const file = this.opts.addressBookFile ?? path.join(path.dirname(this.file()), 'addrbook.json');
    let moves: Move[] = [];
    try { moves = readMoves(file, this.movesSince); } catch { return; }
    for (const m of moves) { this.movesSince = Math.max(this.movesSince, m.at); this.note(m.text); }
  }

  status(): Status {
    this.pullMoves();
    if (this.loaded && this.cluster) this.loaded.devices = this.cluster.devices.map((d) => ({ id: d.id, name: d.name, local: d.local, busy: d.busy, tps: d.tps, done: d.done }));
    return {
      loaded: this.loaded ? structuredClone(this.loaded) : null,
      loading: this.loading ? { ...this.loading } : null,
      chatting: this.chats.size,
      plan: [...this.plan],
      decisions: this.decisions.slice(-30),
      llama: !!(this.opts.startBackend || this.llama()),
      ready: this.readyJob().view(),
      check: this.check ? { ...this.check } : null,
      preflight: this.lastPreflight ? structuredClone(this.lastPreflight) : null,
      asks: this.asks ? structuredClone(this.asks) : null,
      waitingFor: this.waitingFor,
    };
  }

  // ---- load

  // A catalog model on this computer: found in a model folder, else downloaded (sha256-checked)
  // into the first one. A vision model's image encoder comes along separately (ensureMmproj).
  private async ensureLocal(m: CatalogEntry, emit: (e: LoadEvent) => void, signal: AbortSignal): Promise<string> {
    const have = this.findLocal(m.file);
    if (have) return have;
    return this.fetchChecked(m.file, m.url ?? modelUrl(m), m.size, m.sha256, !!m.url, emit, signal);
  }

  // The image encoder of a vision model (mmproj), found or fetched (sha256-checked) next to the
  // models; null for a model that has none. Its url is the model's repo with the encoder's file
  // name (tests: mmprojUrl).
  private async ensureMmproj(m: CatalogEntry, emit: (e: LoadEvent) => void, signal: AbortSignal): Promise<string | null> {
    if (!m.mmproj) return null;
    const have = this.findLocal(m.mmproj.file);
    if (have) return have;
    const url = m.mmprojUrl ?? modelUrl({ repo: m.repo, file: m.mmproj.file });
    return this.fetchChecked(m.mmproj.file, url, m.mmproj.size, m.mmproj.sha256, !!m.mmprojUrl, emit, signal, 'its image encoder');
  }

  private async fetchChecked(file: string, url: string, size: number, sha256: string, allowPrivate: boolean, emit: (e: LoadEvent) => void, signal: AbortSignal, what = ''): Promise<string> {
    const dest = path.join(this.dirs()[0], file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    this.note(`this computer fetches ${what ? `${what}, ` : ''}${file} (${Math.round(size / MB)} MB) from ${new URL(url).host}`);
    let last = 0;
    await download(url, dest, (got, total) => {
      const now = Date.now();
      if (now - last < 250 && got < total) return;
      last = now;
      emit({ phase: 'running', device: 'this computer', got, total: total || size, line: what ? `downloading ${what}` : 'downloading here' });
    }, signal, { size, allowPrivate });
    emit({ phase: 'checking', device: 'this computer', got: 0, total: size, line: 'checking the file' });
    const sum = await sha256Of(dest);
    if (sum !== sha256) { fs.rmSync(dest, { force: true }); throw new Error(`${file}: checksum mismatch; the file was deleted`); }
    return dest;
  }

  // The devices asked for (by any of their records' ids, or a name), each once. No list: with
  // `exact` (the load's `all`, the page's picked devices) none, else all (older pages, the cli).
  private groupsFor(ids: unknown, exact = false): Peer[][] {
    const all = readPeers(this.file());
    const gs = groupPeers(all);
    if (!Array.isArray(ids) || !ids.length) return exact ? [] : gs;
    const out: Peer[][] = [];
    for (const r of ids) {
      const p = findPeer(all, String(r));
      const g = p ? groupOf(gs, p.id) : null;
      if (!g) throw new Error(`no such device: ${r}`);
      if (!out.includes(g)) out.push(g);
    }
    return out;
  }

  // What a load request asks for, checked: the mode, the model (a catalog entry or a file only
  // this computer has), the context, and each device by the way that works now.
  // alone: a split that lost its last device goes on with this computer only, though the request
  // names its devices exactly (recoverSplit); the planner still says when it is too big for that.
  private async resolveLoad(req: LoadRequest, alone = false): Promise<Resolved> {
    const mode = String(req.mode ?? 'phone') as Mode;
    if (!MODES.includes(mode)) throw new Error('mode must be phone, apart, split or here');
    const modelId = String(req.model ?? '');
    const cat = this.catalog.find((m) => m.id === modelId) ?? null;
    let localOnly: { file: string; name: string; size: number } | null = null;
    if (!cat) {
      if (!modelId.startsWith('local:')) throw new Error('unknown model');
      const name = path.basename(modelId.slice(6));
      const f = name.endsWith('.gguf') ? this.findLocal(name) : null;
      if (!f) throw new Error(`no such file here: ${name}`);
      localOnly = { file: f, name, size: fs.statSync(f).size };
    }
    const ctxMax = cat?.ctx_max ?? 32768;
    const ctx = Math.max(512, Math.min(ctxMax, Number(req.ctx) > 0 ? Math.floor(Number(req.ctx)) : 4096));
    const llama = this.llama();
    if ((mode === 'split' || mode === 'here') && !llama && !this.opts.startBackend) throw new Error(`this computer is not ready to run models yet: press “start a chat” to get it ready`);

    // each device by the way that works now (devices.ts): its cable while it is plugged in
    // (the forward made again first: the port may have changed), else its wi-fi, else a relay
    let peers: Peer[] = [];
    const reached: string[] = [];
    const exact = req.all === true;
    if (mode !== 'here') {
      const asked = this.groupsFor(req.peers, exact);
      const use = mode === 'phone' ? asked.slice(0, 1) : asked;
      if (mode === 'phone' && !use.length) throw new Error(exact ? 'pick the device that runs it' : 'no paired device yet: add one in connect');
      const cabled = use.flat().filter((p) => p.cable);
      if (cabled.length) await this.refreshCables(cabled);
      const fresh = groupPeers(readPeers(this.file()));
      peers = use.map((g) => bestRoute(groupOf(fresh, g[0].id) ?? g, this.routeState));
      const off = peers.find((p) => p.cable && this.reach.get(p.id)?.r.reason === UNPLUGGED);
      if (mode === 'phone' && off) throw new Error(`${off.name} is ${UNPLUGGED}`);
      for (const p of peers) {
        const g = groupOf(fresh, p.id) ?? [p];
        if (g.length > 1) reached.push(`${p.named ? p.name : publicName(p.name)} ${viaWords(viaOf(p), p.cable ? null : whereIs(p))}`);
      }
    }
    // a file only this computer has reaches the devices from this computer's own lan address
    // (a worker takes a private address only from the master it is talking to, Guard.kt /
    // policy.ts): so only over the wi-fi. A cable's forward and a relay both reach the worker's
    // gate from 127.0.0.1, where nothing private is let through.
    // A device reached over the internet or through an anchor is not on this wi-fi either.
    if (localOnly && (mode === 'phone' || mode === 'apart') && (!peers.length || peers.some((p) => p.cable || p.relay || (p.route && p.route.via !== 'lan')))) throw new Error(PRIVATE_URL_NOTE);
    // apart: this computer runs its own copy unless the page left it out
    const hereToo = !(mode === 'apart' && req.here === false);
    if (exact && mode === 'apart' && !peers.length && !hereToo) throw new Error('pick at least one device');
    if (exact && mode === 'split' && !peers.length && !alone) throw new Error('split needs at least one device besides this computer: pick one, or load on this computer');
    return { mode, cat, localOnly, ctx, llama, peers, reached, exact, hereToo };
  }

  // ---- the split's chain (docs/BAGLANTI.md D1-D4)

  // where this computer remembers a file's sha256 by size and mtime (rpccache.ts): beside the peer
  // book, as share.ts keeps it (<home>/rpc-cache)
  private cacheRootHere(): string { return path.join(path.dirname(this.file()), 'rpc-cache'); }

  // this computer's llama.cpp tag (a split needs the same one everywhere)
  private llamaTag(llama: LlamaBinaries | null): string | null { return llama || this.opts.startBackend ? TAG : null; }

  // one look at a worker over its api channel, along its road (GET /status, POST /prepare)
  private async withApi<T>(p: Peer, f: (port: number) => Promise<T>): Promise<T> {
    const dev = await openPeerDevice(p, this.roads());
    try { return await f(dev.apiPort); } finally { await dev.close().catch(() => {}); }
  }

  private async statusAt(port: number): Promise<any> {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), this.opts.statusMs ?? 2500);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/status`, { signal: ac.signal });
      return r.ok ? await r.json() : null;
    } catch { return null; } finally { clearTimeout(t); }
  }

  // POST /prepare on a worker (api.ts): its progress events go to onEvent, the answer comes back
  // with the http status. A worker that makes no progress for prepareMs (60 s) is given up on, never
  // waited for; totalMs bounds the whole of it. One busy with a look that was just stopped is asked
  // again for a few seconds.
  private async prepareAt(port: number, body: Record<string, unknown>, onEvent: (o: any) => void, signal: AbortSignal, totalMs?: number): Promise<{ status: number; last: any }> {
    const until = Date.now() + 4000;
    for (;;) {
      const r = await this.prepareOnce(port, body, onEvent, signal, totalMs);
      if (r.status !== 409 || Date.now() > until) return r;
      await new Promise((ok) => setTimeout(ok, 250));
      if (signal.aborted) throw new Error('stopped');
    }
  }

  private async prepareOnce(port: number, body: Record<string, unknown>, onEvent: (o: any) => void, signal: AbortSignal, totalMs?: number): Promise<{ status: number; last: any }> {
    const ms = this.opts.prepareMs ?? 60000;
    const ac = new AbortController();
    const relay = () => ac.abort();
    if (signal.aborted) ac.abort();
    signal.addEventListener('abort', relay, { once: true });
    let timer: NodeJS.Timeout | null = null;
    let gaveUp: number | null = null;
    const giveUp = (after: number) => () => { gaveUp ??= after; ac.abort(); };
    const idle = () => { if (timer) clearTimeout(timer); timer = setTimeout(giveUp(ms), ms); };
    const whole = totalMs ? setTimeout(giveUp(totalMs), totalMs) : null;
    idle();
    // progress is a state not seen yet, or more bytes than before in one: the same line again is none
    const most = new Map<string, number>();
    const moved = (o: any): boolean => {
      const k = String(o?.state ?? '').slice(0, 20), got = Number(o?.got) || 0;
      const was = most.get(k);
      if (was === undefined ? most.size >= 8 : got <= was) return false;
      most.set(k, got);
      return true;
    };
    try {
      const res = await fetch(`http://127.0.0.1:${port}/prepare`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal });
      if (!(res.headers.get('content-type') ?? '').includes('event-stream')) {
        const o = await res.json().catch(() => null);
        return { status: res.status, last: o };
      }
      let last: any = null;
      await readSse(res, (o) => {
        if (moved(o)) idle();
        if (o && (o.error || o.state === 'ready' || o.state === 'missing' || o.state === 'different')) last = o;
        else onEvent(o);
      });
      return { status: res.status, last: last ?? { error: 'it stopped answering before it was ready' } };
    } catch (e) {
      if (signal.aborted) throw new Error('stopped');
      if (gaveUp !== null) return { status: 0, last: { error: `no answer for ${Math.round(gaveUp / 1000)} s` } };
      return { status: 0, last: { error: (e as Error).message } };
    } finally {
      if (timer) clearTimeout(timer);
      if (whole) clearTimeout(whole);
      signal.removeEventListener('abort', relay);
    }
  }

  // a /prepare answer into the worker's facts
  private foldPrepare(w: WorkerFacts, r: { status: number; last: any }, localTag: string | null): void {
    const o = r.last;
    if (r.status === 404) {
      // the phone app or an older kula-node: no /prepare; its part crosses as it always did
      w.state = 'old app';
      w.llama = w.llama ?? localTag;
      w.why = OLD_APP_LINE;
      return;
    }
    if (o?.state === 'ready') {
      w.state = 'ready';
      w.why = null;
      w.small = o.small === true;
      w.looked = o.look === true;
      w.unfilled = o.pieces === 0 && o.tensors === 0 && o.small === false;
      const pw = Number(o.wire ?? o.predictedWire ?? o.wireBytes);
      w.prepWire = Number.isFinite(pw) && pw >= 0 ? pw : null;
      return;
    }
    if (o?.state === 'missing') { w.state = 'missing'; w.why = null; return; }
    if (o?.state === 'different') { w.state = 'different'; w.why = typeof o.why === 'string' ? o.why : null; return; }
    w.state = 'error';
    w.why = typeof o?.error === 'string' ? o.error : `it answered ${r.status || 'nothing'}`;
  }

  private prepareBody(f: Pick<SplitFacts, 'fileHere' | 'size' | 'sha256' | 'url'>, name: string, w: WorkerFacts, nLayers: number, how: 'look' | 'fill' | 'fetch', url?: string): Record<string, unknown> {
    const r = w.range;
    // blk.N for slot N; the output slot (slot nLayers) as `output: true` in the range (rpccache.ts
    // BlockHint); a worker holding only the output slot is hinted the last block with it
    const last = r.to === null ? null : Math.min(r.to, nLayers - 1);
    const from = r.from === null ? null : Math.min(r.from, nLayers - 1);
    return {
      name, sha256: f.sha256, size: f.size, url: url ?? f.url ?? 'about:blank',
      ...(how === 'look' ? { look: true } : how === 'fetch' ? { fetch: true } : {}),
      ...(from !== null && last !== null && from >= 0 && from <= last ? { blocks: { from, to: last, ...(r.output ? { output: true } : {}) } } : {}),
    };
  }

  // the bytes predicted to cross to a worker. short: the tunnel may ask for small pieces by hash
  // (off after a failed try, or by KULA_RPC_REWRITE=0): without it every piece of 10 MB or less crosses
  private predictedOf(w: WorkerFacts, short = rewriteAllowed()): number | null {
    if (w.state === 'old app' || w.state === 'different' || w.state === 'error') return w.part;
    const plain = w.smallBytes !== null ? w.smallBytes + 2 * MB : null;
    if (w.prepWire === null) return plain;
    return short && w.small ? w.prepWire : Math.max(w.prepWire, plain ?? w.part);
  }

  // What will cross, looked at again right before it does: a worker's pieces may not have been
  // written after all, the parts may have moved, the short way may be off. More than was agreed to
  // is refused with a new question, and nothing is sent.
  private askWire(view: PreflightView, workers: WorkerFacts[], model: { name: string; sha256: string | null; size: number }, agreed: unknown, short?: boolean): void {
    for (const w of workers) w.predicted = this.predictedOf(w, short) ?? w.part;
    const wires = workers.map((w) => wireDecision(model, { id: w.peer.id, name: w.name, road: w.road }, w.predicted)).filter((d) => d !== null);
    view.decisions = [...view.decisions.filter((d) => !d.id.startsWith('wire:')), ...wires];
    view.unagreed = unagreed(view.decisions, Array.isArray(agreed) ? agreed.map(String) : []);
    for (const d of view.devices) { const w = workers.find((x) => x.peer.id === d.id); if (w) d.wireMb = Math.round((w.predicted! / MB) * 10) / 10; }
    view.refused = refusalOf(view);
    if (view.refused) throw new Error(view.refused);
  }

  // D1: the facts of a split before anything loads. The plan first (each worker's rpc channel
  // probed, the planner, llama.cpp's blocks per device), then per used worker its llama.cpp tag
  // (GET /status) and its copy of the model (POST /prepare with its blocks and look: true: the
  // answer says ready, missing or different; nothing is fetched or written there. An older worker
  // does not know look and writes its pieces), and this
  // computer's own file and fingerprint. Then the four checks and the decisions (preflight.ts).
  private async splitFacts(o: { r: Resolved; agreed: unknown; say: (e: LoadEvent) => void; signal: AbortSignal; log: (s: string) => void; backMb?: number }): Promise<SplitFacts> {
    const { cat, localOnly, ctx, llama, peers } = o.r;
    const modelName = cat?.name ?? localOnly!.name;
    const fileHere = localOnly ? localOnly.file : cat ? this.findLocal(cat.file) : null;
    const size = fileHere ? fs.statSync(fileHere).size : cat!.size;
    let shaHere: string | null = null;
    if (fileHere) {
      o.say({ phase: 'checking', device: 'this computer', line: 'checking the file' });
      try { shaHere = await sha256Cached(fileHere, { root: this.cacheRootHere(), signal: o.signal }); } catch (e) { if (o.signal.aborted) throw new Error('stopped'); }
    }
    const sha256 = (cat?.sha256 && /^[0-9a-f]{64}$/i.test(cat.sha256) ? cat.sha256.toLowerCase() : null) ?? shaHere;
    const url = cat ? cat.url ?? modelUrl(cat) : null;
    let bwMeasured = true;
    const bw = await (this.opts.bandwidth ?? (() => measureBandwidth().catch(() => { bwMeasured = false; return 4; })))();
    // only the hosted relay is left out (it carries the api channel only); a device over the
    // internet or through an anchor is measured along its road and planned like any other
    let near = peers.filter((p) => !p.relay);
    // a device never measured is measured now, all at once (a second or so); over the internet or an
    // anchor with 1 MB only: nobody said yes to anything yet
    const unmeasured = near.filter((p) => !p.link);
    if (unmeasured.length) {
      o.say({ phase: 'checking', device: 'the network', line: `measuring the network to ${unmeasured.length} device${unmeasured.length === 1 ? '' : 's'}` });
      await Promise.all(unmeasured.map((p) => this.measure(p.id, roadKindOf(p) === 'lan' ? {} : { mb: 1 }).catch(() => null)));
      const book = readPeers(this.file());
      near = near.map((p) => ({ ...p, link: findPeer(book, p.id)?.link ?? p.link }));
    }
    const learnKey = splitKey(cat?.id ?? `local:${localOnly!.name}`, near.map((p) => p.id));
    const known = readSpeeds();
    // learned speeds are by record id; a record merged away (peerbook.ts aka) still counts
    const effOf = (p: Peer) => known.devices[p.id]?.eff ?? (p.aka ?? []).map((a) => known.devices[a]?.eff).find((x) => x !== undefined);
    let planned: SplitPlanned;
    try {
      // each worker with its own measured link (planner.ts workerNet). Without the file here yet
      // the shape is guessed from its size, and planned again once it is here
      planned = await planForSplit({
        ...(fileHere ? { model: simModelOf(fileHere) } : { modelBytes: size }),
        ctx, localFreeMb: Math.min((this.opts.freeMb ?? freeRamMB)() + (o.backMb ?? 0), Math.max(totalRamMB(), (this.opts.freeMb ?? freeRamMB)())), localBw: bw, peers: near, roads: this.roads(), localGpu: hasLocalGpu(llama),
        localEff: known.devices.self?.eff, localLearned: known.devices.self !== undefined, peerEff: Object.fromEntries(near.map((p) => [p.id, effOf(p)])),
        seenTps: known.splits[learnKey]?.tps ?? null, computeScale: known.splits[learnKey]?.k ?? null, share: true, all: o.r.exact,
        probeMs: this.opts.probeMs ?? 2500, log: o.log, identity: this.identity(),
      });
    } catch (e) {
      if (e instanceof TooBig) throw new Error(`too big: the model needs about ${e.needMb} MB, these devices offer ${e.totalMb} MB`);
      throw e;
    }
    let table: GgufTensor[] | null = null;
    if (fileHere) { try { table = readGguf(fileHere).tensors; } catch {} }
    const nLayers = planned.model.layers;
    const localTag = this.llamaTag(llama);
    const fileName = localOnly ? localOnly.name : cat!.file;
    const base = { fileHere, size, sha256, url };
    const workers = await Promise.all(planned.plan.used.map(async (u, i): Promise<WorkerFacts> => {
      const range = planned.blocks[i] ?? { from: null, to: null, count: 0, output: false };
      const sizes = table ? partBytes(table, range, nLayers) : null;
      const w: WorkerFacts = {
        peer: u, name: u.named ? u.name : publicName(u.name), road: roadKindOf(u), mbps: u.link?.mbps ?? null, llama: null,
        state: 'error', small: false, why: null, range, part: sizes?.part || u.assignedMb * MB, smallBytes: sizes ? sizes.small : null, prepWire: null, predicted: null,
      };
      try {
        await this.withApi(u, async (port) => {
          const st = await this.statusAt(port);
          w.llama = typeof st?.llama === 'string' ? st.llama : null;
          if (!sha256) { w.state = 'error'; w.why = `the fingerprint of ${modelName} is not known`; return; }
          o.say({ phase: 'checking', device: w.name, line: 'looking at its copy of the model' });
          const r = await this.prepareAt(port, this.prepareBody(base, fileName, w, nLayers, 'look'), (e) => {
            if (e?.state) o.say({ phase: e.state, device: w.name, got: e.got ?? 0, total: e.total ?? 0, line: e.state === 'filling' ? 'getting its pieces ready' : 'checking its copy of the model' });
          }, o.signal, 2 * (this.opts.prepareMs ?? 60000) + size / 20_000);   // a look hashes the file at most: 20 MB/s is a slow disk
          this.foldPrepare(w, r, localTag);
        });
      } catch (e) {
        if (o.signal.aborted) throw e;
        w.state = 'error';
        w.why = (e as Error).message;
      }
      w.predicted = this.predictedOf(w);
      return w;
    }));

    // a device the person picked that did not answer has no road (D1's road check names it);
    // without picks, a silent device is only left out, as before
    const lost = o.r.exact ? planned.plan.skipped.map((s) => s.peer) : [];
    const lostName = (p: Peer) => (p.named ? p.name : publicName(p.name));
    // the facts, then the pure preflight
    const lostFacts = lost.map((p): DeviceFacts => ({ id: p.id, name: lostName(p), kind: p.kind, file: { present: true, sha256, size }, llama: localTag, road: { kind: null }, predictedWireBytes: null }));
    const facts: DeviceFacts[] = [
      { id: 'local', name: 'this computer', kind: 'pc', here: true, file: { present: !!fileHere, sha256: shaHere, size: fileHere ? size : null }, llama: localTag, road: { kind: 'here' }, predictedWireBytes: 0 },
      ...workers.map((w): DeviceFacts => ({
        id: w.peer.id, name: w.name, kind: w.peer.kind,
        file: w.state === 'missing' ? { present: false }
          : w.state === 'different' ? { present: true, sha256: 'a different file', size: null }
          : w.state === 'error' ? { present: true, sha256: null, size: null }
          : { present: true, sha256, size },   // ready, or an old app that does not need the file
        llama: w.llama, road: { kind: w.road, mbps: w.mbps }, predictedWireBytes: w.predicted,
      })),
      ...lostFacts,
    ];
    const pf: Preflight = preflight({ model: { name: modelName, sha256, size, url: url ?? (localOnly ? 'this computer' : null) }, devices: facts });
    // a file only this computer has never goes to a device over the internet (H1): refused, with
    // the reason; on the wi-fi this computer offers it as before
    const far = localOnly ? workers.filter((w) => (w.state === 'missing' || w.state === 'different') && w.road !== 'lan' && w.road !== 'here') : [];
    if (far.length) {
      const same = pf.checks.find((c) => c.id === 'same')!;
      same.ok = false;
      same.line = [...(same.devices.length ? [same.line] : []), ...far.map((w) => farFileLine(w.name, modelName))].join(' ');
      same.devices = [...new Set([...same.devices, ...far.map((w) => w.peer.id)])];
      pf.decisions = pf.decisions.filter((d) => !far.some((w) => d.id === `download:${w.peer.id}`));
    }
    // a worker that could not answer: its reason, named
    const failed = workers.filter((w) => w.state === 'error' && w.why);
    if (failed.length) {
      const fc = pf.checks.find((c) => c.id === 'file')!;
      fc.ok = false;
      fc.line = `${fc.line} ${failed.map((w) => `${w.name}: ${w.why}.`).join(' ')}`.trim();
      fc.devices = [...new Set([...fc.devices, ...failed.map((w) => w.peer.id)])];
    }
    pf.ok = pf.checks.every((c) => c.ok);
    const agreed = Array.isArray(o.agreed) ? o.agreed.map(String) : [];
    const view: PreflightView = {
      ...pf, at: Date.now(), mode: 'split', model: modelName, unagreed: unagreed(pf.decisions, agreed), refused: null,
      devices: [
        { id: 'local', name: 'this computer', road: 'here', file: fileHere ? 'here' : 'not here', wireMb: null },
        ...workers.map((w) => ({ id: w.peer.id, name: w.name, road: w.road, file: w.state, wireMb: w.predicted === null ? null : Math.round((w.predicted / MB) * 10) / 10 })),
        ...lost.map((p) => ({ id: p.id, name: lostName(p), road: null, file: 'error' as FileState, wireMb: null })),
      ],
    };
    return { modelName, fileHere, size, sha256, url, bw, bwMeasured, near, learnKey, planned, workers, view };
  }

  /** D1 and D4 before a load: the checks and the decisions, from the facts gathered now (a split
   *  only; another mode has nothing to check before it loads). Nothing loads. */
  async preflight(req: LoadRequest): Promise<PreflightView> {
    if (this.loading) throw new Error('already loading: wait, or stop it');
    const ac = new AbortController();
    const before = this.stopLook();
    const run = (async (): Promise<PreflightView> => {
      await before;
      const r = await this.resolveLoad(req);
      const modelName = r.cat?.name ?? r.localOnly!.name;
      if (r.mode !== 'split') return { checks: [], decisions: [], ok: true, at: Date.now(), mode: r.mode, model: modelName, unagreed: [], refused: null, devices: [] };
      if (ac.signal.aborted) throw new Error('stopped');
      // not the status's own preflight: that one is the last load's
      return (await this.splitFacts({ r, agreed: req.agreed, say: () => {}, signal: ac.signal, log: (s) => this.log(s), backMb: this.givesBack() })).view;
    })();
    const mine = { ac, done: run.catch(() => {}) };
    this.preLook = mine;
    try { return await run; } finally { if (this.preLook === mine) this.preLook = null; }
  }

  // stops a preflight that runs, and resolves once it is over (at once when none does)
  private async stopLook(): Promise<void> {
    const l = this.preLook;
    if (!l) return;
    l.ac.abort();
    await l.done;
  }

  // the memory the running model holds on this computer, given back once it is let go. A device's own
  // is not counted: a computer that shares says the free memory it had when it began to
  private givesBack(): number {
    const l = this.loaded;
    if (!l) return 0;
    if (l.parts) return l.parts.find((p) => p.local)?.mb ?? 0;
    return l.devices.some((d) => d.local) ? l.model.size / MB : 0;
  }

  // A split, D1 to D3: the facts and the preflight (refused with the lines unless every check
  // holds and `agreed` covers every decision), this computer's own copy, each worker's /prepare
  // with its blocks (fetching only where its download was agreed), the split with the rewrite on
  // per worker where its /prepare said small, and what crossed to each (D2). A split that fails
  // with the rewrite on is loaded again once without it.
  private async loadSplit(o: {
    req: LoadRequest; cat: CatalogEntry | null; localOnly: Resolved['localOnly']; ctx: number; llama: LlamaBinaries | null; peers: Peer[];
    plan: string[]; say: (e: LoadEvent) => void; onProgress: (device: string, state: string, got: number, total: number) => void;
    common: { probeMs: number; log: (s: string) => void; identity: GateIdentity; roads: RoadContext; onProgress: (device: string, state: string, got: number, total: number) => void; signal: AbortSignal };
    modelName: string;
  }): Promise<{ cluster: Cluster; file: string; size: number; mmproj: string | null; parts: Part[]; learnKey: string; bw: number; est: { perTokenMs: number; netMsPerToken: number; k: number } | null }> {
    const { req, cat, localOnly, ctx, llama, peers, plan, say, common, modelName } = o;
    const signal = common.signal;
    const r: Resolved = { mode: 'split', cat, localOnly, ctx, llama, peers, reached: [], exact: req.all === true, hereToo: true };
    const f = await this.splitFacts({ r, agreed: req.agreed, say, signal, log: common.log });
    const view = f.view;
    this.lastPreflight = view;
    plan.push(f.bwMeasured ? `this computer's memory speed: ${Math.round(f.bw * 10) / 10} GB/s, measured at this load.` : `this computer's memory speed could not be measured at this load: ${f.bw} GB/s assumed.`);
    for (const p of peers.filter((p) => p.relay)) plan.push(`${p.name} is far away (relay): split needs the lan, so it is left out.`);
    for (const w of f.workers) if (w.state === 'old app') plan.push(`${w.name}: ${OLD_APP_LINE}.`);
    // (2) refused: a check fails, or a decision is not agreed
    view.refused = refusalOf(view);
    if (view.refused) throw new Error(view.refused);
    // this computer's own copy (its download was agreed when it had none)
    const file = f.fileHere ?? await this.ensureLocal(cat!, say, signal);
    const size = fs.statSync(file).size;
    let mmproj: string | null = null;
    if (cat?.mmproj) {
      try { mmproj = await this.ensureMmproj(cat, say, signal); } catch (e) {
        if (signal.aborted) throw e;
        plan.push(`its image encoder (${cat.mmproj.file}) could not be fetched (${(e as Error).message}): it answers text only.`);
      }
    }
    const sha256 = f.sha256 ?? await sha256Cached(file, { root: this.cacheRootHere() });
    const base = { fileHere: file, size, sha256, url: f.url };
    let planned = f.planned;
    let workers = f.workers;
    let table: GgufTensor[] | null = null;
    try { table = readGguf(file).tensors; } catch {}
    const replanned = !f.fileHere;
    if (replanned) {
      // the shape was guessed before the file came: planned again with the real one
      const known = readSpeeds();
      planned = await planForSplit({ model: simModelOf(file), ctx, localFreeMb: (this.opts.freeMb ?? freeRamMB)(), localBw: f.bw, peers: f.near, roads: common.roads, localGpu: hasLocalGpu(llama), localEff: known.devices.self?.eff, localLearned: known.devices.self !== undefined, peerEff: Object.fromEntries(f.near.map((p) => [p.id, known.devices[p.id]?.eff ?? (p.aka ?? []).map((a) => known.devices[a]?.eff).find((x) => x !== undefined)])), seenTps: known.splits[f.learnKey]?.tps ?? null, computeScale: known.splits[f.learnKey]?.k ?? null, share: true, all: req.all === true, probeMs: common.probeMs, log: common.log, identity: common.identity })
        .catch((e) => { throw e instanceof TooBig ? new Error(`too big: the model needs about ${e.needMb} MB, these devices offer ${e.totalMb} MB`) : e; });
      const was = new Map(workers.map((w) => [w.peer.id, w]));
      const gone = planned.plan.used.filter((u) => !was.has(u.id));
      if (gone.length) throw new Error(`the devices changed while this computer fetched ${modelName}: load again`);
      workers = planned.plan.used.map((u, i) => {
        const w = was.get(u.id)!;
        const range = planned.blocks[i] ?? w.range;
        const sizes = table ? partBytes(table, range, planned.model.layers) : null;
        return { ...w, peer: u, range, part: sizes?.part || u.assignedMb * MB, smallBytes: sizes ? sizes.small : w.smallBytes };
      });
    }
    // (3) each worker gets its pieces ready: a download only where it was agreed (every missing
    // file was, or the load was refused above); one that only looked writes its pieces now, and blocks
    // that moved are prepared again
    const nLayers = planned.model.layers;
    const fileName = localOnly ? localOnly.name : cat!.file;
    let served: { url: string } | null = null;
    const serve = async (w: WorkerFacts): Promise<string | undefined> => {
      if (!localOnly) return undefined;
      // a file only this computer has: offered from its own lan address, this file only (as apart)
      if (!served) {
        const host = (await sourceAddressTo(w.peer.host)) ?? lanIPv4();
        if (!host) throw new Error('this computer has no lan address to offer the file from');
        const srv = await serveModel(localOnly.file, host);
        this.extraClose.push(() => srv.close());
        served = srv;
        plan.push(`${localOnly.name} is only on this computer: the devices that need it fetch it from here (${host}, this file only, under a random path) and check its sha256.`);
      }
      return served.url;
    };
    await Promise.all(workers.map(async (w) => {
      const fetchToo = w.state === 'missing';
      if (!fetchToo && !(w.state === 'ready' && (replanned || w.looked))) return;
      if (fetchToo) plan.push(`${w.name} fetches ${fileName} itself and checks its sha256 (you agreed).`);
      const url = fetchToo ? await serve(w) : undefined;
      let res: { status: number; last: any };
      try {
        res = await this.withApi(w.peer, (port) => this.prepareAt(port, this.prepareBody(base, fileName, w, nLayers, fetchToo ? 'fetch' : 'fill', url), (e) => {
          if (e?.state) o.onProgress(w.name, e.state === 'filling' ? 'filling' : e.state, e.got ?? 0, e.total ?? 0);
        }, signal, 2 * (this.opts.prepareMs ?? 60000) + size / (fetchToo ? 100 : 20_000)));   // at least 100 KB/s for a download, 20 MB/s from its disk
      } catch (e) {
        if (signal.aborted) throw e;
        res = { status: 0, last: { error: (e as Error).message } };
      }
      this.foldPrepare(w, res, this.llamaTag(llama));
      if (w.state !== 'ready') throw new Error(`${w.name} could not get ${modelName} ready (${w.why ?? w.state}): nothing was loaded`);
    }));

    // what crosses, asked again now that the pieces are there (or are not)
    const modelFacts = { name: modelName, sha256, size };
    this.askWire(view, workers, modelFacts, req.agreed);

    // (4) the split: the rewrite on per worker where its /prepare said small
    const pl = planned.plan;
    const ref: ModelRef = { url: 'file://' + file, sha256, size, name: path.basename(file), ctx };
    const askRewrite = new Set(workers.filter((w) => w.state === 'ready' && w.small).map((w) => w.peer.id));
    const lastSent = new Map<string, number>();
    const tell = (setup: SplitSetup, final = false) => {
      for (const t of setup.tunnels) {
        const w = workers.find((x) => x.peer.id === t.peer.id);
        if (!w) continue;
        const n = t.sent();
        if (!final && Math.abs(n - (lastSent.get(t.peer.id) ?? -1)) < 0.05 * MB) continue;
        lastSent.set(t.peer.id, n);
        // (5) D2: what crosses, as it crosses
        say({ phase: 'sent', got: n, total: w.part, line: `sent ${mbText(n)} MB to ${w.name}` });
      }
    };
    const attempt = async (rewrite: boolean): Promise<{ setup: SplitSetup; cluster: Cluster }> => {
      const setup = await openSplit(planned, { identity: common.identity, roads: common.roads, log: common.log, makeTunnel: this.opts.splitTunnel, rewrite: (p) => rewrite && askRewrite.has(p.id) });
      lastSent.clear();
      // a road that is not this wi-fi carries at most what was shown, or just under what would have
      // been asked: a worker that said less than it takes ends the load instead
      let over: string | null = null;
      const timer = setInterval(() => {
        for (const t of setup.tunnels) {
          const w = workers.find((x) => x.peer.id === t.peer.id);
          if (!w || over || w.road === 'lan' || w.road === 'here') continue;
          if (t.sent() <= (w.predicted ?? 0) * YES_SLACK + WIRE_ASK_BYTES) continue;
          over = `${w.name} was sent ${mbText(t.sent())} MB over the internet, more than the ${mbText(w.predicted ?? 0)} MB it said it needs: stopped, nothing was loaded`;
          setup.close().catch(() => {});
        }
        tell(setup);
      }, this.opts.wireMs ?? 1000);
      try {
        const cluster = await openApart({ ...common, model: ref, peers: [], localModelFile: file, llama, startBackend: (fl, c) => startSplitServer(llama, fl, c, setup, common.log) });
        if (over) { await cluster.close().catch(() => {}); throw new Error(over); }
        return { setup, cluster };
      } catch (e) {
        await setup.close().catch(() => {});
        if (over) throw new Error(over);
        (e as { rewrote?: boolean }).rewrote = setup.tunnels.some((t) => t.rewrite);
        throw e;
      } finally { clearInterval(timer); }
    };
    let run: { setup: SplitSetup; cluster: Cluster };
    try { run = await attempt(true); } catch (e) {
      if (signal.aborted || !(e as { rewrote?: boolean }).rewrote) throw e;
      // one line, not too long: llama-server's own words can run over several
      const reason = (e as Error).message.replace(/\s+/g, ' ').trim().slice(0, 200);
      common.log(`split with the rewrite failed (${reason}): loading again without it`);
      this.askWire(view, workers, modelFacts, req.agreed, false);
      say({ phase: 'retry', line: 'the short way failed: loading the old way' });
      run = await attempt(false);
      plan.push(shortWayFailed(reason, mbText(run.setup.tunnels.reduce((a, t) => a + t.sent(), 0))));
    }
    this.extraClose.push(run.setup.close);
    tell(run.setup, true);
    // the parts, each with its road and what crossed to it; D2 in the plan
    const wire = new Map(run.setup.tunnels.map((t) => [t.peer.id, t]));
    const parts: Part[] = [
      { id: 'local', name: 'this computer', local: true, mb: pl.localMb, layers: pl.localLayers ?? 0, road: 'here', wireMb: null },
      ...pl.used.map((u) => {
        const t = wire.get(u.id);
        const w = workers.find((x) => x.peer.id === u.id);
        return { id: u.id, name: u.named ? u.name : publicName(u.name), local: false, mb: u.assignedMb, layers: u.layers, road: w?.road ?? roadKindOf(u), wireMb: t ? Math.round((t.sent() / MB) * 10) / 10 : null };
      }),
    ];
    // who takes how much and on what, who is left out and why, the estimate as a range (planner.ts)
    const groups = groupPeers(readPeers(this.file()));
    const anchorName = (fp: string) => this.deviceByFp(groups, fp)?.name ?? null;
    for (const l of explainPlan(pl, modelName, (p) => (p.named ? p.name : publicName(p.name)), run.setup.localGpu, anchorName)) plan.push(l);
    if (!pl.used.length && pl.skipped.length) plan.push('no device answered on its rpc channel: the model runs here alone.');
    if (req.all === true) plan.push('every device you picked holds a part, even where fewer would be faster.');
    for (const w of workers) {
      const t = wire.get(w.peer.id);
      if (t) for (const l of this.wireLines(w, t.sent(), t.rewrite, t.stats()?.off ?? null)) plan.push(l);
    }
    const est = pl.used.length ? { perTokenMs: pl.est.perTokenMs, netMsPerToken: pl.est.netMsPerToken, k: pl.computeScale ?? 1 } : null;
    return { cluster: run.cluster, file, size, mmproj, parts, learnKey: f.learnKey, bw: f.bw, est };
  }

  // D2, after the load: what crossed to one worker and what came from its own disk; when more
  // than half its part crossed, that it did not load from its own disk, and why
  private wireLines(w: WorkerFacts, sent: number, rewrite: boolean, off: string | null): string[] {
    const n = mbText(sent), m = mbText(Math.max(0, w.part - sent));
    const out = [
      w.state === 'old app' ? `${w.name}: ${n} MB crossed.`
        : rewrite ? `${w.name}: ${n} MB crossed (pieces under 64 KB and the protocol's own words); ${m} MB came from its own disk.`
        : `${w.name}: ${n} MB crossed (pieces under 10 MB always do); ${m} MB came from its own disk.`,
    ];
    if (w.part > 0 && sent > 0.5 * w.part) {
      const why = w.state === 'old app' ? 'its app cannot load from its own file yet'
        : w.unfilled ? 'it keeps pieces only of models in kula\'s list, or for a device marked as the same person\'s there'
        : `the pieces kula prepared there were not used (${off?.replace(/\s+/g, ' ').trim().slice(0, 200) || 'its kula may be older than this one: update kula there'})`;
      out.push(`${w.name} did not load from its own disk: ${why}.`);
    }
    return out;
  }

  // D3: three words to repeat, on every device of the load, at temperature 0 with a fresh context.
  // Straight to the cluster: no usage, no chat, no learned speed, no note; each device's own
  // count and speed are put back as they were.
  private async askCheck(cluster: Cluster, signal: AbortSignal): Promise<LoadCheck> {
    const ms = this.opts.checkMs ?? 120000;
    const q = testQuestion();
    const out: { name: string; j: LoadCheck }[] = [];
    for (const d of cluster.devices) {
      if (signal.aborted) break;
      const was = { tps: d.tps, done: d.done };
      const ac = new AbortController();
      const relay = () => ac.abort();
      signal.addEventListener('abort', relay, { once: true });
      let late = false;
      const t = setTimeout(() => { late = true; ac.abort(); }, ms);
      try {
        const r = await cluster.chat([{ role: 'user', content: q.prompt }], () => {}, { maxTokens: 1024, temperature: 0, reset: true, think: false, device: d.id, signal: ac.signal });
        const j = judge(r.text, q.words);
        // a thinking model that spent all its words on thinking gave no answer to judge
        if (!j.ok && /<think>/i.test(r.text) && !stripThink(r.text).trim()) { out.push({ name: d.name, j: { ok: null, line: 'could not confirm: the model was still thinking when its words ran out.' } }); continue; }
        out.push({ name: d.name, j: late && !j.ok ? { ok: null, line: `could not confirm: the test question got no answer in ${Math.round(ms / 1000)} s.` } : j });
      } catch (e) {
        out.push({ name: d.name, j: late ? { ok: null, line: `could not confirm: the test question got no answer in ${Math.round(ms / 1000)} s.` } : { ok: false, line: `it does not work: the test question failed (${(e as Error).message}).` } });
      } finally {
        clearTimeout(t);
        signal.removeEventListener('abort', relay);
        d.tps = was.tps;
        d.done = was.done;
      }
    }
    if (!out.length) return { ok: null, line: 'could not confirm: no device was asked.' };
    if (out.length === 1) return out[0].j;
    if (out.every((x) => x.j.ok === true)) return { ok: true, line: `it works on all ${out.length} devices: each repeated "${q.words.join(' ')}".` };
    const bad = out.filter((x) => x.j.ok !== true);
    return { ok: bad.some((x) => x.j.ok === false) ? false : null, line: bad.map((x) => `${x.name}: ${x.j.line}`).join(' ') };
  }

  // A split asked for while a model runs, looked at before that model is let go, planned with the
  // memory it gives back: the line it is refused with, or null to go on. A look that cannot be
  // done refuses too (it throws). Only a check that fails on nothing but devices the running model
  // uses, and which gave no answer (a wrong file or version is an answer), is left to the load
  // itself, which looks again once that model is gone.
  private async refusedBefore(r: Resolved, req: LoadRequest, say: (e: LoadEvent) => void, signal: AbortSignal): Promise<string | null> {
    const running = this.loaded;
    const inUse = new Set([...(running?.devices ?? []), ...(running?.parts ?? [])].filter((d) => !d.local).map((d) => d.id));
    let view: PreflightView;
    try { view = (await this.splitFacts({ r, agreed: req.agreed, say, signal, log: (s) => this.log(s), backMb: this.givesBack() })).view; } catch (e) {
      if (signal.aborted) throw e;
      const why = (e as Error).message;
      throw new Error(why.startsWith('too big') && running ? `${why}. ${running.model.name} is still running: unload it first to try anyway` : why);
    }
    const noAnswer = (id: string) => view.devices.find((d) => d.id === id)?.file === 'error';
    for (const c of view.checks) if (!c.ok && c.devices.length && c.devices.every((id) => inUse.has(id) && noAnswer(id))) c.ok = true;
    view.ok = view.checks.every((c) => c.ok);
    view.refused = refusalOf(view);
    if (view.refused) this.lastPreflight = view;
    return view.refused;
  }

  // o.by: who asked when it was not the page's own load button: refused for a missing yes, the
  // request stays in the status for the page to ask (asks). o.alone: resolveLoad.
  async load(req: LoadRequest, emit: (e: LoadEvent) => void, o: { by?: LoadAsk['by']; alone?: boolean } = {}): Promise<Status> {
    if (this.loading) throw new Error('already loading: wait, or stop it');
    const resolved = await this.resolveLoad(req, o.alone);
    const { mode, cat, localOnly, ctx, llama, peers, reached, exact, hereToo } = resolved;
    const stops = this.stops;
    while (this.preLook) await this.stopLook();
    if (this.stops !== stops) throw new Error('stopped');
    if (this.loading) throw new Error('already loading: wait, or stop it');

    const ac = new AbortController();
    this.loadAbort = ac;
    const modelName = cat?.name ?? localOnly!.name;
    this.loading = { mode, model: modelName, id: cat?.id ?? `local:${localOnly!.name}`, since: Date.now(), line: 'starting', frac: null };
    const say = (e: LoadEvent) => {
      if ('line' in e && this.loading) {
        this.loading.line = `${e.device ? `${e.device}: ` : ''}${e.line}`;
        const g = e as { phase?: string; got?: number; total?: number };
        // my models (19.11.2026): how far the download is, so the list can show it
        this.loading.frac = g.phase === 'running' && g.total ? Math.min(1, (g.got ?? 0) / g.total) : null;
      }
      emit(e);
    };
    const plan: string[] = [];
    this.lastPreflight = null;
    this.asks = null;
    let letGo = false;   // the model that was running is gone: until then a failure leaves it as it is
    try {
      if (mode === 'split' && this.loaded) {
        const no = await this.refusedBefore(resolved, req, say, ac.signal);
        if (ac.signal.aborted) throw new Error('stopped');
        if (no) throw new Error(no);
        this.lastPreflight = null;
      }
      letGo = true;
      this.check = null;
      await this.unload(true, true);
      if (reached.length) plan.push(`reached ${reached.join(', ')}.`);
      say({ phase: 'probe', line: peers.length ? `looking for ${peers.map((p) => p.name).join(', ')}` : 'starting here' });
      const lastPct = new Map<string, number>();
      const onProgress = (device: string, state: string, got: number, total: number) => {
        const pct = total ? Math.floor((got / total) * 100) : -1;
        const key = `${device}:${state}`;
        if (state === 'running' && lastPct.get(key) === pct) return;
        lastPct.set(key, pct);
        const line = state === 'running' ? 'downloading' : state === 'checking' ? 'checking the file' : state === 'loading' ? 'loading into memory' : state;
        say({ phase: state, device, got, total, line });
      };
      const common = { probeMs: this.opts.probeMs ?? 2500, log: (s: string) => this.log(s), identity: this.identity(), roads: this.roads(), onProgress, signal: ac.signal };
      let cluster: Cluster;
      let splitParts: Part[] | undefined;
      let learnKey: string | null = null;
      let learnBw: number | null = null;
      let learnSplitEst: { perTokenMs: number; netMsPerToken: number; k: number } | null = null;
      let file: string;
      let size: number;
      let mmproj: string | null = null;
      // which devices the page picked, in the plan's first words
      if (exact && mode !== 'here') {
        const used = [...(mode === 'split' || (mode === 'apart' && hereToo) ? ['this computer'] : []), ...peers.map((p) => p.name)];
        plan.push(`you picked ${used.join(', ')}: only ${used.length === 1 ? 'it is' : 'these are'} used.`);
      }

      if (mode === 'phone' || mode === 'apart') {
        let m: Pick<CatalogEntry, 'name' | 'file' | 'size' | 'sha256' | 'kv_mb_per_1k'> & { url?: string } = cat!;
        if (localOnly) {
          say({ phase: 'checking', device: 'this computer', line: 'hashing the file' });
          const sha256 = await sha256File(localOnly.file);
          const host = (await sourceAddressTo(peers[0].host)) ?? lanIPv4();
          if (!host) throw new Error('this computer has no lan address to offer the file from');
          const srv = await serveModel(localOnly.file, host);
          this.extraClose.push(() => srv.close());
          m = { name: localOnly.name, file: localOnly.name, size: localOnly.size, sha256, kv_mb_per_1k: 0, url: srv.url };
          plan.push(`${localOnly.name} is only on this computer: the devices fetch it from here (${host}, this file only, under a random path) and check its sha256.`);
        }
        const ref: ModelRef = { url: m.url ?? modelUrl(m as UiModel), sha256: m.sha256, size: m.size, name: m.file, ctx };
        const need = needMb(m.size, m.kv_mb_per_1k, ctx);
        // this computer joins apart mode only when it can run the file it already has
        const localFile = mode === 'apart' && hereToo && (llama || this.opts.startBackend) ? this.findLocal(m.file) : null;
        if (mode === 'phone') {
          const p = peers[0];
          plan.push(`the model runs on ${p.name}; this computer only carries the chat to it and back.`);
          plan.push(p.ram ? `${p.name} said it had ${p.ram} MB free; ${m.name} needs about ${need} MB at ${ctx} tokens of context${p.ram < need ? ': it may not fit' : ''}.` : `${p.name} has not told its free memory; ${m.name} needs about ${need} MB.`);
          plan.push(`${p.name} fetches ${m.file} from huggingface itself and checks its sha256; a phone that already has it starts at once.`);
        } else {
          plan.push(`every device runs its own copy of ${m.name}; each prompt goes to the fastest free one (measured tok/s, memory bandwidth before the first answer).`);
          plan.push(localFile ? 'this computer joins with the file it has.' : !hereToo ? 'this computer sits out: you left it out.' : (llama || this.opts.startBackend) ? `this computer sits out: ${m.file} is not here (load it once with "here" to fetch it).` : 'this computer sits out: llama.cpp is not set up here.');
          for (const p of peers) if (p.ram && p.ram < need) plan.push(`${p.name}: ${p.ram} MB free, the model needs about ${need} MB; it may fail to load.`);
        }
        cluster = await openApart({ ...common, model: ref, peers, localModelFile: localFile, llama, startBackend: this.opts.startBackend });
        file = m.file; size = m.size;
      } else if (mode === 'split') {
        // D1-D4 (24.11.2026): the facts, the preflight, each worker's /prepare, then the split
        const s = await this.loadSplit({ req, cat, localOnly, ctx, llama, peers, plan, say, onProgress, common, modelName });
        cluster = s.cluster; file = s.file; size = s.size; mmproj = s.mmproj;
        splitParts = s.parts; learnKey = s.learnKey; learnBw = s.bw; learnSplitEst = s.est;
      } else {
        file = localOnly ? localOnly.file : await this.ensureLocal(cat!, say, ac.signal);
        size = fs.statSync(file).size;
        // a vision model brings its image encoder: "here" starts llama-server with it (photos
        // go straight to the model); split keeps it here for reading photos on this computer
        if (cat?.mmproj) {
          try { mmproj = await this.ensureMmproj(cat, say, ac.signal); } catch (e) {
            if (ac.signal.aborted) throw e;
            plan.push(`its image encoder (${cat.mmproj.file}) could not be fetched (${(e as Error).message}): it answers text only.`);
          }
        }
        say({ phase: 'checking', device: 'this computer', line: 'hashing the file' });
        const sha256 = cat?.sha256 ?? await sha256File(file);
        const ref: ModelRef = { url: 'file://' + file, sha256, size, name: path.basename(file), ctx };
        plan.push(`${modelName} runs on this computer alone (llama-server on 127.0.0.1).`);
        if (mmproj) plan.push(`it sees photos: its image encoder (${path.basename(mmproj)}) is loaded next to it, so a photo goes straight to it.`);
        cluster = await openApart({ ...common, model: ref, peers: [], localModelFile: file, localMmproj: mmproj, llama, startBackend: this.opts.startBackend });
      }
      // D3: a short test question, for every load, before the model is handed to the page: never a
      // chat, never counted (usage), never learned from, never in the brain's notes
      if (this.checkOn()) {
        say({ phase: 'check', line: 'asking it a short test question' });
        const stopCheck = new AbortController();
        const relay = () => stopCheck.abort();
        ac.signal.addEventListener('abort', relay, { once: true });
        try { this.check = await this.askCheck(cluster, stopCheck.signal); } finally { ac.signal.removeEventListener('abort', relay); }
        if (ac.signal.aborted) { await cluster.close().catch(() => {}); throw new Error('stopped'); }
      }
      this.stamp(cluster.stamped);
      for (const r of cluster.stamped) this.reach.set(r.id, { r: { ok: !cluster.skipped.some((s) => s.peer?.id === r.id) }, at: Date.now() });
      for (const s of cluster.skipped) if (s.peer) { plan.push(`${s.peer.name} left out: ${s.why}.`); this.reach.set(s.peer.id, { r: { ok: false, reason: s.why }, at: Date.now() }); }
      this.cluster = cluster;
      this.loaded = { mode, model: { id: cat?.id ?? `local:${localOnly!.name}`, name: modelName, file: path.basename(file), size }, ctx, devices: [], since: Date.now(), ...(splitParts ? { parts: splitParts } : {}), sees: mode === 'here' && !!mmproj, ...((mode === 'here' || mode === 'split') && thinkSwitch(file) ? { thinks: true } : {}) };
      this.plan = plan;
      this.lastLoad = { ...req };
      // only a model on this computer has a shape to learn from (mode phone: the file is on the phone)
      this.learnCtx = null;
      if (mode !== 'phone') { try { this.learnCtx = { sim: simModelOf(file), bw: learnBw, key: learnKey, split: learnSplitEst }; } catch {} }
      this.note(`${modelName} ready on ${cluster.devices.map((d) => d.name).join(', ')} (${mode})`);
      // a main computer that sleeps ends the answer on every device (16.11.2026): awake until unload
      if (!this.awakeHold && this.opts.awake) { try { this.awakeHold = this.opts.awake(); } catch {} }
      const st = this.status();
      emit({ done: true, status: st });
      return st;
    } catch (e) {
      const msg = ac.signal.aborted ? 'stopped' : (e as Error).message;
      if (letGo) {
        for (const c of this.extraClose.splice(0)) await c().catch(() => {});
        this.plan = plan;
      }
      const pf = this.lastPreflight as PreflightView | null;
      if (o.by && pf?.ok && pf.unagreed.length && pf.refused === msg) this.asks = { at: Date.now(), by: o.by, req: structuredClone(req), view: structuredClone(pf) };
      this.note(`load failed: ${msg}`);
      throw new Error(msg);
    } finally {
      this.loading = null;
      this.loadAbort = null;
    }
  }

  // `own`: the engine's own step inside a load or a recovery; any other unload is somebody's wish and
  // ends a wait for a device (comesBack)
  async unload(quiet = false, own = false): Promise<void> {
    if (!own) this.unloads++;
    for (const c of this.chats) c.abort();
    const c = this.cluster;
    const was = this.loaded;
    this.cluster = null;
    this.loaded = null;
    this.asks = null;
    this.awakeHold?.stop();
    this.awakeHold = null;
    if (c) await c.close().catch(() => {});
    for (const x of this.extraClose.splice(0)) await x().catch(() => {});
    if (was && !quiet) { this.plan = []; this.check = null; this.note(`unloaded ${was.model.name}`); }
  }

  // ---- chat

  loadedModel(): Loaded | null { return this.loaded; }

  // `use` says who asked (the page, /v1, a night project, a guest): only for the counts.
  // `photos`: the newest user message's photos (data urls, ui/vision.ts), answered the way
  // routePhotos says; `onReading` is told before a vision model reads them. The reply carries
  // how they were answered (`photos`), with the reading for the page to keep.
  // `onCircle` (ruminate.ts): told when the thinking starts going in circles, and at each check
  // after that while it still thinks; numbers only. The reply says `circled` when it did.
  async chat(messages: Message[], onToken: (t: string) => void, o: { retried?: boolean; maxTokens?: number; temperature?: number; think?: boolean; signal?: AbortSignal; use?: Use; photos?: string[]; onReading?: (r: { by: string; n: number; tight: boolean }) => void; onCircle?: (r: CircleState) => void } = {}): Promise<Reply & { stopped?: boolean; looped?: boolean; circled?: boolean; photos?: PhotoNote }> {
    if ((!this.cluster || !this.loaded) && this.waitingFor) throw new Error(`waiting for ${this.waitingFor} to come back: the model does not fit without it. ask again in a moment`);
    if (!this.cluster || !this.loaded) throw new Error('no model loaded: open connect and load one');
    const loaded = this.loaded;
    const photos = checkPhotos(o.photos);
    // which way the photos go, decided before anything runs: a clear message when nothing can see them
    const route = photos.length ? routePhotos(!!loaded.sees, this.chosenVision()) : null;
    if (photos.length) this.photoCount = { n: this.photoCount.n + photos.length, unseen: this.photoCount.unseen + (route?.kind === 'none' ? photos.length : 0), at: Date.now() };
    if (route?.kind === 'none') throw new Error(NO_VISION);
    if (route?.kind === 'describe' && !this.canRead()) throw new Error(VISION_NEEDS_SETUP);
    const ac = new AbortController();
    const relay = () => ac.abort();
    if (o.signal?.aborted) ac.abort();
    o.signal?.addEventListener('abort', relay, { once: true });
    this.chats.add(ac);
    const t0 = Date.now();
    let pieces = 0, first = 0;
    let shown = '';   // what reached the page, to go on from if a split loses a device mid-answer
    // a model stuck writing the same lines is stopped here, whatever device runs it (loop.ts)
    const guard = loopGuard();
    let looped = false;
    // thinking in circles without exact repeats is only told (ruminate.ts); the brain's card may stop it
    const circle = circleGuard();
    const me = { since: t0, model: loaded.model.id, use: o.use ?? 'chat', guard: circle, halted: false };
    this.live.set(ac, me);
    const circled = () => (circle.circled() ? { circled: true as const } : {});
    const count = { model: loaded.model.name, mode: loaded.mode, use: o.use ?? 'chat', promptChars: messages.reduce((a, m) => a + String(m.content ?? '').length, 0) };
    try {
      let wire: WireMessage[] = messages;
      let note: PhotoNote | undefined;
      const last = messages.map((m) => m.role).lastIndexOf('user');
      if (route?.kind === 'direct') {
        wire = messages.map((m, i) => (i === last ? { role: m.role, content: partsOf(m.content, photos) } : m));
        note = { how: 'direct', by: loaded.model.name, n: photos.length };
        this.note(`${photos.length === 1 ? 'a photo goes' : `${photos.length} photos go`} straight to ${loaded.model.name} (it sees photos)`);
      } else if (route?.kind === 'describe') {
        const seen = await this.describe(route.by, photos, last >= 0 ? messages[last].content : '', ac.signal, o.onReading);
        if (!this.cluster || this.loaded !== loaded) throw new Error('the model was unloaded while the photo was read');
        const text = seenNote(seen);
        wire = messages.map((m, i) => (i === last ? { role: m.role, content: m.content ? `${m.content}\n\n${text}` : text } : m));
        count.promptChars += text.length;
        note = { how: 'describe', by: seen.by, n: seen.n, text: seen.text, ...(seen.tight ? { tight: true } : {}) };
      }
      const r0 = await this.cluster.chat(wire, (t) => {
        if (looped || me.halted) return;
        if (!first) first = Date.now() - t0; pieces++; shown += t; onToken(t);
        if (circle.push(t) && o.onCircle) { try { o.onCircle(circle.state()); } catch {} }
        if (guard.push(t)) { looped = true; ac.abort(); }
      }, { maxTokens: o.maxTokens, temperature: o.temperature, think: o.think, signal: ac.signal });
      const r = looped ? { ...r0, stopped: true, looped: true } : me.halted ? { ...r0, stopped: true, ...circled() } : { ...r0, ...circled() };
      if (looped) {
        this.loopCount = { n: this.loopCount.n + 1, at: Date.now(), model: loaded.model.id };
        this.note(`${loaded.model.name} kept writing the same ${guard.tripped()} characters over and over: stopped that answer`);
      }
      this.note(`${r.device}: ${r.tokens} tokens, ${r.tps} tok/s, first after ${r.firstMs} ms${r.stopped ? ' (stopped)' : ''}`);
      this.learnFrom(loaded, r);
      this.usage.record({ ...count, device: r.device, promptTokens: r.promptTokens, completion: r.tokens || pieces, ms: r.ms, firstMs: r.firstMs, stopped: r.stopped === true });
      return note ? { ...r, photos: note } : r;
    } catch (e) {
      const dev = this.cluster?.devices.find((d) => d.busy)?.name ?? this.cluster?.devices[0]?.name ?? 'unknown device';
      if (ac.signal.aborted && pieces) this.usage.record({ ...count, device: dev, completion: pieces, ms: Date.now() - t0, firstMs: first, stopped: true });
      else this.usage.record({ ...count, device: dev, completion: 0, ms: 0, firstMs: 0, failed: true });
      // the guard stopped it and the device answered the stop with an error: still the answer so far
      if (looped) {
        this.loopCount = { n: this.loopCount.n + 1, at: Date.now(), model: loaded.model.id };
        this.note(`${loaded.model.name} kept writing the same ${guard.tripped()} characters over and over: stopped that answer`);
        return { text: shown, tokens: pieces, ms: Date.now() - t0, firstMs: first, tps: 0, device: dev, stopped: true, looped: true };
      }
      // the brain's card stopped it (stopAnswer): the answer so far, as a stop, never an error
      if (me.halted) return { text: shown, tokens: pieces, ms: Date.now() - t0, firstMs: first, tps: 0, device: dev, stopped: true, ...circled() };
      // a split whose device went away (asleep, wi-fi gone, kula closed there): load again
      // without it and, when nothing of the answer was shown yet, answer again
      if (!ac.signal.aborted && loaded.mode === 'split' && !o.retried) {
        // the person's own stop, not ac: the recovery unloads, and an unload aborts every answer's ac
        const gone = await this.recoverSplit(loaded, () => !!o.signal?.aborted || me.halted);
        if (gone && me.halted) return { text: shown, tokens: pieces, ms: Date.now() - t0, firstMs: first, tps: 0, device: dev, stopped: true, ...circled() };
        if (gone) {
          // this attempt is over: the nested answer below is the one thinking now (answering) and
          // the one the brain's card stops (stopAnswer), never this frozen one
          this.live.delete(ac);
          if (!pieces) return this.chat(messages, onToken, { ...o, retried: true });
          // part of the answer is on the page: the model goes on from there (llama.cpp continues a
          // trailing assistant message, prefill_assistant), the new tokens joining the same answer
          this.note(`${gone} dropped out after ${pieces} tokens: going on from there`);
          // llama.cpp b11157 streams the prefill once more before going on: that part is skipped
          const skip = prefixSkipper(shown, onToken);
          const more = await this.chat([...messages, { role: 'assistant', content: shown }], skip.push, { ...o, retried: true, photos: undefined });
          // stopped while the prefill was still being streamed again: nothing new came yet
          const tail = more.text.startsWith(shown) ? more.text.slice(shown.length) : shown.startsWith(more.text) ? '' : more.text;
          return { ...more, text: shown + tail, tokens: pieces + skip.passed() };
        }
      }
      throw e;
    } finally {
      this.chats.delete(ac);
      this.live.delete(ac);
      o.signal?.removeEventListener('abort', relay);
    }
  }

  /** the earliest answer the page asked for (use 'chat') that is thinking now, in numbers only
   *  (ruminate.ts): when it started, its model id, its thinking's words, ms and reuse share, and
   *  whether it goes in circles; null when none is thinking */
  answering(): { since: number; model: string; thinkWords: number; thinkMs: number; reuse: number; circling: boolean } | null {
    let best: { since: number; model: string; guard: CircleGuard } | null = null;
    for (const x of this.live.values()) {
      if (x.use !== 'chat' || x.halted || !x.guard.state().thinking) continue;
      if (!best || x.since < best.since) best = x;
    }
    if (!best) return null;
    const st = best.guard.state();
    return { since: best.since, model: best.model, thinkWords: st.words, thinkMs: st.ms, reuse: st.reuse, circling: st.circling };
  }

  /** the brain's stop card: stops the page's answer that started at `since`, and only that one;
   *  false when no such answer is being written now */
  stopAnswer(since: number): boolean {
    for (const [ac, x] of this.live) {
      if (x.use !== 'chat' || x.since !== since || x.halted) continue;
      x.halted = true;
      ac.abort();
      this.note(`stopped an answer of ${this.loaded?.model.name ?? 'the model'} from the brain's card`);
      return true;
    }
    return false;
  }

  // what this answer teaches about speed (learn.ts): in a split the split's tok/s; one device
  // alone (apart, here) that device's efficiency, which carries over to other models
  private learnFrom(loaded: NonNullable<Engine['loaded']>, r: Reply): void {
    const c = this.learnCtx;
    if (!c || r.tokens < MIN_TOKENS || !(r.tps > 0)) return;
    try {
      // a split: its tok/s, and the compute scale its answer showed (measured compute = 1000/tps less
      // the plan's network part; learn.ts splitScale says when that is worth learning)
      if (loaded.mode === 'split') { if (c.key) learnSplit(c.key, r.tps, undefined, undefined, c.split ? splitScale(c.split, c.split.k, r.tps) : null); return; }
      if (loaded.mode !== 'apart' && loaded.mode !== 'here') return;
      const d = this.cluster?.devices.find((x) => x.name === r.device);
      if (!d) return;
      if (d.local) {
        const bw = c.bw ?? this.localBw;
        if (bw) learnDevice('self', effFromTps(c.sim, bw, r.tps));
        // this computer's memory speed, measured once in the background for the next answer
        else if (!this.localBwAsked) {
          this.localBwAsked = true;
          (this.opts.bandwidth ?? (() => measureBandwidth()))().then((x) => { this.localBw = x; }).catch(() => {});
        }
        return;
      }
      const p = findPeer(readPeers(this.file()), d.id);
      if (p) learnDevice(p.id, effFromTps(c.sim, workerSide(p).bw, r.tps));
    } catch (e) { this.log(`learn: ${(e as Error).message}`); }
  }

  // The devices of a split that no longer answer on their rpc channel; when there are any,
  // the model is loaded again with the others (or here alone) and their names come back. null: every
  // device answers, or nobody could look. A model that cannot be loaded again throws, saying who went and why.
  private async recoverSplit(loaded: NonNullable<Engine['loaded']>, stopped: () => boolean = () => false): Promise<string | null> {
    const ids = (loaded.parts ?? []).filter((x) => !x.local).map((x) => x.id);
    if (!ids.length || !this.lastLoad) return null;
    const file = this.file();
    const peers = ids.map((id) => findPeer(readPeers(file), id)).filter((p): p is Peer => !!p);
    const probes = await probePeers(peers, this.opts.probeMs ?? 2000, ['rpc'], undefined, this.roads()).catch(() => []);
    const gone = probes.filter((r) => !r.rpc.ok);
    if (!gone.length) return null;
    const names = gone.map((r) => (r.peer.named ? r.peer.name : publicName(r.peer.name))).join(', ');
    for (const r of gone) this.reach.set(r.peer.id, { r: { ok: false, reason: (r.rpc as { reason: string }).reason }, at: Date.now() });
    // the request may name a device by another of its roads than the one the split used: the whole
    // device goes, else the exact load below would refuse because of the one that just left
    const groups = groupPeers(readPeers(file));
    const left = new Set(gone.flatMap((r) => [r.peer.id, ...(r.peer.aka ?? []), ...(groupOf(groups, r.peer.id) ?? []).flatMap((p) => [p.id, ...(p.aka ?? [])])]));
    const last = this.lastLoad;
    const rest = Array.isArray(last.peers) ? (last.peers as unknown[]).map(String).filter((id) => !left.has(id)) : [];
    this.note(`${names} stopped answering in the split: loading the model again ${rest.length ? 'without it' : 'on this computer alone'}`);
    await this.unload(true, true);
    try { await this.load({ ...last, peers: rest }, () => {}, { by: 'recover', alone: !rest.length }); } catch (e) {
      // too big for what is left (1.1.2027): the model was split because it had to be, and a wi-fi that
      // blinked is usually back in seconds. Wait for the device and load the same split again
      if (!/^too big:/.test((e as Error).message) || !(await this.comesBack(gone.map((r) => r.peer.id), names, stopped))) {
        throw new Error(`${names} stopped answering, and the model could not go on without it: ${(e as Error).message}`);
      }
      try { await this.load({ ...last }, () => {}, { by: 'recover' }); } catch (e2) {
        throw new Error(`${names} came back, but the model could not be loaded again: ${(e2 as Error).message}`);
      }
    }
    return names;
  }

  /** waits until every one of these devices answers on its rpc channel again; false when one does not in
   *  time, or when the person stopped it or loaded something meanwhile */
  private async comesBack(ids: string[], names: string, stopped: () => boolean): Promise<boolean> {
    const stops = this.stops, unloads = this.unloads, until = Date.now() + (this.opts.comeBackMs ?? COME_BACK_MS);
    const over = () => this.closed || stopped() || this.stops !== stops || this.unloads !== unloads || !!this.loading || !!this.loaded;
    this.note(`the model does not fit without ${names}: waiting for it to come back`);
    this.waitingFor = names;
    try {
      while (!over() && Date.now() < until) {
        // the book is read again each time: it may come back at a new address, or by its cable
        const groups = groupPeers(readPeers(this.file()));
        const ways = ids.map((id) => groupOf(groups, id) ?? []);
        const r = await probePeers(ways.flat(), this.opts.probeMs ?? 2000, ['rpc'], undefined, this.roads()).catch(() => []);
        if (over()) return false;
        const ok = new Set(r.filter((x) => x.rpc.ok).map((x) => x.peer.id));
        if (ways.every((g) => g.some((p) => ok.has(p.id)))) { this.note(`${names} answers again: loading the same split`); return true; }
        await new Promise((done) => setTimeout(done, Math.min(1000, Math.max(0, until - Date.now()))));
      }
      return false;
    } finally { this.waitingFor = null; }
  }

  // ---- photos (10.11.2026, ui/vision.ts): the vision model on this computer and its setting

  /** how many photos came in chats since start, how many nothing here could see, and when the last came */
  photos(): { n: number; unseen: number; at: number | null } { return { ...this.photoCount }; }
  loops(): { n: number; at: number | null; model: string | null } { return { ...this.loopCount }; }

  private settingsPath(): string { return this.opts.settingsFile ?? path.join(home(), 'ui-settings.json'); }
  private readSettings(): { visionModel?: string } {
    try { const o = JSON.parse(fs.readFileSync(this.settingsPath(), 'utf8')); return o && typeof o === 'object' ? o : {}; } catch { return {}; }
  }
  private writeSettings(o: { visionModel?: string }): void {
    const f = this.settingsPath();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(o, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, f);
  }

  private visionCatalog(): CatalogEntry[] {
    return this.catalog.filter((m) => !!m.mmproj).sort((a, b) => a.size + a.mmproj!.size - (b.size + b.mmproj!.size));
  }

  // The vision model that reads photos: the setting's when its file is on this computer, else
  // the smallest one that is. A missing image encoder is fetched when it is needed (describe).
  chosenVision(): CatalogEntry | null {
    const here = this.visionCatalog().filter((m) => !!this.findLocal(m.file));
    const want = this.readSettings().visionModel;
    return here.find((m) => m.id === want) ?? here[0] ?? null;
  }

  private canRead(): boolean { return !!(this.opts.startVision || this.llama()); }

  visionView(): VisionView {
    const chosen = this.chosenVision();
    return {
      setting: this.readSettings().visionModel ?? null,
      chosen: chosen?.id ?? null,
      list: this.visionCatalog().map((m) => ({ id: m.id, name: m.name, size: m.size + m.mmproj!.size, here: !!this.findLocal(m.file), mmprojHere: !!this.findLocal(m.mmproj!.file) })),
      llama: this.canRead(),
    };
  }

  // settings › model › vision model: a vision model of the catalog, or null for "the smallest here"
  setVision(id: unknown): VisionView {
    if (id === null || id === '') { const o = this.readSettings(); delete o.visionModel; this.writeSettings(o); return this.visionView(); }
    const m = this.visionCatalog().find((x) => x.id === id);
    if (!m) throw new Error('that model does not see photos');
    this.writeSettings({ ...this.readSettings(), visionModel: m.id });
    this.note(`photos are read by ${m.name}${this.findLocal(m.file) ? '' : ' once it is on this computer'}`);
    return this.visionView();
  }

  // Fetches a vision model and its image encoder into the models folder (sha256-checked), for
  // reading photos without loading it; it becomes the setting.
  private fetching: AbortController | null = null;

  /** A catalog model onto this computer, sha256-checked, nothing loaded (a brain card's "fetch").
   *  Runs in the background; its lines go to the decisions like the person's own loads. */
  fetchModel(id: unknown): { started: boolean; why?: string } {
    const m = this.catalog.find((x) => x.id === id);
    if (!m) return { started: false, why: 'unknown model' };
    if (this.findLocal(m.file)) return { started: false, why: `${m.name} is already on this computer` };
    if (this.fetching) return { started: false, why: 'already fetching a model' };
    const ac = new AbortController();
    this.fetching = ac;
    this.note(`fetching ${m.name} onto this computer (a brain card)`);
    this.ensureLocal(m, () => {}, ac.signal)
      .then(() => this.note(`${m.name} is on this computer`))
      .catch((e) => this.note(`${m.name} was not fetched: ${(e as Error).message}`))
      .finally(() => { if (this.fetching === ac) this.fetching = null; });
    return { started: true };
  }

  async fetchVision(id: unknown, emit: (e: LoadEvent | { done: true; vision: VisionView }) => void, signal?: AbortSignal): Promise<VisionView> {
    const m = this.visionCatalog().find((x) => x.id === id);
    if (!m) throw new Error('that model does not see photos');
    if (this.fetching) throw new Error('already fetching a vision model');
    const ac = new AbortController();
    this.fetching = ac;
    const relay = () => ac.abort();
    signal?.addEventListener('abort', relay, { once: true });
    try {
      await this.ensureLocal(m, emit, ac.signal);
      await this.ensureMmproj(m, emit, ac.signal);
      this.writeSettings({ ...this.readSettings(), visionModel: m.id });
      this.note(`${m.name} is on this computer: it reads photos`);
      const v = this.visionView();
      emit({ done: true, vision: v });
      return v;
    } finally {
      this.fetching = null;
      signal?.removeEventListener('abort', relay);
    }
  }

  // One vision model reading at a time: two chats with photos do not start two of them.
  private reading: Promise<unknown> = Promise.resolve();

  // The vision model reads the photos, one by one, in a short-lived llama-server of its own
  // (127.0.0.1, --mmproj), stopped right after. The model that is loaded stays as it is: when
  // both do not fit in this computer's free memory, the reading is tried anyway, says so, and a
  // vision model that cannot start says why. Its encoder is fetched first when it is missing.
  private describe(v: CatalogEntry, photos: string[], question: string, signal: AbortSignal, onReading?: (r: { by: string; n: number; tight: boolean }) => void): Promise<{ text: string; by: string; n: number; tight: boolean }> {
    const run = this.reading.then(() => this.describeNow(v, photos, question, signal, onReading));
    this.reading = run.catch(() => {});
    return run;
  }

  private async describeNow(v: CatalogEntry, photos: string[], question: string, signal: AbortSignal, onReading?: (r: { by: string; n: number; tight: boolean }) => void) {
    if (signal.aborted) throw new Error('stopped');
    const file = this.findLocal(v.file);
    if (!file) throw new Error(NO_VISION);
    const mmproj = await this.ensureMmproj(v, () => {}, signal);
    const need = needMb(v.size + v.mmproj!.size, v.kv_mb_per_1k, DESCRIBE_CTX);
    const free = (this.opts.freeMb ?? freeRamMB)();
    const tight = free < need;
    const chat = this.loaded;
    if (tight) this.note(`memory is tight: ${v.name} needs about ${need} MB to read the photo, this computer has about ${free} MB free${chat && chat.mode !== 'phone' ? ` next to ${chat.model.name}` : ''}; trying anyway, one after the other`);
    this.note(`${v.name} reads ${photos.length === 1 ? 'the photo' : `${photos.length} photos`} on this computer${chat && chat.mode !== 'here' ? `; only its text goes to ${chat.mode === 'phone' ? 'the phone' : 'the devices'}` : ''}`);
    onReading?.({ by: v.name, n: photos.length, tight });
    const start = this.opts.startVision ?? ((model: string, mm: string, ctx: number) => startLlamaServer(this.llama(), model, ctx, (s) => this.log(s), { mmproj: mm, extra: ['-np', '1'] }));
    let server: { port: number; stop(): Promise<void> };
    try { server = await start(file, mmproj!, DESCRIBE_CTX); } catch (e) {
      throw new Error(tight
        ? `${v.name} could not start next to the model that is loaded: it needs about ${need} MB, this computer has about ${free} MB free. unload the model or pick a smaller vision model (settings › model), then send again.`
        : `${v.name} could not start: ${(e as Error).message.split('\n')[0]}`);
    }
    const stopIt = () => { void server.stop().catch(() => {}); };
    signal.addEventListener('abort', stopIt, { once: true });
    try {
      const parts: string[] = [];
      for (let i = 0; i < photos.length; i++) {
        const r = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, signal,
          body: JSON.stringify({ messages: [{ role: 'user', content: partsOf(describePrompt(question), [photos[i]]) }], max_tokens: DESCRIBE_TOKENS, temperature: 0.2, stream: false, cache_prompt: false }),
        });
        const b: any = await r.json().catch(() => null);
        if (!r.ok) throw new Error(`${v.name} could not read the photo: ${String(b?.error?.message ?? `http ${r.status}`).slice(0, 300)}`);
        const text = String(b?.choices?.[0]?.message?.content ?? '').trim();
        parts.push(photos.length > 1 ? `photo ${i + 1}: ${text}` : text);
      }
      this.note(`${v.name} read ${photos.length === 1 ? 'the photo' : `${photos.length} photos`}: ${parts.join(' ').length} characters for the chat model`);
      return { text: parts.join('\n'), by: v.name, n: photos.length, tight };
    } catch (e) {
      throw signal.aborted ? new Error('stopped') : e;
    } finally {
      signal.removeEventListener('abort', stopIt);
      await server.stop().catch(() => {});
    }
  }

  // Stops every answer in flight and a load that is still running.
  stop(): number {
    const n = this.chats.size + (this.loadAbort ? 1 : 0) + (this.preLook ? 1 : 0);
    this.preLook?.ac.abort();
    this.stops++;
    for (const c of this.chats) c.abort();
    this.loadAbort?.abort();
    return n;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.preLook?.ac.abort();
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = null;
    await this.unload(true);
    await this.adbTool?.close().catch(() => {});
    if (this.heads?.dirty && writeHeads(this.heads.file, this.heads.map)) this.heads.dirty = false;
  }
}

export const hostLabel = (): string => os.hostname().replace(/\.local$/, '');
