# Checks the installed DriverDuel (or one at -Exe): starts it with --smoke-test on a
# throwaway data folder, so your results are never touched, and prints what it found.
# The app always asks for admin rights, so approve the Windows prompt when it appears.
#   powershell -ExecutionPolicy Bypass -File test/smoke-installed.ps1 [-Exe path] [-RealData]
param(
  [string]$Exe = "$env:LOCALAPPDATA\Programs\DriverDuel\DriverDuel.exe",
  # Use your own data folder (%APPDATA%\DriverDuel) instead: checks an upgrade kept your results.
  [switch]$RealData
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $Exe)) { Write-Host "Not installed: $Exe"; exit 2 }
$work = Join-Path $env:TEMP ("driverduel-smoke-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force $work | Out-Null
$out = Join-Path $work 'smoke.json'
$appArgs = @('--smoke-test', $out)
if (-not $RealData) { $appArgs += @('--data-dir', (Join-Path $work 'data')) }
$p = Start-Process -FilePath $Exe -ArgumentList $appArgs -PassThru
if (-not $p.WaitForExit(90000)) { $p.Kill(); Write-Host 'FAIL: the app didn''t finish within 90 s'; exit 1 }
if (-not (Test-Path $out)) { Write-Host 'FAIL: no result (did it start? was the admin prompt declined?)'; exit 1 }
$r = Get-Content $out -Raw | ConvertFrom-Json
Write-Host ("DriverDuel {0} · packaged {1} · admin {2} · {3} runs · data {4}" -f $r.version, $r.packaged, $r.elevated, $r.runs, $r.dataDir)
$r.pages.PSObject.Properties | ForEach-Object { Write-Host ("  page {0}: {1}" -f $_.Name, $(if ($_.Value) { 'ok' } else { 'FAIL' })) }
$r.errors | ForEach-Object { Write-Host "  error: $_" }
Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
if ($r.ok) { Write-Host 'smoke: passed'; exit 0 } else { Write-Host 'smoke: FAILED'; exit 1 }
