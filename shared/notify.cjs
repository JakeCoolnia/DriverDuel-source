'use strict';

// The "Test finished" notification's words, from the end of a test (runner
// progress { phase: 'end', status, note, driverVersion, summary }), e.g.
//   Test finished · 621.35       47 min · 12 counted runs · stress test passed
//   Test stopped · 621.35        FPS became capped at 2:12 am (…), part-way through the test, so it stopped there.
//                                12 min · 4 counted runs
function endNotice({ status, note, driverVersion, summary }) {
  const parts = String(summary || '').split(' · ');
  const title = `${parts[0] || 'Test ended'}${driverVersion ? ` · ${driverVersion}` : ''}`;
  const rest = parts.slice(1).join(' · ');
  // The reason, for anything but a finished test: its first sentence, kept short.
  let why = status !== 'done' && note && note !== 'Stopped by you' ? String(note).split(/(?<=\.)\s/)[0] : '';
  if (why.length > 160) why = `${why.slice(0, 157)}…`;
  return { title, body: [why, rest].filter(Boolean).join('\n') };
}

// A test's log as a text file: a heading, then "time  message" per line.
function logText(lines, { driverVersion = '', startedAt = null } = {}) {
  const t = (at) => new Date(at).toLocaleTimeString();
  const head = `DriverDuel test${driverVersion ? ` on driver ${driverVersion}` : ''}${startedAt != null ? `, ${new Date(startedAt).toLocaleString()}` : ''}`;
  return `${head}\n\n${lines.map((l) => `${t(l.at)}  ${l.message}`).join('\n')}\n`;
}

module.exports = { endNotice, logText };
