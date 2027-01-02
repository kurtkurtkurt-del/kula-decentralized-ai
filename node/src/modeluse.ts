// When a model file of this computer was last used (2.1.2027): one date per file name, in
// ~/.kula-node/model-use.json (600). Written when llama-server starts on the file and when it ends,
// whoever asked (this page, a paired device, a night project). Only files in kula's own models folder:
// those are the ones the page can delete. Never what was asked, only names and dates.
// Nothing was written down before the file exists, so a model is only ever said to be unused since
// the later of three: its last use, the day the writing began, the day it was downloaded.
import fs from 'node:fs';
import path from 'node:path';
import { home } from './paths.js';

export const FILES_KEPT = 200;
export interface ModelUse { v: 1; since: number; last: Record<string, number> }

export const useFile = (h: string = home()): string => path.join(h, 'model-use.json');
const time = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0;

/** null: nothing written down yet, or not readable as one */
export function readUse(file: string = useFile()): ModelUse | null {
  let o: any;
  try { o = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (!o || o.v !== 1 || !time(o.since)) return null;
  const last: [string, number][] = o.last && typeof o.last === 'object' ? Object.entries(o.last).filter((e): e is [string, number] => time(e[1])) : [];
  return { v: 1, since: o.since, last: Object.fromEntries(last) };
}

/** this model file is in use now. Never throws: a date that could not be written must not stop a model */
export function noteUse(modelFile: string, now: number = Date.now(), h?: string): void {
  try {
    const root = h ?? home();
    if (path.dirname(path.resolve(modelFile)) !== path.resolve(root, 'models')) return;
    const file = useFile(root);
    const u = readUse(file) ?? { v: 1 as const, since: now, last: {} };
    const rows = Object.entries({ ...u.last, [path.basename(modelFile)]: now }).sort((a, b) => b[1] - a[1]).slice(0, FILES_KEPT);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, since: u.since, last: Object.fromEntries(rows) }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {}
}

/** not used since (ms), as far as kula can say; null: it cannot */
export function unusedSince(modelFile: string, u: ModelUse | null): number | null {
  if (!u) return null;
  let got = 0;
  try { got = fs.statSync(modelFile).mtimeMs; } catch { return null; }
  const name = path.basename(modelFile);
  return Math.max(Object.hasOwn(u.last, name) ? u.last[name] : 0, u.since, got);
}
