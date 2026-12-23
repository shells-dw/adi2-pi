'use strict';
/** HTTPS: certificates, TLS versions and key exchanges, import, redirect, API. */
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { HttpsServer, localAddresses, altNames, hostLabel, tlsOptions, POST_QUANTUM } = require('../lib/https');
const { MockAdi } = require('../lib/mock-adi');
const { Adi2 } = require('../lib/device');
const { Settings } = require('../lib/settings');
const { createServer } = require('../lib/server');

const quiet = { info() {}, warn() {}, debug() {} };
const skip = spawnSync('openssl', ['version']).error ? 'openssl is not installed' : false;
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const v4 = (address) => ({ address, family: 'IPv4', internal: false });

async function setup(t, patch = {}, o = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adi2-https-'));
  const settings = new Settings(null, quiet);
  const port = await freePort();
  const host = { name: 'studio', nets: { eth0: [v4('192.168.1.5')] } };
  const x = new HttpsServer({ settings, dataDir: dir, host: '127.0.0.1', httpPort: 80, log: quiet, hostname: () => host.name, interfaces: () => host.nets, applyMs: 1, ...o });
  const dev = new Adi2({ transport: new MockAdi({ model: 'pro', log: quiet }), settings: settings.get(), log: quiet });
  const { server, wss } = createServer({ dev, settings, version: '1.0.0', log: quiet, https: x, trustLoopback: false });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  settings.update({ https: { enabled: true, port, ...patch } });
  await x.start();
  t.after(() => { x.stop(); wss.close(); server.close(); server.closeAllConnections(); dev.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { x, settings, dir, host, port, base: `http://127.0.0.1:${server.address().port}`, httpPort: server.address().port };
}
const ca = (x) => x.caCertificate(true);
function get(mod, url, opt = {}) {
  return new Promise((resolve, reject) => {
    const r = mod.request(url, { agent: false, ...opt }, (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c) })); });
    r.on('error', reject);
    r.end(opt.body);
  });
}
const shake = (port, opt) => new Promise((resolve, reject) => {
  const s = tls.connect({ host: '127.0.0.1', port, ...opt }, () => { const v = { protocol: s.getProtocol(), cert: s.getPeerX509Certificate() }; s.destroy(); resolve(v); });
  s.on('error', reject);
});

test('host label, private addresses', () => {
  assert.strictEqual(hostLabel('Studio-Pi.example.org'), 'studio-pi');
  assert.strictEqual(hostLabel('…'), 'adi2-pi');
  assert.deepStrictEqual(localAddresses({ lo: [{ ...v4('127.0.0.1'), internal: true }], eth0: [v4('192.168.1.5'), { address: 'fd00::1', family: 'IPv6' }], wlan0: [v4('8.8.8.8'), v4('10.0.0.2')], docker0: [v4('172.17.0.1')] }), ['10.0.0.2', '192.168.1.5']);
});

test('TLS options: post-quantum only by default, fallback, Node.js without it', () => {
  assert.strictEqual(new Settings(null, quiet).get().https.fallback, false);
  assert.deepStrictEqual([tlsOptions(false, true).minVersion, /X25519(:|$)|P-256/.test(tlsOptions(false, true).ecdhCurve)], ['TLSv1.3', false]);
  assert.match(tlsOptions(true, true).ecdhCurve, /^X25519MLKEM768:.*:X25519:/);
  assert.doesNotMatch(tlsOptions(true, false).ecdhCurve, /MLKEM/);
  assert.throws(() => tlsOptions(false, false), /24\.5/);
});

test('own certificate: trusted through its CA, by name and address; kept, and issued again when needed', { skip }, async (t) => {
  const { x, port, dir, host } = await setup(t, { fallback: true });
  assert.strictEqual(x.error, null);
  for (const servername of ['studio.local', 'studio', 'studio.fritz.box']) await shake(port, { ca: ca(x), servername });
  await shake(port, { ca: ca(x), checkServerIdentity: (_, c) => tls.checkServerIdentity('192.168.1.5', c) });
  await assert.rejects(shake(port, { servername: 'studio.local' }), 'not trusted without the CA');
  for (const f of ['ca.key', 'server.key']) assert.strictEqual(fs.statSync(path.join(dir, 'tls', f)).mode & 0o777, 0o600);
  const out = execFileSync('openssl', ['verify', '-x509_strict', '-purpose', 'sslserver', '-CAfile', path.join(dir, 'tls/ca.crt'), path.join(dir, 'tls/server.crt')], { encoding: 'utf8' });
  assert.match(out, /OK/);
  const days = (Date.parse(x.tls.leaf.validTo) - Date.parse(x.tls.leaf.validFrom)) / 86400000;
  assert.ok(days <= 825, `${days} days`);

  const print = () => x.view().certificate.fingerprint, first = print(), root = x.view().certificate.ca.fingerprint, key = x.tls.key;
  await x.apply();
  assert.strictEqual(print(), first, 'nothing changed: same certificate');
  host.nets = { wlan0: [v4('10.0.0.7')] };
  await x.apply();
  const second = print();
  assert.notStrictEqual(second, first);
  assert.deepStrictEqual(x.view().certificate.addresses, ['10.0.0.7', '192.168.1.5', '127.0.0.1']);
  assert.strictEqual((await shake(port, { ca: ca(x), servername: 'studio.local' })).cert.fingerprint256, second, 'served without a restart');
  host.nets = { eth0: [v4('192.168.1.5')] };
  await x.apply();
  assert.strictEqual(print(), second, 'back to the earlier address: still valid');
  host.name = 'living-room';
  await x.apply();
  await shake(port, { ca: ca(x), servername: 'living-room.local' });
  assert.ok(!x.view().certificate.names.includes('living-room'), 'the CA was not made for the new short name');
  assert.deepStrictEqual([x.view().certificate.ca.fingerprint, x.tls.key], [root, key], 'same CA and key');
  await x.renew();
  assert.notStrictEqual(x.view().certificate.ca.fingerprint, root);
  await shake(port, { ca: ca(x), servername: 'living-room' });
});

test('the CA can\'t vouch for other sites', { skip }, async (t) => {
  const { x, dir } = await setup(t, { fallback: true });
  const issue = async (san) => { await x._issue('evil', { days: 10, cn: 'x', ou: 'x', issuer: 'ca', ext: [`subjectAltName=${san}`] }); return spawnSync('openssl', ['verify', '-CAfile', path.join(dir, 'tls/ca.crt'), path.join(dir, 'tls/evil.crt')], { encoding: 'utf8' }); };
  assert.strictEqual((await issue('DNS:other.local')).status, 0);
  for (const san of ['DNS:www.example.com', 'IP:8.8.8.8', 'IP:2001:db8::1']) assert.match((await issue(san)).stderr, /permitted subtree violation/, san);
});

test('post-quantum only: classical and TLS 1.2 clients are refused, with the fallback let in', { skip: skip || (!POST_QUANTUM && 'needs OpenSSL 3.5 in Node.js') }, async (t) => {
  const { x, port, settings } = await setup(t);
  const o = { ca: ca(x), servername: 'studio.local' };
  assert.strictEqual((await shake(port, { ...o, ecdhCurve: 'X25519MLKEM768' })).protocol, 'TLSv1.3');
  assert.strictEqual((await shake(port, o)).protocol, 'TLSv1.3');
  await assert.rejects(shake(port, { ...o, ecdhCurve: 'X25519:P-256' }));
  await assert.rejects(shake(port, { ...o, maxVersion: 'TLSv1.2' }));
  await x.renew();
  await assert.rejects(shake(port, { ...o, ca: ca(x), ecdhCurve: 'X25519' }), 'also after a new certificate');
  settings.update({ https: { fallback: true } });
  await new Promise((r) => setTimeout(r, 30)); await x.apply();
  const o2 = { ...o, ca: ca(x) };
  await shake(port, { ...o2, ecdhCurve: 'X25519' });
  assert.strictEqual((await shake(port, { ...o2, maxVersion: 'TLSv1.2' })).protocol, 'TLSv1.2');
  await shake(port, { ...o2, ecdhCurve: 'X25519MLKEM768' });
});

test('port in use: reported, taken when it is free; off closes it', { skip }, async (t) => {
  const { x, settings } = await setup(t, { fallback: true });
  const busy = net.createServer(); await new Promise((r) => busy.listen(0, '127.0.0.1', r));
  const { port } = busy.address();
  settings.update({ https: { port } });
  await new Promise((r) => setTimeout(r, 30)); await x.apply();
  assert.match(x.view().error, /already in use/);
  assert.strictEqual(x.view().running, false);
  await new Promise((r) => busy.close(r)); await x.apply();
  assert.deepStrictEqual([x.view().error, x.view().activePort], [null, port]);
  settings.update({ https: { enabled: false } });
  await new Promise((r) => setTimeout(r, 30)); await x.apply();
  await assert.rejects(shake(port, { rejectUnauthorized: false }));
  assert.throws(() => settings.update({ https: { enabled: true, port: 80 } }), /HTTP port/);
  assert.throws(() => settings.update({ https: { port: 70000 } }));
});

test('import: PEM, encrypted key, PKCS #12; refused files; removing it', { skip }, async (t) => {
  const { x, port, dir } = await setup(t, { fallback: true });
  const own = x.view().certificate.fingerprint;
  // an issuer of one's own and a certificate for a public name
  const d = path.join(dir, 'mine'); fs.mkdirSync(d);
  const f = (n) => path.join(d, n), ssl = (...a) => execFileSync('openssl', a, { stdio: 'pipe', cwd: d });
  ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'root.key', '-out', 'root.crt', '-subj', '/CN=My Root', '-days', '30');
  ssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'pi.key', '-out', 'pi.csr', '-subj', '/CN=pi.example.org');
  fs.writeFileSync(f('ext'), 'subjectAltName=DNS:pi.example.org');
  ssl('x509', '-req', '-in', 'pi.csr', '-CA', 'root.crt', '-CAkey', 'root.key', '-set_serial', '7', '-days', '20', '-extfile', 'ext', '-out', 'pi.crt');
  ssl('pkey', '-in', 'pi.key', '-aes256', '-passout', 'pass:geheim', '-out', 'enc.key');
  ssl('pkcs12', '-export', '-in', 'pi.crt', '-inkey', 'pi.key', '-certfile', 'root.crt', '-passout', 'pass:geheim', '-out', 'pi.p12');
  ssl('x509', '-in', 'pi.crt', '-outform', 'DER', '-out', 'pi.cer');
  const b64 = (...n) => n.map((k) => fs.readFileSync(f(k)).toString('base64'));
  const root = fs.readFileSync(f('root.crt'));
  const used = async () => { await shake(port, { ca: root, servername: 'pi.example.org' }); const c = x.view().certificate; assert.deepStrictEqual([c.imported, c.issuer, c.ca, c.names], [true, 'My Root', null, ['pi.example.org']]); };

  const refused = async (o, re) => { await assert.rejects(x.import(o), (e) => { assert.match(e.message, re); assert.strictEqual(e.status, 400); return true; }); };
  await refused({ files: b64('pi.crt') }, /no private key/);
  await refused({ files: b64('pi.key') }, /no certificate/);
  await refused({ files: b64('root.crt', 'pi.key') }, /doesn't belong/);
  await refused({ files: b64('pi.crt', 'enc.key') }, /needs its password/);
  await refused({ files: b64('pi.crt', 'enc.key'), passphrase: 'falsch' }, /wrong password/);
  await refused({ files: b64('pi.p12') }, /needs its password/);
  await refused({ files: b64('pi.p12'), passphrase: 'falsch' }, /wrong password/);
  await refused({ files: [Buffer.from('hello').toString('base64')] }, /neither PEM/);
  await refused({ files: 'x' }, /files must be/);
  assert.strictEqual(x.view().certificate.fingerprint, own, 'nothing changed');

  await x.import({ files: b64('root.crt', 'pi.key', 'pi.crt') }); await used();
  assert.strictEqual(x.tls.cert.match(/BEGIN/g).length, 2, 'with its issuer');
  await assert.rejects(x.renew(), /imported/);
  assert.strictEqual(x.caCertificate(), null);
  await x.apply(); await used();
  await x.removeImported();
  assert.strictEqual(x.view().certificate.fingerprint, own);
  await x.import({ files: b64('pi.cer', 'enc.key'), passphrase: 'geheim' }); await used();
  await x.removeImported();
  await x.import({ files: b64('pi.p12'), passphrase: 'geheim' }); await used();
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'tls')).sort(), ['ca.crt', 'ca.key', 'custom.crt', 'custom.key', 'server.crt', 'server.key'], 'nothing left behind');
  assert.strictEqual(fs.statSync(path.join(dir, 'tls/custom.key')).mode & 0o777, 0o600);
});

test('page, API and WebSocket over HTTPS; CA download; redirect', { skip }, async (t) => {
  const { x, port, base, settings, httpPort } = await setup(t, { fallback: true });
  const root = (await get(http, `${base}/api/https/adi2-pi.crt`));
  assert.strictEqual(root.headers['content-type'], 'application/x-x509-ca-cert');
  assert.strictEqual(new crypto.X509Certificate(root.body).fingerprint256, x.view().certificate.ca.fingerprint);
  const o = { ca: ca(x), servername: 'studio.local' };
  assert.strictEqual((await get(https, `https://127.0.0.1:${port}/`, o)).status, 200);
  assert.strictEqual(JSON.parse((await get(https, `https://127.0.0.1:${port}/api/info`, o)).body).bridge.https, port);
  const all = (await get(http, `${base}/api/https`)).body.toString();
  assert.ok(!/PRIVATE/.test(all));

  const wsOpen = () => new Promise((resolve, reject) => {
    const s = tls.connect({ host: '127.0.0.1', port, ...o }, () => s.write(`GET /ws HTTP/1.1\r\nHost: studio.local:${port}\r\nOrigin: https://studio.local:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    s.once('data', (b) => resolve({ s, head: b.toString('latin1') })); s.on('error', reject);
  });
  const { s, head } = await wsOpen();
  assert.match(head, /^HTTP\/1\.1 101/);

  const page = (p, h = {}, remote) => get(http, `${base}${p}`, { headers: { Accept: 'text/html,*/*', Host: `studio.local:${httpPort}`, ...h }, ...remote });
  settings.update({ https: { redirect: true } });
  assert.strictEqual((await page('/')).status, 200, 'not on the Pi itself');
  const closed = new Promise((r) => s.on('close', r));
  settings.update({ https: { enabled: false } });
  await closed;
});

test('the redirect: browsers only, with a way back', { skip }, async (t) => {
  const addr = Object.values(os.networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal);
  if (!addr) return t.skip('no network address');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adi2-https-'));
  const settings = new Settings(null, quiet);
  const dev = new Adi2({ transport: new MockAdi({ model: 'pro', log: quiet }), settings: settings.get(), log: quiet });
  const x = new HttpsServer({ settings, dataDir: dir, log: quiet });
  const { server, wss } = createServer({ dev, settings, version: '1.0.0', log: quiet, https: x });
  await new Promise((r) => server.listen(0, addr.address, r));
  t.after(() => { x.stop(); wss.close(); server.close(); server.closeAllConnections(); dev.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const port = await freePort(), host = `${addr.address}:${server.address().port}`;
  settings.update({ https: { enabled: true, port, redirect: true, fallback: true } });
  await x.start();
  const page = (p, h = {}) => get(http, `http://${host}${p}`, { headers: { Accept: 'text/html,*/*', ...h } });
  const r = await page('/eq/?a=1');
  assert.deepStrictEqual([r.status, r.headers.location, r.headers['cache-control']], [302, `https://${addr.address}:${port}/eq/?a=1`, 'no-store']);
  assert.strictEqual((await page('/?http')).status, 200);
  assert.strictEqual((await page('/eq/', { Referer: `http://${host}/?http` })).status, 200);
  assert.strictEqual((await page('/app.js', { Accept: '*/*' })).status, 200);
  assert.strictEqual((await page('/api/info')).status, 200);
  settings.update({ https: { redirect: false } });
  assert.strictEqual((await page('/')).status, 200);
});
