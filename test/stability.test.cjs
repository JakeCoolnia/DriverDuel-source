'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyEvent, classifyEvents, legResult, driverStability } = require('../shared/stability.cjs');
const { stressLegSeconds } = require('../main/runner.cjs');

const ev = (provider, id, level, message = '', at = 1000) => ({ provider, id, level, message, at });

test('driver resets, NVIDIA errors, blue screens and restarts fail', () => {
  assert.deepEqual(classifyEvent(ev('Display', 4101, 3)), { kind: 'tdr', severity: 'fail' });
  // Real event from this PC: nvlddmkm 153, level Error.
  assert.deepEqual(classifyEvent(ev('nvlddmkm', 153, 2, '\\Device\\Video3 Error occurred on GPUID: 100')), { kind: 'nvlddmkm', severity: 'fail' });
  assert.deepEqual(classifyEvent(ev('Microsoft-Windows-WER-SystemErrorReporting', 1001, 2)), { kind: 'bugcheck', severity: 'fail' });
  assert.deepEqual(classifyEvent(ev('Microsoft-Windows-Kernel-Power', 41, 1)), { kind: 'unexpected-restart', severity: 'fail' });
  assert.deepEqual(classifyEvent(ev('EventLog', 6008, 2)), { kind: 'unexpected-restart', severity: 'fail' });
  assert.deepEqual(classifyEvent(ev('Microsoft-Windows-WHEA-Logger', 18, 2)), { kind: 'whea-fatal', severity: 'fail' });
});

test('corrected hardware errors and nvlddmkm warnings only warn; info is ignored', () => {
  // Real event from this PC: WHEA 17, level Warning (corrected PCIe error).
  assert.deepEqual(classifyEvent(ev('Microsoft-Windows-WHEA-Logger', 17, 3)), { kind: 'whea-corrected', severity: 'warn' });
  assert.deepEqual(classifyEvent(ev('nvlddmkm', 14, 3)), { kind: 'nvlddmkm-warn', severity: 'warn' });
  assert.equal(classifyEvent(ev('Microsoft-Windows-WHEA-Logger', 3, 4)), null);
  assert.equal(classifyEvent(ev('Display', 4100, 4)), null);
});

// The real PCIe path of the RTX 5080 on this PC, and a real WHEA 17 message.
const GPU_PATH = [
  { hardwareId: 'PCI\\VEN_10DE&DEV_2C02&SUBSYS_89E11043&REV_A1', bus: 1, device: 0, function: 0 },
  { hardwareId: 'PCI\\VEN_8086&DEV_A70D&SUBSYS_86941043&REV_01', bus: 0, device: 1, function: 0 },
  { hardwareId: 'PCI\\VEN_10DE&DEV_22E9&SUBSYS_000010DE&REV_A1', bus: 1, device: 0, function: 1 },
];
const wheaMsg = (bdf, name) => `A corrected hardware error has occurred.\r\n\r\nComponent: PCI Express Root Port\r\nError Source: Advanced Error Reporting (PCI Express)\r\n\r\nPrimary Bus:Device:Function: ${bdf}\r\nSecondary Bus:Device:Function: 0x0:0x0:0x0\r\nPrimary Device Name:${name}\r\nSecondary Device Name: `;
const SATA_PORT = wheaMsg('0x0:0x1C:0x1', 'PCI\\VEN_8086&DEV_7AB9&SUBSYS_86941043&REV_11');
const GPU_PORT = wheaMsg('0x0:0x1:0x0', 'PCI\\VEN_8086&DEV_A70D&SUBSYS_86941043&REV_01');

test('hardware errors from another device (the chipset SATA port) are info only', () => {
  assert.deepEqual(classifyEvent(ev('Microsoft-Windows-WHEA-Logger', 17, 3, SATA_PORT), [], GPU_PATH), { kind: 'whea-other', severity: 'info' });
  assert.deepEqual(classifyEvent(ev('Microsoft-Windows-WHEA-Logger', 18, 2, SATA_PORT), [], GPU_PATH), { kind: 'whea-other', severity: 'info' });
  // No device named at all (e.g. a CPU error): not the card's link either.
  assert.deepEqual(classifyEvent(ev('Microsoft-Windows-WHEA-Logger', 19, 3, 'A corrected hardware error has occurred.'), [], GPU_PATH), { kind: 'whea-other', severity: 'info' });
});

test('hardware errors on the card or its PCIe port still count', () => {
  assert.deepEqual(classifyEvent(ev('Microsoft-Windows-WHEA-Logger', 17, 3, GPU_PORT), [], GPU_PATH), { kind: 'whea-corrected', severity: 'warn' });
  assert.deepEqual(classifyEvent(ev('Microsoft-Windows-WHEA-Logger', 18, 2, GPU_PORT), [], GPU_PATH), { kind: 'whea-fatal', severity: 'fail' });
  const onCard = wheaMsg('0x1:0x0:0x0', 'PCI\\VEN_10DE&DEV_2C02&SUBSYS_89E11043&REV_A1');
  assert.deepEqual(classifyEvent(ev('Microsoft-Windows-WHEA-Logger', 17, 3, onCard), [], GPU_PATH), { kind: 'whea-corrected', severity: 'warn' });
});

test('same device type at a different address is not the card’s port', () => {
  const otherSlot = wheaMsg('0x0:0x6:0x0', 'PCI\\VEN_8086&DEV_A70D&SUBSYS_86941043&REV_01');
  assert.equal(classifyEvent(ev('Microsoft-Windows-WHEA-Logger', 17, 3, otherSlot), [], GPU_PATH).severity, 'info');
});

test('if the card’s path is unknown, every hardware error counts', () => {
  assert.equal(classifyEvent(ev('Microsoft-Windows-WHEA-Logger', 17, 3, SATA_PORT), [], []).severity, 'warn');
  assert.equal(classifyEvent(ev('Microsoft-Windows-WHEA-Logger', 17, 3, SATA_PORT)).severity, 'warn');
});

test('info events never change a result', () => {
  assert.equal(legResult([{ severity: 'info' }, { severity: 'info' }]), 'pass');
  assert.equal(driverStability([{ driverVersion: 'A', result: 'pass' }], [{ driverVersion: 'A', severity: 'info' }]).get('A'), 'pass');
});

test('logged hardware errors name the device', () => {
  const [e] = classifyEvents([ev('Microsoft-Windows-WHEA-Logger', 17, 3, SATA_PORT)], [], GPU_PATH);
  assert.equal(e.message, 'A corrected hardware error has occurred. (PCI\\VEN_8086&DEV_7AB9 at 0:1C.1)');
});

test('re-logged Windows Error Reporting hang reports are ignored (their time is not when the hang happened)', () => {
  assert.equal(classifyEvent(ev('Windows Error Reporting', 1001, 4, 'Event Name: LiveKernelEvent\nP1: 141')), null);
});

test('application crashes only count for the test program', () => {
  assert.deepEqual(classifyEvent(ev('Application Error', 1000, 2, 'Faulting application name: furmark.exe, version: 2.11'), ['furmark.exe']), { kind: 'app-crash', severity: 'fail' });
  assert.equal(classifyEvent(ev('Application Error', 1000, 2, 'Faulting application name: chrome.exe'), ['furmark.exe']), null);
});

test('duplicates in the same second are merged; nvlddmkm number noise is trimmed', () => {
  const raw = [
    ev('nvlddmkm', 153, 2, '\\Device\\Video3 Error occurred on GPUID: 100 0 0 0 0 2 0 48 0 0 0', 5000),
    ev('nvlddmkm', 153, 2, '\\Device\\Video3 Error occurred on GPUID: 100 0 0 0 0 2 0 48 0 0 0', 5400),
    ev('nvlddmkm', 153, 2, 'x', 7000),
    ev('Service Control Manager', 7036, 4, 'noise', 5000),
  ];
  const out = classifyEvents(raw, []);
  assert.equal(out.length, 2);
  assert.equal(out[0].message, '\\Device\\Video3 Error occurred on GPUID: 100');
});

test('leg result: any failure fails; stopped or broken legs never pass', () => {
  assert.equal(legResult([]), 'pass');
  assert.equal(legResult([{ severity: 'warn' }]), 'warn');
  assert.equal(legResult([{ severity: 'warn' }, { severity: 'fail' }]), 'fail');
  assert.equal(legResult([], { cancelled: true }), 'cancelled');
  assert.equal(legResult([{ severity: 'fail' }], { cancelled: true }), 'fail');
  assert.equal(legResult([], { error: 'no frames' }), 'error');
});

test('driver stability status', () => {
  const legs = [
    { driverVersion: 'A', result: 'pass' },
    { driverVersion: 'B', result: 'pass' },
    { driverVersion: 'C', result: 'cancelled' },
    { driverVersion: 'D', result: 'interrupted' },
    { driverVersion: 'E', result: 'pass' }, { driverVersion: 'E', result: 'fail' },
  ];
  const events = [
    { driverVersion: 'B', severity: 'warn' },
    { driverVersion: 'F', severity: 'fail' }, // driver reset during a benchmark, no stress test yet
    { driverVersion: 'G', severity: 'warn' }, // warning during a benchmark, no stress test yet
  ];
  const m = driverStability(legs, events);
  assert.equal(m.get('A'), 'pass');
  assert.equal(m.get('B'), 'warn');
  assert.equal(m.get('C'), 'untested');
  assert.equal(m.get('D'), 'untested');
  assert.equal(m.get('E'), 'fail');
  assert.equal(m.get('F'), 'fail');
  assert.equal(m.get('G'), 'untested');
});

test('stress length: preset or custom seconds', () => {
  assert.equal(stressLegSeconds({ stabilityPreset: 'quick' }), 600);
  assert.equal(stressLegSeconds({ stabilityPreset: 'standard' }), 1800);
  assert.equal(stressLegSeconds({ stabilityPreset: 'long' }), 3600);
  assert.equal(stressLegSeconds({ stabilityPreset: null }), 0);
  assert.equal(stressLegSeconds({ stabilityPreset: 'standard', stabilityLegS: 45 }), 45);
});
