# Fresh install, upgrade and uninstall test in Windows Sandbox (a throwaway Windows that is wiped
# when it closes). Needs Windows Sandbox switched on once: see test/sandbox/README.md.
#
# Usage (in the gpu-driver-tester folder):  .\test\sandbox\run-sandbox.ps1 [-New 1.0.5] [-Previous 1.0.4] [-UpdateDir dir]
#   -New       the version to test, from release\DriverDuel-Setup-<New>.exe (default: package.json)
#   -Previous  the last release, from release\DriverDuel-Setup-<Previous>.exe (default: the newest before -New)
#   -UpdateDir a build of a newer version (its installer, .blockmap and latest.yml, e.g. made with
#              electron-builder -c.extraMetadata.version=<higher> -c.directories.output=<dir>):
#              also tests that an update downloaded in the background installs when the app closes
param([string]$New, [string]$Previous, [string]$UpdateDir, [int]$TimeoutMinutes = 25)
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$sandboxExe = "$env:windir\System32\WindowsSandbox.exe"
if (-not (Test-Path $sandboxExe)) { Write-Host 'Windows Sandbox is not switched on. See test\sandbox\README.md.'; exit 2 }

if (-not $New) { $New = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version }
$newFile = Join-Path $root "release\DriverDuel-Setup-$New.exe"
if (-not (Test-Path $newFile)) { Write-Host "Not found: $newFile (build the installer first)"; exit 2 }
if (-not $Previous) {
  $Previous = Get-ChildItem (Join-Path $root 'release') -Filter 'DriverDuel-Setup-*.exe' |
    ForEach-Object { if ($_.Name -match '^DriverDuel-Setup-(\d+\.\d+\.\d+)\.exe$') { [version]$Matches[1] } } |
    Where-Object { $_ -lt [version]$New } | Sort-Object -Descending | Select-Object -First 1 | ForEach-Object { "$_" }
}
$prevFile = Join-Path $root "release\DriverDuel-Setup-$Previous.exe"
if (-not (Test-Path $prevFile)) { Write-Host "Not found: $prevFile"; exit 2 }

# A folder shared read-only with the sandbox (installers, script, a results database with demo
# runs) and one it writes results to.
$work = Join-Path $env:TEMP 'driverduel-sandbox'
Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
$share = New-Item -ItemType Directory -Force (Join-Path $work 'in')
$results = New-Item -ItemType Directory -Force (Join-Path $work 'results')
Copy-Item $newFile, $prevFile, (Join-Path $PSScriptRoot 'inside.ps1') $share
if ($UpdateDir) {
  $u = New-Item -ItemType Directory -Force (Join-Path $share 'update')
  Copy-Item (Join-Path $UpdateDir 'latest.yml'), (Join-Path $UpdateDir '*.exe'), (Join-Path $UpdateDir '*.blockmap') $u
}
$seedDir = New-Item -ItemType Directory -Force (Join-Path $work 'seed')
& node -e "require(process.argv[1]).seed(process.argv[2])" (Join-Path $root 'test\tools\seed.cjs') $seedDir
& node -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);d.exec('PRAGMA wal_checkpoint(TRUNCATE)');d.close()" (Join-Path $seedDir 'results.db')
# Shaped the way 1.0.6 leaves it (see as-106.cjs).
& node (Join-Path $root 'test\sandbox\as-106.cjs') (Join-Path $seedDir 'results.db')
Copy-Item (Join-Path $seedDir 'results.db') (Join-Path $share 'seeded.db')
$runs = & node -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1],{readOnly:true});console.log(d.prepare('SELECT COUNT(*) n FROM runs').get().n)" (Join-Path $share 'seeded.db')
@{ new = $New; newFile = (Split-Path $newFile -Leaf); previous = $Previous; previousFile = (Split-Path $prevFile -Leaf); seededRuns = [int]$runs } | ConvertTo-Json | Set-Content (Join-Path $share 'versions.json')

$wsb = Join-Path $work 'driverduel-test.wsb'
@"
<Configuration>
  <VGpu>Disable</VGpu>
  <Networking>Disable</Networking>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <MappedFolders>
    <MappedFolder><HostFolder>$share</HostFolder><SandboxFolder>C:\driverduel-test</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>$results</HostFolder><SandboxFolder>C:\results</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
  </MappedFolders>
  <LogonCommand><Command>powershell.exe -ExecutionPolicy Bypass -NoProfile -File C:\driverduel-test\inside.ps1</Command></LogonCommand>
</Configuration>
"@ | Set-Content $wsb -Encoding utf8

Write-Host "Starting Windows Sandbox: new $New, previous $Previous (no network, wiped afterwards)..."
# Windows runs one Sandbox at a time; right after another one closes, a launch can silently do
# nothing. If the test hasn't started writing its log after 2 minutes, launch once more.
Start-Process $sandboxExe -ArgumentList "`"$wsb`""
$t0 = Get-Date
while (-not (Test-Path (Join-Path $results 'log.txt')) -and ((Get-Date) - $t0).TotalMinutes -lt 2) { Start-Sleep 5 }
if (-not (Test-Path (Join-Path $results 'log.txt'))) {
  Write-Host 'Sandbox did not start; trying again...'
  Get-Process WindowsSandbox* -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep 15
  Start-Process $sandboxExe -ArgumentList "`"$wsb`""
}
$t0 = Get-Date
while (-not (Test-Path (Join-Path $results 'results.json')) -and ((Get-Date) - $t0).TotalMinutes -lt $TimeoutMinutes) { Start-Sleep 5 }
Start-Sleep 2
Get-Process WindowsSandbox*, WindowsSandboxClient*, WindowsSandboxRemoteSession* -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

if (-not (Test-Path (Join-Path $results 'results.json'))) { Write-Host 'No results (timed out). Log:'; Get-Content (Join-Path $results 'log.txt') -ErrorAction SilentlyContinue; exit 1 }
$r = Get-Content (Join-Path $results 'results.json') -Raw | ConvertFrom-Json
$failed = 0
$props = @($r.PSObject.Properties)
foreach ($p in $props) { $s = if ($p.Value.ok) { 'PASS' } else { $failed++; 'FAIL' }; Write-Host "$s  $($p.Name)$(if ($p.Value.detail) { "  ($($p.Value.detail))" })" }
Write-Host "`n$($props.Count - $failed)/$($props.Count) passed. Screenshots and logs: $results"
exit [int]($failed -gt 0)
