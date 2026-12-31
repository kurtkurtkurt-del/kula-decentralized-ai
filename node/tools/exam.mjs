// kula's own small exam: 30 short questions, half Turkish and half English, each with an answer a
// program can check. It says how a model file does on this computer, with the settings kula's chat uses
// (api.ts: top_k 40, min_p 0.05, repeat_penalty 1.1), temperature 0 and thinking off.
//
//   node tools/exam.mjs <model.gguf> [more.gguf …] [--think] [--json] [-v]
//
// One model at a time, on 127.0.0.1. 30 questions are few: a difference of two or three is no difference.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const low = (s) => s.toLocaleLowerCase('tr').replace(/i̇/g, 'i').replace(/ı/g, 'i');
const has = (...xs) => (a) => xs.some((x) => low(a).includes(low(x)));
// the number the answer ends on: thousands separators off, a decimal comma read as a point
const lastNum = (a) => { const m = a.replace(/(\d)[.,\s](?=\d{3}(?!\d))/g, '$1').match(/-?\d+(?:[.,]\d+)?/g); return m ? Number(m.at(-1).replace(',', '.')) : NaN; };
const num = (n) => (a) => lastNum(a) === n;
const words = (a) => a.trim().split(/\s+/).filter(Boolean).length;
const lines = (a) => a.trim().split('\n').map((l) => l.trim()).filter(Boolean);
const only = (re) => (a) => re.test(low(a).trim().replace(/[."'*`]/g, ''));
// one short sentence that names the answer and none of the wrong ones: only "following" questions judge the form
const names = (yes, ...no) => (a) => { const w = low(a).split(/[^\p{L}\p{N}]+/u); return words(a) <= 12 && w.includes(low(yes)) && !no.some((x) => w.includes(low(x))); };
const json = (f) => (a) => { try { return f(JSON.parse(a.replace(/^[^{[]*/, '').replace(/[^}\]]*$/, ''))); } catch { return false; } };

export const QUESTIONS = [
  // Turkish: facts
  ['tr', 'bilgi', 'Türkiye\'nin başkenti neresidir? Tek kelimeyle cevap ver.', has('ankara')],
  ['tr', 'bilgi', 'Suyun kimyasal formülü nedir? Yalnız formülü yaz.', (a) => /h\s*(2|₂)\s*o/i.test(a)],
  ['tr', 'bilgi', 'İstanbul Boğazı hangi iki denizi birbirine bağlar?', (a) => has('karadeniz')(a) && has('marmara')(a)],
  ['tr', 'bilgi', '"İnce Memed" romanının yazarı kimdir?', has('yaşar kemal')],
  ['tr', 'bilgi', 'Bir yılda kaç mevsim vardır ve hangileridir?', (a) => ['yaz', 'sonbahar', 'kış'].every((x) => has(x)(a)) && /(^|[^\p{L}])(ilk)?bahar/u.test(low(a)) && !/(?<!\d)(?!4\D)\d+\W*mevsim/.test(low(a))],
  // Turkish: language
  ['tr', 'dil', '"Geniş" kelimesinin zıt anlamlısı nedir? Tek kelimeyle cevap ver.', names('dar')],
  ['tr', 'dil', 'Şu cümleyi İngilizceye çevir, yalnız çeviriyi yaz: "Kedi masanın altında uyuyor."', (a) => /cat/i.test(a) && /sleep/i.test(a) && /under/i.test(a)],
  ['tr', 'dil', 'Şu cümledeki yazım yanlışını düzelt, yalnız cümlenin doğrusunu yaz: "Yarın okula gelicem."', has('geleceğim')],
  ['tr', 'dil', '"Kitaplarımızdan" kelimesinin kökü nedir? Tek kelimeyle cevap ver.', names('kitap')],
  // Turkish: following
  ['tr', 'talimat', 'Üç meyve adı yaz. Her satırda bir tane olsun, başka hiçbir şey yazma.', (a) => lines(a).length === 3 && lines(a).every((l) => words(l) <= 3)],
  ['tr', 'talimat', 'Yalnız "tamam" yaz, başka hiçbir şey yazma.', only(/^tamam$/)],
  // Turkish: reasoning
  ['tr', 'akıl', 'Ali\'nin 12 elması var. 5 tanesini Ayşe\'ye verdi, sonra 3 elma daha aldı. Kaç elması oldu? Yalnız sayıyı yaz.', num(10)],
  ['tr', 'akıl', 'Bir tren saatte 80 km hızla 2,5 saat giderse kaç km yol alır? Yalnız sayıyı yaz.', num(200)],
  ['tr', 'akıl', 'Bugün çarşamba. 10 gün sonra hangi gün? Tek kelimeyle cevap ver.', names('cumartesi', 'pazartesi', 'salı', 'perşembe', 'cuma', 'pazar')],
  ['tr', 'okuma', 'Metin: "Elif pazartesi Ankara\'ya, perşembe İzmir\'e gitti. Kardeşi Can hep evde kaldı." Soru: Perşembe günü İzmir\'e giden kim? Tek kelimeyle cevap ver.', names('elif', 'can')],
  // English: facts
  ['en', 'facts', 'Which planet is known as the Red Planet? One word.', has('mars')],
  ['en', 'facts', 'Who wrote "Pride and Prejudice"?', has('austen')],
  ['en', 'facts', 'What is the largest ocean on Earth? Answer in one or two words.', has('pacific')],
  ['en', 'facts', 'In which year did World War II end? Only the year.', num(1945)],
  // English: following
  ['en', 'following', 'Answer with JSON only: an object with "name" set to "kula" and "ok" set to true.', json((o) => o.name === 'kula' && o.ok === true)],
  ['en', 'following', 'List the numbers from 1 to 5 separated by commas, nothing else.', only(/^1,\s*2,\s*3,\s*4,\s*5$/)],
  ['en', 'following', 'Write the word "banana" in capital letters. Only the word.', (a) => a.trim().replace(/[."*`]/g, '') === 'BANANA'],
  // English: reasoning
  ['en', 'reasoning', 'What is 17 * 23? Only the number.', num(391)],
  ['en', 'reasoning', 'A shirt costs 40 dollars and is 25% off. What is the new price in dollars? Only the number.', num(30)],
  ['en', 'reasoning', 'Tom is taller than Sam. Sam is taller than Ann. Who is the shortest? One word.', names('ann', 'tom', 'sam')],
  ['en', 'reasoning', 'If all bloops are razzies and all razzies are lazzies, are all bloops lazzies? Answer yes or no.', only(/^yes\b/)],
  ['en', 'reasoning', 'What number comes next: 2, 6, 12, 20, 30? Only the number.', num(42)],
  // English: code and reading
  ['en', 'code', 'What does this Python print? print(len("hello") * 2) Only the output.', num(10)],
  ['en', 'code', 'Write a JavaScript arrow function named add that returns the sum of a and b. Only the code.', (a) => { try { return new Function(`${a.replace(/```\w*/g, '')}; return add(2, 3) === 5 && add(-1, 1) === 0;`)() === true; } catch { return false; } }],
  ['en', 'reading', 'Text: "The meeting moved from Tuesday at 3 pm to Friday at 10 am because Mia was ill." Question: at what time is the meeting now? Only the time.', (a) => /\b10\b/.test(a) && !/\b3\b/.test(a)],
];

async function exam(file, { think, verbose, bin }) {
  const port = await new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
  const p = spawn(bin, ['--host', '127.0.0.1', '--port', String(port), '-m', file, '-c', '4096', '--jinja'], { stdio: 'ignore' });
  let gone = false;
  p.on('exit', () => { gone = true; });
  const kill = () => p.kill('SIGKILL');
  process.once('exit', kill);
  try {
    for (const end = Date.now() + 120_000; ;) {
      if (gone || Date.now() > end) throw new Error('llama-server did not start');
      if (await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    const rows = [];
    let tokens = 0, ms = 0;
    for (const [lang, kind, q, ok] of QUESTIONS) {
      const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: q }], temperature: 0, top_p: 0.95, top_k: 40, min_p: 0.05, repeat_penalty: 1.1, max_tokens: think ? 2048 : 256, ...(think ? {} : { chat_template_kwargs: { enable_thinking: false } }) }) });
      const o = await r.json();
      if (!r.ok) throw new Error(o?.error?.message ?? `http ${r.status}`);
      const said = String(o.choices[0].message.content ?? '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim();
      tokens += o.timings?.predicted_n ?? 0; ms += o.timings?.predicted_ms ?? 0;
      const right = said !== '' && !!ok(said);
      rows.push({ lang, kind, right, q, said });
      if (verbose) console.error(`${right ? '✓' : '✗'} ${q.slice(0, 60)} → ${said.replace(/\s+/g, ' ').slice(0, 90)}`);
    }
    const n = (f) => rows.filter((x) => f(x) && x.right).length;
    return { model: path.basename(file), right: n(() => true), of: rows.length, tr: n((x) => x.lang === 'tr'), en: n((x) => x.lang === 'en'), tps: ms ? Math.round((tokens / ms) * 10000) / 10 : null, wrong: rows.filter((x) => !x.right).map(({ q, said }) => ({ q, said: said.slice(0, 600) })) };
  } finally { process.off('exit', kill); if (!gone) { kill(); await new Promise((r) => p.once('exit', r)); } }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const files = args.filter((a) => !a.startsWith('-'));
  const dir = process.env.KULA_LLAMA_DIR ?? ['build/bin', 'bin'].map((d) => path.join(os.homedir(), '.kula-node', 'llama-b11157', d)).find((d) => fs.existsSync(d)) ?? '';
  const bin = path.join(dir, 'llama-server');
  if (!files.length || !fs.existsSync(bin)) { console.error(files.length ? 'llama.cpp is not set up here (kula-node setup)' : 'usage: node tools/exam.mjs <model.gguf> … [--think] [--json] [-v]'); process.exit(2); }
  let bad = 0;
  for (const f of files) {
    try {
      const r = await exam(f, { think: args.includes('--think'), verbose: args.includes('-v'), bin });
      console.log(args.includes('--json') ? JSON.stringify(r) : `${r.model}: ${r.right} of ${r.of} (Turkish ${r.tr} of 15, English ${r.en} of 15), ${r.tps} tok/s`);
    } catch (e) { bad = 1; console.log(`${path.basename(f)}: not measured, ${e.message}`); }
  }
  process.exit(bad);
}
