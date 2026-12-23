# Install tests in Windows Sandbox

Windows Sandbox is a throwaway copy of Windows built into Windows 11 Pro. Everything in it is wiped when it closes, so it's a true "PC that has never seen DriverDuel" (and has no NVIDIA card, so it also checks the app copes without one).

`run-sandbox.ps1` starts it with no network, shares the installers and a results database with demo runs, and runs `inside.ps1`, which checks:

- **Fresh install:** the installer finishes silently, the right version is installed, the Start menu shortcut and the Installed apps entry are right.
- **First start:** the window opens, the results database is created, and the app's own check (`--smoke-test`) opens every page with no errors.
- **Security:** the installed app doesn't open a remote debugging port.
- **Uninstall:** the program, shortcut and Installed apps entry are removed (results are kept on purpose, in case you reinstall).
- **Upgrade:** the previous release is installed and given results, then the new version is installed over it, exactly as Restart to update does. The version changes, every result is kept, there's only one DriverDuel in Installed apps, and every page opens with no errors.

- **Install on close** (with `-UpdateDir`): the installed app finds a newer version on a local server inside the sandbox (standing in for GitHub), downloads it in the background, and installs it silently when its window is closed. It must not open again by itself, and every result is kept.

Screenshots of the first start and the upgraded app are saved with the results.

For the install-on-close check, build a throwaway copy with a version number higher than the one being tested (9.9.9 always is) into a separate folder (never `release\`), then pass that folder:

```powershell
npx electron-builder --win --publish never -c.extraMetadata.version=9.9.9 -c.directories.output=$env:TEMP\driverduel-update-test
.\test\sandbox\run-sandbox.ps1 -UpdateDir $env:TEMP\driverduel-update-test
```

## Switch Windows Sandbox on (once)

Run this in PowerShell **as administrator**, then restart the PC:

```powershell
Enable-WindowsOptionalFeature -Online -FeatureName Containers-DisposableClientVM -All
```

## Run it

In the `gpu-driver-tester` folder, after building the installer:

```powershell
.\test\sandbox\run-sandbox.ps1
```

It tests `release\DriverDuel-Setup-<version>.exe` (the version in package.json) against the newest older installer in `release\`.
