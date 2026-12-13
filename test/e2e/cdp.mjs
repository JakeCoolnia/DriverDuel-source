// Starts a separate copy of the app on its own temporary data folder (your
// real results are never touched) and drives it over the Chrome DevTools
// Protocol: the window (renderer) and, with --inspect, the main process.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const root = path.resolve(here, '..', '..');
export const electronPath = createRequire(import.meta.url)('electron');
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) reject(new Error(`${m.error.message}`));
        else resolve(m.result);
      } else if (m.method) {
        for (const l of this.listeners) l(m);
      }
    });
  }

  open() {
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const i = ++this.id;
      this.pending.set(i, { resolve, reject });
      this.ws.send(JSON.stringify({ id: i, method, params }));
    });
  }

  on(fn) { this.listeners.push(fn); }

  // Runs code in the page (async allowed) and returns its value.
  async eval(code) {
    const r = await this.send('Runtime.evaluate', { expression: `(async () => { ${code} })()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }

  close() { try { this.ws.close(); } catch { /* gone */ } }
}

async function targets(port) {
  return (await fetch(`http://127.0.0.1:${port}/json`)).json();
}

/**
 * Launch the app. Returns { page, main?, proc, errors, close }.
 * opts.inspect: also attach to the main process (for its memory).
 */
export async function launch(dataDir, { port = 9341, inspect = 0, args = [], env = {} } = {}) {
  // Desktop shortcuts go in the test's own folder, never on your desktop, and
  // "Test finished" notifications go to a file in it, never to Windows.
  // The window counts as visible even when something covers it (a video playing
  // full screen on this PC), so timers that only run while it's shown still run.
  const visible = ['--disable-features=CalculateNativeWinOcclusion', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'];
  const notify = args.includes('--notify-log') ? [] : ['--notify-log', path.join(dataDir, 'notify.jsonl')];
  const argv = ['.', `--remote-debugging-port=${port}`, ...visible, '--data-dir', dataDir, '--desktop-dir', path.join(dataDir, 'desktop'), ...notify, ...args];
  if (inspect) argv.unshift(`--inspect=${inspect}`);
  const proc = spawn(electronPath, argv, { cwd: root, env: { ...process.env, ...env }, stdio: 'ignore' });
  const started = Date.now();
  let target;
  for (let i = 0; i < 120 && !target; i++) {
    try { target = (await targets(port)).find((t) => t.type === 'page'); } catch { /* starting */ }
    if (!target) await wait(250);
  }
  if (!target) { proc.kill(); throw new Error('The app didn’t start.'); }
  const page = new Cdp(target.webSocketDebuggerUrl);
  await page.open();
  const errors = [];
  page.on((m) => {
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(m.params.entry.text);
  });
  await page.send('Runtime.enable');
  await page.send('Log.enable');
  await page.send('Performance.enable');
  let main = null;
  if (inspect) {
    for (let i = 0; i < 40 && !main; i++) {
      try {
        const t = (await targets(inspect))[0];
        if (t) { main = new Cdp(t.webSocketDebuggerUrl); await main.open(); await main.send('Runtime.enable'); }
      } catch { main = null; await wait(250); }
    }
  }
  const close = async () => {
    page.close();
    if (main) main.close();
    proc.kill();
    await wait(1200);
  };
  return { page, main, proc, errors, started, close };
}

// Wait until code returns something truthy.
export async function until(page, code, ms = 15000, what = code) {
  const end = Date.now() + ms;
  let v;
  while (Date.now() < end) {
    try { v = await page.eval(code); } catch { v = null; }
    if (v) return v;
    await wait(100);
  }
  throw new Error(`Timed out waiting for: ${what}`);
}

// Renderer memory after a full garbage collection.
export async function measure(page) {
  await page.send('HeapProfiler.collectGarbage');
  await page.send('HeapProfiler.collectGarbage');
  const dom = await page.send('Memory.getDOMCounters');
  const metrics = await page.send('Performance.getMetrics');
  const heap = metrics.metrics.find((x) => x.name === 'JSHeapUsedSize').value;
  return { heapMB: heap / 1048576, nodes: dom.nodes, listeners: dom.jsEventListeners, documents: dom.documents };
}

export async function mainMemory(main) {
  if (!main) return null;
  await main.send('HeapProfiler.collectGarbage');
  const r = await main.send('Runtime.evaluate', { expression: 'JSON.stringify(process.memoryUsage())', returnByValue: true });
  const m = JSON.parse(r.result.value);
  return { heapMB: m.heapUsed / 1048576, rssMB: m.rss / 1048576, externalMB: m.external / 1048576 };
}

export async function screenshot(page) {
  const r = await page.send('Page.captureScreenshot', { format: 'png' });
  return Buffer.from(r.data, 'base64');
}

// A tiny check runner that prints each result.
export function checker(name) {
  let failed = 0;
  let passed = 0;
  return {
    async check(label, fn) {
      try {
        await fn();
        passed++;
        console.log(`  ✓ ${label}`);
      } catch (e) {
        failed++;
        console.log(`  ✕ ${label}: ${e.message}`);
      }
    },
    done() {
      console.log(`${name}: ${passed} passed, ${failed} failed`);
      return failed;
    },
  };
}
