'use strict';
/** Simulated NetworkManager for --mock and tests: answers the nmcli and busctl calls of lib/network.js. */
const { randomUUID } = require('crypto');

const esc = (s) => String(s).replace(/[\\:]/g, (c) => `\\${c}`);
const ok = (out = '') => ({ code: 0, out, err: '' });
const bad = (err, code = 4) => ({ code, out: '', err: `Error: ${err}\n` });

function mockNetworkRun({ waitMs = 600, cable = true } = {}) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const profile = (id, type, extra = {}) => ({ id, uuid: randomUUID(), type, ifname: '', auto: 'yes', prio: '0', 'ipv4.method': 'auto', 'ipv4.addresses': '', 'ipv4.gateway': '', 'ipv4.dns': '', 'ipv6.dns': '', 'ipv6.method': 'auto', ...extra });
  let s = {
    wifi: true, active: { eth0: null, wlan0: null },
    list: [profile('netplan-eth0', '802-3-ethernet', { ifname: 'eth0' }), profile('netplan-wlan0-Living Room', '802-11-wireless', { ssid: 'Living Room', km: 'wpa-psk', ifname: 'wlan0' }), profile('Studio', '802-11-wireless', { ssid: 'Studio', km: 'wpa-psk' })],
  };
  s.active.eth0 = cable ? s.list[0].uuid : null;
  s.active.wlan0 = s.list[1].uuid;
  const air = [['Living Room', 71, 'WPA2', 5180], ['Living Room', 88, 'WPA2', 2437], ['Studio', 54, 'WPA2 WPA3', 5500], ['Neighbour: 5G', 33, 'WPA3', 5745], ['Café', 40, '', 2412], ['Office', 25, 'WPA2 802.1X', 2462]];
  const passwords = [];
  let cp = null, cpNo = 0;
  const NAMES = { 'con-name': 'id', ssid: 'ssid', ifname: 'ifname', 'connection.autoconnect': 'auto', 'connection.autoconnect-priority': 'prio', '802-11-wireless.hidden': 'hidden', '802-11-wireless-security.key-mgmt': 'km' };
  const apply = (p, a) => { for (let i = 0; i + 1 < a.length; i += 2) p[NAMES[a[i]] || a[i]] = a[i + 1]; };
  const find = (u) => s.list.find((p) => p.uuid === u);
  const restore = () => { if (cp) { s = JSON.parse(cp.state); cp = null; } };

  async function run(cmd, args, { input } = {}) {
    if (cmd === 'busctl') {
      const m = args.find((x) => /^Checkpoint/.test(x));
      if (m === 'CheckpointCreate') { cp = { path: `/org/freedesktop/NetworkManager/Checkpoint/${++cpNo}`, state: JSON.stringify(s) }; return ok(`o "${cp.path}"\n`); }
      if (!cp || cp.path !== args[args.length - 1]) return bad('No such checkpoint', 1);
      if (m === 'CheckpointRollback') restore(); else cp = null;
      return ok();
    }
    let a = args.filter((x) => x !== '-t');
    if (a[0] === '-w') a = a.slice(2);
    let f = '';
    if (a[0] === '-f') { f = a[1]; a = a.slice(2); }
    const c = a.slice(0, 2).join(' ');
    if (a[0] === 'general') {
      if (a[1] === 'permissions') return ok(['enable-disable-wifi', 'wifi.scan', 'network-control', 'settings.modify.system', 'checkpoint-rollback'].map((x) => `org.freedesktop.NetworkManager.${x}:yes`).join('\n') + '\n');
      return ok(`running:enabled:${s.wifi ? 'enabled' : 'disabled'}\n`);
    }
    if (c === 'device show') {
      const dev = (name, type, mac, base) => {
        const p = find(s.active[name]);
        const L = [`GENERAL.DEVICE:${name}`, `GENERAL.TYPE:${type}`, `GENERAL.HWADDR:${mac}`, `GENERAL.STATE:${p ? '100 (connected)' : type === 'wifi' && s.wifi ? '30 (disconnected)' : '20 (unavailable)'}`, `GENERAL.CON-UUID:${p ? p.uuid : ''}`];
        if (type === 'ethernet') L.push(`WIRED-PROPERTIES.CARRIER:${cable ? 'on' : 'off'}`);
        if (p) {
          const own = [p['ipv4.dns'], p['ipv6.dns']].join(' ').split(/[ ,]+/).filter(Boolean);
          L.push(`IP4.ADDRESS[1]:${p['ipv4.method'] === 'manual' ? p['ipv4.addresses'] : base}`, `IP4.GATEWAY:${p['ipv4.method'] === 'manual' ? p['ipv4.gateway'] : '192.168.1.1'}`,
            ...(own.length ? own : p['ipv4.method'] === 'manual' ? [] : ['192.168.1.1']).map((d, i) => `IP4.DNS[${i + 1}]:${d}`));
          if (p['ipv6.method'] !== 'disabled') L.push('IP6.ADDRESS[1]:fe80::1/64', `IP6.ADDRESS[2]:2001:db8::${name === 'eth0' ? 20 : 21}/64`);
        }
        return L.join('\n');
      };
      return ok(`${dev('eth0', 'ethernet', 'DC:A6:32:00:00:10', '192.168.1.40/24')}\n\n${dev('wlan0', 'wifi', 'DC:A6:32:00:00:11', '192.168.1.41/24')}\n\nGENERAL.DEVICE:lo\nGENERAL.TYPE:loopback\n`);
    }
    if (c === 'device wifi') {
      await wait(waitMs);
      const cur = find(s.active.wlan0);
      return ok(air.map(([n, sig, sec, mhz], i) => `${cur && cur.ssid === n && i !== 0 ? '*' : ' '}:${esc(n)}:${sig}:${sec}:${mhz} MHz`).join('\n') + '\n');
    }
    if (c === 'radio wifi') { s.wifi = a[2] === 'on'; s.active.wlan0 = s.wifi ? s.list.find((p) => p.type === '802-11-wireless' && p.auto === 'yes')?.uuid || null : null; return ok(); }
    if (c === 'connection show') {
      if (a.length === 2) return ok(s.list.map((p) => `${p.uuid}:${p.type}`).join('\n') + '\n');
      return ok(a.slice(2).filter((x) => x !== 'uuid').map(find).filter(Boolean).map((p) => {
        const v = { 'connection.id': p.id, 'connection.uuid': p.uuid, 'connection.type': p.type, 'connection.interface-name': p.ifname, 'connection.autoconnect': p.auto, 'connection.autoconnect-priority': p.prio, '802-11-wireless.ssid': p.ssid, '802-11-wireless.hidden': p.hidden || 'no', '802-11-wireless.mode': 'infrastructure', '802-11-wireless-security.key-mgmt': p.km };
        return f.split(',').filter((k) => p.ssid || !k.startsWith('802-11')).map((k) => `${k}:${v[k] ?? p[k] ?? ''}`).join('\n');
      }).join('\n\n') + '\n');
    }
    if (c === 'connection add') {
      const p = profile('', a[3] === 'wifi' ? '802-11-wireless' : '802-3-ethernet');
      apply(p, a.slice(4));
      s.list.push(p);
      return ok(`Connection '${p.id}' (${p.uuid}) successfully added.\n`);
    }
    const p = find(a[3]);
    if (!p) return bad('unknown connection', 10);
    if (c === 'connection modify') { apply(p, a.slice(4)); return ok(); }
    if (c === 'connection delete') { s.list = s.list.filter((x) => x !== p); return ok(); }
    if (c === 'connection edit') {
      p.psk = (/\.psk (.*)/.exec(input) || [])[1];
      passwords.push(p.psk);
      return ok(`Connection '${p.id}' (${p.uuid}) successfully updated.\n`);
    }
    if (c === 'connection up') {
      await wait(waitMs);
      const wifi = p.type === '802-11-wireless';
      if (wifi && !air.some(([n]) => n === p.ssid)) return bad('Connection activation failed: The Wi-Fi network could not be found');
      if (wifi && p.psk && /wrong/.test(p.psk)) return bad('Connection activation failed: Secrets were required, but not provided');
      if (p['ipv4.addresses'] === '192.168.1.1/24') return bad('Connection activation failed: IP configuration could not be reserved (no available address, timeout, etc.)');
      s.active[wifi ? 'wlan0' : 'eth0'] = p.uuid;
      return ok('Connection successfully activated\n');
    }
    return bad(`unknown command ${args.join(' ')}`, 2);
  }
  /** What NetworkManager does when a checkpoint runs out. */
  run.expire = restore;
  run.state = () => s;
  run.passwords = passwords;
  return run;
}

module.exports = { mockNetworkRun };
