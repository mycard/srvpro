'use strict';

// Tests for spawn-helper (Rust, spawn-helper/) and spawn-client.js. Linux only (/proc, /bin/sh fake ygopro).
// SPAWN_HELPER_BIN: the helper binary (default: spawn-helper/target/release/spawn-helper).
// The test plays systemd: it starts the helper, and starts it again after killing it.
// Pass conditions are fixed here, before running; see each section.
// SPAWN_BENCH=1 adds the main-loop cost comparison with a large main process (needs ~2 GB RAM).
// SPAWN_ONLY=<name> runs one section.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const crypto = require('crypto');
const { SpawnClient } = require('./spawn-client.js');

const helperBin = process.env.SPAWN_HELPER_BIN || path.join(__dirname, 'spawn-helper', 'target', 'release', 'spawn-helper');
assert.ok(fs.existsSync(helperBin), 'helper binary missing: ' + helperBin);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-helper-test-'));
const helperSocket = path.join(dir, 'helper.sock');
const ygopro = path.join(dir, 'ygopro');
fs.writeFileSync(ygopro, `#!/bin/sh
case "$1" in
  port) echo 7911; sleep "$2"; exit 0 ;;
  hold) echo 7911; while :; do sleep 1; done ;;
  trapint) trap 'echo int > "$2"; exit 130' INT; echo 7911; while :; do sleep 0.1; done ;;
  flood) echo 7911; line=$(printf '%01000d' 0); while :; do echo "$line" >&2; done ;;
  chatter) i=0; while [ $i -lt "$2" ]; do echo "line $i"; i=$((i+1)); sleep 0.01; done; exit 0 ;;
  fail) exit 3 ;;
esac
`, { mode: 0o755 });

const logs = [];
const log = {
  info: (...a) => logs.push(['info', ...a]),
  warn: (...a) => logs.push(['warn', ...a]),
  error: (...a) => logs.push(['error', ...a]),
};
const baseConfig = {
  enabled: true,
  helper_socket: helperSocket,
  request_timeout: 3000,
  reconnect_interval: 200,
  orphan_poll_interval: 300,
  quit_timeout: 200,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const status = (pid) => {
  const text = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
  const kb = (key) => Number(new RegExp(key + ':\\s+(\\d+)').exec(text)[1]);
  return { rss: kb('VmRSS'), hwm: kb('VmHWM') };
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return false;
  }
};
async function until(cond, ms, what) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await sleep(20);
  }
}

// "systemd": start the helper, wait for its socket.
let helper = null;
async function startHelper(env) {
  try { fs.unlinkSync(helperSocket); } catch (e) { /* none */ }
  helper = childProcess.spawn(helperBin, [helperSocket], { stdio: ['ignore', 'inherit', 'inherit'], env: Object.assign({}, process.env, env || {}) });
  await until(() => fs.existsSync(helperSocket), 3000, 'helper socket');
  return helper;
}
async function stopHelper() {
  if (helper && helper.exitCode === null && helper.signalCode === null) {
    const h = helper;
    h.kill('SIGKILL');
    await new Promise((resolve) => h.once('exit', resolve));
  }
  helper = null;
}
async function newClient(extra) {
  const client = new SpawnClient(Object.assign({}, baseConfig, extra || {}), log);
  await until(() => client.ready, 3000, 'client ready');
  return client;
}

// Spawns one room and records its events; terminal = 'exit', or 'error' before a pid.
function room(client, args, cwd = dir) {
  const p = client.spawn('./ygopro', args, cwd);
  const r = { p, terminal: 0, exits: 0, errors: 0, out: '', err: 0, port: null, closed: false };
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    r.out += d;
    if (r.port === null) r.port = parseInt(d, 10);
  });
  p.stderr.on('data', (d) => { r.err += d.length; });
  p.on('exit', () => { r.exits++; r.terminal++; });
  p.on('close', () => { r.closed = true; });
  p.on('error', () => {
    r.errors++;
    if (p.pid === undefined) r.terminal++;
  });
  r.done = new Promise((resolve) => {
    p.on('exit', resolve);
    p.on('error', () => { if (p.pid === undefined) resolve(); });
  });
  return r;
}

async function testBasics() {
  await startHelper();
  const client = await newClient();
  const r = room(client, ['port', '0.2']);
  await r.done;
  await until(() => r.closed, 2000, 'close');
  assert.strictEqual(r.port, 7911, 'port read from stdout');
  assert.ok(r.p.pid > 0, 'pid known');
  assert.strictEqual(r.exits, 1);
  assert.strictEqual(r.p.exitCode, 0);
  const f = room(client, ['fail']);
  await f.done;
  assert.strictEqual(f.p.exitCode, 3);
  const bad = room(client, ['port', '0'], path.join(dir, 'no-such-dir'));
  await bad.done;
  assert.strictEqual(bad.terminal, 1, 'spawn failure is one terminal error');
  assert.strictEqual(bad.p.pid, undefined);
  const k = room(client, ['hold']);
  await until(() => k.p.pid !== undefined, 2000, 'pid');
  assert.strictEqual(k.p.kill(), true);
  await k.done;
  assert.strictEqual(k.p.signalCode, 'SIGTERM');
  assert.strictEqual(k.p.exitCode, null);
  assert.strictEqual(k.p.kill(), false, 'kill after exit returns false');
  const c = room(client, ['chatter', '50']);
  await c.done;
  await until(() => c.closed, 2000, 'close');
  assert.strictEqual(c.out, Array.from({ length: 50 }, (_, i) => `line ${i}\n`).join(''), 'all stdout, in order');
  // kill() before the pid arrived: the room is still signalled (the helper handles K after the room's S).
  const early = room(client, ['hold']);
  assert.strictEqual(early.p.pid, undefined);
  assert.strictEqual(early.p.kill(), true);
  await early.done;
  assert.strictEqual(early.p.signalCode, 'SIGTERM', 'room killed before its pid arrived');
  client.dispose();
  await stopHelper();
  console.log('ok basics');
}

// Output connections. Pass: a connection with a wrong token, or a second one for the same stream, is closed and
// its bytes never reach the room's stream.
async function testOutputAuth() {
  await startHelper();
  const client = await newClient();
  const r = room(client, ['hold']);
  await until(() => r.port !== null, 3000, 'port');
  const net = require('net');
  const pose = (header) => new Promise((resolve) => {
    const s = net.createConnection(client.socketPath, () => s.write(header + '\n6666\n'));
    s.on('close', resolve);
    s.on('error', resolve);
  });
  await pose(`${r.p.id} 1 ${'0'.repeat(32)}`);
  await pose(`${r.p.id} 1 ${r.p.token}`);
  await pose(`${r.p.id + 1} 1 ${r.p.token}`);
  await sleep(200);
  assert.strictEqual(r.out, '7911\n', 'posed output never reached the room');
  r.p.kill('SIGKILL');
  await r.done;
  client.dispose();
  await stopHelper();
  console.log('ok output auth');
}

// The main loop stalls longer than request_timeout while the helper answers at once. Pass: the room is not given
// up (it runs through the helper) and the connection stays.
async function testStall() {
  await startHelper();
  const client = await newClient({ request_timeout: 500 });
  const r = room(client, ['hold']);
  const end = Date.now() + 1500;
  while (Date.now() < end) { /* block the main event loop */ }
  await until(() => r.port === 7911, 3000, 'port');
  assert.ok(!r.p.direct, 'not given up: started by the helper');
  assert.ok(client.ready, 'connection kept');
  r.p.kill('SIGKILL');
  await r.done;
  client.dispose();
  await stopHelper();
  console.log('ok stall');
}

// Abnormal ends. Pass: every room gets exactly one terminal event; client table empty. A silent helper: the room
// that timed out is started directly and runs, rooms start directly meanwhile, and after the helper resumes rooms
// go through it again.
async function testAbnormal() {
  await startHelper();
  const client = await newClient();
  const rooms = [];
  for (let i = 0; i < 20; i++) rooms.push(room(client, ['hold']));
  await until(() => rooms.every((r) => r.p.pid !== undefined), 3000, 'pids');
  for (const r of rooms) process.kill(r.p.pid, 'SIGKILL');
  for (let i = 0; i < 5; i++) rooms.push(room(client, ['port', '0'], path.join(dir, 'missing')));
  await Promise.all(rooms.map((r) => r.done));
  for (const r of rooms) assert.strictEqual(r.terminal, 1);
  // A room's entry lives until its output connections close; the fake's `sleep 1` grandchild holds them up to 1 s.
  await until(() => client.processes.size === 0, 3000, 'client table empty');
  process.kill(helper.pid, 'SIGSTOP');
  const t = room(client, ['hold']);
  const t2 = room(client, ['hold']);
  await until(() => t.p.direct && t2.p.direct, 6000, 'timed-out rooms started directly');
  await until(() => t.port === 7911 && t2.port === 7911, 3000, 'direct rooms running');
  await until(() => !client.ready, 3000, 'connection dropped');
  const direct = client.spawn('./ygopro', ['port', '0'], dir);
  assert.ok(direct instanceof childProcess.ChildProcess, 'rooms start directly while the helper is silent');
  await new Promise((resolve) => direct.on('exit', resolve));
  process.kill(helper.pid, 'SIGCONT');
  await until(() => client.ready, 5000, 'reconnected');
  // The helper read the given-up S lines after resuming; their K must have ended those rooms.
  const helperChildren = () => {
    try {
      return childProcess.execFileSync('pgrep', ['-P', String(helper.pid)]).toString().trim().split('\n').filter(Boolean);
    } catch (e) {
      return [];
    }
  };
  await sleep(500);
  assert.deepStrictEqual(helperChildren(), [], 'no room left by the helper for given-up requests');
  for (const r of [t, t2]) {
    r.p.kill('SIGKILL');
    await r.done;
    assert.strictEqual(r.terminal, 1);
  }
  const after = room(client, ['port', '0']);
  await after.done;
  assert.strictEqual(after.p.exitCode, 0, 'rooms go through the helper again');
  await until(() => client.processes.size === 0, 3000, 'client table empty after reconnect');
  client.dispose();
  await stopHelper();
  console.log('ok abnormal');
}

// Helper killed with live rooms, "systemd" starts it again. Pass: rooms survive; client reconnects; kill by pid
// works for the old rooms; their ends are seen within 2 s; new rooms go through the new helper.
async function testHelperDeath() {
  await startHelper();
  const client = await newClient();
  const rooms = [];
  for (let i = 0; i < 50; i++) rooms.push(room(client, ['hold']));
  await until(() => rooms.every((r) => r.p.pid !== undefined), 3000, 'pids');
  // systemctl stop: SIGTERM to the helper only (KillMode=process); it stays down until started again.
  const h = helper;
  h.kill('SIGTERM');
  await new Promise((resolve) => h.once('exit', resolve));
  helper = null;
  await sleep(300);
  for (const r of rooms) assert.ok(alive(r.p.pid), 'room survives helper death');
  for (const r of rooms) assert.strictEqual(r.terminal, 0);
  // While it is down (several failed reconnects), rooms start directly and work.
  await sleep(3 * baseConfig.reconnect_interval);
  assert.strictEqual(client.ready, false);
  const down = room(client, ['port', '0']);
  await down.done;
  assert.ok(down.p instanceof childProcess.ChildProcess || down.p.direct, 'helper down: room started directly');
  assert.strictEqual(down.p.exitCode, 0, 'helper down: room works');
  for (const r of rooms) assert.ok(alive(r.p.pid), 'old rooms still running while the helper is down');
  await startHelper();
  await until(() => client.ready, 5000, 'reconnected');
  const killedAt = Date.now();
  for (const r of rooms) assert.strictEqual(r.p.kill('SIGKILL'), true, 'kill by pid after helper death');
  await Promise.all(rooms.map((r) => r.done));
  const seen = Date.now() - killedAt;
  console.log('helper death: old rooms ends seen after', seen, 'ms');
  assert.ok(seen <= 2000, 'old rooms ends detected within 2 s');
  for (const r of rooms) assert.strictEqual(r.terminal, 1);
  const n = room(client, ['port', '0']);
  await n.done;
  assert.ok(!(n.p instanceof childProcess.ChildProcess), 'new rooms go through the new helper');
  assert.strictEqual(n.p.exitCode, 0);
  client.dispose();
  await stopHelper();
  console.log('ok helper death');
}

// The helper as the on/off switch, with the feature enabled in the config. Pass: srvpro started with no helper
// starts rooms directly; once the helper is started, it connects and the next room goes through the helper; once
// the helper is stopped (SIGTERM), the next room starts directly again and the helper room keeps running; started
// again, rooms go through it again. No srvpro restart at any point.
async function testSwitch() {
  const client = new SpawnClient(baseConfig, log);
  await sleep(3 * baseConfig.reconnect_interval);
  assert.strictEqual(client.ready, false, 'no helper: not connected');
  const off = room(client, ['port', '0']);
  await off.done;
  assert.ok(off.p instanceof childProcess.ChildProcess, 'no helper: room started directly');
  assert.strictEqual(off.p.exitCode, 0);
  await startHelper();
  await until(() => client.ready, 3000, 'switched on: connected');
  const held = room(client, ['hold']);
  await until(() => held.p.pid !== undefined, 3000, 'switched on: pid');
  assert.ok(!(held.p instanceof childProcess.ChildProcess) && !held.p.direct, 'switched on: room through the helper');
  const h = helper;
  h.kill('SIGTERM');
  await new Promise((resolve) => h.once('exit', resolve));
  helper = null;
  await until(() => !client.ready, 3000, 'switched off: disconnected');
  const off2 = room(client, ['port', '0']);
  await off2.done;
  assert.ok(off2.p instanceof childProcess.ChildProcess, 'switched off: room started directly');
  assert.strictEqual(off2.p.exitCode, 0);
  assert.ok(alive(held.p.pid), 'switched off: the helper room keeps running');
  await startHelper();
  await until(() => client.ready, 3000, 'switched on again: connected');
  const on2 = room(client, ['port', '0']);
  await on2.done;
  assert.ok(!(on2.p instanceof childProcess.ChildProcess) && !on2.p.direct, 'switched on again: room through the helper');
  assert.strictEqual(on2.p.exitCode, 0);
  assert.strictEqual(held.p.kill('SIGKILL'), true);
  await held.done;
  // the fake room's running `sleep 1` keeps its output connections open up to a second after the shell is killed;
  // the next section counts srvpro's sockets, so wait until they are closed
  await until(() => held.closed, 3000, 'held room output closed');
  client.dispose();
  await stopHelper();
  console.log('ok switch');
}

// Repeated drops of a silent helper (5 rounds: SIGSTOP, a request times out, SIGCONT). Pass: after each round the
// client is connected again and a room goes through the helper; the helper's thread count (main + reaper + one per
// connection) and srvpro's open helper connections are back at their values before the drops.
async function testDrops() {
  await startHelper();
  const client = await newClient({ request_timeout: 300, reconnect_interval: 500 });
  const threads = () => fs.readdirSync(`/proc/${helper.pid}/task`).length;
  // srvpro's socket fds (the helper connection, the output server, room output streams while a room runs).
  const helperSockets = () => {
    return fs.readdirSync('/proc/self/fd').filter((fd) => {
      try {
        return fs.readlinkSync(`/proc/self/fd/${fd}`).startsWith('socket:');
      } catch (e) {
        return false;
      }
    }).length;
  };
  await sleep(300);
  const threads0 = threads();
  const sockets0 = helperSockets();
  for (let round = 1; round <= 5; round++) {
    process.kill(helper.pid, 'SIGSTOP');
    const r = room(client, ['port', '0']);
    await sleep(450);
    process.kill(helper.pid, 'SIGCONT');
    await r.done;
    await until(() => client.ready, 3000, `round ${round}: connected again`);
    await sleep(1200);
    const ok = room(client, ['port', '0']);
    await ok.done;
    assert.ok(!ok.p.direct, `round ${round}: room through the helper`);
    console.log(`drops: round ${round} helper threads ${threads()} (before ${threads0}), srvpro sockets ${helperSockets()} (before ${sockets0})`);
  }
  assert.strictEqual(threads(), threads0, 'no helper connection left behind');
  assert.strictEqual(helperSockets(), sockets0, 'no srvpro connection left behind');
  client.dispose();
  await stopHelper();
  console.log('ok drops');
}

// A silent helper is dropped before it read the request (K SIGKILL queued, room started directly), then it resumes
// and is stopped (SIGTERM) at once, before it has worked off S, K and D. 20 rounds. Pass: at the end no room
// process is left that the client does not know. (Written for soak seed 6, which turned out to be a different
// window: the helper stopped between starting a room and sending P.)
async function testStallStop() {
  await startHelper();
  const client = new SpawnClient(Object.assign({}, baseConfig, { request_timeout: 300, reconnect_interval: 300 }), log);
  await until(() => client.ready, 3000, 'ready');
  const rooms = [];
  for (let round = 1; round <= 20; round++) {
    process.kill(helper.pid, 'SIGSTOP');
    const r = room(client, ['hold']);
    rooms.push(r);
    await until(() => !client.ready, 3000, `round ${round}: dropped`);
    const h = helper;
    process.kill(h.pid, 'SIGCONT');
    h.kill('SIGTERM');
    await new Promise((resolve) => h.once('exit', resolve));
    helper = null;
    await startHelper();
    await until(() => client.ready, 3000, `round ${round}: connected again`);
  }
  for (const r of rooms) r.p.kill('SIGKILL');
  await until(() => rooms.every((r) => r.terminal === 1), 5000, 'rooms ended');
  await sleep(500);
  const known = new Set(rooms.map((r) => r.p.pid));
  const leftover = roomProcesses().filter((p) => !known.has(p));
  console.log('stallstop: unknown room processes left:', leftover.length);
  for (const p of leftover) process.kill(p, 'SIGKILL');
  assert.strictEqual(leftover.length, 0, 'no unknown room process left');
  client.dispose();
  await stopHelper();
  console.log('ok stallstop');
}

// The helper stopped between starting a room and sending its P (found by a soak run, 2026-12-16), made exact with the
// test-only pause SPAWN_HELPER_TEST_PAUSE_MS: the room exists, its P is not sent, then the helper gets the signal.
// A: srvpro still waits for the pid. B: srvpro already gave the request up (K SIGKILL, D, room started directly).
// Each with SIGTERM (the helper works off its input first) and SIGKILL (srvpro finds the helper's room by its
// environment after the connection is lost and kills it). Pass, all four: within 6 s exactly one room process runs
// and it is the one srvpro knows; kill() ends it.
async function testStopMidStart() {
  const signals = process.env.STOPMID_SIGNAL ? [process.env.STOPMID_SIGNAL] : ['SIGTERM', 'SIGKILL'];
  for (const signal of signals) for (const variant of ['A', 'B']) {
    await startHelper({ SPAWN_HELPER_TEST_PAUSE_MS: '1500' });
    const client = new SpawnClient(Object.assign({}, baseConfig, { request_timeout: variant === 'A' ? 5000 : 300, reconnect_interval: 300 }), log);
    await until(() => client.ready, 3000, `${variant}: ready`);
    const before = new Set(roomProcesses());
    const r = room(client, ['hold']);
    // Inside the window: the helper's room exists and its P is held back by the pause.
    await until(() => roomProcesses().some((p) => !before.has(p)), 1000, `${variant}: helper started the room`);
    assert.strictEqual(r.p.pid, undefined, `${variant}: no P yet`);
    if (variant === 'B') {
      await until(() => !client.ready, 2000, 'B: request given up, connection dropped');
      assert.ok(r.p.direct, 'B: room started directly');
    }
    const h = helper;
    h.kill(signal);
    await new Promise((resolve) => h.once('exit', resolve));
    helper = null;
    await until(() => r.p.pid !== undefined, 3000, `${variant}: room has a pid`);
    const mine = () => roomProcesses().filter((p) => !before.has(p));
    try {
      await until(() => mine().length === 1 && mine()[0] === r.p.pid, 6000, `${variant}: only the known room left`);
    } catch (e) { /* reported below */ }
    const rooms = mine();
    console.log(`stopmid ${variant} (${signal}): room processes ${JSON.stringify(rooms)}, srvpro knows ${r.p.pid} (${r.p.direct ? 'direct' : 'helper'})`);
    for (const p of rooms) if (p !== r.p.pid) process.kill(p, 'SIGKILL');
    assert.deepStrictEqual(rooms, [r.p.pid], `${variant}: exactly the room srvpro knows`);
    assert.strictEqual(r.p.kill(), true, `${variant}: kill() works`);
    await until(() => r.terminal === 1, 8000, `${variant}: room ended`);
    client.dispose();
  }
  console.log('ok stopmid');
}

// The sweep after a lost connection kills only its own srvpro's unknown rooms. Two clients (two srvpro, two output
// sockets) on one helper, 3 rooms each; the helper is SIGKILLed, so both sweep. Pass: 6 s later all 6 rooms run,
// and each client still kills its own.
async function testSweepOwner() {
  await startHelper();
  const a = await newClient();
  const b = await newClient();
  const rooms = [];
  for (let i = 0; i < 3; i++) rooms.push(room(a, ['hold']), room(b, ['hold']));
  await until(() => rooms.every((r) => r.p.pid !== undefined), 3000, 'pids');
  const h = helper;
  h.kill('SIGKILL');
  await new Promise((resolve) => h.once('exit', resolve));
  helper = null;
  await sleep(6000);
  for (const r of rooms) assert.ok(roomProcesses().includes(r.p.pid), 'room of either srvpro still runs');
  for (const r of rooms) assert.strictEqual(r.p.kill(), true);
  await until(() => rooms.every((r) => r.terminal === 1), 8000, 'rooms ended');
  a.dispose();
  b.dispose();
  console.log('ok sweep owner');
}

// When srvpro sweeps /proc (spawn-client.ts SWEEP_DELAYS, 0/0.2/1/5 s). Pass conditions:
// A. spawn_helper enabled, no helper listening (as athletic from 04:00 to 14:29 on 2026-12-18): at least 20 failed
//    reconnects in 3 s, and no sweep.
// B. The helper comes, the client gets ready, the helper is SIGKILLed: exactly one series, 4 sweeps, in the next 6.5 s
//    (the failed reconnects after it add none).
// C. Debounce: a second series asked for 100 ms after the first: 5 sweeps (the first one's 0 s sweep, then the
//    second series), not 8.
// D. No overlap: sweeps that take 400 ms each, one series: never two at once; 4 sweeps (the 0.2 s one waits for the
//    0 s one and runs right after it).
async function testSweepGating() {
  await stopHelper();
  try { fs.unlinkSync(helperSocket); } catch (e) { /* none */ }
  const counted = (client, ms) => {
    const c = { sweeps: 0, running: 0, maxRunning: 0 };
    const orig = client.sweepUnknownRooms.bind(client);
    client.sweepUnknownRooms = async () => {
      c.sweeps++;
      c.running++;
      c.maxRunning = Math.max(c.maxRunning, c.running);
      try {
        if (ms) await sleep(ms);
        return await orig();
      } finally {
        c.running--;
      }
    };
    return c;
  };

  const a = new SpawnClient(Object.assign({}, baseConfig, { reconnect_interval: 50 }), log);
  const ca = counted(a);
  const gen0 = a.generation;
  await sleep(3000);
  assert.ok(a.generation - gen0 >= 20, `A: reconnects were tried (${a.generation - gen0})`);
  assert.strictEqual(ca.sweeps, 0, 'A: no sweep while no helper ever answered');

  await startHelper();
  await until(() => a.ready, 3000, 'B: client ready');
  const h = helper;
  h.kill('SIGKILL');
  await new Promise((resolve) => h.once('exit', resolve));
  helper = null;
  await sleep(6500);
  assert.strictEqual(ca.sweeps, 4, 'B: one series after losing a ready connection');
  a.dispose();

  const c = new SpawnClient(Object.assign({}, baseConfig, { reconnect_interval: 50 }), log);
  const cc = counted(c);
  c.scheduleSweeps();
  await sleep(100);
  c.scheduleSweeps();
  await sleep(6000);
  assert.strictEqual(cc.sweeps, 5, 'C: the second series replaces what was left of the first');
  c.dispose();

  const d = new SpawnClient(Object.assign({}, baseConfig, { reconnect_interval: 50 }), log);
  const cd = counted(d, 400);
  d.scheduleSweeps();
  await sleep(6500);
  assert.strictEqual(cd.maxRunning, 1, 'D: never two sweeps at once');
  assert.strictEqual(cd.sweeps, 4, 'D: the overlapping sweep runs once, after');
  d.dispose();
  console.log('ok sweep gating');
}

// Pids of running test rooms ("hold"), from /proc.
function roomProcesses() {
  return fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).map(Number).filter((p) => {
    try {
      return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0').includes('hold') &&
        fs.readFileSync(`/proc/${p}/stat`, 'utf8').split(') ')[1][0] !== 'Z';
    } catch (e) {
      return false;
    }
  });
}

// Random soak: seeded random steps on one srvpro client without restart: start a long room or a short room, kill()
// a random live room, stop the helper (SIGTERM) or start it, stall it (SIGSTOP past request_timeout, then SIGCONT),
// or wait. Checked after every step: no room has more than one end. At the end (helper started, every room
// killed): every room ended exactly once ('exit' once, 'close' once, no 'error'), no room process is left, the
// client's tables are empty, the helper has exactly one connection, and srvpro's socket fds are back to
// the value before the run (helper: 4 threads, see below). Run with --init (run_init.sh) so that rooms re-parented after a helper stop are reaped.
async function testSoak() {
  // Fresh random seeds each run (printed, so a failure can be rerun with SOAK_SEEDS). A scenario a seed finds is
  // turned into its own deterministic test; seeds themselves are not kept.
  const seeds = process.env.SOAK_SEEDS
    ? process.env.SOAK_SEEDS.split(',').map(Number)
    : Array.from({ length: 5 }, () => 1 + crypto.randomInt(2147483646));
  const steps = Number(process.env.SOAK_STEPS || 300);
  console.log('soak seeds', seeds.join(','));
  for (const seed of seeds) {
    let state = seed;
    const rand = (n) => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return (state >>> 16) % n; // the low bits of this generator have short periods
    };
    await startHelper();
    const client = new SpawnClient(Object.assign({}, baseConfig, { request_timeout: 300, reconnect_interval: 300, orphan_poll_interval: 300 }), log);
    await until(() => client.ready, 3000, 'ready');
    const socketFds = () => fs.readdirSync('/proc/self/fd').filter((fd) => {
      try {
        return fs.readlinkSync(`/proc/self/fd/${fd}`).startsWith('socket:');
      } catch (e) {
        return false;
      }
    }).length;
    const sockets0 = socketFds();
    const rooms = [];
    const counts = { long: 0, short: 0, kill: 0, stop: 0, start: 0, stall: 0, wait: 0 };
    const trace = [];
    const t0 = Date.now();
    for (let i = 0; i < steps; i++) {
      const live = rooms.filter((r) => r.terminal === 0 && r.p.pid !== undefined && r.errors === 0);
      const action = rand(8);
      trace.push(`${Date.now() - t0}ms step ${i} action ${action} ready ${client.ready} helper ${helper ? helper.pid : '-'} rooms ${rooms.length}`);
      if (action === 0 && rooms.filter((r) => r.terminal === 0).length < 20) {
        counts.long++;
        const r = room(client, ['hold']);
        r.closes = 0;
        r.p.on('close', () => r.closes++);
        rooms.push(r);
      } else if (action === 1) {
        counts.short++;
        const r = room(client, ['port', '0']);
        r.closes = 0;
        r.p.on('close', () => r.closes++);
        rooms.push(r);
      } else if (action === 2 && live.length) {
        counts.kill++;
        live[rand(live.length)].p.kill();
      } else if (action === 3 && helper) {
        counts.stop++;
        const h = helper;
        h.kill('SIGTERM');
        await new Promise((resolve) => h.once('exit', resolve));
        helper = null;
      } else if (action === 4 && !helper) {
        counts.start++;
        await startHelper();
      } else if (action === 5 && helper) {
        counts.stall++;
        process.kill(helper.pid, 'SIGSTOP');
        if (rand(2)) {
          const r = room(client, ['port', '0']);
          r.closes = 0;
          r.p.on('close', () => r.closes++);
          rooms.push(r);
        }
        await sleep(350 + rand(300));
        process.kill(helper.pid, 'SIGCONT');
      } else {
        counts.wait++;
        await sleep(rand(150));
      }
      for (const r of rooms) assert.ok(r.terminal <= 1 && r.closes <= 1, `seed ${seed} step ${i}: a room ended twice`);
    }
    // Wind down: helper on, every live room killed.
    if (!helper) await startHelper();
    await until(() => client.ready, 3000, `seed ${seed}: ready at the end`);
    await until(() => rooms.every((r) => r.p.pid !== undefined || r.errors > 0), 3000, `seed ${seed}: every room has a pid`);
    for (const r of rooms) if (r.terminal === 0) r.p.kill();
    await until(() => rooms.every((r) => r.terminal === 1 && r.closes === 1), 8000, `seed ${seed}: every room ended and closed`);
    await sleep(500);
    const bad = rooms.filter((r) => r.terminal !== 1 || r.exits !== 1 || r.closes !== 1 || r.errors !== 0);
    assert.strictEqual(bad.length, 0, `seed ${seed}: rooms not ended exactly once: ${bad.map((r) => `pid ${r.p.pid} t${r.terminal} x${r.exits} c${r.closes} e${r.errors}`).join(', ')}`);
    const leftover = roomProcesses().map(String);
    if (leftover.length) {
      for (const p of leftover) {
        let stat = '?';
        try {
          stat = fs.readFileSync(`/proc/${p}/stat`, 'utf8');
        } catch (e) { /* gone */ }
        const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        const owner = rooms.find((r) => r.p.pid === Number(p));
        console.log(`leftover pid ${p} state ${after[0]} ppid ${after[1]} start ${after[19]} cmd ${fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').replace(/\0/g, ' ')}`,
          owner ? `room: ${owner.p.direct || owner.p instanceof childProcess.ChildProcess ? 'direct' : 'helper'} gen ${owner.p.generation} start ${owner.p.startTime} killed ${owner.p.killed} t${owner.terminal}` : 'no room has this pid');
      }
      const ticks = Number(fs.readFileSync('/proc/self/stat', 'utf8').split(') ')[1].split(' ')[19]);
      console.log('trace (test started at tick', ticks, '):\n' + trace.join('\n'));
      console.log('room index: ' + rooms.map((r, k) => `#${k}=${r.p.pid}${r.p.direct || r.p instanceof childProcess.ChildProcess ? 'd' : 'h'}`).join(' '));
      console.log('helper pid now', helper.pid, 'rooms', rooms.map((r) => `${r.p.pid}:${r.p.direct || r.p instanceof childProcess.ChildProcess ? 'd' : 'h'}`).join(' '));
    }
    assert.deepStrictEqual(leftover, [], `seed ${seed}: room processes left`);
    assert.strictEqual(client.processes.size, 0, `seed ${seed}: client room table empty`);
    assert.strictEqual(client.orphans.size, 0, `seed ${seed}: client orphan set empty`);
    // main (accept), reaper, stop-signal thread, and one thread per connection: one connection = 4.
    assert.strictEqual(fs.readdirSync(`/proc/${helper.pid}/task`).length, 4, `seed ${seed}: helper has one connection`);
    assert.strictEqual(socketFds(), sockets0, `seed ${seed}: srvpro socket fds back`);
    console.log(`soak seed ${seed}: ${rooms.length} rooms, ${JSON.stringify(counts)}, ok`);
    client.dispose();
    await stopHelper();
  }
  console.log('ok soak');
}

// kill() after on/off switches, with srvpro's own call (no argument: SIGTERM). Rooms from five phases:
// off (direct), on (helper 1), off (direct), on (helper 2), plus a second helper-1 room. Pass: killed while the
// helper is off (a helper-1 room and a direct room) and while it is on again (the rest, including helper-1 rooms
// from an earlier connection), kill() returns true, each room ends within 3 s, and each gets exactly one 'exit'.
async function testSwitchKill() {
  const client = new SpawnClient(baseConfig, log);
  const stopIt = async () => {
    const h = helper;
    h.kill('SIGTERM');
    await new Promise((resolve) => h.once('exit', resolve));
    helper = null;
    await until(() => !client.ready, 3000, 'switched off');
  };
  const pidOf = async (r) => {
    await until(() => r.p.pid !== undefined, 3000, 'pid');
    return r;
  };
  await sleep(2 * baseConfig.reconnect_interval);
  const offA = await pidOf(room(client, ['hold']));
  await startHelper();
  await until(() => client.ready, 3000, 'on 1');
  const on1a = await pidOf(room(client, ['hold']));
  const on1b = await pidOf(room(client, ['hold']));
  await stopIt();
  const offB = await pidOf(room(client, ['hold']));
  // Killed while the helper is off.
  const killNow = async (rs, what) => {
    for (const r of rs) assert.strictEqual(r.p.kill(), true, what + ': kill() returns true');
    await until(() => rs.every((r) => r.terminal === 1), 3000, what + ': rooms ended');
    // Gone, or a zombie: in this container the test's node is PID 1 and does not reap the rooms the dead helper
    // left (they are re-parented to it); under systemd, PID 1 reaps them.
    for (const r of rs) {
      let state = 'gone';
      try {
        state = fs.readFileSync(`/proc/${r.p.pid}/stat`, 'utf8').split(') ')[1][0];
      } catch (e) { /* gone */ }
      console.log(what, 'pid', r.p.pid, 'state', state, 'ppid', state === 'gone' ? '-' : fs.readFileSync(`/proc/${r.p.pid}/stat`, 'utf8').split(') ')[1].split(' ')[1]);
      assert.ok(state === 'gone' || state === 'Z', what + ': process ended');
    }
  };
  await killNow([on1a, offA], 'while off');
  await startHelper();
  await until(() => client.ready, 3000, 'on 2');
  const on2 = await pidOf(room(client, ['hold']));
  assert.ok(on2.p.direct === null || on2.p.direct === undefined, 'on 2: room through the helper');
  assert.ok(!(on1b.p.direct), 'helper-1 room was a helper room');
  await killNow([on1b, offB, on2], 'while on again');
  await sleep(500);
  for (const r of [offA, on1a, on1b, offB, on2]) assert.strictEqual(r.terminal, 1, 'exactly one end per room');
  client.dispose();
  await stopHelper();
  console.log('ok switch kill');
}

// A srvpro stand-in in its own process: N trapint rooms, prints their pids, waits.
function standIn(rooms, markerDir, config = baseConfig) {
  const script = `
    const { SpawnClient } = require(${JSON.stringify(path.join(__dirname, 'spawn-client.js'))});
    const log = { info() {}, warn() {}, error() {} };
    const client = new SpawnClient(${JSON.stringify(config)}, log);
    // SIGUSR2: one more room (hold); prints how it was started and its pid.
    process.on('SIGUSR2', () => {
      const e = client.spawn('./ygopro', ['hold'], ${JSON.stringify(dir)});
      e.stdout.on('data', () => {});
      e.on('spawn', () => console.log('EXTRA ' + (e.direct ? 'direct' : 'helper') + ' ' + e.pid));
    });
    const wait = setInterval(() => {
      if (!client.ready) return;
      clearInterval(wait);
      const pids = [];
      for (let i = 0; i < ${rooms}; i++) {
        const p = client.spawn('./ygopro', ['trapint', ${JSON.stringify(markerDir)} + '/' + i], ${JSON.stringify(dir)});
        p.stdout.on('data', () => {});
        p.on('spawn', () => { pids.push(p.pid); if (pids.length === ${rooms}) console.log('PIDS ' + pids.join(',')); });
      }
      // Runs after the client's own SIGINT handler: a room asked for while stopping.
      process.once('SIGINT', () => {
        const q = client.spawn('./ygopro', ['hold'], ${JSON.stringify(dir)});
        console.log('QUITSPAWN ' + (q instanceof require('child_process').ChildProcess ? 'direct' : 'proxy'));
        q.on('error', (e) => console.log('QUITERR ' + e.code));
      });
    }, 20);
  `;
  const child = childProcess.spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  const state = { child, out: '' };
  return new Promise((resolve) => {
    child.stdout.on('data', (d) => {
      state.out += d;
      const m = /PIDS ([\d,]+)/.exec(state.out);
      if (m && !state.pids) {
        state.pids = m[1].split(',').map(Number);
        resolve(state);
      }
    });
  });
}

// PM2 stop vs crash. Pass: SIGINT to srvpro -> srvpro ends by SIGINT, every room gets SIGINT (marker written, room
// gone within 1 s), and a room asked for while stopping fails (ESHUTDOWN) instead of starting; the same with the
// helper not answering Q (srvpro signals the rooms itself). srvpro killed (SIGKILL, no D) -> every room gets SIGINT
// from the helper within 1 s. srvpro drops a silent helper (D) -> rooms still running 1.5 s later, none got SIGINT,
// and a later SIGINT to srvpro still ends every one of them.
async function testLifetime() {
  await startHelper();
  const stopAndCheck = async (s, markerDir, what) => {
    s.child.kill('SIGINT');
    const [code, signal] = await new Promise((resolve) => s.child.on('exit', (c, sig) => resolve([c, sig])));
    assert.strictEqual(signal, 'SIGINT', what + ': srvpro ends by SIGINT, as under PM2 before');
    assert.strictEqual(code, null);
    // Ended: gone, or a zombie (with the helper stopped, nobody reaps the rooms until it resumes).
    const ended = (pid) => {
      try {
        return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0] === 'Z';
      } catch (e) {
        return true;
      }
    };
    await until(() => s.pids.every(ended), 1000, what + ': rooms ended after SIGINT');
    assert.strictEqual(fs.readdirSync(markerDir).length, 10, what + ': every room got SIGINT');
    assert.ok(/QUITSPAWN proxy/.test(s.out) && /QUITERR ESHUTDOWN/.test(s.out), what + ': no room starts while stopping');
  };
  const markers = fs.mkdtempSync(path.join(dir, 'markers-'));
  await stopAndCheck(await standIn(10, markers), markers, 'helper answers');
  const markersSilent = fs.mkdtempSync(path.join(dir, 'markers-silent-'));
  const silent = await standIn(10, markersSilent);
  process.kill(helper.pid, 'SIGSTOP');
  await stopAndCheck(silent, markersSilent, 'helper silent');
  process.kill(helper.pid, 'SIGCONT');
  // srvpro gone without D (crash): the helper SIGINTs its rooms; a room is no use without its srvpro.
  const markersCrash = fs.mkdtempSync(path.join(dir, 'markers-crash-'));
  const b = await standIn(10, markersCrash);
  b.child.kill('SIGKILL');
  await new Promise((resolve) => b.child.on('exit', resolve));
  await until(() => b.pids.every((pid) => !alive(pid)), 1000, 'crash: rooms ended');
  assert.strictEqual(fs.readdirSync(markersCrash).length, 10, 'crash: every room got SIGINT');
  // srvpro drops a silent helper on purpose (D): its rooms keep running and srvpro still stops them later.
  const markersDrop = fs.mkdtempSync(path.join(dir, 'markers-drop-'));
  const d = await standIn(10, markersDrop, { ...baseConfig, request_timeout: 500 });
  process.kill(helper.pid, 'SIGSTOP');
  d.child.kill('SIGUSR2');
  await until(() => /EXTRA \w+ \d+/.test(d.out), 3000, 'drop: extra room started');
  process.kill(helper.pid, 'SIGCONT');
  const [, how, extra] = /EXTRA (\w+) (\d+)/.exec(d.out);
  assert.strictEqual(how, 'direct', 'drop: the request to the silent helper fell back to a direct start');
  await sleep(1500);
  for (const pid of d.pids) assert.ok(alive(pid), 'drop: rooms keep running after D');
  assert.strictEqual(fs.readdirSync(markersDrop).length, 0, 'drop: no room got SIGINT');
  await stopAndCheck(d, markersDrop, 'after drop');
  process.kill(Number(extra), 'SIGKILL');
  await stopHelper();
  console.log('ok lifetime');
}

// No growth. Warm-up: 1000 rooms and 5 reconnects, then rooms in steps of 10,000 until the helper's anonymous memory
// (RssAnon: heap and stacks) is the same after 3 steps in a row (at most 30 steps). Then 100,000 rooms (~150 live),
// 3 rounds of 50 stderr floods, 3 x 3 s blocked main loop with 40 writers, 20 reconnects, 1000 rooms.
// Pass: the warm-up settles; RssAnon at the end is at most 16 KB (4 pages) above the warm-up value, so a leak of
// more than ~0.16 bytes per room fails; no writer output lost.
// Why not VmRSS/VmHWM: they also count file-backed pages (the helper's and libc's code), which grow when a rarely
// taken path runs for the first time and cannot leak; and RssAnon reaches its ceiling (~400 KB) only after some
// thousands of rooms, at a point that varies from run to run. Measured: 200,000 rooms after warm-up grew RssAnon by
// one page (4 KB), and never again after that.
async function testNoGrowth() {
  await startHelper();
  let client = await newClient();
  const reconnect = async (times) => {
    for (let i = 0; i < times; i++) {
      client.dispose();
      client = await newClient();
    }
  };
  const churn = async (total) => {
    let started = 0;
    let finished = 0;
    await new Promise((resolve) => {
      const next = () => {
        if (started >= total) return;
        started++;
        const r = room(client, ['port', '0.05']);
        r.done.then(() => {
          assert.strictEqual(r.terminal, 1);
          finished++;
          if (finished === total) resolve(); else next();
        });
      };
      for (let i = 0; i < Math.min(150, total); i++) next();
    });
  };
  const memory = () => {
    const text = fs.readFileSync(`/proc/${helper.pid}/status`, 'utf8');
    const kb = (key) => Number(new RegExp(key + ':\\s+(\\d+)').exec(text)[1]);
    return { anon: kb('RssAnon'), file: kb('RssFile'), hwm: kb('VmHWM') };
  };
  await churn(1000);
  await reconnect(5);
  let steady = 0;
  let steps = 0;
  let last = memory().anon;
  while (steady < 3) {
    assert.ok(steps < 30, `warm-up settles (anonymous memory still changing after ${steps} x 10,000 rooms)`);
    await churn(10000);
    steps++;
    const now = memory().anon;
    steady = now === last ? steady + 1 : 0;
    last = now;
  }
  const warm = memory();
  console.log('no growth: warm-up settled after', steps, 'x 10,000 rooms;', JSON.stringify(warm));
  const t0 = Date.now();
  await churn(100000);
  console.log('no growth: 100k rooms in', Math.round((Date.now() - t0) / 1000), 's; helper after warm-up', JSON.stringify(warm), 'now', JSON.stringify(memory()));
  for (let round = 0; round < 3; round++) {
    const rooms = [];
    for (let i = 0; i < 50; i++) rooms.push(room(client, ['flood']));
    await sleep(3000);
    for (const r of rooms) r.p.kill('SIGKILL');
    await Promise.all(rooms.map((r) => r.done));
    for (const r of rooms) assert.ok(r.err > 0, 'flood reached srvpro');
  }
  const writers = [];
  for (let i = 0; i < 40; i++) writers.push(room(client, ['chatter', '400']));
  await sleep(300);
  for (let k = 0; k < 3; k++) {
    const end = Date.now() + 3000;
    while (Date.now() < end) { /* block the main event loop */ }
    await sleep(300);
  }
  await Promise.all(writers.map((r) => r.done));
  await until(() => writers.every((r) => r.closed), 5000, 'writers closed');
  const expected = Array.from({ length: 400 }, (_, i) => `line ${i}\n`).join('');
  for (const r of writers) {
    assert.strictEqual(r.terminal, 1);
    assert.strictEqual(r.out, expected, 'no output lost while main was blocked');
  }
  await reconnect(20);
  await churn(1000);
  const end = memory();
  console.log('no growth: helper after warm-up', JSON.stringify(warm), 'at end', JSON.stringify(end));
  assert.ok(end.anon - warm.anon <= 16, `helper anonymous memory did not grow (${warm.anon} -> ${end.anon} KB)`);
  client.dispose();
  await stopHelper();
  console.log('ok no growth');
}

// Main-loop cost with a large main process. Pass: worst event-loop block per spawn < 20 ms with the helper.
async function bench() {
  await startHelper();
  const ballast = [];
  for (let i = 0; i < 1500; i++) ballast.push(Buffer.alloc(1048576, 1));
  console.log('bench: main rss', (process.memoryUsage().rss / 1048576).toFixed(0), 'MB');
  const measure = async (spawnOne) => {
    const blocks = [];
    for (let i = 0; i < 100; i++) {
      const t0 = process.hrtime.bigint();
      const p = spawnOne();
      blocks.push(Number(process.hrtime.bigint() - t0) / 1e6);
      await new Promise((resolve) => p.on('exit', resolve));
    }
    blocks.sort((a, b) => a - b);
    return { p50: blocks[50], max: blocks[99] };
  };
  const direct = await measure(() => childProcess.spawn('./ygopro', ['port', '0'], { cwd: dir }));
  const client = await newClient();
  const viaHelper = await measure(() => client.spawn('./ygopro', ['port', '0'], dir));
  console.log('bench: direct spawn block p50', direct.p50.toFixed(1), 'max', direct.max.toFixed(1), 'ms; via helper p50', viaHelper.p50.toFixed(2), 'max', viaHelper.max.toFixed(2), 'ms; helper', JSON.stringify(status(helper.pid)));
  assert.ok(viaHelper.max < 20, 'helper spawn does not block the main loop');
  client.dispose();
  ballast.length = 0;
  await stopHelper();
  console.log('ok bench');
}

(async () => {
  const sections = { basics: testBasics, auth: testOutputAuth, stall: testStall, abnormal: testAbnormal, death: testHelperDeath, switch: testSwitch, drops: testDrops, stallstop: testStallStop, stopmid: testStopMidStart, sweepowner: testSweepOwner, sweepgating: testSweepGating, soak: testSoak, switchkill: testSwitchKill, lifetime: testLifetime, nogrowth: testNoGrowth, bench };
  try {
    if (process.env.SPAWN_ONLY) {
      await sections[process.env.SPAWN_ONLY]();
    } else {
      for (const name of ['basics', 'auth', 'stall', 'abnormal', 'death', 'switch', 'drops', 'stallstop', 'stopmid', 'sweepowner', 'sweepgating', 'soak', 'switchkill', 'lifetime', 'nogrowth']) await sections[name]();
      if (process.env.SPAWN_BENCH) await bench();
      console.log('all spawn helper tests passed');
    }
  } finally {
    await stopHelper();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
