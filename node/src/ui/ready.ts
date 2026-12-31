// "get this computer ready" on the page (31.12.2026): what `kula-node setup` does (llama.cpp, once,
// sha256-checked), started from a button, so nobody is sent to a terminal. One at a time; it goes on
// when the page is closed and the page reads how far it is from status.
import { setup, planSetup, type SetupPlan } from '../llama.js';

export interface ReadyView {
  running: boolean;
  line: string | null;                    // what it is doing, in plain words
  got: number; total: number;             // of the file being fetched
  ask: number | null;                     // bytes the person has to agree to first; -1: size unknown
  error: string | null;
}

// more than this is asked about first (an nvidia build with its runtime is over 700 MB)
export const READY_ASK_BYTES = 100e6;

export interface ReadyDeps {
  plan?: () => Promise<SetupPlan>;
  setup?: (o: { log: (s: string) => void; onProgress: (got: number, total: number) => void }) => Promise<unknown>;
  log?: (s: string) => void;
}

export class Ready {
  private v: ReadyView = { running: false, line: null, got: 0, total: 0, ask: null, error: null };
  private job: Promise<void> | null = null;
  constructor(private readonly deps: ReadyDeps = {}) {}

  view(): ReadyView { return { ...this.v }; }

  /** starts it, or joins the one under way; yes: the size was agreed to */
  start(yes = false): ReadyView {
    if (!this.job) {
      this.v = { running: true, line: 'looking for the right file', got: 0, total: 0, ask: null, error: null };
      this.job = this.run(yes).finally(() => { this.job = null; this.v.running = false; });
    }
    return this.view();
  }

  /** tests: the one under way has ended */
  async idle(): Promise<void> { await this.job; }

  private async run(yes: boolean): Promise<void> {
    const log = (s: string) => {
      this.deps.log?.(s);
      if (s === 'sha256 ok') this.v.line = 'unpacking';
      else if (s.startsWith('starting it once')) this.v.line = 'macOS checks new programs the first time: up to a minute';
    };
    try {
      const plan = await (this.deps.plan ?? planSetup)();
      if (!yes && (plan.totalBytes === null || plan.totalBytes > READY_ASK_BYTES)) { this.v.ask = plan.totalBytes ?? -1; this.v.line = null; return; }
      if (plan.action === 'build') this.v.line = 'building it on this computer: about ten minutes';
      await (this.deps.setup ?? setup)({
        log,
        onProgress: (got, total) => { this.v.got = got; this.v.total = total; if (plan.action === 'download') this.v.line = 'downloading'; },
      });
      this.v.line = null;
    } catch (e) {
      // the first line says what went wrong; the rest (how to build it by hand) is in the log
      this.deps.log?.(`setup: ${(e as Error).message}`);
      this.v.line = null;
      this.v.error = (e as Error).message.split('\n')[0];
    }
  }
}
