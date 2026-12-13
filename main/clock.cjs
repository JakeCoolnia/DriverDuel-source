'use strict';
// The time the test code measures with. Date.now() follows the PC's clock,
// which Windows moves now and then (its time sync set one PC back 5 s at
// 3 am), so a 2 h 40 min stress leg once measured 5 s short and failed as
// "closed early", and a jump forward could look like a hang. This clock reads
// the PC's clock only when it is set (at load, and at the start of every test),
// then counts with a timer that never jumps. Times shown or saved stay within
// a few seconds of the PC's clock; durations are exact.
const { performance } = require('node:perf_hooks');

let offset = Date.now() - performance.now();

function now() {
  return offset + performance.now();
}

// Line up with the PC's clock again (between tests, never during one).
function resync() {
  offset = Date.now() - performance.now();
}

module.exports = { now, resync };
