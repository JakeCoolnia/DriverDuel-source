'use strict';

// Compares PNG pairs with Electron's own image decoder (no extra packages):
//   electron test/visual/imgdiff.cjs pairs.json
// pairs.json: [{ a, b, diff }]. Writes [{ name, share, size }] as JSON to
// pairs.json.out: the share of pixels that differ noticeably. Writes a diff image
// (changed pixels in red) for every pair that differs.
const fs = require('node:fs');
const { app, nativeImage } = require('electron');

app.whenReady().then(() => {
  const pairs = JSON.parse(fs.readFileSync(process.argv[process.argv.length - 1], 'utf8'));
  const out = [];
  for (const p of pairs) {
    const a = nativeImage.createFromPath(p.a);
    const b = nativeImage.createFromPath(p.b);
    const sa = a.getSize();
    const sb = b.getSize();
    if (sa.width !== sb.width || sa.height !== sb.height) {
      out.push({ name: p.name, share: 1, size: `${sa.width}x${sa.height} vs ${sb.width}x${sb.height}` });
      continue;
    }
    const ba = a.toBitmap();
    const bb = b.toBitmap();
    const diff = Buffer.from(bb);
    let changed = 0;
    for (let i = 0; i < ba.length; i += 4) {
      const d = Math.max(Math.abs(ba[i] - bb[i]), Math.abs(ba[i + 1] - bb[i + 1]), Math.abs(ba[i + 2] - bb[i + 2]));
      if (d > 40) {
        changed++;
        diff[i] = 0; diff[i + 1] = 0; diff[i + 2] = 255; diff[i + 3] = 255; // BGRA red
      } else {
        diff[i] = diff[i] >> 2; diff[i + 1] = diff[i + 1] >> 2; diff[i + 2] = diff[i + 2] >> 2;
      }
    }
    const share = changed / (ba.length / 4);
    if (changed && p.diff) fs.writeFileSync(p.diff, nativeImage.createFromBitmap(diff, sa).toPNG());
    out.push({ name: p.name, share, size: `${sa.width}x${sa.height}` });
  }
  fs.writeFileSync(`${process.argv[process.argv.length - 1]}.out`, JSON.stringify(out));
  app.exit(0);
});
