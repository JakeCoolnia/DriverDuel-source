# Runs INSIDE Windows Sandbox (a throwaway Windows that has never seen DriverDuel, and has no
# NVIDIA card). Tests: fresh install, first start, a clean uninstall, and an upgrade from the
# previous release that keeps your results. Results go to C:\results\results.json (a folder
# shared with your PC).
$ErrorActionPreference = 'Continue'
$in = 'C:\driverduel-test'
$out = 'C:\results'
$log = Join-Path $out 'log.txt'
function Say($m) { "$((Get-Date).ToString('HH:mm:ss')) $m" | Tee-Object -FilePath $log -Append | Out-Null }
$results = [ordered]@{}
# What driverduel://test opens (a notification click), or nothing.
function LinkCommand { (Get-ItemProperty 'HKCU:\Software\Classes\driverduel\shell\open\command' -ErrorAction SilentlyContinue).'(default)' }
function Check($name, $ok, $detail) { $results[$name] = [ordered]@{ ok = [bool]$ok; detail = "$detail" }; Say "$(if ($ok) { 'PASS' } else { 'FAIL' })  $name  $detail" }

$cfg = Get-Content (Join-Path $in 'versions.json') -Raw | ConvertFrom-Json
$dir = "$env:LOCALAPPDATA\Programs\DriverDuel"
$exe = "$dir\DriverDuel.exe"
$data = "$env:APPDATA\DriverDuel"
$lnk = "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\DriverDuel.lnk"
$uninstallKey = { Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object DisplayName -eq 'DriverDuel' }
# Run a local copy (Windows can refuse to start programs straight from the shared folder) and log why if it fails.
function Install($file) {
  try {
    $local = Join-Path $env:TEMP $file
    Copy-Item (Join-Path $in $file) $local -Force -ErrorAction Stop
    Unblock-File $local -ErrorAction SilentlyContinue
    $p = Start-Process $local -ArgumentList '/S' -PassThru -ErrorAction Stop
    $p.WaitForExit(300000) | Out-Null
    Start-Sleep 3
    StopApp # the installer may open the app when it finishes
    return $p.ExitCode
  } catch { Say "install error ($file): $($_.Exception.Message)"; return $null }
}
function StartApp { Start-Process $exe; $t = Get-Date; while (((Get-Date) - $t).TotalSeconds -lt 45) { $w = Get-Process DriverDuel -ErrorAction SilentlyContinue | Where-Object MainWindowTitle; if ($w) { return $w }; Start-Sleep 1 }; return $null }
function StopApp { Get-Process DriverDuel -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep 3 }
# The app's own check (--smoke-test): opens every page, reports version, runs and errors.
function Smoke($name, [switch]$RealData) {
  $file = Join-Path $out "smoke-$name.json"
  $a = @('--smoke-test', $file)
  if (-not $RealData) { $a += @('--data-dir', (Join-Path $env:TEMP "smoke-$name")) }
  $p = Start-Process $exe -ArgumentList $a -PassThru
  if (-not $p.WaitForExit(90000)) { $p.Kill() }
  if (Test-Path $file) { return Get-Content $file -Raw | ConvertFrom-Json }
  return $null
}
function Shot($name) {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
  $bmp.Save((Join-Path $out "$name.png")); $g.Dispose(); $bmp.Dispose()
}
function Describe($s) { if (-not $s) { 'no result' } else { "pages: $(($s.pages.PSObject.Properties | ForEach-Object { "$($_.Name) $(if ($_.Value) { 'ok' } else { 'FAIL' })" }) -join ', '); errors: $(@($s.errors).Count) $(@($s.errors) -join ' | ')" } }

# Newer Windows Sandbox images start with Smart App Control on, which blocks any unsigned program,
# DriverDuel's installer included. Most PCs have it off (it can only be on for clean installs), so
# the test turns it off in this throwaway Windows only.
$ci = 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy'
$sac = (Get-ItemProperty $ci -ErrorAction SilentlyContinue).VerifiedAndReputablePolicyState
if ($sac) { Set-ItemProperty $ci -Name VerifiedAndReputablePolicyState -Value 0 -Type DWord; & CiTool.exe --refresh --json | Out-Null; Start-Sleep 3 }
Say "Sandbox: Windows $([Environment]::OSVersion.Version), testing new $($cfg.new) and previous $($cfg.previous) (Smart App Control was $(if ($sac -eq 1) { 'on, turned off' } elseif ($sac -eq 2) { 'evaluating, turned off' } else { 'off' }))"
Check 'Clean machine: no DriverDuel yet' (-not (Test-Path $exe) -and -not (Test-Path $data)) ''

# 1. Fresh install of the new version.
$code = Install $cfg.newFile
$v = if (Test-Path $exe) { (Get-Item $exe).VersionInfo.ProductVersion } else { 'missing' }
Check 'Fresh install: installer finishes silently' ($code -eq 0) "exit code $code"
Check 'Fresh install: the right version is installed' ($v -like "$($cfg.new)*") "installed $v"
Check 'Fresh install: Start menu shortcut points at DriverDuel' ((Test-Path $lnk) -and ((New-Object -ComObject WScript.Shell).CreateShortcut($lnk).TargetPath -eq $exe)) ''
Check 'Fresh install: notification clicks open DriverDuel (driverduel:// link)' ((LinkCommand) -eq "`"$exe`" `"%1`"") "$(LinkCommand)"
Check 'Fresh install: listed in Installed apps' ((& $uninstallKey).DisplayVersion -eq $cfg.new) "$((& $uninstallKey).DisplayVersion)"
$w = StartApp
Start-Sleep 6; Shot 'fresh-first-start'
Check 'First start: the window opens' ($null -ne $w) "$($w.MainWindowTitle)"
Check 'First start: data folder and results database created' (Test-Path "$data\results.db") ''
StopApp
$s = Smoke 'fresh'
Check 'First start: every page opens with no errors (no NVIDIA card here)' ($s -and $s.ok) (Describe $s)
Check 'First start: it says which version it is' ($s -and $s.version -eq $cfg.new -and $s.packaged) "$($s.version), packaged $($s.packaged)"
Check "First start: no What's new card on a fresh install" ($s -and -not $s.whatsNewCard) "$($s.whatsNewCard)"

# The installed app must refuse remote debugging (another program could drive it, as admin).
$p = Start-Process $exe -ArgumentList '--remote-debugging-port=9555', '--data-dir', (Join-Path $env:TEMP 'debug-check') -PassThru
$exited = $p.WaitForExit(15000)
$open = $false; try { $open = [bool](Invoke-WebRequest 'http://127.0.0.1:9555/json/version' -UseBasicParsing -TimeoutSec 3) } catch { }
Check 'Security: refuses to start with remote debugging' ($exited -and -not $open) "exited $exited, debug port open $open"
StopApp
# A notification click with DriverDuel closed: the link opens it (on Run test, see link-cold-start).
Start-Process 'driverduel://test'
$t = Get-Date; $lw = $null
while (((Get-Date) - $t).TotalSeconds -lt 45 -and -not $lw) { $lw = Get-Process DriverDuel -ErrorAction SilentlyContinue | Where-Object MainWindowTitle; Start-Sleep 1 }
Start-Sleep 6; Shot 'link-cold-start'
Check 'Notification link: opens DriverDuel when it is closed' ($null -ne $lw) ''
StopApp

# 2. Clean uninstall (your results are kept on purpose, like most Windows apps).
$un = Get-ChildItem $dir -Filter 'Uninstall*.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($un) { $p = Start-Process $un.FullName -ArgumentList '/S' -PassThru; $p.WaitForExit(120000) | Out-Null }
# The uninstaller hands over to a copy of itself and removes the shortcut and the
# Installed apps entry after the files, so wait for all three.
$t = Get-Date; while (((Test-Path $exe) -or (Test-Path $lnk) -or (& $uninstallKey)) -and ((Get-Date) - $t).TotalSeconds -lt 90) { Start-Sleep 2 }
Check 'Uninstall: program removed' (-not (Test-Path $exe)) ''
Check 'Uninstall: Start menu shortcut removed' (-not (Test-Path $lnk)) ''
Check 'Uninstall: driverduel:// link removed' (-not (Test-Path 'HKCU:\Software\Classes\driverduel')) "$(LinkCommand)"
Check 'Uninstall: removed from Installed apps' ($null -eq (& $uninstallKey)) ''
Check 'Uninstall: results folder kept for a reinstall' (Test-Path "$data\results.db") ''
Remove-Item -Recurse -Force $data -ErrorAction SilentlyContinue

# 3. Upgrade: the previous release first, holding results, then the new version over it
#    (exactly what Restart to update runs: the new installer, silently).
$code = Install $cfg.previousFile
Check "Upgrade: previous version $($cfg.previous) installed first" ((Get-Item $exe -ErrorAction SilentlyContinue).VersionInfo.ProductVersion -like "$($cfg.previous)*") "exit $code"
$w = StartApp; Start-Sleep 5; StopApp
# Results from earlier tests: a database with demo runs in place of the empty one it made.
Remove-Item "$data\results.db*" -Force -ErrorAction SilentlyContinue
Copy-Item (Join-Path $in 'seeded.db') "$data\results.db"
$code = Install $cfg.newFile
$v = (Get-Item $exe -ErrorAction SilentlyContinue).VersionInfo.ProductVersion
Check 'Upgrade: installs over the old version' ($code -eq 0 -and $v -like "$($cfg.new)*") "exit $code, now $v"
Check 'Upgrade: notification clicks open DriverDuel (link kept)' ((LinkCommand) -eq "`"$exe`" `"%1`"") "$(LinkCommand)"
Check 'Upgrade: only one DriverDuel in Installed apps' (@(& $uninstallKey).Count -eq 1) "$(@(& $uninstallKey).Count)"
$s = Smoke 'upgrade' -RealData
Check 'Upgrade: your results are kept' ($s -and $s.runs -eq $cfg.seededRuns) "$($s.runs) of $($cfg.seededRuns) runs"
Check 'Upgrade: every page opens with no errors' ($s -and $s.ok) (Describe $s)
Check 'Upgrade: every run says how it was measured (filled in from how its start was found)' ($s -and $s.methodsSet -eq $cfg.seededRuns -and $s.methodsWrong -eq 0) "$($s.methodsSet) of $($cfg.seededRuns) set, $($s.methodsWrong) wrong"
Check 'Upgrade: test logs can be saved (table added)' ($s -and $s.logTable) ''
Check 'Upgrade: watched games can be saved (table added)' ($s -and $s.watchTable) ''
Check 'Upgrade: runs get the refresh rate, pacing and deep-trace columns' ($s -and $s.runColumns110) ''
Check 'Upgrade: Stutter Detection opens' ($s -and $s.pages.stutters) ''
Check "Upgrade: What's new shows this version's notes" ($s -and $s.whatsNewCard -like "*$($cfg.new)*") "$($s.whatsNewCard)"
$w = StartApp; Start-Sleep 6; Shot 'after-upgrade'
Check 'Upgrade: the new version starts' ($null -ne $w) ''
# What a notification click does: open driverduel://test with the app open (on the leaderboard).
# Windows starts the installed copy, which hands the link to the open window (now on Run test,
# see the link-handoff screenshot) and closes.
$before = @(Get-Process DriverDuel -ErrorAction SilentlyContinue).Count
$main = ($w | Select-Object -First 1).Id
Start-Process 'driverduel://test'
Start-Sleep 12; Shot 'link-handoff'
$wins = @(Get-Process DriverDuel -ErrorAction SilentlyContinue | Where-Object MainWindowTitle)
Check 'Notification link: the open window takes it, and the extra copy closes' ($wins.Count -eq 1 -and $wins[0].Id -eq $main -and @(Get-Process DriverDuel -ErrorAction SilentlyContinue).Count -le $before) "windows $($wins.Count), processes $before -> $(@(Get-Process DriverDuel -ErrorAction SilentlyContinue).Count)"
StopApp

# 4. Install on close (only with -UpdateDir): the installed app finds a newer version on a
#    local server standing in for GitHub, downloads it in the background, and installs it
#    silently when its window is closed, without opening again.
$upd = Join-Path $in 'update'
if (Test-Path (Join-Path $upd 'latest.yml')) {
  $next = ((Get-Content (Join-Path $upd 'latest.yml')) -match '^version:' | Select-Object -First 1) -replace '^version:\s*', ''
  $server = Start-Job -ArgumentList $upd -ScriptBlock {
    param($root)
    $l = New-Object System.Net.HttpListener; $l.Prefixes.Add('http://127.0.0.1:8765/'); $l.Start()
    while ($l.IsListening) {
      $c = $l.GetContext(); $f = Join-Path $root ([uri]::UnescapeDataString($c.Request.Url.AbsolutePath.TrimStart('/')))
      if (Test-Path $f -PathType Leaf) { $b = [IO.File]::ReadAllBytes($f); $c.Response.ContentLength64 = $b.Length; $c.Response.OutputStream.Write($b, 0, $b.Length) } else { $c.Response.StatusCode = 404 }
      $c.Response.Close()
    }
  }
  Start-Sleep 3
  "provider: generic`nurl: http://127.0.0.1:8765/`nupdaterCacheDirName: driverduel-updater" | Set-Content "$dir\resources\app-update.yml" -Encoding ascii
  $pending = "$env:LOCALAPPDATA\driverduel-updater\pending"
  $w = StartApp
  $t = Get-Date; while (-not (Test-Path "$pending\update-info.json") -and ((Get-Date) - $t).TotalSeconds -lt 180) { Start-Sleep 2 }
  Start-Sleep 5
  Check "Install on close: $next downloaded in the background" (Test-Path "$pending\update-info.json") "$(@(Get-ChildItem $pending -ErrorAction SilentlyContinue).Name -join ', ')"
  Check 'Install on close: the app is still on the old version until it closes' ((Get-Item $exe).VersionInfo.ProductVersion -like "$($cfg.new)*") ''
  if ($w) { [void]$w.CloseMainWindow() }
  $t = Get-Date; while ((Get-Process DriverDuel -ErrorAction SilentlyContinue) -and ((Get-Date) - $t).TotalSeconds -lt 30) { Start-Sleep 1 }
  $t = Get-Date; while ((& $uninstallKey).DisplayVersion -ne $next -and ((Get-Date) - $t).TotalSeconds -lt 240) { Start-Sleep 2 }
  Start-Sleep 15 # long enough for the app to have opened again, if it were going to
  $v = (Get-Item $exe -ErrorAction SilentlyContinue).VersionInfo.ProductVersion
  Check "Install on close: closing the window installs $next" ($v -like "$next*" -and (& $uninstallKey).DisplayVersion -eq $next) "now $v"
  Shot 'after-install-on-close'
  # 1.0.7's uninstaller removes the link first; the update's install writes it again.
  Check 'Install on close: notification clicks still open DriverDuel (link kept)' ((LinkCommand) -eq "`"$exe`" `"%1`"") "$(LinkCommand)"
  Check "Install on close: silent, and the app doesn't open again" (-not (Get-Process DriverDuel -ErrorAction SilentlyContinue)) ''
  $s = Smoke 'install-on-close' -RealData
  Check 'Install on close: your results are kept' ($s -and $s.runs -eq $cfg.seededRuns -and $s.ok) "$($s.runs) of $($cfg.seededRuns) runs; $(Describe $s)"
  Stop-Job $server -ErrorAction SilentlyContinue
}

$results | ConvertTo-Json -Depth 4 | Set-Content (Join-Path $out 'results.json') -Encoding utf8
Say 'DONE'
