'use strict';

// The window's chart builders (an ES module, loaded with require()).
const test = require('node:test');
const assert = require('node:assert/strict');
const { niceTicks, barChart, lineChart, SERIES } = require('../renderer/charts.js');

const unescape = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

test('nice ticks: round steps inside the range, and never an endless loop', () => {
  assert.deepEqual(niceTicks(0, 10, 5), [0, 2, 4, 6, 8, 10]);
  assert.deepEqual(niceTicks(203, 238, 4), [210, 220, 230]);
  assert.deepEqual(niceTicks(5, 5), [5]);
  assert.deepEqual(niceTicks(1, 1 + 1e-300), [1]);
  assert.deepEqual(niceTicks(NaN, 3), [NaN]);
});

const groups = () => [
  { label: '<img src=x onerror=alert(1)>', sub: '3 runs', bars: [{ value: 324, color: '#9dc8f7' }, { value: 231, color: '#338ced' }, { value: 160, color: '#1757ac' }], note: '+12.2% 1% low', noteClass: 'up', tip: ['614.09', 'Average: 324 FPS'] },
  { label: '610.47', sub: 'baseline', strong: true, bars: [{ value: 318, color: '#9dc8f7' }, { value: 206, color: '#338ced' }, { value: NaN, color: '#1757ac' }], note: 'baseline', tip: ['610.47'] },
];

test('bar chart: bars start at zero and are sized by value; labels escaped; baseline in bold', () => {
  const html = barChart({ groups: groups(), legend: [{ name: 'Average', color: '#9dc8f7' }, { name: '1% low', color: '#338ced' }], ref: { value: 206, label: 'baseline 1% low 206' } });
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;img'));
  assert.match(html, /class="label strong"[^>]*>610\.47</);
  // Five bars (the missing 0.1% low says so instead of drawing one).
  const bars = [...html.matchAll(/<path d="M([\d.]+),[\d.]+h([\d.-]+)/g)].map((m) => ({ x: +m[1], w: +m[2] }));
  assert.equal(bars.length, 5);
  assert.match(html, /no result/);
  // Every bar starts at the same zero line, and length follows value.
  assert.ok(bars.every((b) => b.x === bars[0].x));
  assert.ok(bars[0].w > bars[1].w && bars[1].w > bars[2].w);
  // Axis starts at 0 and reaches past the biggest value.
  assert.match(html, />0<\/text>/);
  assert.match(html, />400<\/text>/);
  // The baseline line, the note and the legend.
  assert.equal((html.match(/class="ref dashed"/g) || []).length, 1);
  assert.match(html, /class="note up"[^>]*>\+12\.2% 1% low</);
  assert.match(html, /class="legend"/);
  // Hover text is per group, escaped JSON.
  const tips = [...html.matchAll(/data-tip="([^"]*)"/g)].map((m) => JSON.parse(unescape(m[1])));
  assert.deepEqual(tips[0], ['614.09', 'Average: 324 FPS']);
});

test('bar chart: nothing to chart says so; one series has no legend', () => {
  assert.match(barChart({ groups: [{ label: 'x', bars: [{ value: NaN, color: '#000' }] }] }), /No results/);
  assert.doesNotMatch(barChart({ groups: groups(), legend: [{ name: 'only', color: '#000' }] }), /class="legend"/);
});

test('line chart: FPS axis from zero, level lines in the series colour, labels pushed apart', () => {
  assert.match(lineChart({ series: [{ name: 'a', x: [], y: [] }] }), /No frame data/);
  const html = lineChart({
    series: [{ name: 'a', x: [1, 2, 3], y: [240, 236, 242], slowMs: [6, 9, 5] }, { name: 'b', x: [1, 2, 3], y: [238, 239, 237] }],
    hrefs: [{ y: 171, series: 0, label: '1% low 171' }, { y: 170, series: 1, label: '1% low 170' }],
  });
  assert.match(html, /class="legend"/);
  assert.match(html, /1% low of each run/);
  assert.equal((html.match(/<polyline/g) || []).length, 2);
  const data = JSON.parse(unescape(html.match(/data-chart="([^"]*)"/)[1]));
  assert.equal(data.yMin, 0);
  assert.ok(data.yMax >= 242);
  assert.deepEqual(data.series[0].slowMs, [6, 9, 5]);
  // Each level line wears its series colour, and the two labels don't overlap.
  assert.ok(html.includes(`style="stroke:${SERIES[0]}" class="level"`));
  assert.ok(html.includes(`style="stroke:${SERIES[1]}" class="level"`));
  const ys = [...html.matchAll(/<text x="[\d.]+" y="([\d.]+)" class="val">1% low/g)].map((m) => +m[1]);
  assert.equal(ys.length, 2);
  assert.ok(Math.abs(ys[0] - ys[1]) >= 13);
});

test('line chart: one series has no legend box (the heading names it)', () => {
  assert.doesNotMatch(lineChart({ series: [{ name: 'a', x: [0, 1], y: [5, 6] }] }), /class="legend"/);
});
