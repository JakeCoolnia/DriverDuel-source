'use strict';
// The whole test's time-left estimate (shared/eta.cjs, runner planEta).
const test = require('node:test');
const assert = require('node:assert/strict');
const { Eta } = require('../shared/eta.cjs');
const { Runner, DEFAULTS } = require('../main/runner.cjs');
const { getBenchmark, estimateMinutes, warmupMinutes } = require('../main/benchmarks.cjs');

const S = 1000;

test('time left: planned steps add up, and the running step counts down', () => {
  const eta = new Eta(0);
  eta.add({ group: 0, kind: 'fm', fixedS: 30, extraS: 12 });
  eta.add({ group: 0, kind: 'fm', fixedS: 60, extraS: 12 }, { template: true });
  eta.add({ group: 1, kind: 'heaven', fixedS: 0, extraS: 283 });
  assert.equal(eta.leftS(0), 42 + 72 + 283);
  eta.begin(0, 0);
  assert.equal(eta.leftS(10 * S), 32 + 72 + 283);
  // A step that runs over its estimate counts as nearly done, never negative.
  assert.equal(eta.leftS(100 * S), 72 + 283);
  assert.deepEqual(eta.snapshot(10 * S), { startedAt: 0, endAt: 10 * S + (32 + 72 + 283) * S });
});

test('time left: a finished step teaches the rest of its kind', () => {
  const eta = new Eta(0);
  eta.add({ group: 0, kind: 'fm', fixedS: 30, extraS: 12 });
  eta.add({ group: 0, kind: 'fm', fixedS: 60, extraS: 12 }, { template: true });
  eta.add({ group: 0, kind: 'fm', fixedS: 60, extraS: 12 });
  eta.add({ group: 1, kind: 'heaven', fixedS: 0, extraS: 283 });
  eta.begin(0, 0);
  eta.end(50 * S); // the warm-up took 50 s: 30 s run + 20 s around it
  assert.equal(eta.leftS(50 * S), 80 + 80 + 283);
  // Heaven's own guess stays until a Heaven step has finished.
  eta.begin(0, 50 * S);
  eta.begin(0, 130 * S); // beginning the next step ends the one before
  eta.begin(1, 210 * S);
  eta.end(410 * S);
  assert.equal(eta.leftS(410 * S), 0);
  assert.equal(eta.learned.get('heaven'), 200);
});

test('time left: another run of a benchmark adds a step, a skipped one drops its steps', () => {
  const eta = new Eta(0);
  eta.add({ group: 0, kind: 'fm', fixedS: 60, extraS: 12 }, { template: true });
  eta.add({ group: 1, kind: 'sp', fixedS: 0, extraS: 203 });
  eta.add({ group: 1, kind: 'sp', fixedS: 0, extraS: 203 });
  eta.begin(0, 0);
  eta.end(72 * S);
  // Noisy: one more run than planned.
  eta.begin(0, 72 * S);
  assert.equal(eta.leftS(72 * S), 72 + 203 + 203);
  eta.end(144 * S);
  eta.drop(0);
  // Superposition is skipped after its first try.
  eta.begin(1, 144 * S);
  eta.end(150 * S);
  eta.drop(1);
  assert.equal(eta.leftS(150 * S), 0);
  // A group with no steps left and no template adds nothing.
  eta.begin(7, 150 * S);
  assert.equal(eta.current, null);
});

test('time left: the plan for a test matches the estimate shown before it starts', () => {
  const r = new Runner({ db: null, tools: {} });
  const s = { ...DEFAULTS };
  const benches = ['furmark-gl', 'heaven', 'superposition'].map(getBenchmark);
  const eta = r.planEta(benches, s, 600);
  // One warm-up per test, before the first benchmark.
  // FurMark: 30 s warm-up + 3 × 60 s, 12 s around each (5 s rest + 7 s).
  // Heaven: 3 × (15 s rest + 268 s). Superposition: 3 × (15 s + 188 s).
  // Each FurMark run is also 12 s longer, so the whole set length counts after the detected start.
  const fm = 54 + 3 * 84;
  assert.equal(eta.pending.filter((p) => p.group === 0).reduce((t, p) => t + eta.estimateS(p), 0), fm);
  assert.equal(eta.pending.filter((p) => p.group === 1).reduce((t, p) => t + eta.estimateS(p), 0), 3 * 283);
  assert.equal(eta.pending.filter((p) => p.group === 2).reduce((t, p) => t + eta.estimateS(p), 0), 3 * 203);
  // Two FurMark stress legs of 10 min, 15 s around each.
  assert.equal(eta.pending.filter((p) => p.group === 'stress').reduce((t, p) => t + eta.estimateS(p), 0), 2 * 615);
  for (const [i, b] of benches.entries()) {
    const planned = eta.pending.filter((p) => p.group === i).reduce((t, p) => t + eta.estimateS(p), 0);
    assert.equal(Math.round((estimateMinutes(b, s) + (i === 0 ? warmupMinutes(b, s) : 0)) * 60), planned, b.id);
  }
});

test('time left: progress updates carry it only while a test runs', () => {
  const r = new Runner({ db: null, tools: {} });
  const seen = [];
  r.on('progress', (p) => seen.push(p));
  r.progress({ phase: 'x' });
  r.eta = r.planEta([getBenchmark('furmark-gl')], { ...DEFAULTS }, 0);
  r.etaStep('begin', 0);
  r.etaStep('end');
  r.etaStep('drop', 0);
  assert.equal(seen[0].eta, undefined);
  assert.deepEqual(seen.slice(1).map((p) => p.phase), ['eta', 'eta', 'eta']);
  assert.ok(seen[1].eta.endAt > seen[1].at);
  assert.ok(Math.abs(seen[3].eta.endAt - seen[3].at) <= 1);
});
