// End-to-end suites, each on its own temporary copy of the app and demo data
// (your real results are never touched): features, stress, teststress, leaks, tools, ready, benchsettings, fairness, retest, removeruns, closing, pages, v107, v109, v110.
//   npm run test:e2e
import { features } from './features.mjs';
import { stress } from './stress.mjs';
import { leaks } from './leaks.mjs';
import { tools } from './tools.mjs';
import { ready } from './ready.mjs';
import { benchsettings } from './benchsettings.mjs';
import { fairness } from './fairness.mjs';
import { retest } from './retest.mjs';
import { teststress } from './teststress.mjs';
import { removeruns } from './removeruns.mjs';
import { closing } from './closing.mjs';
import { pages } from './pages.mjs';
import { v107 } from './v107.mjs';
import { v109 } from './v109.mjs';
import { v110 } from './v110.mjs';
import { sweepStale } from '../tmpdir.cjs';

sweepStale();

let failed = 0;
for (const [name, fn] of [['features', features], ['stress', stress], ['teststress', teststress], ['leaks', leaks], ['tools', tools], ['ready', ready], ['benchsettings', benchsettings], ['fairness', fairness], ['retest', retest], ['removeruns', removeruns], ['closing', closing], ['pages', pages], ['v107', v107], ['v109', v109], ['v110', v110]]) {
  console.log(`\n=== ${name} ===`);
  try {
    failed += await fn() ? 1 : 0;
  } catch (e) {
    console.log(`  ✕ ${name} crashed: ${e.message}`);
    failed++;
  }
}
console.log(failed ? `\n${failed} end-to-end suite(s) failed.` : '\nAll end-to-end suites passed.');
process.exit(failed ? 1 : 0);
