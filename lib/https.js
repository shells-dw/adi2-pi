'use strict';
/**
 * HTTPS next to the HTTP port (settings.https), with certificates made on the Pi by openssl.
 *
 * <data>/tls: a certificate authority of this Pi (ca.key, ca.crt, 10 years) and the server
 * certificate it issues (server.key, server.crt, 820 days – Apple devices refuse more than 825). A
 * device that trusts the CA keeps trusting the Pi when the server certificate is issued again, which
 * happens when the host name or an address is new, or 30 days before it ends. The CA is limited to
 * local names and private addresses (name constraints), so its key is of no use for other sites.
 * custom.key and custom.crt, when there are any, are an imported certificate used instead.
 *
 * TLS 1.3 with a hybrid post-quantum key exchange (ML-KEM) only; settings.https.fallback also lets
 * TLS 1.2 and classical key exchanges in. Needs OpenSSL 3.5 in Node.js (22.20, 24.5 or later). The
 * certificates' signatures are classical (ECDSA): browsers don't take post-quantum ones.
 *
 * Events: 'status' (view).
 */
const { execFile } = require('child_process');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const fs = require('fs');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');

const DAY_MS = 86400000;
const CA_DAYS = 3650;
const CERT_DAYS = 820;
const RENEW_DAYS = 30;
const TICK_MS = 60000;      // new addresses, end of the certificate, a port that was in use
const APPLY_MS = 300;       // so the reply to the change still goes out over the old connection
const MAX_ADDRESSES = 8;    // current ones plus earlier ones, so going back needs no new certificate
const DOMAINS = ['local', 'lan', 'home', 'home.arpa', 'internal', 'localdomain', 'fritz.box'];
const RANGES = [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16], ['100.64.0.0', 10], ['127.0.0.0', 8]];
const privateRange = new net.BlockList();
for (const [a, bits] of RANGES) privateRange.addSubnet(a, bits);
const mask = (bits) => [24, 16, 8, 0].map((s) => ((0xffffffff << (32 - bits)) >>> s) & 0xff).join('.');

const PQ_GROUPS = 'X25519MLKEM768:SecP256r1MLKEM768:SecP384r1MLKEM1024';
const CLASSICAL_GROUPS = 'X25519:P-256:P-384';
const POST_QUANTUM = (() => { try { tls.createSecureContext({ ecdhCurve: PQ_GROUPS }); return true; } catch { return false; } })();
const MAX_IMPORT_FILES = 6;

const bad = (text, status = 400) => Object.assign(new Error(text), { status });

/** TLS versions and key exchanges of the server. */
function tlsOptions(fallback, postQuantum = POST_QUANTUM) {
  if (!fallback && !postQuantum) throw new Error('this Node.js has no post-quantum key exchange (needs 24.5 or later) – update it or allow older devices');
  if (!fallback) return { minVersion: 'TLSv1.3', ecdhCurve: PQ_GROUPS };
  return { minVersion: 'TLSv1.2', ecdhCurve: postQuantum ? `${PQ_GROUPS}:${CLASSICAL_GROUPS}` : CLASSICAL_GROUPS };
}

function openssl(args, env = {}) {
  return new Promise((resolve, reject) => {
    execFile('openssl', args, { timeout: 30000, env: { PATH: process.env.PATH || '/usr/bin:/bin', LC_ALL: 'C', ...env } }, (e, out, err) => {
      if (!e) return resolve(out);
      reject(new Error(e.code === 'ENOENT' ? 'openssl is not installed (sudo apt install openssl)' : `openssl: ${String(err || e.message).trim().split('\n').pop()}`));
    });
  });
}

/** First label of the host name, as avahi announces it. */
const hostLabel = (name) => String(name).split('.')[0].toLowerCase().replace(/[^a-z0-9-]/g, '') || 'adi2-pi';

/** This computer's private IPv4 addresses (containers' and virtual machines' bridges left out). */
function localAddresses(interfaces) {
  const out = [];
  for (const [name, list] of Object.entries(interfaces)) {
    if (/^(docker|br-|veth|virbr|lxc|cni)/.test(name)) continue;
    for (const a of list || []) if (!a.internal && (a.family === 'IPv4' || a.family === 4) && privateRange.check(a.address)) out.push(a.address);
  }
  return [...new Set(out)].sort();
}

/** Who issued a certificate: its common name or organisation. */
const issuerName = (cert) => (/^CN=(.*)$/m.exec(cert.issuer) || /^O=(.*)$/m.exec(cert.issuer) || [])[1] || null;

/** { names, addresses } a certificate is valid for. */
function altNames(cert) {
  const all = String(cert.subjectAltName || '').split(', ');
  const of = (p) => all.filter((x) => x.startsWith(p)).map((x) => x.slice(p.length));
  return { names: of('DNS:'), addresses: of('IP Address:') };
}

/**
 * Certificate and key from uploaded files (Buffers): PEM or DER, separate or together, or PKCS #12
 * (.p12/.pfx, read by `pkcs12`). Returns { key, pem, cert }, the server's certificate first in pem.
 */
async function parseImport(files, passphrase, pkcs12) {
  const certs = [], keys = [];
  const addKey = (key, opt) => {
    try { keys.push(crypto.createPrivateKey({ key, ...opt, ...(passphrase ? { passphrase } : {}) })); return true; } catch (e) {
      if (/passphrase|password|bad decrypt|interrupted or cancelled/i.test(e.message)) throw bad(passphrase ? 'wrong password for the key' : 'the key needs its password');
      return false;
    }
  };
  const addPem = (text) => {
    for (const [block, type] of text.matchAll(/-----BEGIN ([A-Z0-9 ]+)-----[\s\S]+?-----END \1-----/g)) {
      if (/CERTIFICATE$/.test(type) && type !== 'TRUSTED CERTIFICATE') { try { certs.push(new crypto.X509Certificate(block)); } catch { throw bad('a certificate in the file can\'t be read'); } }
      else if (/PRIVATE KEY$/.test(type) && !addKey(block, { format: 'pem' })) throw bad('the key in the file can\'t be read');
    }
  };
  for (const f of files) {
    const text = f.toString('latin1');
    if (text.includes('-----BEGIN ')) { addPem(text); continue; }
    let cert = null;
    try { cert = new crypto.X509Certificate(f); } catch { /* something else */ }
    if (cert) { certs.push(cert); continue; }
    if (['pkcs8', 'pkcs1', 'sec1'].some((type) => { try { keys.push(crypto.createPrivateKey({ key: f, format: 'der', type })); return true; } catch { return false; } })) continue;
    addPem(await pkcs12(f, passphrase || ''));
  }
  if (!certs.length) throw bad('no certificate in the files');
  if (!keys.length) throw bad('no private key in the files');
  for (const k of keys) {
    const cert = certs.find((c) => c.checkPrivateKey(k));
    if (!cert) continue;
    if (Date.parse(cert.validTo) < Date.now()) throw bad(`the certificate ended on ${new Date(cert.validTo).toISOString().slice(0, 10)}`);
    const rest = certs.filter((c) => c.fingerprint256 !== cert.fingerprint256);
    // the chain in order: each certificate followed by its issuer
    const chain = [cert];
    for (let i; (i = rest.findIndex((c) => chain[chain.length - 1].checkIssued(c))) >= 0;) chain.push(...rest.splice(i, 1));
    const key = k.export({ type: 'pkcs8', format: 'pem' });
    const pem = chain.map((c) => c.toString()).join('');
    try { tls.createSecureContext({ key, cert: pem }); } catch (e) { throw bad(`the certificate can't be used: ${e.message}`); }
    return { key, pem, cert };
  }
  throw bad('the key doesn\'t belong to the certificate');
}

class HttpsServer extends EventEmitter {
  constructor({ settings, dataDir = null, host, httpPort = 80, log = console, hostname = os.hostname, interfaces = os.networkInterfaces, postQuantum = POST_QUANTUM, applyMs = APPLY_MS }) {
    super();
    Object.assign(this, { settings, host, httpPort, log, hostname, interfaces, postQuantum, applyMs });
    this.dir = dataDir && path.join(dataDir, 'tls');
    this.tempDir = null;
    this.server = null;
    this.port = null;
    this.error = null;
    this.tls = null;      // { key, cert, ca, leaf } in use; ca: null with an imported certificate
    this.queue = Promise.resolve();
    this.last = '';
    this.stopped = false;
  }

  /** handler: the HTTP request handler; wss: the WebSocket server that serves this port too. */
  attach(handler, wss) { this.handler = handler; this.wss = wss; }

  start() {
    this.config = JSON.stringify(this.settings.get().https);
    this.onSettings = (s) => {
      const c = JSON.stringify(s.https);
      if (c === this.config) return;
      this.config = c;
      clearTimeout(this.applyTimer);
      this.applyTimer = setTimeout(() => this.apply(), this.applyMs);
    };
    this.settings.on('change', this.onSettings);
    this.timer = setInterval(() => { if (this.settings.get().https.enabled) this.apply(); }, TICK_MS);
    this.timer.unref();
    return this.apply();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.applyTimer);
    if (this.onSettings) this.settings.off('change', this.onSettings);
    this._close();
    if (this.tempDir) fs.rmSync(this.tempDir, { recursive: true, force: true });
  }

  get running() { return !!this.server; }

  view() {
    const c = this.settings.get().https;
    const v = { ...c, httpPort: this.httpPort, running: this.running, activePort: this.port, error: c.enabled ? this.error : null, postQuantum: this.postQuantum, certificate: null };
    if (c.enabled && this.tls) {
      const { leaf, ca } = this.tls;
      v.certificate = { ...altNames(leaf), fingerprint: leaf.fingerprint256, validUntil: Date.parse(leaf.validTo), imported: !ca, issuer: ca ? null : issuerName(leaf), ca: ca && { fingerprint: ca.fingerprint256, validUntil: Date.parse(ca.validTo) } };
    }
    return v;
  }

  /** The CA certificate for installing on other devices: DER, or PEM text. null: there is none. */
  caCertificate(pem) { return this.tls && this.tls.ca && (pem ? this.tls.ca.toString() : this.tls.ca.raw); }

  /** Make the running server match the settings, the addresses and the date. */
  apply() { return this._run(() => this._apply()); }

  /** New CA and server certificate; devices have to trust the new one. */
  renew() {
    return this._run(async () => {
      this._needsOn();
      if (this._pair('custom')) throw bad('an imported certificate is in use', 409);
      await this._certificates(true);
      return this._reload();
    });
  }

  /** Use this certificate instead of the Pi's own: files as base64, passphrase of the key if it has one. */
  import({ files, passphrase }) {
    return this._run(async () => {
      this._needsOn();
      if (!Array.isArray(files) || !files.length || files.length > MAX_IMPORT_FILES || !files.every((f) => typeof f === 'string' && f)) throw bad(`files must be 1…${MAX_IMPORT_FILES} files as base64`);
      if (passphrase !== undefined && (typeof passphrase !== 'string' || /[\0\r\n]/.test(passphrase))) throw bad('passphrase must be a text');
      this._folder();
      const { key, pem } = await parseImport(files.map((f) => Buffer.from(f, 'base64')), passphrase, (f, p) => this._pkcs12(f, p));
      this._write('custom.key', key);
      this._write('custom.crt', pem);
      await this._certificates(false);
      return this._reload();
    });
  }

  /** Remove the imported certificate; the Pi's own is used again. */
  removeImported() {
    return this._run(async () => {
      this._needsOn();
      for (const n of ['custom.crt', 'custom.key']) fs.rmSync(path.join(this._folder(), n), { force: true });
      await this._certificates(false);
      return this._reload();
    });
  }

  _needsOn() { if (!this.settings.get().https.enabled) throw bad('HTTPS is off', 409); }

  async _reload() {
    if (this.server) this._useCertificate();
    else await this._apply();
    return this.view();
  }

  _run(fn) {
    const p = this.queue.then(fn).finally(() => this._changed());
    this.queue = p.catch(() => {});
    return p;
  }

  _changed() {
    if (this.stopped) return;
    const v = this.view();
    const j = JSON.stringify(v);
    if (j === this.last) return;
    this.last = j;
    this.emit('status', v);
  }

  async _apply() {
    if (this.stopped) return;
    const { enabled, port, fallback } = this.settings.get().https;
    if (!enabled) { this._close(); this.error = null; return; }
    try {
      let options;
      try { options = tlsOptions(fallback, this.postQuantum); } catch (e) { this._close(); throw e; }
      const fresh = await this._certificates(false);
      if (this.stopped) return;
      if (this.server && this.port === port && this.options.ecdhCurve === options.ecdhCurve) { if (fresh) this._useCertificate(); } else {
        this._close();
        this.options = options;
        await this._listen(port);
        this.log.info(`https: port ${port}, ${fallback ? 'TLS 1.2 or later' : 'TLS 1.3 with post-quantum key exchange'}, certificate SHA-256 ${this.tls.leaf.fingerprint256}`);
      }
      this.error = null;
    } catch (e) {
      const text = e.code === 'EADDRINUSE' ? `port ${port} is already in use` : e.code === 'EACCES' ? `no permission for port ${port}` : e.message;
      if (text !== this.error) this.log.warn(`https: ${text}`);
      this.error = text;
    }
  }

  _useCertificate() {
    this.server.setSecureContext({ key: this.tls.key, cert: this.tls.cert, ...this.options });
    this.log.info(`https: new certificate, SHA-256 ${this.tls.leaf.fingerprint256}`);
  }

  _listen(port) {
    return new Promise((resolve, reject) => {
      const s = https.createServer({ key: this.tls.key, cert: this.tls.cert, ...this.options }, this.handler);
      s.once('error', reject);
      s.listen(port, this.host, () => {
        s.off('error', reject);
        s.on('error', (e) => this.log.warn(`https: ${e.message}`));
        if (this.stopped) { s.close(); return resolve(); }
        this.server = s;
        this.port = port;
        if (this.wss) this.wss.attach(s);
        resolve();
      });
    });
  }

  _close() {
    const s = this.server;
    if (!s) return;
    this.server = null;
    this.port = null;
    if (this.wss) for (const c of this.wss.clients) if (c.socket.encrypted) c.close(1001, 'HTTPS port closed');
    s.close();
    s.closeAllConnections();
  }

  // ---------------------------------------------------------------- certificates

  _read(name) { try { return fs.readFileSync(path.join(this.dir, name), 'utf8'); } catch { return null; } }

  _write(name, text) {
    const f = path.join(this.dir, name);
    fs.writeFileSync(`${f}.tmp`, text, { mode: 0o600 });
    fs.renameSync(`${f}.tmp`, f);
  }

  /** Certificate and key from <name>.crt/.key when they belong together. */
  _pair(name) {
    try {
      const key = this._read(`${name}.key`), pem = this._read(`${name}.crt`);
      const cert = new crypto.X509Certificate(pem);
      return cert.checkPrivateKey(crypto.createPrivateKey(key)) ? { key, pem, cert } : null;
    } catch { return null; }
  }

  /** The certificates' folder, created if needed. */
  _folder() {
    if (!this.dir) this.dir = this.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adi2-pi-tls-'));
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    return this.dir;
  }

  /** A PKCS #12 file as PEM; with openssl's legacy provider for files from older Windows versions. */
  async _pkcs12(data, passphrase) {
    const f = path.join(this.dir, 'import.p12');
    try {
      fs.writeFileSync(f, data, { mode: 0o600 });
      const args = ['pkcs12', '-in', f, '-nodes', '-passin', 'env:ADI2PI_PASS'], env = { ADI2PI_PASS: passphrase };
      try { return await openssl(args, env); } catch (e) {
        if (/mac verify|invalid password/i.test(e.message)) throw bad(passphrase ? 'wrong password for the file' : 'the file needs its password');
        return await openssl([...args, '-legacy'], env).catch(() => { throw bad('a file is neither PEM, DER nor PKCS #12 (.p12, .pfx)'); });
      }
    } finally { fs.rmSync(f, { force: true }); }
  }

  /** Load the certificates; issue what is missing, ends soon or lacks a name or address. true: new ones. */
  async _certificates(renew) {
    this._folder();
    const custom = this._pair('custom');
    if (custom) return this._use({ key: custom.key, cert: custom.pem, leaf: custom.cert, ca: null });
    const label = hostLabel(this.hostname());
    // a start date in the future is no reason for a new one: the clock may not be set yet after booting
    const ends = (c) => Date.parse(c.validTo) - Date.now() < RENEW_DAYS * DAY_MS;

    let ca = renew ? null : this._pair('ca');
    if (!ca || ends(ca.cert)) {
      await this._issue('ca', { days: CA_DAYS, cn: `ADI-2-Pi ${label.slice(0, 40)} ${crypto.randomBytes(2).toString('hex')}`, ou: label, ext: [
        'basicConstraints=critical,CA:TRUE,pathlen:0', 'keyUsage=critical,keyCertSign,cRLSign', 'subjectKeyIdentifier=hash',
        `nameConstraints=critical,${['localhost', label, ...DOMAINS].map((d) => `permitted;DNS:${d}`).concat(RANGES.map(([a, b]) => `permitted;IP:${a}/${mask(b)}`)).join(',')}`] });
      ca = this._pair('ca');
    }
    // the short name is only allowed when the CA was made for it (the host may have been renamed since)
    const caLabel = (/^OU=(.*)$/m.exec(ca.cert.subject) || [])[1];
    const names = [...DOMAINS.map((d) => `${label}.${d}`), ...(caLabel === label ? [label] : []), 'localhost'];
    const current = localAddresses(this.interfaces());

    let leaf = renew ? null : this._pair('server');
    const has = leaf && altNames(leaf.cert);
    if (!leaf || ends(leaf.cert) || !leaf.cert.verify(ca.cert.publicKey) || has.names.join() !== names.join() || current.some((a) => !has.addresses.includes(a))) {
      const earlier = has ? has.addresses.filter((a) => a !== '127.0.0.1') : [];
      const addresses = [...new Set([...current, ...earlier])].slice(0, Math.max(MAX_ADDRESSES, current.length));
      await this._issue('server', { days: CERT_DAYS, cn: `ADI-2-Pi ${label.slice(0, 50)}`, ou: label, key: leaf && leaf.key, issuer: 'ca', ext: [
        'basicConstraints=critical,CA:FALSE', 'keyUsage=critical,digitalSignature', 'extendedKeyUsage=serverAuth',
        'subjectKeyIdentifier=hash', 'authorityKeyIdentifier=keyid',
        `subjectAltName=${names.map((n) => `DNS:${n}`).concat([...addresses, '127.0.0.1'].map((a) => `IP:${a}`)).join(',')}`] });
      leaf = this._pair('server');
    }
    if (!leaf) throw new Error('the certificate could not be created');
    return this._use({ key: leaf.key, cert: leaf.pem + ca.pem, leaf: leaf.cert, ca: ca.cert });
  }

  _use(t) {
    const fresh = !this.tls || this.tls.leaf.fingerprint256 !== t.leaf.fingerprint256;
    this.tls = t;
    return fresh;
  }

  /** Write <name>.key (a new one, or `key`) and <name>.crt, signed by itself or by `issuer`. */
  async _issue(name, { days, cn, ou, key, issuer, ext }) {
    const f = (n) => path.join(this.dir, n);
    const pem = key || crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const serial = `0x01${crypto.randomBytes(15).toString('hex')}`;
    try {
      this._write('new.key', pem);
      this._write('new.cnf', `[req]\nprompt=no\nstring_mask=utf8only\ndistinguished_name=dn\n[dn]\nOU=${ou}\nCN=${cn}\n[ext]\n${ext.join('\n')}\n`);
      if (!issuer) await openssl(['req', '-x509', '-new', '-sha256', '-key', f('new.key'), '-config', f('new.cnf'), '-extensions', 'ext', '-days', String(days), '-set_serial', serial, '-out', f('new.crt')]);
      else {
        await openssl(['req', '-new', '-sha256', '-key', f('new.key'), '-config', f('new.cnf'), '-out', f('new.csr')]);
        await openssl(['x509', '-req', '-sha256', '-in', f('new.csr'), '-CA', f(`${issuer}.crt`), '-CAkey', f(`${issuer}.key`), '-set_serial', serial, '-days', String(days), '-extfile', f('new.cnf'), '-extensions', 'ext', '-out', f('new.crt')]);
      }
      const crt = this._read('new.crt');
      this._write(`${name}.key`, pem);
      this._write(`${name}.crt`, crt);
    } finally {
      for (const n of ['new.key', 'new.cnf', 'new.csr', 'new.crt']) fs.rmSync(f(n), { force: true });
    }
  }
}

module.exports = { HttpsServer, tlsOptions, POST_QUANTUM, localAddresses, altNames, hostLabel };
