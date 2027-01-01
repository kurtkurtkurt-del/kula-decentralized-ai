# atlas

Which model runs on which of our devices, alone or joined, how fast, and how much room it takes.
A static page (Turkish) with its data beside it; every number says whether it was measured or estimated.

| file | what |
|---|---|
| `index.html` | the page: pick devices and a task, compare models, see what is still unmeasured |
| `data/devices.json` | one line per device: real size in mm, the memory it can give (`gives_mb`), memory speed |
| `data/models.json` | one line per model: file size, shape, tasks, our exam (`exam`: right of 30, Turkish right of 15), published Turkish score (`tr_pub`), `rank` (quality order inside its task) |
| `data/runs.json` | one line per measurement; add, never overwrite |
| `sim.js` | kula's planner, generated from `app/src/llm/sim/model.ts` |
| `measure.mjs` | measures one model on this computer: 512 tokens read, 128 written, one warm-up, five runs, the median |
| `check.mjs` | checks the data and `sim.js`; `--write` makes `sim.js` again |

Rules: only a model that really ran goes into `runs.json`, with its date and conditions. Runs that differ by
more than a fifth are measured again, not written down. Nothing that names a person or one single device: this folder is public.
