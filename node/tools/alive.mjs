// Does kula work, for real, now? Two copies of kula on this computer, each with its own throwaway
// home, the real llama.cpp and a real small model: pair, split, ask, close one, ask again.
//
//   node tools/alive.mjs [--model qwen3.5-0.8b] [--from <folder with the .gguf>] [--keep] [-v]
//
// It ends with one line, "works: …" (exit 0) or "does not work: …" (exit 1), or "not run: …"
// (exit 2) when this computer cannot try it (no llama.cpp, no model file, no memory). The person's own
// ~/.kula-node is only read (llama.cpp and the model file, which is cloned); every program started
// here is ended here. While it runs the second copy is announced on this network as "kula-alive".
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const verbose = args.includes('-v');
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const own = path.join(os.homedir(), '.kula-node');
const MODELS = { 'qwen3.5-0.8b': 'Qwen3.5-0.8B-Q4_K_M.gguf' };
const model = opt('model', 'qwen3.5-0.8b');
const from = opt('from', path.join(own, 'models'));
const TOTAL_MS = 8 * 60_000;

const t0 = Date.now();
const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const kids = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kula-alive-'));
const step = (s) => console.error(`${secs(Date.now() - t0).padStart(7)}  ${s}`);
class NotRun extends Error {}

const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });

function start(name, argv, home) {
  const out = { name, text: '', exited: false };
  const p = spawn(process.execPath, ['--import', 'tsx', path.join(root, 'src/bin/kula-node.ts'), ...argv], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, KULA_NODE_HOME: home, KULA_LLAMA_DIR: process.env.KULA_LLAMA_DIR ?? llamaDir, KULA_UI_NO_BROWSER: '1' },
  });
  const take = (d) => { out.text = (out.text + d).slice(-200_000); if (verbose) process.stderr.write(String(d).replace(/^/gm, `  [${name}] `)); };
  p.stdout.on('data', take);
  p.stderr.on('data', take);
  out.done = new Promise((ok) => p.on('exit', () => { out.exited = true; ok(); }));
  out.stop = async () => {
    if (out.exited) return;
    p.kill('SIGTERM');
    const t = setTimeout(() => p.kill('SIGKILL'), 8000);
    await out.done;
    clearTimeout(t);
  };
  kids.push(out);
  return out;
}
async function until(kid, find, what, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    const hit = find(kid.text);
    if (hit) return hit;
    if (kid.exited) throw new Error(`${kid.name} ended before ${what}: ${kid.text.trim().split('\n').at(-1)?.slice(0, 200)}`);
    if (Date.now() > end) throw new Error(`${kid.name}: no ${what} in ${secs(ms)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

// the page's own api, asked as the page asks it (http, not fetch: a load can be silent for minutes)
let page = '';
function call(route, body, onEvent) {
  const u = new URL(`${page}api/${route}`);
  return new Promise((ok, no) => {
    const req = http.request(u, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', origin: u.origin, 'sec-fetch-site': 'same-origin' } }, (res) => {
      let text = '', last = null;
      res.setEncoding('utf8');
      res.on('data', (d) => {
        text += d;
        if (!onEvent) return;
        for (let i; (i = text.indexOf('\n\n')) >= 0; text = text.slice(i + 2)) if (text.startsWith('data: ')) { last = JSON.parse(text.slice(6, i)); onEvent(last); }
      });
      res.on('error', no);
      res.on('end', () => {
        try {
          const o = onEvent && last ? last : JSON.parse(text);
          if (o?.error) no(new Error(o.error)); else ok(o);
        } catch { no(new Error(`${route}: http ${res.statusCode}`)); }
      });
    });
    req.on('error', no);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
async function ask(what, want) {
  let said = '';
  const r = await call('chat', { messages: [{ role: 'user', content: what }], maxTokens: 600, temperature: 0 }, (e) => { if (e.t) said += e.t; });
  if (!want.test(said)) throw new Error(`asked "${what}" it said "${said.replace(/\s+/g, ' ').trim().slice(0, 120)}"`);
  return r;
}

const llamaDir = ['build/bin', 'bin'].map((d) => path.join(own, 'llama-b11157', d)).find((d) => fs.existsSync(d)) ?? '';

async function run() {
  const file = MODELS[model];
  if (!file) throw new NotRun(`no file known for ${model} (${Object.keys(MODELS).join(', ')})`);
  if (!process.env.KULA_LLAMA_DIR && !llamaDir) throw new NotRun('llama.cpp is not set up here (kula-node setup)');
  const src = path.join(from, file);
  if (!fs.existsSync(src)) throw new NotRun(`${file} is not in ${from}`);
  const size = fs.statSync(src).size;
  const disk = fs.statfsSync(tmp);
  if (disk.bavail * disk.bsize < 4 * size + 2e9) throw new NotRun('not enough free disk');

  const [a, b] = ['one', 'two'].map((n) => path.join(tmp, n));
  for (const h of [a, b]) {
    fs.mkdirSync(path.join(h, 'models'), { recursive: true });
    fs.copyFileSync(src, path.join(h, 'models', file), fs.constants.COPYFILE_FICLONE);
  }
  step('starting two copies of kula');
  const [gate, ui] = [await freePort(), await freePort()];
  const two = start('two', ['share', '--port', String(gate), '--name', 'kula-alive', '--no-qr', '--no-dashboard', '--ipv4-only', '--models', path.join(b, 'models')], b);
  const one = start('one', ['ui', '--no-open', '--port', String(ui)], a);
  const code = await until(two, (t) => t.split('\n').find((l) => l.startsWith('{"k":"kula-peer"') && l.endsWith('}')), 'pairing code');
  page = await until(one, (t) => /the chat page: (http:\S+)/.exec(t)?.[1], 'page address');

  step('pairing');
  const peer = await call('peers/add', { text: JSON.stringify({ ...JSON.parse(code), host: '127.0.0.1', addrs: undefined }) });
  const req = { model, mode: 'split', peers: [peer.id], all: true, ctx: 2048 };
  step('looking (preflight)');
  const pf = await call('preflight', req);
  if (!pf.ok) throw new Error(`the checks before the load: ${pf.checks.filter((c) => !c.ok).map((c) => c.line).join(' ')}`);
  if (pf.decisions.length) throw new Error(`it asked for a yes with the file on both and on one network: ${pf.decisions.map((d) => d.line).join(' ')}`);

  step('loading one model over both');
  const l0 = Date.now();
  let was = '';
  await call('load', req, (e) => { if (verbose && e.line && e.line !== was && (was = e.line)) step(`  ${e.device ? `${e.device}: ` : ''}${e.line}`); });
  const loadMs = Date.now() - l0;
  let st = await call('status');
  const part = st.loaded?.parts?.find((p) => !p.local);
  if (!part || !(part.layers > 0)) throw new Error('the second copy holds no part of the model');
  if (st.check?.ok !== true) throw new Error(`the test question: ${st.check?.line}`);
  // the model stays home: each loads its part from its own file
  if (!(part.wireMb < 30)) throw new Error(`${part.wireMb} MB of the model crossed to the second copy (its part is ${part.mb} MB): ${st.plan.filter((x) => /disk|short way/.test(x)).join(' ')}`);

  step('asking');
  const r1 = await ask('What is the capital of France? Answer in one word.', /paris/i);
  step('closing the second copy, asking again');
  await two.stop();
  const g0 = Date.now();
  await ask('What is the capital of Italy? Answer in one word.', /rom[ae]/i);
  const backMs = Date.now() - g0;
  st = await call('status');
  if (st.loaded?.parts?.some((p) => !p.local)) throw new Error('the closed copy still holds a part');
  return `split of ${st.loaded.model.name} loaded in ${secs(loadMs)} (${part.layers} layers on the second copy, ${part.wireMb} MB crossed), ${r1.tps} tok/s; second copy closed: the next answer came after ${secs(backMs)} without it`;
}

let code = 0;
const late = new Promise((_, no) => setTimeout(() => no(new Error(`not done in ${TOTAL_MS / 60_000} minutes`)), TOTAL_MS).unref());
const stopped = new Promise((_, no) => { for (const s of ['SIGINT', 'SIGTERM']) process.once(s, () => no(new Error('stopped'))); });
try { console.log(`works: ${await Promise.race([run(), late, stopped])} · ${secs(Date.now() - t0)} in all`); } catch (e) {
  code = e instanceof NotRun ? 2 : 1;
  console.log(`${code === 2 ? 'not run' : 'does not work'}: ${e.message}`);
}
await Promise.all(kids.map((k) => k.stop()));
if (args.includes('--keep')) console.error(`kept: ${tmp}`); else fs.rmSync(tmp, { recursive: true, force: true });
process.exit(code);
