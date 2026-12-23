'use strict';
/** The Pi's network: nmcli output, checks, changes with confirm/undo (simulated NetworkManager), API. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Network, fields, parseScan, checkIp, checkPassword } = require('../lib/network');
const { mockNetworkRun } = require('../lib/network-mock');
const { MockAdi } = require('../lib/mock-adi');
const { Adi2 } = require('../lib/device');
const { Settings } = require('../lib/settings');
const { createServer } = require('../lib/server');

const quiet = { info() {}, warn() {}, debug() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return; await sleep(5); } throw new Error('timed out'); }
const make = (o = {}, m = {}) => { const run = mockNetworkRun({ waitMs: 5, ...m }); return { run, n: new Network({ log: quiet, run, delayMs: 1, ...o }) }; };
const settled = (n) => until(() => !n.busy);
const dev = (n, d) => n.view().devices.find((x) => x.device === d);
const known = (n, ssid) => n.view().known.find((x) => x.ssid === ssid);

test('nmcli output: escapes, networks by name with their strongest access point', () => {
  assert.deepStrictEqual(fields('*:My\\:Net\\\\:70:WPA2'), ['*', 'My:Net\\', '70', 'WPA2']);
  const s = parseScan([' :A:40:WPA2:2437 MHz', '*:A:80:WPA2 WPA3:5180 MHz', ' ::90:WPA2:2412 MHz', ' :B:50::2412 MHz', ' :C:30:WPA3:6115 MHz', ' :D:20:WPA2 802.1X:2412 MHz'].join('\n'));
  assert.deepStrictEqual(s.map((x) => [x.ssid, x.signal, x.security, x.bands, x.inUse]), [
    ['A', 80, 'wpa', ['2.4 GHz', '5 GHz'], true], ['B', 50, 'open', ['2.4 GHz'], false], ['C', 30, 'sae', ['6 GHz'], false], ['D', 20, 'enterprise', ['2.4 GHz'], false]]);
});

test('addresses and passwords are checked before anything is changed', () => {
  assert.deepStrictEqual(checkIp({ method: 'manual', address: '192.168.1.20/24', gateway: '192.168.1.1', dns: [' 1.1.1.1 ', '1.1.1.1', '2620:fe::fe'] }),
    { method: 'manual', address: '192.168.1.20/24', gateway: '192.168.1.1', dns: ['1.1.1.1', '2620:fe::fe'], ipv6: 'auto' });
  assert.strictEqual(checkIp({ method: 'manual', address: '10.0.0.5/8' }).gateway, null);
  const m = (address, gateway) => ({ method: 'manual', address, gateway });
  for (const bad of [null, {}, { method: 'x' }, m('192.168.1.20'), m('192.168.1.300/24'), m('192.168.1.0/24'), m('192.168.1.255/24'), m('127.0.0.1/8'), m('224.0.0.5/24'), m('192.168.1.20/31'), m(['192.168.1.20/24']),
    m('192.168.1.20/24', '192.168.2.1'), m('192.168.1.20/24', '192.168.1.20'), m('192.168.1.20/24', 'router'), { method: 'auto', dns: ['dns.example'] }, { method: 'auto', dns: '1.1.1.1' }, { method: 'auto', dns: ['1.1.1.1', '1.0.0.1', '8.8.8.8', '8.8.4.4', '9.9.9.9'] }, { method: 'auto', ipv6: 'off', dns: ['::1'] }, { method: 'auto', ipv6: true }]) {
    assert.throws(() => checkIp(bad), undefined, JSON.stringify(bad));
  }
  checkPassword('12345678', 'wpa'); checkPassword('a'.repeat(64), 'wpa');
  for (const bad of ['1234567', 'x'.repeat(64), 'passwört', 'line\nsave', ' leading1', undefined]) assert.throws(() => checkPassword(bad, 'wpa'));
  assert.throws(() => checkPassword('abc\nquit', 'sae'));
});

test('a fixed LAN address: applied, confirmed; its own profile, the system\'s stays', async () => {
  const { n, run } = make();
  await n.refresh();
  assert.strictEqual(dev(n, 'eth0').ip.method, 'auto');
  const v = await n.lan('eth0', { method: 'manual', address: '192.168.1.20/24', gateway: '192.168.1.1', dns: ['9.9.9.9'] });
  assert.strictEqual(v.busy, 'LAN eth0', 'answered before the connection changes');
  await assert.rejects(n.wifi(true), /another network change/);
  await settled(n);
  assert.strictEqual(n.view().pending.address, '192.168.1.20');
  assert.deepStrictEqual(dev(n, 'eth0').addresses, ['192.168.1.20/24']);
  await assert.rejects(n.lan('eth0', { method: 'auto' }), /confirm or undo/);
  await n.keep();
  assert.strictEqual(n.view().pending, null);
  assert.ok(n.view().notice.ok);
  assert.deepStrictEqual(run.state().list.map((p) => [p.id, p.prio]).filter(([id]) => /eth0/.test(id)), [['netplan-eth0', '0'], ['ADI-2-Pi LAN eth0', '50']]);
  await n.lan('eth0', { method: 'auto' }); await settled(n); await n.keep();
  assert.strictEqual(run.state().list.filter((p) => /^ADI-2-Pi LAN/.test(p.id)).length, 1);
  assert.strictEqual(dev(n, 'eth0').ip.method, 'auto');
  await assert.rejects(n.lan('eth9', { method: 'auto' }), /no such network port/);
});

test('not confirmed, undone or failed: the previous settings are back', async () => {
  const { n } = make({ confirmSec: 0.15 });
  await n.lan('eth0', { method: 'manual', address: '192.168.1.20/24' });
  await until(() => n.view().pending);
  await until(() => n.view().notice && !n.busy);
  assert.match(n.view().notice.text, /not confirmed/);
  assert.deepStrictEqual(dev(n, 'eth0').addresses, ['192.168.1.40/24']);
  n.confirmSec = 60;
  await n.lan('eth0', { method: 'manual', address: '192.168.1.20/24' }); await settled(n); await n.undo();
  assert.deepStrictEqual(dev(n, 'eth0').addresses, ['192.168.1.40/24']);
  await n.lan('eth0', { method: 'manual', address: '192.168.1.1/24' }); await settled(n);
  assert.match(n.view().notice.text, /already uses it/);
  assert.strictEqual(n.view().pending, null);
  assert.deepStrictEqual(dev(n, 'eth0').addresses, ['192.168.1.40/24']);
  await assert.rejects(n.keep(), /nothing to confirm/);
});

test('without a way back nothing is changed', async () => {
  const { run } = make();
  const calls = [];
  const n = new Network({ log: quiet, delayMs: 1, run: async (c, a, o) => { calls.push(a.join(' ')); return c === 'busctl' ? { code: 1, out: '', err: 'Call failed: no' } : run(c, a, o); } });
  await n.lan('eth0', { method: 'manual', address: '192.168.1.20/24' }); await settled(n);
  assert.match(n.view().notice.text, /nothing was changed/);
  assert.ok(!calls.some((c) => /^connection (add|modify|up)/.test(c)));
});

test('Wi-Fi: search, new network, wrong password, preferred network, forget', async () => {
  const { n, run } = make();
  const views = [];
  n.on('status', (v) => views.push(JSON.stringify(v)));
  await n.scan(); await until(() => n.view().scan.at);
  const list = n.view().scan.networks;
  assert.strictEqual(list[0].ssid, 'Living Room');
  assert.ok(list[0].inUse && list[0].known);
  await assert.rejects(n.join({ ssid: 'Office', password: 'secret-pass' }), /only networks with/);
  await assert.rejects(n.join({ ssid: 'Neighbour: 5G' }), /needs a password/);
  await n.join({ ssid: 'Neighbour: 5G', password: 'wrong-pass' }); await settled(n);
  assert.match(n.view().notice.text, /wrong password/);
  assert.strictEqual(known(n, 'Neighbour: 5G'), undefined, 'not left behind');
  assert.strictEqual(dev(n, 'wlan0').network, 'Living Room');
  await n.join({ ssid: 'Neighbour: 5G', password: 'right "pass" \\ 1' }); await settled(n); await n.keep();
  assert.strictEqual(dev(n, 'wlan0').network, 'Neighbour: 5G');
  assert.ok(known(n, 'Neighbour: 5G').auto && known(n, 'Neighbour: 5G').priority > known(n, 'Living Room').priority);
  assert.strictEqual(run.passwords.at(-1), 'right "pass" \\ 1');
  assert.ok(!views.some((v) => /wrong-pass|right/.test(v)), 'passwords are never shown');
  await assert.rejects(n.forget(known(n, 'Neighbour: 5G').uuid), /connected to this network/);
  await n.connect(known(n, 'Studio').uuid); await settled(n); await n.keep();
  assert.ok(known(n, 'Studio').priority > known(n, 'Neighbour: 5G').priority);
  await n.forget(known(n, 'Neighbour: 5G').uuid);
  assert.strictEqual(known(n, 'Neighbour: 5G'), undefined);
  await assert.rejects(n.connect('x'), /no such network/);
  await n.edit(known(n, 'Living Room').uuid, { auto: false, ip: { method: 'manual', address: '10.0.0.5/24' } });
  assert.strictEqual(n.view().pending, null, 'not in use: nothing to confirm');
  assert.deepStrictEqual([known(n, 'Living Room').auto, known(n, 'Living Room').ip.address], [false, '10.0.0.5/24']);
});

test('Wi-Fi off: undone from here when not confirmed; not when it is the only connection', async () => {
  const { n } = make();
  await n.wifi(false); await settled(n);
  assert.strictEqual(n.view().wifi.enabled, false);
  await n.undo();
  assert.strictEqual(n.view().wifi.enabled, true);
  await n.wifi(false); await settled(n); await n.keep();
  assert.strictEqual(n.view().wifi.enabled, false);
  await assert.rejects(n.scan(), /Wi-Fi is off/);
  await n.wifi(true);
  assert.strictEqual(n.view().wifi.enabled, true);
  const { n: solo } = make({}, { cable: false });
  await assert.rejects(solo.wifi(false), /only connection/);
  await solo.lan('eth0', { method: 'manual', address: '192.168.1.20/24' });
  assert.strictEqual(solo.view().pending, null, 'no cable: stored for later');
  assert.strictEqual(dev(solo, 'eth0').ip.address, '192.168.1.20/24');
});

test('unavailable: no NetworkManager, no rights, --shared', async () => {
  const r = (out, code = 0) => ({ code, out, err: '' });
  const v = async (run) => new Network({ log: quiet, run }).refresh();
  assert.match((await v(async () => r('', 127))).reason, /not installed/);
  assert.match((await v(async () => r('not running:unknown:unknown\n', 8))).reason, /not running/);
  assert.match((await v(async (c, a) => (a.includes('permissions') ? r('org.freedesktop.NetworkManager.network-control:auth\n') : r('running:enabled:enabled\n')))).reason, /installer again/);
  const s = new Network({ log: quiet, shared: true, run: async () => { throw new Error('not called'); } });
  assert.strictEqual((await s.refresh()).available, false);
  await assert.rejects(s.wifi(false), (e) => e.status === 409);
});

test('API: read, change, who may change', async () => {
  const mock = new MockAdi({ model: 'pro' });
  const settings = new Settings(null, quiet);
  const adi = new Adi2({ transport: mock, settings: settings.get(), log: quiet });
  const { n } = make();
  const { server, wss } = createServer({ dev: adi, settings, version: 'test', log: quiet, network: n, trustLoopback: false, allowOrigins: [] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const http = require('http');
  const post = (body, headers = {}) => new Promise((resolve, reject) => {
    const q = http.request({ port, host: '127.0.0.1', path: '/api/network', method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, (r) => { let s = ''; r.on('data', (d) => { s += d; }).on('end', () => resolve({ status: r.statusCode, body: JSON.parse(s) })); });
    q.on('error', reject); q.end(JSON.stringify(body));
  });
  const get = (h = {}) => fetch(`http://127.0.0.1:${port}/api/network`, { headers: h });
  try {
    assert.strictEqual((await (await get()).json()).available, true);
    const scan = { action: 'scan' };
    assert.strictEqual((await post(scan)).status, 200, 'an app (no Origin)');
    for (const h of ['192.168.1.5', 'adi2-pi.local', 'adi2-pi', 'adi2-pi.fritz.box', '[fd00::5]']) assert.strictEqual((await post(scan, { Host: h, Origin: `http://${h}` })).status, 200, h);
    // a foreign name that points at the Pi, and a page without an origin
    assert.strictEqual((await post(scan, { Host: 'evil.example', Origin: 'http://evil.example' })).status, 403);
    assert.strictEqual((await post(scan, { Origin: 'null' })).status, 403);
    assert.strictEqual((await post({ action: 'format' })).status, 400);
    assert.strictEqual((await post({ action: 'lan', device: 'eth0', ip: { method: 'manual', address: 'x' } })).status, 400);
    settings.update({ access: { key: 'secret-key', viewOpen: true } });
    assert.strictEqual((await post(scan)).status, 401);
    assert.strictEqual((await get()).status, 200, 'reading stays open with viewOpen');
    assert.strictEqual((await post(scan, { 'X-ADI2PI-Key': 'secret-key', Host: 'pi.example', Origin: 'http://pi.example' })).status, 200, 'with the key: any name');
  } finally { n.stop(); wss.close(); server.close(); server.closeAllConnections?.(); }
});

test('Wi-Fi switched off stays off after booting, not without another connection', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adi2-net-')), file = path.join(dir, 'network.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')).wifiOff;
  const boot = (t0, m) => { let up = t0; const x = make({ dataDir: dir, uptime: () => up, holdMs: 5 }, m); x.at = (v) => { up = v; }; x.n.start(); return x; };
  const { n } = make({ dataDir: dir });
  await n.refresh();
  await n.wifi(false); await settled(n); await n.undo();
  assert.ok(!fs.existsSync(file), 'only once it is confirmed');
  await n.wifi(false); await settled(n); await n.keep();
  assert.strictEqual(saved(), true);

  const a = boot(20);   // the simulated system starts with Wi-Fi on
  await until(() => a.n.view().available && !a.n.view().wifi.enabled);
  await a.run('nmcli', ['radio', 'wifi', 'on']);   // once more, later while booting
  await until(async () => (await a.n.refresh()) && !a.n.view().wifi.enabled);
  a.at(400); await until(() => !a.n.holding);
  assert.strictEqual(saved(), true);
  await a.run('nmcli', ['radio', 'wifi', 'on']); await a.n.refresh();
  assert.strictEqual(a.n.view().wifi.enabled, true, 'switched on elsewhere later: that counts');
  assert.strictEqual(saved(), false);

  fs.writeFileSync(file, '{"wifiOff":true}');
  const b = boot(20, { cable: false });
  await until(() => b.n.view().available); await sleep(30);
  assert.strictEqual(b.n.view().wifi.enabled, true, 'the only connection stays');
  b.at(400); await until(() => !b.n.holding); await b.n.refresh();
  assert.strictEqual(saved(), true, 'tried again after the next boot');

  const c = boot(20);
  await until(() => c.n.view().available && !c.n.view().wifi.enabled);
  await c.n.wifi(true); await sleep(30);
  assert.deepStrictEqual([c.n.view().wifi.enabled, saved()], [true, false], 'switched on on the page');
  for (const x of [a, b, c]) x.n.stop();
});
