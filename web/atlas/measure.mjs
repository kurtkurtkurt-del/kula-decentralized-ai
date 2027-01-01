// One model on this computer, measured the way llama-bench does it (pp512, tg128, one warm-up,
// five timed runs, the median), through kula's own llama-server. Prints one record for data/runs.json.
//
//   node web/atlas/measure.mjs <file.gguf> --device mac-air-m1 --model qwen3.5-4b [--reps 5]
//
// Alone on this computer only. It wants the charger and nothing heavy open, refuses runs that differ
// by more than a fifth, writes no file, and stops what it starts.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const file = args[0];
if (!file || file.startsWith('--')) { console.error('usage: measure.mjs <file.gguf> --device <id> --model <id>'); process.exit(2); }
const reps = Number(opt('reps', 5));
const bin = path.join(os.homedir(), '.kula-node/llama-b11157/build/bin/llama-server');
const sh = (c, a) => { try { return execFileSync(c, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };
const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const r1 = (x) => Math.round(x * 10) / 10;

const port = await new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const batt = sh('pmset', ['-g', 'batt']);
const power = { source: /AC Power/.test(batt) ? 'charger' : 'battery', low_power_mode: /lowpowermode\s+1/.test(sh('pmset', ['-g'])) };
if (power.source !== 'charger') { console.error('on battery: plug it in first'); process.exit(1); }
// what everything else here is using, in percent of one core: steady work beside the runs slows all five
// alike, so their spread does not show it (1 January 2027)
const others = (mine) => sh('ps', ['-Ao', 'pid=,pcpu=']).trim().split('\n').map((l) => l.trim().split(/\s+/))
  .filter(([pid]) => Number(pid) !== process.pid && Number(pid) !== mine).reduce((a, [, c]) => a + Number(c.replace(',', '.')), 0);
const calm = (when, mine) => { const c = Math.round(others(mine)); if (c > 100) throw new Error(`other programs used ${c}% of a core ${when}: measure again when they are done`); };
try { calm('before the runs'); } catch (e) { console.error(e.message); process.exit(1); }
const t0 = Date.now();
const srv = spawn(bin, ['-m', file, '--host', '127.0.0.1', '--port', String(port), '-c', '2048', '-np', '1', '-ngl', '999', '--no-webui'], { stdio: 'ignore' });
let gone = false; srv.on('exit', () => { gone = true; });
const url = `http://127.0.0.1:${port}`;
try {
  for (;;) {
    if (gone) throw new Error('llama-server stopped while loading');
    if (Date.now() - t0 > 180_000) throw new Error('loading took over 3 minutes');
    if (await fetch(`${url}/health`).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const load_s = r1((Date.now() - t0) / 1000);
  const ask = async (prompt, n_predict) => {
    const r = await fetch(`${url}/completion`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt, n_predict, ignore_eos: true, cache_prompt: false, temperature: 0 }) });
    if (!r.ok) throw new Error(`completion ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return (await r.json()).timings;
  };
  // 512 ordinary tokens, different in every run so nothing can be reused
  const words = (k) => Array.from({ length: 512 }, (_, i) => 1000 + ((i * 37 + k * 911) % 4000));
  await ask(words(99), 16);
  const read = [], write = [], first = [];
  for (let k = 0; k < reps; k++) {
    const a = await ask(words(k), 128);
    if (a.prompt_n < 500 || a.predicted_n !== 128) throw new Error(`short run: ${a.prompt_n}/${a.predicted_n}`);
    calm(`during run ${k + 1}`, srv.pid);
    read.push(r1(a.prompt_per_second)); write.push(r1(a.predicted_per_second)); first.push(Math.round(a.prompt_ms));
  }
  // a computer in use, or one running out of memory, scatters its runs: such a result is not a measurement
  const spread = (Math.max(...write) - Math.min(...write)) / median(write);
  if (spread > 0.2) throw new Error(`the runs differ by ${Math.round(spread * 100)}% (${write.join(', ')}): close what is open, rest the computer, measure again`);
  // reading can scatter while writing is steady (1 January 2027, 1.7B: 252 to 331): then only the writing is kept
  const steady = (Math.max(...read) - Math.min(...read)) / median(read) <= 0.2;
  const fp = sh('footprint', [String(srv.pid)]).match(/Footprint:\s*([\d.]+)\s*(KB|MB|GB)/i);
  const mb = fp ? Math.round(Number(fp[1]) * { KB: 1 / 1024, MB: 1, GB: 1024 }[fp[2].toUpperCase()]) : null;
  console.log(JSON.stringify({
    date: new Date().toLocaleDateString('sv'), devices: [opt('device')], model: opt('model'), way: 'alone', link: null,
    write_tps: median(write), write_runs: write, read_tps: steady ? median(read) : null, ...(steady ? { read_runs: read } : {}), first_ms: steady ? median(first) : null, load_s,
    // footprint can leave the mapped model file out: less than the file is not the memory it needs
    memory_mb: mb && mb >= fs.statSync(file).size / 1048576 ? mb : null,
    prompt_tokens: 512, reply_tokens: 128, runtime: 'llama.cpp b11157', power, protocol: 'pp512-tg128',
  }));
} catch (e) { console.error(`${path.basename(file)}: ${e.message}`); process.exitCode = 1; } finally { srv.kill('SIGTERM'); }
