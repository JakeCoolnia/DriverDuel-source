# DriverDuel: what's new

Each version's notes, newest first. The app shows them after an update (Leaderboard → What's new), and the top one becomes the GitHub release text (build/notes.cjs writes build/release-notes.md from it).

## 1.1.0

- New look on every page: a slim menu on the left, the main table or list in the middle, and the key facts in a panel beside it, such as the best driver, the installed driver with Start test, and what to fix. Wording is shorter and clearer: Passed and Failed, Same instead of tie, Changed instead of drifted. Settings has a list of its sections. Works down to the smallest window.
- Introduction: a new page at the top of the sidebar with step-by-step guides. Run a driver test, make the test your own, set up the driver folder and leaderboard, and find stutters in a game. DriverDuel opens on it until you have results. Run test now sits right under it, above Leaderboard.
- Stutter Detection: a new page under Leaderboard. One row per driver and benchmark with its stutters, small hitches, uneven pacing and time lost; a What to fix box that groups the tips, most stutters first; click a row for its graph and every stutter. A driver's frame-time card on the leaderboard now shows a one-line summary with a button to it.
- Watch a game: hunt stutters in any game while you play. Pick it from the programs with a window open (or browse for its .exe and start it after), play as normal, and a notification sums it up when the game closes or you press Stop. DriverDuel follows the game's frames through Windows' own event tracing: nothing is added to the game and its memory is never read. Pauses of 2 seconds or more (loading screens, menus) aren't counted. Each watch says whether frame generation (such as DLSS's) was on or not detected; with it on, frames are timed by when they reached the screen. Watches are kept under Watched games, never on the leaderboard.
- Deep tracing during a watch and in benchmark tests: Windows' kernel events say what else happened at each stutter. Driver interrupts by driver file (Wi-Fi, network, USB, audio, storage, the graphics driver), another program taking the game's CPU, slow disk reads, the game's memory read back from disk, shaders being built, full video memory, and firmware pauses. Each comes as Likely or Possible, with the evidence and, when there's something to try, a tip. Many stutters come from the game itself and stay Unknown: DriverDuel says so rather than guess. In benchmarks it uses a lighter set. Tested on and off with FurMark and Heaven, it made no difference to the scores; Superposition wasn't compared that way. Nothing is installed for it, and it stops when the test or watch does.
- Better detection. A stutter is now a frame at least 3× as long as the frames around it and at least 3 screen refreshes long, so it's one you'd see. Slow frames under that count as small hitches, on their own. Stretches where frames swing fast-slow-fast-slow show as uneven pacing, and Time lost adds up the extra time of all of them. The slow-frame rule follows the frame rate, so a heavier scene isn't a hitch.
- Stutters / min moves with the new rule (usually down: small hitches are counted apart now), so it doesn't compare with 1.0.9's numbers. Older results are worked out again with the new rule a moment after DriverDuel starts. Their screen refresh rate wasn't saved, so the current screen's is used, and the page says so.

## 1.0.9

- Stutters: a new list under the FPS chart in a driver's frame-time card. Every stutter of that driver on the benchmark, with the run, when it happened, how long the frame took against a usual frame, its likely cause, and why DriverDuel thinks so. Click a stutter (or press Enter on it) and the chart jumps to that run and marks it; the chart's stutter marks are numbered to match.
- Fix tips: a stutter gets a tip when there's a simple thing to try, like closing a program that was busy at the time. They are only suggestions: DriverDuel never changes a setting.
- New likely causes. This driver: the stutter happens at the same spot in this driver's runs while the baseline driver is smooth there, so it comes with the driver. Another window: another window was brought to the front, and the list names the program. Windows event: a Windows Update install, a Microsoft Defender scan, or a driver or hardware report in Windows' Event Log.
- Stutters from the game or CPU name the busiest background program at that second, if one was busy. To find it, DriverDuel checks how much each program used the CPU once a second during a run, which costs it about 0.2% of one CPU core.
- Stutters / min and Steady are worked out exactly as in 1.0.8, so older results compare fairly. Results from before 1.0.9 show in the list too, without the new clues.
- The window opens a little faster: the chart code loads the first time a frame-time card opens.

## 1.0.8

- How smooth each run was, in two numbers next to the FPS: Stutters / min (hitches each minute; slow frames in a row count once) and Steady (the share of frames close to the frames around them). They show for each benchmark when you open a driver on the leaderboard, and in its frame-time card.
- Slow frames are marked under the FPS chart. Grey dots are the benchmark's own scene changes (they happen in every run, so they don't count as stutters); triangles are stutters. Hover a triangle for its likely cause.
- Likely causes of slow frames: a list under the chart says what probably caused them, with examples. The GPU was busy, the GPU was waiting on the game or CPU, the GPU clock had dropped, or only the first run had them (shaders being built the first time). These are strong clues, not proof.
- Results from before 1.0.8 get their numbers from their saved frame times a moment after DriverDuel starts. Their causes go by timing only, because older versions didn't record what the GPU was doing.
- The frame-time card's old Stutters column (frames over 2.5× the run's typical frame) is now called Spikes.
- The leaderboard redraws faster with many results (about 4× with 30 drivers).
- Fixed: a stress test with a video memory load showed a far too low "worst second", because FurMark's half-filled first second counted. The worst second now skips the settling time after the first frame, and older stress results are corrected too.
- Fixed: the stress test log said how frames reach the screen only after each leg had finished. It now says it a few seconds after the leg starts.

## 1.0.7

- Results measured differently are flagged. 1.0.6 changed where each run's count starts, which moved some numbers (Heaven's average FPS by about 1%). Where drivers were measured different ways and it shows in the numbers, the leaderboard says which, how much, and what to do; Retest unsure benchmarks includes them.
- Every test's log is saved. Open a driver on the leaderboard → Tests → Log to read it, copy it or save it as a text file. After a restart, the Run test page shows the last test's log. Tests from before 1.0.7 have no saved log.
- What's new: after an update, a card at the top of the leaderboard says what changed (this one). Settings → Updates shows it again.
- A Windows notification when a test finishes, stops or fails, with the result or the reason. Click it to see the log (Windows asks for admin rights first, as when DriverDuel starts). To turn it off: Settings → Notifications.
- Fixed: the log said a benchmark "took longer than usual" on every FurMark run with a video memory load, which always takes longer to start. Each run now compares with how long that benchmark usually takes on your PC.
- Fixed: when Windows corrected the PC's clock during a test (its automatic time sync), a stress test could fail as "closed early" and a run could be stopped as a hang. Test times are now measured with a timer that ignores clock changes.

## 1.0.6

- Fixed: in 1.0.5, every real run fell back to counting from 5 seconds after the benchmark's start signal (as in 1.0.4), so the new start detection never kicked in. PresentMon hands frames over in batches, and the app timed frames by when they arrived, which made smooth runs look uneven. Frames are now timed by when they were shown, and each run is counted as soon as frames are steady (within 2 seconds of the benchmark starting on a real PC) instead of after 5 seconds.
- Comparing with older results: FurMark and Superposition results from 1.0.5 and earlier compare fairly. Heaven's average FPS comes out about 1% lower than before, because Heaven's first seconds are a little slower and are now counted (1% and 0.1% lows are unchanged). To compare drivers on Heaven, test each one again on 1.0.6, or use Leave out on their older Heaven runs.
- Fixed: Heaven or Superposition could fail to open full screen when another window (a browser, a chat app) was in front, even with nobody using the PC. DriverDuel now brings its own window to the front just before they start, and the log says so.
- Updates install silently when you close DriverDuel, with no installer window. Restart to update still installs one straight away. To turn it off: Settings → Updates.
- Leave out or delete single runs: open a driver on the leaderboard. Leave out takes a run out of the scores and charts but keeps it listed with its numbers and graph; Count again puts it back. Delete removes it for good (click twice). Whole tests can be deleted too, and Show all lists every run.
- Full screen: pages are centred and use more of a big screen, four benchmark charts sit 2 × 2, and the Run test bar runs along the bottom of the window.

## 1.0.5

- Recording now starts exactly when the benchmark has started: the benchmark's own start signal, then 3 seconds of steady frames. Loading screens, the switch to full screen, a stutter as the scene appears and clocks still ramping up are no longer counted. If frames never steady, it counts from 5 seconds after the signal as before, and the log says so.
- The log says where each run's count started, e.g. "counted from 1.3 s after its start signal, once frames were steady". "● Recording" appears from that moment.
- FurMark runs 12 seconds longer than the set length, so the whole set length is counted after its start.
- The PC and screen are kept awake while a test runs (nothing in Windows' power settings changes). If the PC sleeps anyway, the run it interrupted doesn't count, and a stress leg it interrupted isn't marked as a failure.
- Fixed: clicking Start twice very quickly could start two tests at once.
- Security: the app exits if it's started with a remote debugging switch (--remote-debugging-port and similar), which would let another program on the PC drive it with admin rights.
- Fixed: on a PC without an NVIDIA driver, the sidebar could show another adapter's version as the installed driver. It now says No NVIDIA driver found.

## 1.0.4

- DriverDuel everywhere: your results move by themselves from the old GPU Driver Tester folder to %APPDATA%\DriverDuel the first time this version starts. Nothing is lost; if the folder is in use, the app keeps using it and moves it next time.
- Frame capture sessions now carry the DriverDuel name too (old ones left over from GPU Driver Tester are still cleaned up).

## 1.0.3

First public release. DriverDuel (until now GPU Driver Tester) tests the graphics drivers you install with the same benchmarks and stress tests, then ranks them by 1% lows, average and 0.1% lows.

- New name and icon. Your results are kept.
- Themes: Dark, Midnight, Graphite and Light, with four highlight colours (Settings → Appearance).
- Cleaner Run test page: one summary card, one-line benchmarks and a Start bar that stays at the bottom.
- One chart per benchmark, two side by side, with one shared key.
- A progress bar for the whole test, with time left and when it will finish.
- Warms up once per test instead of before every benchmark, so tests finish sooner.
- Updates: new versions download in the background (never during a test) and install when you press Restart to update.
