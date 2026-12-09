// Draws the app icon (also the sidebar's logo) at every Windows icon size and
// writes build/icon.ico (PNG-compressed entries) and build/icon.png.
//   npx electron build/make-icon.cjs
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];

// Two frame-time traces crossing like duelling blades: blue (the driver
// being tested) over orange (the baseline), the colours the charts use. Small
// sizes draw a plain X so the lines stay crisp; big ones get the full traces,
// a faint grid and a dot where each run ends.
const BLUE = [[22, 90], [42, 68], [58, 76], [78, 42], [98, 28]];
const ORANGE = [[22, 30], [40, 46], [56, 38], [76, 74], [98, 92]];
const BLUE_SMALL = [[26, 92], [94, 28]];
const ORANGE_SMALL = [[26, 28], [94, 92]];

const draw = (size) => `(() => {
  const S = ${size}, k = S / 120, small = S <= 24;
  const c = document.createElement('canvas'); c.width = c.height = S;
  const g = c.getContext('2d');
  const r = S * 0.22;
  const bg = g.createLinearGradient(0, 0, 0, S);
  bg.addColorStop(0, '#1b2430'); bg.addColorStop(1, '#0c1015');
  g.fillStyle = bg; g.beginPath(); g.roundRect(0, 0, S, S, r); g.fill();
  const edge = Math.max(1, S / 64);
  g.strokeStyle = 'rgba(255,255,255,0.10)'; g.lineWidth = edge;
  g.beginPath(); g.roundRect(edge / 2, edge / 2, S - edge, S - edge, r - edge / 2); g.stroke();
  if (S >= 48) {
    g.strokeStyle = 'rgba(255,255,255,0.06)'; g.lineWidth = Math.max(1, S / 128);
    for (const y of [40, 60, 80]) { g.beginPath(); g.moveTo(18 * k, y * k); g.lineTo(102 * k, y * k); g.stroke(); }
  }
  const w = small ? Math.max(2, S * 0.13) : Math.max(2, S * 0.072);
  const line = (pts, color, width) => {
    g.strokeStyle = color; g.lineWidth = width; g.lineCap = 'round'; g.lineJoin = 'round';
    g.beginPath(); pts.forEach(([x, y], i) => (i ? g.lineTo(x * k, y * k) : g.moveTo(x * k, y * k))); g.stroke();
  };
  const blue = ${JSON.stringify(BLUE)}, orange = ${JSON.stringify(ORANGE)};
  const pts = small ? [${JSON.stringify(BLUE_SMALL)}, ${JSON.stringify(ORANGE_SMALL)}] : [blue, orange];
  line(pts[1], '#f47230', w);
  if (!small) line(pts[0], '#10151b', w * 2.1); // a gap where blue crosses over
  line(pts[0], '#4fb3ff', w);
  if (S >= 48) for (const [p, col] of [[blue.at(-1), '#4fb3ff'], [orange.at(-1), '#f47230']]) {
    g.fillStyle = col; g.beginPath(); g.arc(p[0] * k, p[1] * k, w * 0.95, 0, Math.PI * 2); g.fill();
  }
  return c.toDataURL('image/png');
})()`;

function ico(pngs) {
  const head = Buffer.alloc(6 + 16 * pngs.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2); // icon
  head.writeUInt16LE(pngs.length, 4);
  let offset = head.length;
  pngs.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, e);
    head.writeUInt8(size >= 256 ? 0 : size, e + 1);
    head.writeUInt8(0, e + 2);
    head.writeUInt8(0, e + 3);
    head.writeUInt16LE(1, e + 4); // planes
    head.writeUInt16LE(32, e + 6); // bits per pixel
    head.writeUInt32LE(data.length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...pngs.map((p) => p.data)]);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false });
  await win.loadURL('data:text/html,<html><body></body></html>');
  const pngs = [];
  for (const size of SIZES) {
    const url = await win.webContents.executeJavaScript(draw(size));
    pngs.push({ size, data: Buffer.from(url.split(',')[1], 'base64') });
  }
  fs.writeFileSync(path.join(__dirname, 'icon.ico'), ico(pngs));
  fs.writeFileSync(path.join(__dirname, 'icon.png'), pngs.at(-1).data);
  console.log(`icon.ico: ${pngs.length} sizes`);
  app.quit();
});
