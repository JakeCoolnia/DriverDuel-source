'use strict';

// What the Unigine benchmarks print about themselves: their own result (a
// cross-check against PresentMon) and, for Heaven, how long the run was.

// --- Unigine Heaven 4.0 (run with -extern_define PHORONIX) -----------------
// Prints "Phoronix running" when the timed run starts, then
// "Phoronix finished", "Time: 260.491", "Frames: 60486", "FPS: 232.2".
function parseHeavenResult(text) {
  const fps = text.match(/^FPS:\s*([\d.]+)/m);
  const frames = text.match(/^Frames:\s*(\d+)/m);
  const time = text.match(/^Time:\s*([\d.]+)/m);
  if (!fps) return null;
  return { avgFps: Number(fps[1]), frames: frames ? Number(frames[1]) : null, seconds: time ? Number(time[1]) : null };
}

// --- Unigine Superposition (free edition, run straight from superposition.exe)
// Prints "Benchmark running" / "Benchmark stopped", then "Benchmark results:",
// a score line and a base64 block: float32 min, max, average FPS, then a
// scene count, then labelled settings ("Shaders:" "High" ...).
function parseSuperpositionResult(text) {
  const lines = text.split(/\r?\n/);
  const i = lines.findIndex((l) => l.trim() === 'Benchmark results:');
  if (i < 0) return null;
  const score = Number(lines[i + 1]);
  const blob = (lines[i + 2] || '').trim();
  let buf;
  try { buf = Buffer.from(blob, 'base64'); } catch { return null; }
  if (buf.length < 12) return null;
  const out = { score: Number.isFinite(score) ? score : null, minFps: buf.readFloatLE(0), maxFps: buf.readFloatLE(4), avgFps: buf.readFloatLE(8) };
  const ascii = buf.toString('latin1');
  const label = (name) => {
    const at = ascii.indexOf(`${name}:`);
    if (at < 0) return null;
    // Length-prefixed string: 4-byte length, then the text.
    const p = at + name.length + 1;
    if (p + 4 > buf.length) return null;
    const len = buf.readUInt32LE(p);
    return len > 0 && len < 64 ? ascii.slice(p + 4, p + 4 + len) : null;
  };
  out.shaders = label('Shaders');
  out.textures = label('Textures');
  out.render = label('Render');
  out.dof = label('DOF');
  out.motionBlur = label('Motion blur');
  out.resolution = label('Render resolution');
  return out;
}

module.exports = { parseHeavenResult, parseSuperpositionResult };
