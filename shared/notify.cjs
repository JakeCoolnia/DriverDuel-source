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

// Clicking the notification opens this link. DriverDuel always runs as admin,
// and Windows hands clicks to an app with normal rights, so a click can only
// start DriverDuel again (through the admin prompt); that copy passes the link
// to the open window and closes. The installer registers the link
// (build/installer.nsh).
const SHOW_TEST_LINK = 'driverduel://test';
const isShowTestLink = (arg) => typeof arg === 'string' && arg.replace(/\/+$/, '').toLowerCase() === SHOW_TEST_LINK;

// The notification as Windows' toast XML: the words, and the link to open.
function toastXml({ title, body }) {
  const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);
  const lines = [title, ...String(body || '').split('\n').filter(Boolean)];
  return `<toast activationType="protocol" launch="${SHOW_TEST_LINK}"><visual><binding template="ToastGeneric">${lines.map((l) => `<text>${esc(l)}</text>`).join('')}</binding></visual></toast>`;
}

// Only the installed copy shows notifications. Windows needs a Start menu
// shortcut for them, and Electron points the DriverDuel shortcut at whichever
// copy shows one, so a test copy that did would take over the Start menu
// shortcut (and leave it broken once that copy is gone). The installer puts
// "Uninstall DriverDuel.exe" beside the app; test and development copies have none.
const UNINSTALLER = 'Uninstall DriverDuel.exe';
function isInstalledCopy(execPath, exists) {
  if (typeof execPath !== 'string') return false;
  const cut = Math.max(execPath.lastIndexOf('\\'), execPath.lastIndexOf('/'));
  if (cut <= 0) return false;
  return !!exists(`${execPath.slice(0, cut)}\\${UNINSTALLER}`);
}

// A test's log as a text file: a heading, then "time  message" per line.
function logText(lines, { driverVersion = '', startedAt = null } = {}) {
  const t = (at) => new Date(at).toLocaleTimeString();
  const head = `DriverDuel test${driverVersion ? ` on driver ${driverVersion}` : ''}${startedAt != null ? `, ${new Date(startedAt).toLocaleString()}` : ''}`;
  return `${head}\n\n${lines.map((l) => `${t(l.at)}  ${l.message}`).join('\n')}\n`;
}

module.exports = { endNotice, logText, toastXml, isShowTestLink, isInstalledCopy, SHOW_TEST_LINK };
