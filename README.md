# DriverDuel

(Called GPU Driver Tester until 1.0.3. From 1.0.4 its results move by themselves from `%APPDATA%\GPU Driver Tester` to `%APPDATA%\DriverDuel`.) Made by JC Labs. Licence: GPL-3.0-or-later.

Test the NVIDIA drivers you install yourself and rank them, with 1% lows weighted most. The app never installs, removes or rolls back drivers.

## Install it

Download `DriverDuel-Setup-<version>.exe` from the [releases](https://github.com/JakeCoolnia/DriverDuel/releases) (or build it, below) and run it. It installs for your Windows account only (in a folder under `%LOCALAPPDATA%\Programs` unless you pick another) and adds Start menu and desktop shortcuts. The installed app **always opens as admin**, because frame capture (PresentMon) needs it, so Windows asks (UAC) every time you open it. Results live in `%APPDATA%\DriverDuel`, shared with the development copy, and are kept when you update or uninstall. The installer isn't code-signed, so Windows SmartScreen may warn the first time: **More info → Run anyway**.

### Updates

Settings → Updates shows the version. The installed app checks the [DriverDuel releases](https://github.com/JakeCoolnia/DriverDuel/releases) at start and every 6 hours, downloads a new version in the background (never during a test), and installs it silently when you close the app: no installer window, and the app doesn't reopen by itself (it runs as admin, so reopening would bring up Windows' admin prompt). **Restart to update** installs it straight away and opens the app again; the sidebar says when one is ready. To install only with Restart to update, untick **Install updates when DriverDuel closes** in Settings → Updates.

**What's new:** after an update, a card at the top of the leaderboard lists what changed in every version since the one you last saw, newest first, until you press **Got it**. Settings → Updates → **What's new** shows it again. A fresh install shows none. The notes are `resources/changelog.md`, bundled with the app; the GitHub release text is this version's section of it (`build/notes.cjs` writes `build/release-notes.md` before every build).

Downloads: [github.com/JakeCoolnia/DriverDuel](https://github.com/JakeCoolnia/DriverDuel/releases) · [jclabs.pages.dev/driverduel](https://jclabs.pages.dev/driverduel)

### Build the installer

```powershell
npm run dist
```

```powershell
npm run dist:next
```

`dist:next` raises the version by one small step (1.0.1 → 1.0.2) and then builds, so every new installer has its own number; `dist` rebuilds the current version. Either writes `release\DriverDuel-Setup-<version>.exe` (about 110 MB). The installer isn't signed, so Windows SmartScreen warns the first time you run it: **More info → Run anyway**. `npm run icon` redraws `build\icon.ico` from `build\make-icon.cjs`.

## Run it from source

```powershell
npm install
npm start
```

Frame capture uses PresentMon, which needs admin rights. Press **Restart as admin** on the Run test page (or start a terminal as admin first). To skip that step, **Settings → Add desktop shortcut** makes a shortcut that opens the app as admin (Windows still asks with UAC each time). The app only makes it when you press the button.

The **Introduction** page, at the top of the sidebar, has step-by-step guides: running a driver test, changing it, the driver folder and leaderboard, and finding stutters in a game. DriverDuel opens on it until there's a test result or a watched game.

## How a test works

1. You install a driver, then open the app. It detects the version with `nvidia-smi`.
2. The test starts with one warm-up run (not counted), then each benchmark gets 3 counted runs. FurMark and Heaven stop after 2 when those match (average and 1% low within 1%, 0.1% low within 3%). If the runs differ by more than 3%, extra runs are added, up to 5. **Quick** (Test length on the Run test page) makes FurMark runs 30 s and the warm-up 20 s, about 6 minutes instead of 9 for both FurMark benchmarks with 3 runs each; Heaven and Superposition always run their own fixed length. The GPU rests 5 seconds between runs (15 seconds before Heaven and Superposition, which open full screen: the monitor needs time to switch back after the last one closed), counted from when the benchmark closed; the app does its own work after a run (ending the frame recording, checking the Event Log) during that rest.
3. PresentMon streams every frame live (the Run test page shows FPS now, plus min, average and max so far). **The measured part of each run starts exactly when the benchmark has started.** Two things must agree: the benchmark's own start signal (Superposition's "Benchmark running"; for Heaven the run length it reports, counted back from its last frame, and live its log's "scene loaded" line; for FurMark its first frame), and steady frames after it: 3 seconds in a row at 10 FPS or more, with no gap over half a second, no frame over 3× the typical one, no change in how frames reach the screen (such as switching to full screen), and the frame rate no longer climbing (within 5% between the first and second half). Loading screens, a stutter as the scene appears and clocks still ramping up are left out. If frames never steady (within 20 s of the signal, 10 s for FurMark), it counts from 5 s after the signal, as before, and the log says so. Frames are timed by when they were shown (PresentMon's own timestamp for each frame), not when PresentMon hands them over: it does that in batches, often a second or more apart, and by arrival even a perfectly smooth run looks like bursts with pauses (in 1.0.5 that made every real run fall back to the 5 s rule). Because 1.0.6 counts those first seconds, Heaven's average FPS comes out about 1% lower than in 1.0.5 and earlier on the same driver (lows unchanged; FurMark and Superposition compare fairly), so test drivers again on Heaven, or leave out their older Heaven runs, before comparing them on it. Since 1.0.7 the leaderboard flags this itself (see [Results measured differently](#results-measured-differently)). FurMark runs 12 s longer than the set length so the whole set length is counted after its start. The log says where each run's count started, e.g. "Heaven run 1: counted from 1.3 s after its start signal, once frames were steady"; the "● Recording" badge appears from that moment. The app works out min, average and max FPS, the 1% and 0.1% lows (percentile method, used for the score), and the average-of-worst lows (shown in brackets).
4. `nvidia-smi` records GPU clock, temperature, power, load and throttle reasons every 500 ms.
5. If GPU load stays under 90% with the frames bunched at a limit, or FPS sits at your monitor's refresh rate, the run is flagged **Capped**. Turn off V-Sync and frame limiters while testing, or every driver scores the same. Under a cap, most frames sit at the same fastest frame time. Low GPU load with frame times that vary with the scene, as in Heaven in OpenGL, means the CPU or the driver held it back in places. That run counts, and the log notes it with an ℹ line.
   - **Capped runs are kept apart from uncapped runs.** Only uncapped runs are scored. A driver's details show its capped runs in their own row under each benchmark and in their own Capped runs table, and the leaderboard's Runs column counts them separately ("16 +4 capped"). A benchmark with only capped runs isn't scored ("only capped runs"), and isn't compared with a baseline whose runs were all capped either. A driver with nothing but capped runs shows **Capped only** instead of a score.
   - **If FPS becomes capped part-way through a test** (earlier runs weren't), the test stops there: that run doesn't count, and the stress test doesn't run. Another window becoming active (a click on the other monitor, or a program taking focus), the monitor turning off, or V-Sync or a frame limiter coming on all do this. The warning says which other program had the active window during the run, if any, and how the capped frames reached the screen (PresentMon's present mode) against what earlier uncapped runs used: "Composed" means Windows' desktop compositor held FPS down; "Hardware" means the cap came from V-Sync or a frame limit. Every run's present mode is also in the run log.
6. **The PC and the screen are kept awake while a test runs** (a screen turning off caps or stops a full-screen benchmark). Nothing in Windows' power settings changes; the request ends with the test. If the PC sleeps anyway (power button, closing a laptop lid), the run or stress leg it interrupted doesn't count, and the test carries on.
   **The benchmark's window is brought to the front once, when it opens**, so the window you last clicked doesn't keep the focus. After that the app only watches: if another program is the active window for 5 seconds or more of a run, the run gets a warning naming it (a full-screen benchmark loses the screen while another window is active). Don't click or type anything until the test ends.
   - **Other programs using the GPU are named too.** Windows counts GPU time per program; the app reads those counts when a run's measured part starts and after the benchmark closes (nothing in between). Another program that used at least 1 second of GPU time, and at least 2% of the run, gets the run a warning, e.g. "Brave Browser used the GPU for 8 s (video playback) during this run, besides the benchmark". Windows itself (the desktop compositor) and the app's own window don't count. Stress legs get the same check in the log.
   - **Start test checks first.** For about 3 seconds (4–8 the first time, while the helper starts) it samples GPU use; programs using 5% or more of the GPU are listed with Check again, Start anyway and Cancel. With nothing listed, the test starts straight away.
   - **A step that took longer than usual gets a log line**: the first frame more than 1.5× as long after launch as that benchmark usually takes on your PC (never under 10 s; with no earlier runs, 10 s plus 1 s per GB of FurMark video memory load), the frame recording taking more than 3 s to stop after the benchmark closed, or the Event Log check taking more than 2 s beyond its wait for Windows (2 s after a run, 3 s after a stress leg). Normally (first frame about 3 s, recording stop about 2 s, Event Log about 2.5 s) nothing is logged.
   - **The log ends with how the test went**, e.g. "Test finished · 8 min 38 s · 6 counted runs · stress test passed".
   - **Every test's log is saved with it** (since 1.0.7): open a driver on the leaderboard → Tests → **Log** to read it, **Copy** it or **Save as text…**. After a restart the Run test page shows the last test's log. Leaving a test out keeps its log; deleting it deletes the log too. Tests from before 1.0.7 say "no log".
   - **A Windows notification when the test ends**: "Test finished · 621.35" with the time, counted runs and stress result, or "Test stopped" with the reason. Clicking it, as it pops up or later in the notification centre, opens the app on the Run test page: Windows asks for admin rights first (DriverDuel runs as admin, and Windows can only pass the click on by starting it), then the open window comes forward. The installer registers the `driverduel://test` link this uses. Turn it off in Settings → Notifications.
7. If the driver changes part-way through a session, none of that session's results count.
8. **Heaven and Superposition start once the PC is left alone.** They open full screen, and Windows won't hand the screen to a program that starts while someone is using another window (seen 9 December 2026: a message typed in another app while Heaven started, and it couldn't open full screen). So before each of their runs the app checks when the keyboard or mouse was last used, and if it was within 10 seconds it waits until 10 seconds pass with no input (up to 5 minutes), saying which program is in use. If the app's own window is the active one (you just pressed Start), it doesn't wait.
9. A benchmark that hasn't drawn a single frame after 60 seconds (plus 30 seconds of loading for Heaven) is stopped and skipped for the rest of the test. A full-screen benchmark can't open while the screen is off, locked or covered. For Heaven, the app reads Heaven's own log (`bin\log.html`) while it starts: if it says it couldn't open the screen ("can't set 2560x1440 fullscreen video mode"), Heaven is stopped within seconds instead of after 90, and the reason goes in the run's error. When the log says the screen was busy (Direct3D error 0x087A0001), the app waits 20 seconds and tries once more before skipping it. The run's error names the program that had the active window at the time.

## Benchmarks

| Benchmark | How it runs | Measured part |
|---|---|---|
| FurMark 2 (OpenGL, Vulkan) | Automatic. Defaults: the resolution in Settings, FurMark’s own MSAA, no extra video memory load | Set run length (default 60 s) |
| Unigine Heaven 4.0 | Automatic. Defaults: DirectX 11, Ultra, Extreme tessellation, 8× AA, the resolution in Settings | Its own timed run (about 4½ min). Heaven only prints its markers when it quits, so the app counts the run length it reports back from its last frame |
| Unigine Superposition | Automatic. Defaults: DirectX 11, Extreme shaders, high textures, depth of field and motion blur on, the resolution in Settings. The free edition works (the app starts `superposition.exe` the way its launcher does) | Its own run (about 3 min), from "Benchmark running" to "Benchmark stopped" |

### Benchmark settings

Each benchmark on the Run test page has a **Settings** button. Changed settings are saved and the benchmark shows **Custom settings**; **Reset to defaults** puts them back. The choices are locked while a test runs.

**Add another set of settings** (up to 4 sets) runs the same benchmark again in the same test with other settings, for example Heaven in DirectX 11 and in OpenGL. A new set starts as a copy of the last one; until you change it, it says it's the same as an earlier set and runs once. Each set's results are saved under their own name.

| Benchmark | Settings |
|---|---|
| FurMark 2 OpenGL / Vulkan | Resolution, anti-aliasing (not set, so FurMark uses its own; off, 2×, 4×, 8×), extra video memory load (none, 2–12 GB); OpenGL only: compressed textures (DXT5) |
| Unigine Heaven 4.0 | Resolution, API (DirectX 11, DirectX 9, OpenGL), quality (Ultra–Low), tessellation (Extreme–Disabled), anti-aliasing (8×, 4×, 2×, off) |
| Unigine Superposition | Resolution, API (DirectX 11, OpenGL), shaders (Extreme–Low), textures (High–Low), depth of field, motion blur |

Resolution **Test setting** uses the resolution in Settings. Results are saved under a name that includes every changed setting, for example *Unigine Heaven 4.0 · 2560×1440 · OpenGL · High quality*, so results with different settings are never compared or ranked together. Default settings keep the same name as before, so earlier results still count. Superposition says which settings it ran with: if one didn't take, the run gets a warning.

- The Unigine benchmarks print their own result. The app logs it next to PresentMon's, and warns if the two are more than 10% apart.
- Heaven rewrites its settings file when it quits, so the app gives it a fresh copy in the app's own folder each run. Run as admin, Heaven still writes its own run log (`bin\log.html`) and Superposition an empty `bin\null_config.cfg` into their folders.
- PresentMon is always stopped cleanly. A force-closed PresentMon leaves a Windows trace session running, and leftover sessions make later recordings lose frames, so the app also clears its own leftover sessions at the start of every test.

## Stability test

Pick **Quick** (2 × 10 min), **Standard** (2 × 30 min) or **Long** (2 × 60 min) on the Run test page. It runs after the benchmarks: FurMark OpenGL, then Vulkan. Tick **Also run Unigine Heaven in a loop** to add a third leg of the same length: Heaven looping in DirectX 11, a game-like load. PresentMon streams every frame live while it runs.

**FPS over time** and **Worst second** count each second's frames by the frames' own timing. PresentMon reports frames in bursts, so counting them by when they arrive drew false dips and spikes. Seconds the recording missed show as gaps, and a slow frame that spans seconds counts them as 0. For stress tests from before this change (8 December 2026), no single second can be trusted. Their FPS over time is shown as 15-second averages and their worst second as "—", both marked with *.

| Result | What causes it |
|---|---|
| **Fail** | Driver reset (Display 4101), `nvlddmkm` error, a new GPU hang dump in `C:\Windows\LiveKernelReports\WATCHDOG`, blue screen, unexpected restart, uncorrected hardware (WHEA) error, the test program crashing or closing early, no new frames for 10+ seconds |
| **Warning** | Corrected hardware (WHEA) errors, `nvlddmkm` warnings, a single frame over 500 ms (not counted while a program loads: the first 5 s, or 30 s for Heaven) |
| Info, not counted | Hardware (WHEA) errors from any device that isn't on the graphics card's PCIe link, such as a chipset SATA controller |
| Not counted | Heat or power throttling (recorded and shown) |

Hardware errors only count against a driver when they come from the card, its HDMI audio, or the PCIe ports between it and the CPU. The app finds that path at startup. If it can't, every hardware error counts.

- **Every benchmark run** is also checked against the Event Log. A run with a driver failure doesn't count, and the driver is marked as failing stability.
- **Times are measured with a timer that ignores clock changes.** Windows corrects the PC's clock now and then (its time sync moved one PC back 5 s at 3 am), which used to make a long stress leg look a few seconds short ("closed early") or a jump forward look like a hang. Times shown and saved still follow the PC's clock.
- **No new frames for 10 s only counts as a hang if the GPU went idle too.** If the GPU stayed busy, the frame recording dropped out instead: the app restarts it once, and calls it a hang only if frames still don't come back.
- **If the PC crashes mid-test**, the app finds the blue screen or unexpected-restart event the next time it starts and fails that test.
- **Windows Error Reporting's LiveKernelEvent entries are deliberately ignored.** Windows re-logs old reports hundreds of times a day, so their times don't show when a hang actually happened.
- **A driver's stability badge** is Failed if anything ever failed on it, Passed or Warning once a stress test has finished, and Not tested otherwise. A stopped or interrupted stress test doesn't count as a pass.
- **A driver that fails can never be "Best driver".**

## Score

Each driver is scored against the baseline you pick (100 = same as baseline). By default that's 50% 1% low, 30% average FPS, 20% 0.1% low; change the weights in **Settings → Score** (they must add up to 100%). New weights re-rank every driver straight away, because the app keeps every run's raw numbers. Every benchmark counts equally. Differences smaller than the run-to-run noise show as **Same**. Min and max FPS are shown but never scored.

**Every driver is ranked on the same benchmarks: the ones they all have** (uncapped, and run on the baseline too). Otherwise a driver tested on one extra benchmark, such as Heaven in OpenGL, would be ranked on a different average than the rest. A notice beside the leaderboard says which benchmarks the ranking uses and which are left out, and which drivers haven't run them. A left-out benchmark still shows its result in the driver's details, marked **not ranked**. If a driver shares no benchmark with every other driver, it isn't ranked ("Not ranked") rather than shrinking everyone's ranking to nothing. The baseline is never left out.

### Retest unsure benchmarks

The Run test page lists the benchmarks on the installed driver that are worth running again, with **Retest these**:
- **Its runs disagree**: the benchmark is noisy (runs more than 3% apart).
- **Too close to call** with another driver, or tied with the baseline, where this driver's own runs are part of the doubt.

Retest runs only those, with exactly the settings and resolution of their results, so the new runs add to them and the noise narrows. It's benchmarks only, without the stability test. Two cases need no retest:
- **The doubt comes from the other driver's runs**: the page says so. Install that driver and retest it, or leave out its noisy test.
- **Both drivers are already as steady as the score counts** (0.5%): that's a real tie, and more runs won't change it.

### Results measured differently

Each run stores how its counted part was found: **1** = from 5 s after the benchmark's start signal (every run before 1.0.6, and the fallback since), **2** = from once frames were steady (1.0.6). Older runs were filled in from how their start was found. Where drivers were measured different ways on a benchmark, the app compares the two ways on drivers that have runs of both (for each scored number, the median of each), and if a scored number moved by more than its run-to-run noise (half its spread, at least 0.5%, as for a tie), the leaderboard says which drivers were measured the older way, how much it shifts the numbers, and what to do. If no driver has both yet, it says which drivers differ without a size. Their benchmarks are marked **measured the older way** or **measured both ways** in the driver's details, and **Retest unsure benchmarks** includes the ones measured only the older way on the installed driver. New runs add to the old ones rather than replacing them, so after retesting, leave out the older test (the Retest card says so); for a driver with runs measured both ways, leaving out its older test is enough. Scores are never adjusted: it's a note.

Found on one PC (2026-12-13, driver 621.35, 2 runs each way): Heaven's average FPS about 1.2% higher counted the older way, FurMark (OpenGL, 8× MSAA) 0.1% lows about 1.7% higher; Superposition and FurMark (Vulkan) within noise.

### Leaving out or deleting tests and runs

Open a driver on the leaderboard: **Tests** lists its benchmark tests, and below it are its runs (the latest 12; **Show all** lists every one).

- **Leave out**, on a test or a single run, takes it out of the scores and every chart (the by-benchmark bars, the frame-time graph's pick, stall comparisons), for example a run that went while something else was using the PC. It stays saved and listed with its numbers, marked **Left out**, and its own **Graph** still opens. **Count again** puts it back. Nothing is deleted.
- **Delete** removes a test's runs or a single run for good, frame times included. It asks once more on the button ("Delete for good?"); if you don't click again within 4 seconds, nothing happens. A stability test, and a driver crash recorded during a deleted run, are kept, as they still say how the driver did.

Neither works while a test is running.

### Stalls

A stall is a moment where frames took far longer than usual: at least 3× a typical frame and 12 ms longer, with slow frames under half a second apart counted as one. The app compares each run's stalls with the other runs of the same driver and benchmark:
- **At the same point in the other runs** (within 1.5 s): part of the benchmark, such as Heaven loading its next scene. Every driver has it, so it's fair.
- **Only in this run**: most likely something else on the PC interrupted it.

When a run's 0.1% low is more than 10% below the others' and it had stalls the other runs didn't, the driver's details say so under the benchmark, with a **Graph** button for that run. With 3 or more runs, one such run doesn't change the score, because the score uses the median of the runs. With fewer runs, or more than one such run, test again.

## Charts and frame times

- **By benchmark** (under the leaderboard): pick a benchmark to see every driver's average, 1% low and 0.1% low as bars, best score first (the median of its counted runs). Bars start at zero so their lengths compare honestly; drivers are usually within a few percent, so the column on the right gives each driver's exact 1% low difference from the baseline, and a dashed line marks the baseline's 1% low.
- **Frame times** (open a driver, then **Frame times** next to a benchmark): the run closest to that driver's median 1% low, against the baseline's. A table lists every number (including stutters: frames at least 3× as long as the frames around them and at least 3 screen refreshes long), bars compare the average, 1% low and 0.1% low with the baseline's, and **FPS over the run** plots the average FPS of each second with each run's 1% low as a dashed line. The further the dashed line sits below its curve, the more uneven the frames. The marks under the lines are stutters and the benchmark's own scene changes; the many smaller hitches are counted, not marked. Hover for the slowest frame at each point and the likely cause of a stutter. **Graph** in *Latest runs* opens one particular run.
- Hover (or tab to) any chart for exact values.

## Stutter Detection

The **Stutter Detection** page has one row per driver and benchmark, with its stutters, small hitches, uneven pacing and time lost. Click a row for its graph and every stutter, with the likely cause, the evidence and a tip when there's something to try. **What to fix** groups the tips, most stutters first.

- **Watch a game** follows any game while you play: pick it from the programs with a window open, or browse for its .exe. It needs admin rights, like a test. PresentMon reads the frames through Windows' own event tracing; nothing is added to the game and its memory is never read. Pauses of 2 seconds or more aren't counted. Each watch shows **Frame generation: On** or **Not detected**: it's spotted by frames handed over in close pairs, as DLSS's are, so a kind that spaces its frames evenly isn't. With it on, frames are timed by when they reached the screen, and the GPU's numbers aren't used for causes. Watches are kept under **Watched games**, never on the leaderboard.
- **Deep tracing** (`main/tracer.cs`) reads Windows' kernel events during a watch, and a lighter set during benchmark tests: driver interrupts by driver file, another program taking the game's CPU, slow disk reads, memory read back from disk, shader cache writes and firmware pauses. Interrupts, CPU, the game's own disk reads, memory and firmware pauses must fill at least half of a stutter's extra time to be **Likely**, or a fifth to be **Possible**. A watch keeps up to 250 records around each stutter (40 once it has kept 200,000): those nearest it, and the longest ones inside it. During a watch the tracer also wakes every millisecond, so an idle PC can't look like a firmware pause (every CPU quiet for 5 ms or more).
- Many stutters come from the game itself. In a watch, one says **Nothing outside the game found** when the trace kept everything around it, lost nothing, and everything it holds, added up, is less than a **Possible** cause would need, even with the slow frame moved 0.1 s either way: most likely the game itself. The trace can’t see work on the graphics card, or the game waiting for another program, so this is by elimination. It stays **Unknown** otherwise, and also when: PresentMon can’t give exact frame times (before 2.3.1), the game wrote to a file it had open before the watch and Windows didn’t name it when the trace ended (it could be the shader cache), its anti-cheat or a program you could close was busy then, or another program (other than Windows’ desktop, taskbar, Start menu or search) used the graphics card during the watch. Each **Unknown** in a watch says which of these it was (an older PresentMon is said once, under the list). Causes are strong clues, not proof.
- Cost: with FurMark (OpenGL), 9 runs with the lighter set and 9 without agreed within 0.5% on every score; with Heaven, 3 and 3 in turns agreed within 0.2%. Both are inside the runs' own spread. Superposition wasn't compared that way.

## Drift check

Results from different days only compare fairly if nothing else on the PC changed. The app records the Windows build (including its monthly update number) with every test.

- **Re-test reminder:** when your baseline's results are older than 14 days (change it in **Settings → Results check**: 7, 14 or 30 days, or off), or Windows has been updated since it was tested, and newer drivers are being compared with it, the leaderboard asks you to reinstall the baseline yourself and test it again. **Remind me in a week** hides it for 7 days.
- **Drift:** when a driver has been tested in more than one session, its latest session is compared with the earlier ones. If its 1% low or average FPS moved by more than run-to-run noise (and at least 2%), it's marked **Changed**. If that driver is your baseline, a notice beside the leaderboard says so, because drivers tested before the change may not compare fairly.

## Driver folder

Point the app at your folder of downloaded installers to get a checklist. It reads each file's version and signature, and uses 7-Zip to read the driver catalogs inside, but never runs anything. A signature is a label only, never a blocker.

## Getting the tools

The app never downloads or installs anything itself. When a tool is missing, **Settings → Tools** and the **Run test** page show a **Download** button. It opens the tool's official page in your browser, with a short note on which file to get. Install the tool to its default folder and the app finds it: press **Check again**, or just come back to the app window (it looks again whenever the window gets focus). **Choose…** points the app at a program anywhere else.

| Tool | Official download page | Where the app looks |
|---|---|---|
| PresentMon (needed) | [github.com/GameTechDev/PresentMon/releases](https://github.com/GameTechDev/PresentMon/releases): the console program `PresentMon-2.x.x-x64.exe`, not the .msi. It's a single file, so pick it with **Choose…** | `Program Files\Intel\PresentMon`, `Program Files (x86)\CapFrameX\PresentMon`, `tools\` |
| FurMark 2 | [geeks3d.com/furmark/downloads](https://www.geeks3d.com/furmark/downloads/): the Windows 64-bit installer | `Program Files\Geeks3D\FurMark2_x64` |
| Unigine Heaven 4.0 | [benchmark.unigine.com/heaven](https://benchmark.unigine.com/heaven) (free edition) | `Program Files (x86)\Unigine\Heaven Benchmark 4.0` |
| Unigine Superposition | [benchmark.unigine.com/superposition](https://benchmark.unigine.com/superposition) (free edition) | `Program Files\Unigine\Superposition Benchmark` |
| 7-Zip (optional) | [7-zip.org/download.html](https://www.7-zip.org/download.html): the 64-bit installer | `Program Files\7-Zip` |

## Development

```powershell
npm test
npm run lint
```

Every build also goes through these (none of them touch your real results; each uses a temporary copy of the app with its own data folder):

| Command | What it checks |
|---|---|
| `npm run test:e2e` | Drives the real window on demo data: leaving out, counting again and deleting runs and tests (two clicks to delete; Show all),  the step 4 features (21 checks), a stress run (30 drivers, hundreds of rapid and overlapping clicks), stress while a test runs (Start and Stop clicked 15 times in a row, 300 page switches while recording, the window reloaded mid-test; nothing left running, no test stuck as running, and the test still finishes) and a memory-leak check (heap, DOM nodes and listeners in the window, and the main process's heap, over 20 rounds) and getting the tools (a PC with none installed: Download opens only the official pages; Check again and coming back to the window find a newly installed tool) and the ready check before a test (a fake program using the GPU is listed; Cancel, Check again and Start anyway), and Add desktop shortcut (made in the test's own folder, never on your desktop, with the run-as-admin flag set) and Retest unsure benchmarks and leaving a test out (a noisy benchmark listed, a test left out and counted again, Retest rerunning only what is still unsure with its own settings) and fair ranking and stalls (the ranking banner, a not-ranked extra benchmark, a stall note with its Graph button, and the stall marks) and benchmark settings (open, change, Reset to defaults, a second set of settings that runs once until it differs and then runs as its own entry, locked while running, and a real fake run that checks the changed resolution and MSAA reach FurMark's command line and the results are saved under their own name) and results measured differently (v107) and the Stutters list (v109) and Stutter Detection, watched games and the Introduction (v110) and closing the app during a test or a watch and a damaged results file (closing) and pages keeping up with changes (pages) |
| `npm run test:fake` | The app's real test code against fake PresentMon, FurMark, Heaven, Superposition and nvidia-smi programs (the fake PresentMon hands frames over in 1-second batches with their own timestamps, as the real one does), with faults: how a run starts (a loading screen with long frames and a switch to full screen, a stutter just after the start, frames that never steady, a start signal that comes late), the PC going to sleep mid-run, hangs, recording dropouts, crashes, a benchmark that never finishes, the driver changing mid-test, no admin rights, garbage telemetry, capped FPS, FPS becoming capped part-way through, a benchmark that never draws (Heaven failing to open full screen, every time or only once, with and without a reason in its log), someone using another program when Heaven is due to start, a driver reset in the Event Log, a slow start, Stop mid-test, the app being killed mid-test and the Event Log not being readable. Then Watch a game with a fake game: waiting for it to start, Stop, frame generation, no frames, a new window part-way. Needs no admin rights or GPU load. The fakes are built from `test/fake/stub.cs` with the C# compiler that comes with Windows |
| `npm run test:visual` | Screenshots of every page and chart, and every page in each theme, compared with `test/visual/baseline/` (fails over 0.6% changed; diffs go to `test/visual/output/`). After a deliberate change: `node test/visual/visual.mjs --update` |
| `npm run test:budgets` | Speed, size and memory limits from `test/budgets.json`, on a 44 MB database. Also the app's own load while a benchmark runs (a FurMark run against the fake tools, live view open): at most 3% of one CPU core and 5 window layouts a second, because anything the app does then can show up in the results |
| `npm run test:smoke` | The installed copy (`%LOCALAPPDATA%\Programs\DriverDuel`): starts it with `--smoke-test` on a throwaway data folder (`-RealData` for yours), opens every page and reports the version, runs and any errors. Approve the admin prompt |
| `npm run test:sandbox` | Fresh install, uninstall and upgrade from the last release in Windows Sandbox (see `test/sandbox/README.md`) |
| `npm run test:soak` | 2 hours: stress legs back to back against the fake tools, while the window takes a long test's worth of live updates. Memory, handles and DOM must level off |
| `npm run audit:app` | Known vulnerabilities in the packages |
| `npm run check` | Lint, unit tests, end-to-end, screenshots, budgets and fake tools in one go (about 10 minutes) |

Demo results for trying the pages: `node test/tools/seed.cjs <folder>`, then `npx electron . --data-dir <folder>`. A separate data folder also gets its own browser data and single-instance lock, so it runs next to your real copy.

Command-line mode, used for testing (output goes to a JSON-lines file):

```powershell
npx electron . --cli --bench furmark-gl --duration 20 --warmup 15 --runs 3 --leaderboard --data-dir C:\temp\gdt --out C:\temp\gdt\out.jsonl
```

Add `--stability quick|standard|long` or `--stability <seconds per leg>` to run a stress test, and `--stress-heaven` to add the Heaven leg. `--warmup 0` skips warm-up runs. Benchmark ids: `furmark-gl`, `furmark-vk`, `heaven`, `superposition`. Test hooks: `--debug-freeze <s>` freezes the program after that many seconds, to check hang detection; `--no-draw-s <s>` shortens the never-drew limit; `--cancel-after <s>` presses Stop; `--fake-events <file.json>` reads Event Log entries from a file instead of Windows (`[{ "unreadable": true }]`: the log can’t be read); `--fake-foreground <file.json>` says which program has the active window and which other programs use the GPU, instead of asking Windows (`{ "watch": 3, "label": "Brave Browser" }` makes Brave active for the 3rd launch; `{ "gpu": 2, "label": "Brave Browser", "proc": "brave", "engine": "videodecode", "ms": 8000 }` gives Brave 8 s of video decoding in the 2nd, and `"gpu": 0` in the ready check before a test), and nothing is brought to the front (this one also works in window mode); `--pretend-admin` lets the window start a test without admin rights, for the fake tools only; `--program-files <dir>` looks for the tools in `<dir>` and `<dir>\x86` instead of the real Program Files folders; `--desktop-dir <dir>` puts the desktop shortcut in `<dir>` instead of your desktop (the end-to-end tests always pass it).

Screenshot mode: `npx electron . --screenshot shot.png --page test` (also `--expand <version>` and `--data-dir`).

Test hook for Watch a game: `--save-trace <file>` saves the next watch's trace, and `node test/tools/replay-trace.cjs <file>` runs it through the current rules in `shared/deep.cjs` again.

Test hooks for notifications: `--notify-log <file>` writes each "test finished" notification to a file instead of showing it (in command-line mode too).

Results are stored in `%APPDATA%\DriverDuel\results.db` (SQLite), test logs included.

## Roadmap

- ~~Step 2: stability tests~~ (done)
- ~~Step 3: Unigine benchmarks, live FPS view~~ (done). Game benchmarks were tried and dropped.
- ~~Step 4: per-benchmark charts, frame-time graphs, drift check, editable weights~~ (done)
