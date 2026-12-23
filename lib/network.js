'use strict';
/**
 * The Pi's network: Wi-Fi on/off, networks, fixed addresses and DNS, through NetworkManager (nmcli).
 *
 * Runs unprivileged; a polkit rule lets the service user use NetworkManager. LAN settings go into a
 * profile of their own ("ADI-2-Pi LAN <device>", preferred over the system's), Wi-Fi settings into
 * the network's own profile. Wi-Fi passwords are handed over on stdin and never read back.
 *
 * A change that can cut the connection has to be confirmed (keep) within CONFIRM_SEC. Until then
 * NetworkManager holds a checkpoint and restores the connections by itself, also when ADI-2-Pi no
 * longer runs. The Wi-Fi switch isn't part of a checkpoint: undone from here.
 *
 * NetworkManager remembers the Wi-Fi switch, but some systems turn Wi-Fi on again while they start.
 * Switched off here, it is remembered in <data>/network.json and switched off again during the first
 * minutes after booting, as long as there is another connection.
 * Events: 'status' (view).
 */
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const CONFIRM_SEC = 120;
const UP_SEC = 45;             // nmcli waits this long for a connection
const BOOT_SEC = 600;          // started this soon after the computer: it is booting
const HOLD_SEC = 300;          // how long Wi-Fi is kept off then
const HOLD_EVERY_MS = 5000;
const LAN_PREFIX = 'ADI-2-Pi LAN';
const LAN_PRIORITY = 50;
const MAX_DNS = 4;
const NM = ['org.freedesktop.NetworkManager', '/org/freedesktop/NetworkManager', 'org.freedesktop.NetworkManager'];
const CP_FLAGS = 6;            // delete new connections, disconnect new devices
const PERMISSIONS = ['enable-disable-wifi', 'wifi.scan', 'network-control', 'settings.modify.system', 'checkpoint-rollback'];
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PROPS = ['connection.id', 'connection.uuid', 'connection.type', 'connection.interface-name', 'connection.autoconnect', 'connection.autoconnect-priority',
  '802-11-wireless.ssid', '802-11-wireless.hidden', '802-11-wireless.mode', '802-11-wireless-security.key-mgmt',
  'ipv4.method', 'ipv4.addresses', 'ipv4.gateway', 'ipv4.dns', 'ipv6.dns', 'ipv6.method'].join(',');

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

function run(cmd, args, { input, timeout = 20000 } = {}) {
  return new Promise((resolve) => {
    let out = '', err = '', done = false;
    const end = (code) => { if (!done) { done = true; clearTimeout(timer); resolve({ code, out, err }); } };
    const p = spawn(cmd, args, { env: { ...process.env, LC_ALL: 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { p.kill('SIGKILL'); err += 'timed out'; end(124); }, timeout);
    p.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    p.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    p.on('error', (e) => { err += e.message; end(e.code === 'ENOENT' ? 127 : 1); });
    p.on('close', (code) => end(code ?? 1));
    p.stdin.on('error', () => {});
    p.stdin.end(input || '');
  });
}

// ---------------------------------------------------------------- nmcli output

/** One line of `nmcli -t` in table form: fields split at ':', '\' escapes. */
function fields(line) {
  const out = [''];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\' && i + 1 < line.length) out[out.length - 1] += line[++i];
    else if (line[i] === ':') out.push('');
    else out[out.length - 1] += line[i];
  }
  return out;
}

/** `nmcli -t` in list form ("NAME:value" lines, blocks separated by an empty line) → [{ NAME: value }] */
function blocks(text) {
  const list = [];
  let cur = null;
  for (const line of String(text).split('\n')) {
    if (!line) { cur = null; continue; }
    const i = line.indexOf(':');
    if (i < 0) continue;
    if (!cur) list.push(cur = {});
    cur[line.slice(0, i)] = line.slice(i + 1);
  }
  return list;
}

const numbered = (b, name) => Object.keys(b).filter((k) => k.startsWith(`${name}[`)).map((k) => b[k]).filter(Boolean);
const listOf = (s) => String(s || '').split(/[,\s]+/).filter(Boolean);

function deviceState(b) {
  const n = parseInt(b['GENERAL.STATE'], 10) || 0;
  if (n === 100) return 'connected';
  if (n >= 40 && n < 100) return 'connecting';
  if (n >= 30 && n < 40) return 'disconnected';
  return 'unavailable';   // no cable, Wi-Fi off
}

function profileOf(b) {
  const km = b['802-11-wireless-security.key-mgmt'] || '';
  return {
    uuid: b['connection.uuid'], name: b['connection.id'], type: b['connection.type'], device: b['connection.interface-name'] || null,
    auto: b['connection.autoconnect'] === 'yes', priority: Number(b['connection.autoconnect-priority']) || 0,
    ssid: b['802-11-wireless.ssid'] || null, hidden: b['802-11-wireless.hidden'] === 'yes', mode: b['802-11-wireless.mode'] || null,
    security: !km ? 'open' : km === 'sae' ? 'sae' : /^wpa-psk/.test(km) ? 'wpa' : 'other',
    ip: {
      method: b['ipv4.method'] === 'manual' ? 'manual' : b['ipv4.method'] === 'auto' ? 'auto' : 'other',
      address: listOf(b['ipv4.addresses'])[0] || null, gateway: b['ipv4.gateway'] || null,
      dns: [...listOf(b['ipv4.dns']), ...listOf(b['ipv6.dns'])],
      ipv6: b['ipv6.method'] === 'disabled' || b['ipv6.method'] === 'ignore' ? 'off' : 'auto',
    },
  };
}

/** `nmcli device wifi list` → networks by name, the strongest access point of each. */
function parseScan(text) {
  const by = new Map();
  for (const line of String(text).split('\n')) {
    const [use, ssid, signal, security, freq] = fields(line);
    if (!ssid) continue;
    const sec = security || '';
    const n = {
      ssid, signal: Number(signal) || 0, inUse: use === '*', band: parseInt(freq, 10) > 5900 ? '6 GHz' : parseInt(freq, 10) > 4000 ? '5 GHz' : '2.4 GHz',
      security: /802\.1X/i.test(sec) ? 'enterprise' : /WPA1|WPA2/.test(sec) ? 'wpa' : /WPA3/.test(sec) ? 'sae' : /WEP/.test(sec) ? 'wep' : 'open',
    };
    const old = by.get(ssid);
    if (!old) by.set(ssid, { ...n, bands: [n.band] });
    else {
      const bands = [...new Set([...old.bands, n.band])].sort();
      by.set(ssid, { ...(n.signal > old.signal ? n : old), inUse: n.inUse || old.inUse, bands });
    }
  }
  return [...by.values()].map(({ band, ...n }) => n).sort((a, b) => b.inUse - a.inUse || b.signal - a.signal);
}

// ---------------------------------------------------------------- input

const ip4 = (s) => s.split('.').reduce((n, x) => n * 256 + Number(x), 0);

/** Checks IP settings from a client. → { method, address, gateway, dns, ipv6 } */
function checkIp(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw fail('ip must be an object');
  if (!['auto', 'manual'].includes(o.method)) throw fail('ip.method must be auto or manual');
  const r = { method: o.method, address: null, gateway: null, dns: [], ipv6: o.ipv6 === undefined ? 'auto' : o.ipv6 };
  if (!['auto', 'off'].includes(r.ipv6)) throw fail('ip.ipv6 must be auto or off');
  if (o.method === 'manual') {
    const m = /^([\d.]+)\/(\d{1,2})$/.exec(typeof o.address === 'string' ? o.address.trim() : '');
    if (!m || !net.isIPv4(m[1])) throw fail('the address must look like 192.168.1.20/24');
    const bits = Number(m[2]);
    if (bits < 8 || bits > 30) throw fail('the netmask must be /8 … /30');
    const a = ip4(m[1]), size = 2 ** (32 - bits), base = a - (a % size);
    const first = Number(m[1].split('.')[0]);
    if (first === 0 || first === 127 || first >= 224) throw fail(`${m[1]} can't be used as an address`);
    if (a === base || a === base + size - 1) throw fail(`${m[1]} is the network's own or broadcast address with /${bits}`);
    r.address = `${m[1]}/${bits}`;
    if (o.gateway) {
      const g = String(o.gateway).trim();
      if (!net.isIPv4(g)) throw fail('the router must be an IPv4 address');
      if (g === m[1]) throw fail('the router and the Pi can\'t have the same address');
      if (ip4(g) < base || ip4(g) >= base + size) throw fail(`the router ${g} isn't in the same network as ${r.address}`);
      r.gateway = g;
    }
  }
  if (o.dns !== undefined && o.dns !== null) {
    if (!Array.isArray(o.dns) || o.dns.length > MAX_DNS) throw fail(`dns must be a list of at most ${MAX_DNS} addresses`);
    r.dns = [...new Set(o.dns.map((x) => String(x).trim()).filter(Boolean))];
    for (const d of r.dns) if (!net.isIP(d) || d.includes('%')) throw fail(`${d.slice(0, 40)} is not an IP address (DNS)`);
    if (r.ipv6 === 'off' && r.dns.some((d) => net.isIPv6(d))) throw fail('an IPv6 DNS server needs IPv6');
  }
  return r;
}

/** nmcli property arguments for checked IP settings. */
function ipArgs(ip) {
  const manual = ip.method === 'manual';
  const v4 = ip.dns.filter((d) => net.isIPv4(d)), v6 = ip.dns.filter((d) => net.isIPv6(d));
  const own = ip.dns.length ? 'yes' : 'no';
  return ['ipv4.method', ip.method, 'ipv4.addresses', ip.address || '', 'ipv4.gateway', ip.gateway || '',
    'ipv4.dns', v4.join(' '), 'ipv4.ignore-auto-dns', own,
    // a fixed address that another device already has: the connection fails instead of both sharing it
    'ipv4.dad-timeout', manual ? '2000' : '-1', 'ipv4.may-fail', manual ? 'no' : 'yes',
    'ipv6.method', ip.ipv6 === 'off' ? 'disabled' : 'auto', 'ipv6.dns', v6.join(' '), 'ipv6.ignore-auto-dns', own];
}

function checkSsid(s) {
  if (typeof s !== 'string' || !s || Buffer.byteLength(s) > 32 || /[\x00-\x1f\x7f]/.test(s)) throw fail('the network name must have 1 to 32 characters');
  return s;
}

function checkPassword(p, security) {
  if (typeof p !== 'string' || !p) throw fail('this network needs a password');
  if (/[\x00-\x1f\x7f]/.test(p)) throw fail('the password has characters that aren\'t allowed');
  if (/^\s|\s$/.test(p)) throw fail('a password that starts or ends with a space can\'t be set here');
  if (security === 'sae') { if (Buffer.byteLength(p) > 128) throw fail('the password is too long'); return p; }
  if (/^[0-9a-f]{64}$/i.test(p)) return p;
  if (!/^[\x20-\x7e]{8,63}$/.test(p)) throw fail('a Wi-Fi password has 8 to 63 characters (letters, digits, punctuation)');
  return p;
}

/** nmcli's error in plain words. */
function reason(r) {
  const t = `${r.err}\n${r.out}`.replace(/Hint:.*/g, '');
  if (/could not be reserved|address conflict|duplicate/i.test(t)) return 'no address: with a fixed address, another device already uses it; else the router gave none';
  if (/Secrets were required|no secrets|802-1x|supplicant/i.test(t)) return 'the network refused the connection – wrong password?';
  if (/No network with SSID|network could not be found|ssid-not-found/i.test(t)) return 'the network was not found';
  if (/not authorized|insufficient privileges|permission/i.test(t)) return 'not allowed – run the installer again';
  if (/Timeout|timed out/i.test(t)) return 'no connection in time';
  if (/No suitable device/i.test(t)) return 'no suitable network device (cable unplugged, or Wi-Fi off?)';
  const line = t.split('\n').map((x) => x.trim()).find((x) => /^Error/i.test(x)) || t.trim().split('\n')[0] || 'failed';
  return line.replace(/^Error:\s*/i, '').replace(/^Connection activation failed:\s*/i, '').slice(0, 200);
}

class Network extends EventEmitter {
  /**
   * @param {object} o
   * @param {Function} [o.run] for tests and --mock
   * @param {boolean} [o.shared] the computer is also used otherwise: its own settings do this
   */
  constructor({ log, run: runFn = run, shared = false, confirmSec = CONFIRM_SEC, delayMs = 400, dataDir = null, uptime = os.uptime, holdMs = HOLD_EVERY_MS } = {}) {
    super();
    this.log = log || console;
    this.run = runFn;
    this.shared = !!shared;
    this.confirmSec = confirmSec;
    this.delayMs = delayMs;       // the reply leaves before the connection may change
    this.file = dataDir && path.join(dataDir, 'network.json');
    this.uptime = uptime;
    this.holdMs = holdMs;
    this.wifiOff = false;         // switched off here, to stay off after a restart
    this.holding = false;         // the first minutes after booting
    this.busy = null;             // what is being applied
    this.pending = null;          // { what, until, address, checkpoint, undo, prefer }
    this.notice = null;           // { ok, text, at } result of the last change
    this.scanned = { at: null, networks: [] };
    this.scanning = false;
    this.base = { available: false, reason: this.shared ? 'Set in the computer\'s own network settings (this installation is --shared).' : 'not read yet', wifi: { present: false, enabled: false, blocked: false }, devices: [], known: [] };
    this.profiles = [];
    this.allowed = null;
    this.last = '';
  }

  view() {
    const active = new Set(this.base.devices.map((d) => d.uuid).filter(Boolean));
    return {
      ...this.base, busy: this.busy, notice: this.notice,
      pending: this.pending ? { what: this.pending.what, until: this.pending.until, leftSec: Math.max(0, Math.round((this.pending.until - Date.now()) / 1000)), address: this.pending.address } : null,
      scan: { at: this.scanned.at, scanning: this.scanning, networks: this.scanned.networks.map((n) => {
        const p = this.profiles.find((x) => x.ssid === n.ssid && x.type === '802-11-wireless');
        return { ...n, known: p ? p.uuid : null, inUse: p ? active.has(p.uuid) : n.inUse };
      }) },
    };
  }

  _emit() {
    const v = this.view();
    const j = JSON.stringify(v);
    if (j !== this.last) { this.last = j; this.emit('status', v); }
    return v;
  }

  _off(why) {
    this.base = { available: false, reason: why, wifi: { present: false, enabled: false, blocked: false }, devices: [], known: [] };
    this.profiles = [];
    return this._emit();
  }

  start() {
    if (this.shared) return;
    if (this.file) try { this.wifiOff = JSON.parse(fs.readFileSync(this.file, 'utf8')).wifiOff === true; } catch { /* nothing remembered */ }
    if (this.wifiOff && this.uptime() < BOOT_SEC) {
      this.holding = true;
      this.holdUntil = this.uptime() + HOLD_SEC;
      this._hold();
    } else this.refresh().catch(() => {});
  }

  stop() { this.holding = false; clearTimeout(this.timer); clearTimeout(this.holdTimer); }

  _remember(wifiOff) {
    if (this.wifiOff === wifiOff) return;
    this.wifiOff = wifiOff;
    if (!this.file) return;
    try {
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ wifiOff }) + '\n');
      fs.renameSync(`${this.file}.tmp`, this.file);
    } catch (e) { this.log.warn(`network: ${this.file} can't be written (${e.message})`); }
  }

  /** While the computer boots: Wi-Fi off again when something else has switched it on. */
  async _hold() {
    try {
      const v = await this.refresh();
      if (this.holding && this.wifiOff && v.wifi.enabled && !this.busy && !this.pending && this._other('wifi')) {
        await this._nm(['radio', 'wifi', 'off']);
        this.log.info('network: Wi-Fi was switched on while the system started – off again');
        await this.refresh();
      }
    } catch (e) { this.log.warn(`network: Wi-Fi off: ${e.message}`); }
    if (!this.holding) return;
    // still on for lack of another connection: tried again after the next boot
    if (!this.wifiOff || this.uptime() >= this.holdUntil) { this.holding = false; this.neededWifi = this.base.wifi.enabled; return; }
    this.holdTimer = setTimeout(() => this._hold(), this.holdMs);
    if (this.holdTimer.unref) this.holdTimer.unref();
  }

  /** Reads the current state (one read at a time). */
  refresh() {
    if (this.shared) return Promise.resolve(this.view());
    if (!this.reading) this.reading = this._read().finally(() => { this.reading = null; });
    return this.reading;
  }

  async _read() {
    const g = await this.run('nmcli', ['-t', '-f', 'RUNNING,WIFI-HW,WIFI', 'general']);
    if (g.code === 127) return this._off('NetworkManager is not installed – the network is set up in another way on this system.');
    const [running, hw, wifi] = fields(g.out.split('\n')[0] || '');
    if (g.code || running !== 'running') return this._off('NetworkManager is not running – the network is set up in another way on this system.');
    if (this.allowed !== true) {
      const p = await this.run('nmcli', ['-t', 'general', 'permissions']);
      const got = new Map(p.out.split('\n').map((l) => l.split(':')));
      this.allowed = PERMISSIONS.every((x) => got.get(`org.freedesktop.NetworkManager.${x}`) === 'yes');
      if (!this.allowed) return this._off('ADI-2-Pi may not change the network – run the installer again.');
    }
    const [d, c] = [await this.run('nmcli', ['-t', '-f', 'GENERAL,WIRED-PROPERTIES,IP4,IP6', 'device', 'show']), await this.run('nmcli', ['-t', '-f', 'UUID,TYPE', 'connection', 'show'])];
    const uuids = c.out.split('\n').map(fields).filter((f) => UUID.test(f[0]) && ['802-11-wireless', '802-3-ethernet'].includes(f[1])).map((f) => f[0]);
    const s = uuids.length ? await this.run('nmcli', ['-t', '-f', PROPS, 'connection', 'show', ...uuids.flatMap((u) => ['uuid', u])]) : { out: '' };
    this.profiles = blocks(s.out).map(profileOf).filter((p) => UUID.test(p.uuid || ''));
    const devices = blocks(d.out)
      .filter((b) => ['ethernet', 'wifi'].includes(b['GENERAL.TYPE']) && !/^(veth|docker|br-|virbr)/.test(b['GENERAL.DEVICE']) && !/^10 /.test(b['GENERAL.STATE'] || ''))
      .map((b) => {
        const lan = b['GENERAL.TYPE'] === 'ethernet';
        const uuid = b['GENERAL.CON-UUID'] || null;
        const own = lan ? this.profiles.find((p) => p.name === `${LAN_PREFIX} ${b['GENERAL.DEVICE']}`) : null;
        const p = this.profiles.find((x) => x.uuid === uuid) || own;
        return {
          device: b['GENERAL.DEVICE'], type: lan ? 'lan' : 'wifi', state: deviceState(b), mac: b['GENERAL.HWADDR'] || null,
          cable: lan ? b['WIRED-PROPERTIES.CARRIER'] === 'on' : null, uuid,
          network: !lan && p ? p.ssid : null,
          addresses: numbered(b, 'IP4.ADDRESS'), gateway: b['IP4.GATEWAY'] || null,
          dns: [...numbered(b, 'IP4.DNS'), ...numbered(b, 'IP6.DNS')],
          addresses6: numbered(b, 'IP6.ADDRESS').filter((a) => !/^fe80/i.test(a)),
          ip: p ? p.ip : { method: 'auto', address: null, gateway: null, dns: [], ipv6: 'auto' },
        };
      });
    const active = new Set(devices.map((x) => x.uuid).filter(Boolean));
    this.base = {
      available: true, reason: null,
      wifi: { present: devices.some((x) => x.type === 'wifi'), enabled: wifi === 'enabled', blocked: hw === 'disabled' },
      devices,
      known: this.profiles.filter((p) => p.type === '802-11-wireless' && p.ssid && p.mode !== 'ap')
        .map((p) => ({ uuid: p.uuid, ssid: p.ssid, active: active.has(p.uuid), auto: p.auto, priority: p.priority, hidden: p.hidden, security: p.security, ip: p.ip }))
        .sort((a, b) => b.active - a.active || b.priority - a.priority || a.ssid.localeCompare(b.ssid)),
    };
    // switched on somewhere else since: that counts
    if (this.wifiOff && wifi === 'enabled' && !this.holding && !this.neededWifi) this._remember(false);
    return this._emit();
  }

  // -------------------------------------------------------------- changes

  async _ready() {
    if (this.shared) throw fail(this.base.reason, 409);
    await this.refresh();
    if (!this.base.available) throw fail(this.base.reason, 409);
    if (this.busy) throw fail('another network change is running', 409);
    if (this.pending) throw fail('confirm or undo the last network change first', 409);
  }

  async _nm(args, opt) {
    const r = await this.run('nmcli', args, opt);
    if (r.code) throw fail(reason(r), 409);
    return r;
  }

  _known(uuid) {
    const p = this.base.known.find((x) => x.uuid === uuid);
    if (!p) throw fail('no such network', 404);
    return p;
  }

  /** Another interface that is connected (the Pi stays reachable without `device`). */
  _other(type) { return this.base.devices.some((d) => d.type !== type && d.state === 'connected' && d.addresses.length); }

  /**
   * A change that may cut the connection: runs after the reply, then waits to be confirmed.
   * fn returns { address?, prefer?, undo? }.
   */
  _risky(what, fn) {
    if (this.busy || this.pending) throw fail('another network change is running', 409);   // two requests at once
    this.busy = what;
    this.notice = null;
    this._emit();
    setTimeout(() => this._apply(what, fn).catch((e) => this.log.warn(`network: ${e.message}`)), this.delayMs);
    return this.view();
  }

  async _apply(what, fn) {
    let cp = null;
    try {
      // long enough for the change itself and the time to confirm
      const r = await this.run('busctl', ['call', ...NM, 'CheckpointCreate', 'aouu', '0', String(UP_SEC + 15 + this.confirmSec), String(CP_FLAGS)]);
      cp = (/^o "([^"]+)"/.exec(r.out) || [])[1] || null;
      if (!cp) throw fail(`no way back could be prepared, nothing was changed (${reason(r)})`);
      const done = (await fn()) || {};
      await this.refresh();
      this.pending = { what, until: Date.now() + this.confirmSec * 1000, address: null, checkpoint: cp, ...done };
      this.log.info(`network: ${what} – waiting to be confirmed`);
      this.timer = setTimeout(() => this.undo(true).catch((e) => this.log.warn(`network: ${e.message}`)), this.confirmSec * 1000);
    } catch (e) {
      if (cp) await this._rollback(cp);
      this.notice = { ok: false, what, text: e.message, at: Date.now() };
      this.log.warn(`network: ${what} failed: ${e.message}`);
    } finally {
      this.busy = null;
      await this.refresh().catch(() => {});
      this._emit();
    }
  }

  async _rollback(cp) {
    const r = await this.run('busctl', ['--timeout=60', 'call', ...NM, 'CheckpointRollback', 'o', cp], { timeout: 65000 });
    if (r.code) this.log.warn(`network: rollback: ${reason(r)}`);
  }

  /** The last change stays. */
  async keep() {
    const p = this.pending;
    if (!p) throw fail('nothing to confirm', 409);
    clearTimeout(this.timer);
    const r = await this.run('busctl', ['call', ...NM, 'CheckpointDestroy', 'o', p.checkpoint]);
    this.pending = null;
    if (r.code) {   // it ran out meanwhile: NetworkManager has restored the old settings
      if (p.undo) await p.undo();
      this.notice = { ok: false, what: p.what, text: 'too late – the previous settings are back', at: Date.now() };
    } else {
      if (p.prefer) await this._prefer(p.prefer);
      if (p.wifiOff) this._remember(true);
      this.notice = { ok: true, what: p.what, text: null, at: Date.now() };
      this.log.info(`network: ${p.what} – confirmed`);
    }
    await this.refresh();
    return this._emit();
  }

  async undo(timedOut = false) {
    const p = this.pending;
    if (!p) throw fail('nothing to undo', 409);
    clearTimeout(this.timer);
    this.pending = null;
    this.busy = 'undo';
    this._emit();
    try {
      await this._rollback(p.checkpoint);
      if (p.undo) await p.undo();
    } finally { this.busy = null; }
    this.notice = { ok: false, what: p.what, text: timedOut ? 'not confirmed – the previous settings are back' : 'undone', at: Date.now() };
    this.log.info(`network: ${p.what} – ${timedOut ? 'not confirmed, ' : ''}undone`);
    await this.refresh();
    return this._emit();
  }

  /** This network before the other known ones when several are in range. */
  async _prefer(uuid) {
    const others = this.base.known.filter((k) => k.uuid !== uuid).map((k) => k.priority);
    const me = this.base.known.find((k) => k.uuid === uuid);
    const want = Math.min(999, Math.max(0, ...others) + 1);
    if (me && me.priority < want) await this._nm(['connection', 'modify', 'uuid', uuid, 'connection.autoconnect-priority', String(want)]).catch((e) => this.log.warn(`network: ${e.message}`));
  }

  async wifi(on) {
    if (typeof on !== 'boolean') throw fail('on must be true or false');
    await this._ready();
    if (!this.base.wifi.present) throw fail('no Wi-Fi device found', 409);
    const set = (v) => this._nm(['radio', 'wifi', v ? 'on' : 'off']);
    if (on) {
      this._remember(false);
      await set(true);
      this.notice = null;
      return this.refresh();
    }
    if (!this._other('wifi')) throw fail('Wi-Fi is the only connection – connect a network cable first', 409);
    return this._risky('Wi-Fi off', async () => { await set(false); return { wifiOff: true, undo: () => set(true).catch(() => {}) }; });
  }

  /** Looks for networks; the result comes as a status. */
  async scan() {
    if (this.shared) throw fail(this.base.reason, 409);
    await this.refresh();
    if (!this.base.available) throw fail(this.base.reason, 409);
    if (!this.base.wifi.present || !this.base.wifi.enabled) throw fail('Wi-Fi is off', 409);
    if (!this.scanning) {
      this.scanning = true;
      this._emit();
      this.run('nmcli', ['-t', '-f', 'IN-USE,SSID,SIGNAL,SECURITY,FREQ', 'device', 'wifi', 'list', '--rescan', 'yes'], { timeout: 30000 }).then((r) => {
        if (!r.code) this.scanned = { at: Date.now(), networks: parseScan(r.out) };
        else this.log.warn(`network: search: ${reason(r)}`);
      }).finally(() => { this.scanning = false; this._emit(); });
    }
    return this.view();
  }

  /** Stores the password: on stdin, so it shows up neither in the process list nor in a log. */
  async _secret(uuid, password) {
    const r = await this.run('nmcli', ['connection', 'edit', 'uuid', uuid], { input: `set 802-11-wireless-security.psk ${password}\nsave persistent\nquit\n` });
    if (r.code || !/successfully updated/i.test(`${r.out}${r.err}`)) throw fail('NetworkManager didn\'t accept the password');
  }

  /** Connects to a network by name; stores it (or its new password). */
  async join({ ssid, password, hidden = false, security } = {}) {
    checkSsid(ssid);
    await this._ready();
    if (!this.base.wifi.enabled) throw fail('Wi-Fi is off', 409);
    const seen = this.scanned.networks.find((n) => n.ssid === ssid);
    const sec = security ?? (seen ? seen.security : password ? 'wpa' : 'open');
    if (!['open', 'wpa', 'sae'].includes(sec)) throw fail('only networks with a WPA2 or WPA3 password, or open ones');
    if (sec !== 'open') checkPassword(password, sec);
    const known = this.base.known.find((k) => k.ssid === ssid);
    const keys = sec === 'open' ? [] : ['802-11-wireless-security.key-mgmt', sec === 'sae' ? 'sae' : 'wpa-psk'];
    return this._risky(`Wi-Fi ${ssid}`, async () => {
      let uuid = known && known.uuid;
      if (!uuid) {
        const r = await this._nm(['connection', 'add', 'type', 'wifi', 'con-name', ssid, 'ssid', ssid, 'connection.autoconnect', 'no', '802-11-wireless.hidden', hidden ? 'yes' : 'no', ...keys]);
        uuid = (/\(([0-9a-f-]{36})\)/i.exec(r.out) || [])[1];
        if (!uuid) throw fail('NetworkManager didn\'t create the network');
      } else if (keys.length) await this._nm(['connection', 'modify', 'uuid', uuid, ...keys]);
      if (sec !== 'open') await this._secret(uuid, password);
      await this._nm(['connection', 'modify', 'uuid', uuid, 'connection.autoconnect', 'yes']);
      await this._up(uuid);
      return { prefer: uuid };
    });
  }

  async connect(uuid) {
    await this._ready();
    const p = this._known(uuid);
    if (!this.base.wifi.enabled) throw fail('Wi-Fi is off', 409);
    return this._risky(`Wi-Fi ${p.ssid}`, async () => { await this._up(uuid); return { prefer: uuid }; });
  }

  _up(uuid) { return this._nm(['-w', String(UP_SEC), 'connection', 'up', 'uuid', uuid], { timeout: (UP_SEC + 5) * 1000 }); }

  async forget(uuid) {
    await this._ready();
    const p = this._known(uuid);
    if (p.active) throw fail('the Pi is connected to this network – connect to another one first', 409);
    await this._nm(['connection', 'delete', 'uuid', uuid]);
    this.notice = null;
    return this.refresh();
  }

  /** A stored network: { auto } connect by itself, { ip } address and DNS. */
  async edit(uuid, { auto, ip } = {}) {
    if (auto !== undefined && typeof auto !== 'boolean') throw fail('auto must be true or false');
    const x = ip === undefined ? null : checkIp(ip);
    if (auto === undefined && !x) throw fail('auto or ip is needed');
    await this._ready();
    const p = this._known(uuid);
    if (auto !== undefined) await this._nm(['connection', 'modify', 'uuid', uuid, 'connection.autoconnect', auto ? 'yes' : 'no']);
    this.notice = null;
    if (!x) return this.refresh();
    const set = () => this._nm(['connection', 'modify', 'uuid', uuid, ...ipArgs(x)]);
    if (!p.active) { await set(); return this.refresh(); }
    return this._risky(`Wi-Fi ${p.ssid}: addresses`, async () => { await set(); await this._up(uuid); return { address: x.address ? x.address.split('/')[0] : null }; });
  }

  /** Address and DNS of a LAN port. */
  async lan(device, ip) {
    const x = checkIp(ip);
    await this._ready();
    const d = this.base.devices.find((y) => y.type === 'lan' && y.device === device);
    if (!d) throw fail('no such network port', 404);
    const name = `${LAN_PREFIX} ${device}`;
    const own = this.profiles.find((p) => p.name === name);
    const set = async () => {
      if (own) { await this._nm(['connection', 'modify', 'uuid', own.uuid, 'connection.autoconnect-priority', String(LAN_PRIORITY), ...ipArgs(x)]); return own.uuid; }
      const r = await this._nm(['connection', 'add', 'type', 'ethernet', 'con-name', name, 'ifname', device, 'connection.autoconnect', 'no', 'connection.autoconnect-priority', String(LAN_PRIORITY), ...ipArgs(x)]);
      const uuid = (/\(([0-9a-f-]{36})\)/i.exec(r.out) || [])[1];
      if (!uuid) throw fail('NetworkManager didn\'t store the settings');
      return uuid;
    };
    const auto = (uuid) => this._nm(['connection', 'modify', 'uuid', uuid, 'connection.autoconnect', 'yes']);
    if (!d.cable) { await auto(await set()); this.notice = null; return this.refresh(); }   // used when a cable is plugged in
    return this._risky(`LAN ${device}`, async () => {
      const uuid = await set();
      await this._up(uuid);
      await auto(uuid);
      return { address: x.address ? x.address.split('/')[0] : null };
    });
  }
}

module.exports = { Network, fields, blocks, parseScan, checkIp, checkPassword, reason, CONFIRM_SEC };
