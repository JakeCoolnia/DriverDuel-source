'use strict';

const { powershell } = require('./proc.cjs');

/**
 * The PCIe devices between the NVIDIA card and the CPU: the card itself, the
 * other functions on its link (HDMI audio), and every bridge / root port
 * above it. Hardware errors only count against a driver when they come from
 * one of these.
 * Returns [{ instanceId, hardwareId, bus, device, function }] (empty if not found).
 */
async function gpuPciePath() {
  const script = `
function Loc($id) { (Get-PnpDeviceProperty -InstanceId $id -KeyName DEVPKEY_Device_LocationInfo -ErrorAction SilentlyContinue).Data }
function Parent($id) { (Get-PnpDeviceProperty -InstanceId $id -KeyName DEVPKEY_Device_Parent -ErrorAction SilentlyContinue).Data }
$gpu = Get-PnpDevice -PresentOnly -Class Display | Where-Object { $_.InstanceId -like 'PCI\\VEN_10DE*' } | Select-Object -First 1
if (-not $gpu) { '[]'; return }
$ids = New-Object System.Collections.Generic.List[string]
$id = $gpu.InstanceId
while ($id -and $id -like 'PCI\\*') { $ids.Add($id); $id = Parent $id }
$p = Parent $gpu.InstanceId
if ($p) { foreach ($c in @((Get-PnpDeviceProperty -InstanceId $p -KeyName DEVPKEY_Device_Children -ErrorAction SilentlyContinue).Data)) { if ($c -and -not $ids.Contains($c)) { $ids.Add($c) } } }
$r = foreach ($i in $ids) { [pscustomobject]@{ instanceId = $i; location = [string](Loc $i) } }
ConvertTo-Json -InputObject @($r) -Compress`;
  const res = await powershell(script, { timeoutMs: 30000 });
  if (res.code !== 0 || !res.stdout.trim()) return [];
  return JSON.parse(res.stdout).map(parsePathEntry);
}

function parsePathEntry({ instanceId, location }) {
  const m = String(location || '').match(/PCI bus (\d+), device (\d+), function (\d+)/i);
  return {
    instanceId,
    hardwareId: String(instanceId).split('\\').slice(0, 2).join('\\').toUpperCase(),
    bus: m ? Number(m[1]) : null,
    device: m ? Number(m[2]) : null,
    function: m ? Number(m[3]) : null,
  };
}

module.exports = { gpuPciePath, parsePathEntry };
