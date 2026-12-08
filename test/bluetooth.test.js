'use strict';
/** Bluetooth helper against a fake BlueZ on a private D-Bus (no hardware needed). */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { Bluetooth } = require('../lib/bluetooth');

const quiet = { info() {}, warn() {}, debug() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 6000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return; await sleep(25); }
  throw new Error('timed out');
}

// the Python that has dbus + gi (on the Pi: python3; build machines may need a specific version)
const PY = ['python3', 'python3.12', 'python3.11'].find((p) => spawnSync(p, ['-c', 'import dbus, gi'], { stdio: 'ignore' }).status === 0);
const canRun = !!PY && spawnSync('dbus-daemon', ['--version'], { stdio: 'ignore' }).status === 0;

function startBus() {
  return new Promise((resolve, reject) => {
    const d = spawn('dbus-daemon', ['--session', '--nofork', '--print-address=1'], { stdio: ['ignore', 'pipe', 'inherit'] });
    d.stdout.setEncoding('utf8');
    d.stdout.once('data', (a) => resolve({ proc: d, address: a.trim().split('\n')[0] }));
    d.on('error', reject);
  });
}

function ctl(address, method, ...args) {
  const r = spawnSync('dbus-send', ['--print-reply=literal', `--bus=${address}`, '--dest=org.bluez', '/test', `net.adi2pi.Test.${method}`, ...args], { encoding: 'utf8' });
  return r.stdout.trim();
}

test('Bluetooth helper: pairing window, scan, pair, connect, forget, refusals', { skip: !canRun && 'python3-dbus or dbus-daemon missing' }, async () => {
  const bus = await startBus();
  const env = { DBUS_SESSION_BUS_ADDRESS: bus.address, DBUS_SYSTEM_BUS_ADDRESS: bus.address };
  const fake = spawn(PY, [path.join(__dirname, 'fake-bluez.py')], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => fake.stdout.once('data', r));
  const bt = new Bluetooth({ log: quiet, env, alias: 'ADI-2-Pi Test', python: PY });
  try {
    bt.start();
    await until(() => bt.state.available && bt.state.adapter && bt.state.adapter.powered);
    // prepared: our name, powered, not visible, agent registered as NoInputNoOutput
    assert.strictEqual(bt.state.adapter.name, 'ADI-2-Pi Test');
    assert.strictEqual(bt.state.adapter.discoverable, false);
    assert.strictEqual(bt.state.adapter.pairable, false);
    assert.match(ctl(bus.address, 'Agent'), /adi2pi/);
    assert.strictEqual(ctl(bus.address, 'Caps'), 'NoInputNoOutput');

    // a phone can't pair outside the pairing window
    assert.match(ctl(bus.address, 'IncomingPair', 'string:AA:AA:AA:AA:AA:01'), /false/);
    // pairing window: visible, and the phone can pair
    const st = await bt.cmd('pairing', { seconds: 60 });
    assert.ok(st.pairingUntil > Date.now());
    await until(() => bt.state.adapter.discoverable && bt.state.adapter.pairable);
    assert.match(ctl(bus.address, 'IncomingPair', 'string:AA:AA:AA:AA:AA:02'), /true/);
    await until(() => (bt.device('AA:AA:AA:AA:AA:02') || {}).trusted === true);
    const phone = bt.device('AA:AA:AA:AA:AA:02');
    assert.strictEqual(phone.canSend, true);
    assert.strictEqual(phone.canReceive, false);
    // only audio services
    assert.match(ctl(bus.address, 'Authorize', 'string:AA:AA:AA:AA:AA:02', 'string:00001105-0000-1000-8000-00805f9b34fb'), /false/, 'file transfer refused');
    assert.match(ctl(bus.address, 'Authorize', 'string:AA:AA:AA:AA:AA:02', 'string:0000110e-0000-1000-8000-00805f9b34fb'), /true/, 'AVRCP allowed');
    await bt.cmd('pairing', { seconds: 0 });
    await until(() => !bt.state.adapter.discoverable && !bt.state.pairingUntil);

    // search and pair headphones (outside the window: we start it, so the agent accepts)
    await bt.cmd('scan', { seconds: 20 });
    await until(() => bt.device('00:11:22:33:44:55'));
    const hp = bt.device('00:11:22:33:44:55');
    assert.strictEqual(hp.canReceive, true);
    assert.strictEqual(hp.rssi, -50);
    await bt.cmd('pair', { address: '00:11:22:33:44:55' });
    await until(() => { const d = bt.device('00:11:22:33:44:55'); return d.paired && d.trusted && d.connected; });
    assert.strictEqual(bt.device('00:11:22:33:44:55').bonded, true, 'the key is stored although the pairing window is closed');
    await until(() => !bt.state.adapter.pairable, 3000);
    // switched off: still known, connects again without pairing
    await bt.cmd('disconnect', { address: '00:11:22:33:44:55' });
    await until(() => !bt.device('00:11:22:33:44:55').connected);
    await sleep(300);
    assert.ok(bt.device('00:11:22:33:44:55'), 'still paired after disconnecting');
    await bt.cmd('connect', { address: '00:11:22:33:44:55' });
    await until(() => bt.device('00:11:22:33:44:55').connected);
    await bt.cmd('scan', { seconds: 0 });
    await until(() => !bt.state.adapter.discovering);

    // errors come back in plain words
    await assert.rejects(bt.cmd('connect', { address: '66:66:66:66:66:66' }), /Could not reach the device/);
    await assert.rejects(bt.cmd('connect', { address: '12:34:56:78:9A:BC' }), /no longer known|unknown device/);

    await bt.cmd('forget', { address: '00:11:22:33:44:55' });
    await until(() => !bt.device('00:11:22:33:44:55'));
  } finally {
    bt.stop();
    fake.kill();
    bus.proc.kill();
  }
});

test('Bluetooth helper: a USB adapter is used before the built-in one; the choice can be set; the other is switched off', { skip: !canRun && 'python3-dbus or dbus-daemon missing' }, async () => {
  const fs = require('fs');
  const os = require('os');
  // how the kernel shows the adapters: the Pi's built-in one on a serial line, a dongle on USB
  const sysfs = fs.mkdtempSync(path.join(os.tmpdir(), 'adi2pi-bt-sysfs-'));
  for (const [hci, dev] of [['hci0', '/sys/devices/platform/soc/fe201000.serial/serial0/serial0-0'], ['hci1', '/sys/devices/platform/scb/fd500000.pcie/pci0000:00/0000:00:00.0/0000:01:00.0/usb1/1-1/1-1.3/1-1.3:1.0']]) {
    fs.mkdirSync(path.join(sysfs, hci));
    fs.symlinkSync(dev, path.join(sysfs, hci, 'device'));
  }
  const bus = await startBus();
  const env = { DBUS_SESSION_BUS_ADDRESS: bus.address, DBUS_SYSTEM_BUS_ADDRESS: bus.address, ADI2PI_BT_SYSFS: sysfs };
  const fake = spawn(PY, [path.join(__dirname, 'fake-bluez.py')], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => fake.stdout.once('data', r));
  const BUILTIN = 'B8:27:EB:00:00:01', USB = '00:1A:7D:DA:71:0A';
  const bt = new Bluetooth({ log: quiet, env, alias: 'ADI-2-Pi Test', python: PY });
  const powered = (hci) => /true/.test(ctl(bus.address, 'Powered', `string:${hci}`));
  try {
    bt.start();
    await until(() => bt.state.available && bt.state.adapter && bt.state.adapter.powered);
    assert.strictEqual(bt.state.adapter.address, BUILTIN);
    assert.strictEqual(bt.state.adapter.bus, 'builtin');
    assert.strictEqual(bt.state.adapters.length, 1);
    assert.ok(bt.device('66:66:66:66:66:66'), 'the speaker paired with the built-in adapter is listed');

    // plugged in: used instead, the built-in one switched off; its pairings aren't listed
    ctl(bus.address, 'AddAdapter', 'string:hci1', `string:${USB}`);
    await until(() => bt.state.adapter && bt.state.adapter.address === USB);
    assert.strictEqual(bt.state.adapter.bus, 'usb');
    await until(() => bt.state.adapter.name === 'ADI-2-Pi Test' && bt.state.adapter.powered);   // set up with our name
    await until(() => !powered('hci0'));
    assert.ok(powered('hci1'));
    assert.strictEqual(bt.device('66:66:66:66:66:66'), null);
    assert.deepStrictEqual(bt.state.adapters.map((a) => [a.hci, a.bus, a.inUse, a.paired]), [['hci0', 'builtin', false, 1], ['hci1', 'usb', true, 0]]);

    // chosen by hand: the built-in one again, the USB one off
    const st = await bt.setAdapter(BUILTIN.toLowerCase());
    assert.strictEqual(st.adapter.address, BUILTIN);
    assert.strictEqual(st.adapterChoice, BUILTIN);
    await until(() => powered('hci0') && !powered('hci1'));
    assert.ok(bt.device('66:66:66:66:66:66'));
    // a pairing window doesn't survive a switch
    await bt.cmd('pairing', { seconds: 60 });
    await bt.setAdapter(USB);
    await until(() => bt.state.adapter.address === USB && !bt.state.pairingUntil);
    assert.strictEqual(bt.state.adapter.discoverable, false);

    // the chosen one unplugged: the other is used meanwhile, and the choice is kept
    ctl(bus.address, 'RemoveAdapter', 'string:hci1');
    await until(() => bt.state.adapter && bt.state.adapter.address === BUILTIN && bt.state.adapter.powered);
    assert.strictEqual(bt.state.adapterChoice, USB);
    assert.strictEqual(bt.state.adapterMissing, true);
    // and plugged in again: back to it
    ctl(bus.address, 'AddAdapter', 'string:hci1', `string:${USB}`);
    await until(() => bt.state.adapter.address === USB && !bt.state.adapterMissing);
    await until(() => !powered('hci0'));

    await assert.rejects(bt.setAdapter('nonsense'), /auto or an address/);
    await bt.setAdapter('auto');
    assert.strictEqual(bt.state.adapter.address, USB);
  } finally {
    bt.stop();
    fake.kill();
    bus.proc.kill();
    fs.rmSync(sysfs, { recursive: true, force: true });
  }
});
