// The Introduction page (1.1.0): how to use DriverDuel, step by step. The names
// in bold are the ones on the pages themselves (test/e2e/v110.mjs checks them).
// Loaded the first time the page opens (app.js showPage).
import { state, esc, showPage, weightsText } from './app.js';

const steps = (list) => `<ol class="steps">${list.map((s) => `<li>${s}</li>`).join('')}</ol>`;
const goTo = (page, label) => `<button class="btn" data-intro-goto="${page}">${label}</button>`;

export function renderIntro() {
  const el = document.querySelector('#page-intro');
  const a = state.app;
  if (!a) return;
  const presets = Object.values(a.presets).map((p) => `${esc(p.label)} (${p.legMinutes} min a part)`).join(', ');
  el.innerHTML = `<h1>Introduction</h1>
    <p class="sub">Four short guides to testing drivers and finding stutters. DriverDuel never installs or removes drivers and never changes a Windows or game setting.</p>

    <div class="guides">
    <div class="card" data-intro="test"><h2>1. Run a driver test</h2>
    ${steps([
    'Get the benchmarks. Open <b>Settings</b> and look under <b>Tools</b>. For each one that says <b>Not found</b>, press <b>Download</b> to open its official page, install it, then press <b>Check again</b>. One of FurMark 2, Unigine Heaven or Unigine Superposition is enough to start.',
    'Install the NVIDIA driver you want to test, and restart the PC if its installer asks.',
    'Open <b>Run test</b>. Check that <b>Detected driver</b> shows the version you just installed. If the page asks, press <b>Restart as admin</b>: recording frames needs it.',
    'Tick the benchmarks you want to run.',
    'Close your games, browser and anything else using the graphics card. Turn off V-Sync and any FPS limit, or every driver will score the same.',
    'Press <b>Start test</b>. The time it needs is above the button. Leave the mouse and keyboard alone until it ends.',
    'Open <b>Leaderboard</b> to see the result. To compare another driver, install it and run the same test again.',
  ])}
    ${goTo('test', 'Open Run test')}</div>

    <div class="card" data-intro="customise"><h2>2. Make the test your own</h2>
    <p class="muted">All of this is optional. Use the same settings for every driver you want to compare: results with different benchmark settings are kept apart.</p>
    <ul class="steps">
      <li><b>Shorter test:</b> on <b>Run test</b>, set <b>Test length</b> to <b>Quick</b> for shorter FurMark runs. Heaven and Superposition always run their full length.</li>
      <li><b>Graphics settings:</b> press <b>Settings</b> next to a benchmark to change its resolution, anti-aliasing and, for Heaven and Superposition, its API and quality.</li>
      <li><b>Several setups in one test:</b> in there, <b>Add another set of settings</b> runs that benchmark again with other settings, up to ${a.benchmarks[0].maxSets} sets.</li>
      <li><b>Stability test:</b> runs after the benchmarks and looks for crashes and driver errors. Pick ${presets} or <b>Off</b>.</li>
      <li><b>Resolution and runs:</b> in <b>Settings</b>, under <b>Test settings</b>, change the resolution, the length of a run and how many runs count, then press <b>Save</b>. More runs take longer but give steadier results.</li>
      <li><b>Score:</b> in <b>Settings</b>, under <b>Score</b>, choose how much each number counts (now ${weightsText(a.settings.weights)}). Changing it ranks every driver again without a new test.</li>
    </ul>
    ${goTo('settings', 'Open Settings')}</div>

    <div class="card" data-intro="folder"><h2>3. Set up the driver folder and leaderboard</h2>
    <p class="muted">The leaderboard fills up from your tests. The driver folder adds the drivers you’ve downloaded but not tested yet, so you can see what’s left to do.</p>
    ${steps([
    'Put the NVIDIA driver installers you want to compare in one folder. Keep the file names NVIDIA gave them, so DriverDuel can read each one’s version.',
    'Open <b>Driver folder</b>, press <b>Choose folder</b> and pick it. DriverDuel only reads the files and never runs them.',
    'Every driver is listed with a status: <b>Not tested</b>, <b>Installed · ready to test</b> or <b>Tested</b>. The ones left to do are on the leaderboard too, marked <b>Needs 1 benchmark test</b>.',
    'Install one of them yourself and test it (part 1). Do the same for the next. The leaderboard starts comparing once two drivers are tested with the same benchmarks.',
    'Every driver is compared with the <b>Baseline</b>: the first one you tested, unless you pick another under <b>Compare with</b> on <b>Leaderboard</b>.',
    'Downloaded another driver later? Press <b>Rescan</b> on <b>Driver folder</b>.',
  ])}
    ${goTo('drivers', 'Open Driver folder')} ${goTo('leaderboard', 'Open Leaderboard')}</div>

    <div class="card" data-intro="stutter"><h2>4. Find stutters in a game</h2>
    ${steps([
    'Open <b>Stutter Detection</b> and press <b>Choose a game</b>.',
    'If the game is running, pick it from the list. If not, press <b>Browse for the .exe…</b>, pick the game’s own .exe (not its launcher), then start the game.',
    'Play as normal, long enough to run into the stutters you want to find. Nothing shows over the game. Loading screens and other pauses of 2 seconds or more aren’t counted.',
    'Close the game or press <b>Stop</b>, then wait while DriverDuel checks every frame and saves the watch.',
    'The game is now under <b>Watched games</b>, with its stutters per minute and whether frame generation was on. Click it for a graph and a list of every stutter.',
    'Each stutter shows its likely cause and, when there’s something you can try, a tip. <b>Unknown</b> is common: many stutters come from the game itself.',
  ])}
    <p class="small faint">Watched games are never on the leaderboard: a game isn’t the same test twice. Stutters in your benchmark tests are on the same page, under <b>Benchmarks</b>.</p>
    ${goTo('stutters', 'Open Stutter Detection')}</div></div>`;
  el.querySelectorAll('[data-intro-goto]').forEach((b) => {
    b.onclick = () => { showPage(b.dataset.introGoto); document.querySelector('main').scrollTop = 0; };
  });
}
