'use strict';

// A watch's saved trace (--save-trace <file>) through today's rules in
// shared/deep.cjs, so a changed rule can be checked on a real game again:
//   node test/tools/replay-trace.cjs <file>
const fs = require('node:fs');
const { deepForRun } = require('../../shared/deep.cjs');

const { dump, slow, zeroAt, gamePid, vram, starts = slow.map((f) => zeroAt + f.atS * 1000) } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const startOf = new Map(slow.map((f, i) => [f, starts[i]]));
const vramOf = new Map(slow.map((f, i) => [starts[i] + f.ms, vram[i]]));
const deep = deepForRun(dump, { slow, startOf: (f) => startOf.get(f), gamePid, vramAt: (at) => vramOf.get(at) });
const count = {};
for (const x of deep.byAt) for (const c of x.causes) { const k = `${c.cause} (${c.confidence})`; count[k] = (count[k] || 0) + 1; }
console.log(JSON.stringify(dump.stats));
console.log(`${slow.length} slow frames, ${deep.byAt.length} with a cause, silences of 5 ms or more: ${dump.gap.filter((g) => g.ms >= 5).length}`);
for (const [k, n] of Object.entries(count).sort((a, b) => b[1] - a[1])) console.log(`  ${n}x ${k}`);
