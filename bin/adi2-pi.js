#!/usr/bin/env node
'use strict';
/**
 * ADI-2-Pi – network remote for RME ADI-2 series converters on a Raspberry Pi.
 *
 *   adi2-pi [--port 80] [--data /var/lib/adi2-pi] [--device /dev/snd/midiC1D0]
 *               [--mock pro|se|se-ex|dac] [--shared] [--host ::] [--allow-origin https://example] [--no-audio] [--no-streaming] [--verbose]
 */
const path = require('path');
const { Settings } = require('../lib/settings');
const { Adi2 } = require('../lib/device');
const { createServer } = require('../lib/server');
const { AlsaMidiTransport } = require('../lib/transport-alsa');
const { MockAdi } = require('../lib/mock-adi');
const { Bluetooth } = require('../lib/bluetooth');
const { Audio } = require('../lib/audio');
const { MockBluetooth, MockAudio, MockReceivers } = require('../lib/bt-mock');
const { Receivers } = require('../lib/receivers');
const { AutoSource } = require('../lib/autosource');
const { InputPriority } = require('../lib/inputprio');
const { Trigger, packagesBusy } = require('../lib/trigger');
const { Automation } = require('../lib/automation');
const { StreamVolume } = require('../lib/streamvol');
const { Restore } = require('../lib/backup');
const { MqttBridge } = require('../lib/mqtt-bridge');
const { Ups } = require('../lib/ups');
const { Updates } = require('../lib/updates');
const { OsUpdates } = require('../lib/osupdates');
const { Network } = require('../lib/network');
const { HttpsServer } = require('../lib/https');
const { SelfUpdate } = require('../lib/selfupdate');
const { NowPlaying } = require('../lib/nowplaying');
const { version } = require('../package.json');

function parseArgs(argv) {
  const a = { allowOrigins: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => argv[++i];
    switch (k) {
      case '--port': a.port = Number(next()); break;
      case '--data': a.data = next(); break;
      case '--device': a.device = next(); break;
      case '--host': a.host = next(); break;
      case '--mock': a.mock = argv[i + 1] && !argv[i + 1].startsWith('--') ? next() : 'pro'; break;
      case '--allow-origin': a.allowOrigins.push(next()); break;
      case '--verbose': a.verbose = true; break;
      case '--no-audio': a.noAudio = true; break;
      case '--no-streaming': a.noStreaming = true; break;
      case '--shared': a.shared = true; break; // the computer is also used otherwise: never powered off or restarted, no system updates
      case '--version': console.log(version); process.exit(0); break;
      case '-h': case '--help':
        console.log('usage: adi2-pi [--port N] [--data DIR] [--device PATH] [--mock pro|se|se-ex|dac] [--shared] [--host ADDR] [--allow-origin URL] [--no-audio] [--no-streaming] [--verbose]');
        process.exit(0); break;
      default:
        console.error(`unknown option ${k}`);
        process.exit(2);
    }
  }
  return a;
}

const args = parseArgs(process.argv.slice(2));
// systemd adds timestamps; keep lines short and only log what matters
const log = {
  info: (m) => console.log(m),
  warn: (m) => console.warn(m),
  debug: args.verbose ? (m) => console.log(m) : () => {},
};

const dataDir = args.data ?? (args.mock ? null : '/var/lib/adi2-pi');
const settings = new Settings(dataDir ? path.join(dataDir, 'settings.json') : null, log);
const port = args.port ?? settings.get().port ?? 80;

const transport = args.mock
  ? new MockAdi({ model: args.mock, log })
  : new AlsaMidiTransport({ device: args.device, log });
const dev = new Adi2({ transport, settings: settings.get(), log });
settings.on('change', (s) => { dev.settings = s; });

// the receivers' volume hook posts to this bridge on the Pi itself
const hookHost = args.host && !['::', '0.0.0.0'].includes(args.host) ? (args.host.includes(':') ? `[${args.host}]` : args.host) : '127.0.0.1';
const HOOK_PROGRAM = path.join(__dirname, 'adi2-pi-hook.js');
let streamVolume = null;

// Bluetooth (BlueZ via lib/bt-helper.py) and audio routing (the adi2-pi-audio service's PipeWire)
// and the streaming receivers (lib/receivers.js), which play into that PipeWire too
let bt = null;
let audio = null;
let receivers = null;
let nowPlaying = null;
const audioRuntime = process.env.ADI2PI_AUDIO_RUNTIME || '/run/adi2-pi-audio';
if (args.mock) {
  bt = new MockBluetooth({ alias: settings.get().name, adapter: settings.get().bluetooth.adapter });
  audio = new MockAudio({ bt, getSettings: () => settings.get() });
  receivers = new MockReceivers({ getSettings: () => settings.get(), updateSettings: (p) => settings.update(p) });
  nowPlaying = new NowPlaying({ bt, log });
  // something to show on the Pi Playback tab
  nowPlaying.handleHook({ receiver: 'spotify', event: 'track_changed', name: 'Simulated Song', artists: 'The Mock Band', album: 'Test Signals', durationMs: 214000 });
  nowPlaying.handleHook({ receiver: 'spotify', event: 'playing', positionMs: 42000 });
} else if (!args.noAudio) {
  bt = new Bluetooth({ log, alias: settings.get().name, adapter: settings.get().bluetooth.adapter });
  audio = new Audio({ log, dev, getSettings: () => settings.get(), settings, env: { XDG_RUNTIME_DIR: audioRuntime } });
  nowPlaying = new NowPlaying({ dataDir: args.noStreaming ? null : dataDir, bt, log });
  if (!args.noStreaming) {
    receivers = new Receivers({
      log, getSettings: () => settings.get(), updateSettings: (p) => settings.update(p), audioStatus: () => audio.status(), runtime: audioRuntime, dataDir,
      env: { ADI2PI_HOOK_URL: `http://${hookHost}:${port}/api/hook` },
      hook: HOOK_PROGRAM, hookVolume: (id) => !!(streamVolume && streamVolume.active(id)), metadataPipe: nowPlaying.pipePath,
    });
    receivers.on('gone', (id) => nowPlaying.reset(id));   // stopped or crashed mid-track: no longer "playing"
  }
}
if (receivers) {
  streamVolume = new StreamVolume({ dev, settings, log, receiverSince: (id) => (receivers.since ? receivers.since(id) : null) });
  // switching the sender volume on or off changes the receivers' command lines: restart them
  let svLast = JSON.stringify([settings.get().streamVolume.enabled, settings.get().streamVolume.airplay, settings.get().streamVolume.spotify]);
  settings.on('change', (s) => {
    const now = JSON.stringify([s.streamVolume.enabled, s.streamVolume.airplay, s.streamVolume.spotify]);
    if (now !== svLast) { svLast = now; receivers.apply(); }
  });
}
// the Bluetooth adapter chosen on the page (or by restoring a backup)
if (bt) settings.on('change', (s) => { if (s.bluetooth.adapter !== bt.adapterChoice) bt.setAdapter(s.bluetooth.adapter).catch(() => {}); });
const automation = new Automation({ dev, settings, bt, audio, log });
const restore = new Restore({ dev, settings, log });
// Waveshare UPS HAT on I²C (if there is one); simulated with --mock
const shared = !!args.shared;
const ups = args.mock
  ? new Ups({ getSettings: () => settings.get(), log, devPath: __filename, powerOff: async () => log.info('ups: (simulated) poweroff'), run: mockUpsRun(), shared })
  : new Ups({ getSettings: () => settings.get(), log, shared });
// update check (off by default): GitHub's latest release, notification only
const updates = new Updates({ settings, version, log, ...(args.mock ? { fetch: mockReleaseFetch } : {}) });
const mqtt = new MqttBridge({ dev, settings, log, automation, version, ups, updates, nowPlaying });
// install from a file: a signed release uploaded through the web page; simulated with --mock
const selfUpdate = args.mock
  ? new SelfUpdate({ dataDir: dataDir || require('os').tmpdir(), version, log, installed: true, run: async () => ({ code: 0, out: 'ActiveState=inactive\n', err: '' }) })
  : new SelfUpdate({ dataDir, version, log });
// system updates (apt) through two root services; simulated with --mock
const osUpdates = args.mock
  ? new OsUpdates({ settings, dataDir, log, installed: true, uptime: 30, run: mockAptRun(), kernel: () => null, restartSelf: () => log.info('os updates: (simulated) restart for the new Node.js'), shared })
  : new OsUpdates({ settings, dataDir, log, shared });

// the Pi's network through NetworkManager; simulated with --mock
const network = new Network({ log, shared, dataDir, ...(args.mock ? { run: require('../lib/network-mock').mockNetworkRun() } : {}) });

// HTTPS on a second port (off by default)
const https = new HttpsServer({ settings, dataDir, host: args.host, httpPort: port, log });
// a new address goes into the certificate at once
let addresses = '';
network.on('status', (n) => {
  const now = JSON.stringify((n.devices || []).map((d) => d.addresses));
  if (now !== addresses) { addresses = now; https.apply(); }
});

// while the Pi plays, the ADI-2's outputs switch to USB (and back afterwards)
const autoSource = audio ? new AutoSource({ dev, audio, settings, log }) : null;
const inputPriority = new InputPriority({ dev, settings, log });
// shut down with the ADI-2 (USB connection, or Trigger Out wired to GPIO3); GPIO and poweroff simulated with --mock
const trigger = args.mock
  ? new Trigger({ getSettings: () => settings.get(), getDevice: () => dev.info(), log, model: 'Raspberry Pi 4 Model B (simulated)', powerOff: async () => log.info('trigger: (simulated) poweroff'),
    run: async (cmd) => (cmd === 'gpiodetect' ? { code: 0, out: 'gpiochip0 [pinctrl-bcm2711] (58 lines)\n' } : cmd === 'gpioget' ? { code: 0, out: 'gpioget (libgpiod) v1.6.3\n0\n' } : { code: 1, out: '' }),
    packagesBusy: () => osUpdates.busy() || selfUpdate.busy(), updatesPending: () => osUpdates.pendingAfterStart(), shared })
  : new Trigger({ getSettings: () => settings.get(), getDevice: () => dev.info(), log, shared,
    packagesBusy: () => packagesBusy() || osUpdates.busy() || selfUpdate.busy(), updatesPending: () => osUpdates.pendingAfterStart() });
settings.on('change', () => trigger.apply());
// "Install automatically": a newer signed release found by the update check is installed when the
// Pi isn't playing (nothing playing into the ADI-2, no Bluetooth headphones connected)
updates.on('found', (latest) => selfUpdate.autoInstall(latest, {
  enabled: () => !!(settings.get().updates || {}).auto,
  playing: () => { const a = audio && audio.status(); return !!(a && a.available && ((a.sources || []).some((x) => x.playing) || (a.outputs || []).length)); },
}));
const { server, wss } = createServer({ dev, settings, version, log, allowOrigins: args.allowOrigins, dataDir, shared, pi: args.mock ? true : undefined, bt, audio, receivers, autoSource, trigger, automation, streamVolume, restore, mqtt, ups, updates, osUpdates, selfUpdate, nowPlaying, inputPriority, network, https });

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') log.warn(`port ${port} is already in use – set another one with --port or in settings.json`);
  else if (e.code === 'EACCES') log.warn(`no permission for port ${port} (ports below 1024 need CAP_NET_BIND_SERVICE)`);
  else log.warn(`http: ${e.message}`);
  process.exit(1);
});

// no host = all addresses, IPv6 when the system has it, else IPv4
server.listen(port, args.host, () => {
  log.info(`adi2-pi ${version} on port ${port}${args.mock ? ` (simulated ADI-2 ${args.mock})` : ''}`);
  dev.start();
  if (bt) bt.start();
  if (audio) audio.start();
  if (receivers) receivers.start();
  if (autoSource) autoSource.start();
  inputPriority.start();
  trigger.start();
  automation.start();
  ups.start();
  updates.start();
  osUpdates.start();
  network.start();
  https.start();
  selfUpdate.start().catch(() => {});
  if (nowPlaying) nowPlaying.start();
  mqtt.start();
});

if (args.mock) {
  // kill -USR2 <pid>: switch the simulated unit's MIDI Control off / on
  process.on('SIGUSR2', () => { transport.setMidiControl(!transport.midiControl); log.info(`mock: MIDI Control ${transport.midiControl ? 'ON' : 'OFF'}`); });
  // so the page shows something moving: "turn the knob" on the simulated unit now and then
  setInterval(() => {
    const v = transport.get(9, 12);
    if (v !== undefined && transport.active) transport.frontPanel(9, 12, v + (Math.random() < 0.5 ? -5 : 5));
  }, 20000).unref();
}

/** Simulated UPS HAT (E) for --mock: mains on, 83 %, charging. kill -USR1 <pid> pulls the plug / plugs it in. */
function mockUpsRun() {
  let mains = true;
  process.on('SIGUSR1', () => { mains = !mains; log.info(`mock: UPS ${mains ? 'on mains' : 'on battery'}`); });
  const w = (v) => [v & 0xff, (v >> 8) & 0xff];
  return async (cmd, a) => {
    if (cmd !== 'i2ctransfer') return { code: 1, out: '', err: '' };
    if (a[0] === '-V') return { code: 0, out: 'i2ctransfer version 4.3\n', err: '' };
    const addr = parseInt(a[2].split('@')[1], 16), reg = parseInt(a[3], 16), n = Number(a[4].slice(1));
    if (addr !== 0x2d) return { code: 1, out: '', err: 'Error: Sending messages failed: Remote I/O error' };
    const regs = new Array(0x30).fill(0);
    regs[0] = 0x0a;
    regs[2] = mains ? 0xa2 : 0x00;
    [regs[0x10], regs[0x11]] = w(mains ? 5120 : 0); [regs[0x14], regs[0x15]] = w(mains ? 6800 : 0);
    [regs[0x20], regs[0x21]] = w(15880); [regs[0x22], regs[0x23]] = w(mains ? 420 : 0x10000 - 610);
    [regs[0x24], regs[0x25]] = w(83); [regs[0x26], regs[0x27]] = w(4150); [regs[0x28], regs[0x29]] = w(mains ? 0 : 214); [regs[0x2a], regs[0x2b]] = w(mains ? 38 : 0);
    return { code: 0, out: regs.slice(reg, reg + n).map((x) => `0x${x.toString(16).padStart(2, '0')}`).join(' ') + '\n', err: '' };
  };
}

/** Simulated GitHub for --mock: a release one minor version up, with its signed files. */
async function mockReleaseFetch() {
  const [ma, mi] = version.split('.').map(Number);
  const v = `${ma}.${mi + 1}.0`;
  const dl = `https://github.com/shells-dw/adi2-pi/releases/download/v${v}/`;
  return { status: 200, ok: true, json: async () => ({ tag_name: `v${v}`, name: `ADI-2-Pi ${v}`, html_url: `https://github.com/shells-dw/adi2-pi/releases/tag/v${v}`, published_at: new Date().toISOString(),
    assets: [{ name: `adi2-pi-${v}.tar.gz`, browser_download_url: `${dl}adi2-pi-${v}.tar.gz`, size: 2900000 }, { name: `adi2-pi-${v}.tar.gz.sig`, browser_download_url: `${dl}adi2-pi-${v}.tar.gz.sig`, size: 120 }] }) };
}

/** Simulated apt for --mock: three updates (one of them Node.js); a check or an install takes 4 s. */
function mockAptRun() {
  let running = null; // { unit, until }
  let installed = false;
  return async (cmd, a) => {
    if (cmd === 'systemctl' && a[0] === 'start') { running = { unit: a[a.length - 1], until: Date.now() + 4000 }; if (/upgrade/.test(running.unit)) installed = true; return { code: 0, out: '', err: '' }; }
    if (cmd === 'systemctl' && a[0] === 'show') {
      const busy = running && running.unit === a[a.length - 1] && Date.now() < running.until;
      return { code: 0, out: a[2] === 'Result' ? 'success\n' : `${busy ? 'activating' : 'inactive'}\n`, err: '' };
    }
    if (cmd === 'systemctl' && a[0] === 'reboot') { log.info('os updates: (simulated) reboot'); return { code: 0, out: '', err: '' }; }
    if (cmd === 'apt-get') {
      return { code: 0, err: '', out: installed ? 'NOTE: This is only a simulation!\n' : [
        'Inst libc6 [2.41-12] (2.41-12+deb13u1 Debian:13.2/stable, Debian-Security:13/stable-security [arm64])',
        'Inst nodejs [24.10.0-1nodesource1] (24.11.1-1nodesource1 Node Source:nodistro [arm64])',
        'Inst linux-image-rpi-v8 [1:6.12.47-1+rpt1] (1:6.12.62-1+rpt1 Raspberry Pi Foundation:stable [arm64])',
      ].join('\n') + '\n' };
    }
    return { code: 0, out: `${process.version}\n`, err: '' };
  };
}

function shutdown() {
  settings.flush();
  if (bt) bt.stop();
  if (audio) audio.stop();
  if (receivers) receivers.stop();
  if (autoSource) autoSource.stop();
  inputPriority.stop();
  trigger.stop();
  automation.stop();
  ups.stop();
  updates.stop();
  osUpdates.stop();
  network.stop();
  https.stop();
  selfUpdate.stop();
  if (nowPlaying) nowPlaying.stop();
  mqtt.stop();
  wss.close();
  dev.stop();
  server.close();
  setTimeout(() => process.exit(0), 300).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
