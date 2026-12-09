'use strict';

// Per-benchmark settings: what each one runs with, and that results with
// different settings are kept apart (default settings keep the old names).

const test = require('node:test');
const assert = require('node:assert/strict');
const { getBenchmark, runPlan, settingsSummary, normalizeBenchSettings, superpositionMismatch, BENCHMARKS, benchSets, testItems, keyToItem } = require('../main/benchmarks.cjs');

const base = { width: 2560, height: 1440 };
const plan = (id, settings) => runPlan(getBenchmark(id), { ...base, benchSettings: settings ? { [id]: settings } : {} });
const argAfter = (args, flag) => args[args.indexOf(flag) + 1];

test('default settings keep the results names and keys from before', () => {
  for (const b of BENCHMARKS) {
    const p = plan(b.id);
    assert.equal(p.key, `${b.id}@2560x1440`);
    assert.equal(p.label, `${b.name} · 2560×1440`);
  }
});

test('changed settings go into the key and the name, so they are never compared with the defaults', () => {
  const p = plan('heaven', { api: 'opengl', quality: 'HIGH' });
  assert.equal(p.key, 'heaven@2560x1440~api=opengl,quality=HIGH');
  assert.equal(p.label, 'Unigine Heaven 4.0 · 2560×1440 · OpenGL · High quality');
  assert.equal(plan('furmark-gl', { msaa: '4' }).label, 'FurMark 2 (OpenGL) · 2560×1440 · 4× MSAA');
});

test('a benchmark resolution overrides the test resolution', () => {
  const p = plan('furmark-vk', { res: '1920x1080' });
  assert.deepEqual([p.width, p.height, p.key], [1920, 1080, 'furmark-vk@1920x1080']);
});

test('unknown values fall back to the default', () => {
  const p = plan('superposition', { shaders: '9', bogus: 'x' });
  assert.equal(p.key, 'superposition@2560x1440');
});

test('only known, non-default settings are saved', () => {
  assert.deepEqual(normalizeBenchSettings({ heaven: { api: 'opengl', quality: 'ULTRA', bogus: 1 }, nope: {} }), { heaven: [{ api: 'opengl' }] });
  assert.deepEqual(normalizeBenchSettings(null), {});
  assert.deepEqual(normalizeBenchSettings({ heaven: 'x' }), {});
});

test('FurMark gets the MSAA, VRAM and DXT5 options only when asked for', () => {
  const b = getBenchmark('furmark-gl');
  const plain = b.buildArgs({ width: 1, height: 1, durationS: 60, opts: plan('furmark-gl').opts });
  assert.ok(!plain.includes('--msaa') && !plain.includes('--furmark-vram-test-gb') && !plain.includes('--furmark-dxt5'));
  const args = b.buildArgs({ width: 1, height: 1, durationS: 60, opts: plan('furmark-gl', { msaa: '8', vram: '4', dxt5: 'on' }).opts });
  assert.equal(argAfter(args, '--msaa'), '8');
  assert.equal(argAfter(args, '--furmark-vram-test-gb'), '4');
  assert.ok(args.includes('--furmark-dxt5'));
  assert.ok(!getBenchmark('furmark-vk').options.some((o) => o.key === 'dxt5'), 'DXT5 is OpenGL only');
});

test('Heaven passes the API, quality, tessellation and AA it was given', () => {
  const b = getBenchmark('heaven');
  const def = b.buildArgs({ width: 1, height: 1, opts: plan('heaven').opts });
  assert.equal(argAfter(def, '-video_app'), 'direct3d11');
  assert.equal(argAfter(def, '-video_multisample'), '3');
  assert.match(argAfter(def, '-extern_define'), /^PHORONIX,RELEASE,QUALITY_ULTRA,TESSELLATION_EXTREME$/);
  const opts = plan('heaven', { api: 'opengl', quality: 'LOW', tess: 'DISABLED', aa: '0' }).opts;
  const args = b.buildArgs({ width: 1, height: 1, opts });
  assert.equal(argAfter(args, '-video_app'), 'opengl');
  assert.equal(argAfter(args, '-video_multisample'), '0');
  assert.match(argAfter(args, '-extern_define'), /QUALITY_LOW,TESSELLATION_DISABLED$/);
  assert.match(argAfter(b.stressArgs({ width: 1, height: 1, opts }), '-extern_define'), /^RELEASE,QUALITY_LOW/);
});

test('Superposition passes its settings and warns when it ran with something else', () => {
  const b = getBenchmark('superposition');
  const opts = plan('superposition', { api: 'opengl', shaders: '1', textures: '0', dof: 'off', mblur: 'off' }).opts;
  const args = b.buildArgs({ width: 1, height: 1, opts });
  assert.deepEqual(['-video_app', '-shaders_quality', '-textures_quality', '-dof', '-motion_blur'].map((f) => argAfter(args, f)), ['opengl', '1', '0', '0', '0']);
  const ran = { render: 'DirectX', shaders: 'Extreme', textures: 'high', dof: 'enabled', motionBlur: 'enabled' };
  assert.equal(b.settingsCheck(ran, {}), null);
  assert.equal(superpositionMismatch({ ...ran, shaders: 'Medium' }, {}), 'Superposition ran with Medium shaders (asked for Extreme), so the results may not match the settings in their name.');
  assert.match(superpositionMismatch(ran, opts), /API DirectX \(asked for OpenGL\).*depth of field enabled.*motion blur enabled/);
});

test('the summary lists every setting in words', () => {
  const b = getBenchmark('heaven');
  assert.equal(settingsSummary(b, plan('heaven').opts), 'API: DirectX 11 · Quality: Ultra · Tessellation: Extreme · Anti-aliasing: 8×');
});

test('several sets per benchmark: at most 4, a lone default set not saved, repeats run once', () => {
  assert.deepEqual(normalizeBenchSettings({ superposition: [{}, { shaders: '1' }, { shaders: '1', bogus: 2 }] }), { superposition: [{}, { shaders: '1' }, { shaders: '1' }] });
  assert.equal(testItems(['superposition'], { ...base, benchSettings: { superposition: [{}, { shaders: '1' }, { shaders: '1' }] } }).length, 2);
  assert.equal(testItems(['heaven'], { ...base, benchSettings: { heaven: [{}, { res: '2560x1440' }] } }).length, 1, 'the test resolution picked by name');
  assert.deepEqual(normalizeBenchSettings({ heaven: [{}] }), {});
  assert.deepEqual(normalizeBenchSettings({ heaven: [{}, { api: 'opengl' }, { api: 'direct3d9' }, { quality: 'LOW' }, { quality: 'HIGH' }] }).heaven.length, 4);
  // Older saves held one set.
  assert.deepEqual(benchSets(getBenchmark('heaven'), { benchSettings: { heaven: { api: 'opengl' } } }), [{ api: 'opengl' }]);
  assert.deepEqual(benchSets(getBenchmark('heaven'), {}), [{}]);
});

test('a test runs each benchmark once per set, each saved under its own name', () => {
  const s = { ...base, benchSettings: { superposition: [{}, { shaders: '1' }] } };
  const items = testItems(['superposition', 'furmark-gl'], s);
  const keys = items.map((it) => runPlan(getBenchmark(it.id), s, it.set).key);
  assert.deepEqual(keys, ['superposition@2560x1440', 'superposition@2560x1440~shaders=1', 'furmark-gl@2560x1440']);
});

test('a results key turns back into exactly the item that made it (Retest)', () => {
  for (const key of ['heaven@1920x1080~api=opengl,quality=HIGH', 'furmark-gl@2560x1440~msaa=4', 'superposition@3840x2160', 'furmark-vk@1920x1080']) {
    const it = keyToItem(key);
    assert.ok(it, key);
    assert.equal(runPlan(getBenchmark(it.id), { width: it.width, height: it.height }, it.set).key, key);
  }
  assert.equal(keyToItem('heaven@2560x1440~api=vulkan'), null, 'unknown choice');
  assert.equal(keyToItem('nope@2560x1440'), null);
  assert.equal(keyToItem('heaven'), null);
  // Retest keeps the result's own resolution, whatever the test resolution is now.
  const it = keyToItem('furmark-vk@1920x1080');
  const [item] = testItems([it], { width: 3840, height: 2160 });
  assert.deepEqual([item.width, item.height], [1920, 1080]);
});
