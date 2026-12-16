'use strict';

// Room.spawn and rawSpawn, taken from ygopro-server.coffee as they are, with the spawn helper behind them.
// Linux only; needs the npm dependencies (coffeescript, underscore) and the helper binary
// (SPAWN_HELPER_BIN, default spawn-helper/target/release/spawn-helper).
// Pass conditions per case below.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const childProcess = require('child_process');
const coffee = require('coffeescript');
const _ = require('underscore');
const { SpawnClient } = require('./spawn-client.js');

const helperBin = process.env.SPAWN_HELPER_BIN || path.join(__dirname, 'spawn-helper', 'target', 'release', 'spawn-helper');
const source = fs.readFileSync(require.resolve('./ygopro-server.coffee'), 'utf8');
const cut = (from, to) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, 'source section not found: ' + from);
  return source.slice(start, end);
};
const rawSpawnSource = cut('global.rawSpawn = (param) ->', '\nclass Room');
const spawnSource = cut('  spawn: (firstSeed) ->', '  # ygopro sends a duel');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-room-test-'));
fs.mkdirSync(path.join(dir, 'ygopro'));
// A fake room: prints its port, then stays.
fs.writeFileSync(path.join(dir, 'ygopro', 'ygopro'), '#!/bin/sh\necho 7911\nwhile :; do sleep 0.1; done\n', { mode: 0o755 });
fs.mkdirSync(path.join(dir, 'empty'));
const helperSocket = path.join(dir, 'helper.sock');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms, what) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await sleep(20);
  }
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return false;
  }
};

const roomlist = { created: [], create(room) { this.created.push(room); } };
const context = {
  Buffer,
  setTimeout,
  path,
  spawn: childProcess.spawn,
  _,
  log: { warn() {}, info() {} },
  ygopro: { stoc_die() {}, stoc_send_chat_to_room() {}, constants: { COLORS: { RED: 0 } }, helper: { send() {} } },
  roomlist,
  settings: { modules: { http: { websocket_roomlist: true } } },
};
context.global = context;
vm.createContext(context);
vm.runInContext(coffee.compile(
  rawSpawnSource +
    '\nclass TestRoom\n  constructor: (@hostinfo) ->\n    @players = []\n    @deletes = 0\n' +
    '  delete: ->\n    @deletes++\n    @deleted = true\n  send_replays: -> null\n' +
    spawnSource + '\nglobal.TestRoom = TestRoom\n',
  { bare: true },
), context);
const hostinfo = { lflist: 0, rule: 0, mode: 1, duel_rule: 5, start_lp: 8000, start_hand: 5, draw_count: 1, time_limit: 240, replay_mode: 0 };
const newRoom = () => new context.TestRoom(Object.assign({}, hostinfo));

(async () => {
  const helper = childProcess.spawn(helperBin, [helperSocket], { stdio: ['ignore', 'inherit', 'inherit'] });
  try {
    await until(() => fs.existsSync(helperSocket), 3000, 'helper socket');
    const client = new SpawnClient({ enabled: true, helper_socket: helperSocket, request_timeout: 3000, reconnect_interval: 200, orphan_poll_interval: 300, quit_timeout: 200 }, { info() {}, warn() {}, error() {} });
    await until(() => client.ready, 3000, 'client ready');
    process.chdir(dir);
    context.spawnClient = client;

    // 1. A normal room. Pass: established with port 7911, process_pid = the room's pid, listed once; after kill,
    //    delete() runs once (the 'exit' handler).
    const a = newRoom();
    a.spawn();
    assert.ok(!(a.process instanceof childProcess.ChildProcess), 'room goes through the helper');
    await until(() => a.established, 3000, 'established');
    assert.strictEqual(a.port, 7911);
    await until(() => typeof a.process_pid === 'number', 1000, 'process_pid');
    assert.strictEqual(a.process_pid, a.process.pid);
    assert.strictEqual(roomlist.created.filter((r) => r === a).length, 1);
    a.process.kill();
    await until(() => a.deletes === 1, 2000, 'delete after exit');
    await sleep(300);
    assert.strictEqual(a.deletes, 1, 'delete() once');

    // 2. The room is killed and deleted before its pid arrives (Room's code at the last player's leave).
    //    Pass: the room process ends within 1 s and no process is left.
    const b = newRoom();
    b.spawn();
    assert.strictEqual(b.process_pid, undefined, 'pid not known yet');
    b.process.kill();
    b.delete();
    await until(() => b.process.exited, 1000, 'room process ended');
    assert.ok(b.process.pid === undefined || !alive(b.process.pid), 'no process left');

    // 3. The helper cannot start the room (no ygopro in cwd): it is retried directly, which fails the same way.
    //    Pass: Room's 'error' handler runs and deletes the room once.
    process.chdir(path.join(dir, 'empty'));
    const c = newRoom();
    c.spawn();
    await until(() => c.deletes === 1, 3000, 'delete after error');
    assert.ok(c.process.direct, 'retried directly');
    assert.ok(c.process.failed, 'error reported');
    process.chdir(dir);

    // 4. Feature off (no spawn client): rawSpawn spawns directly, as before. Pass: a ChildProcess, established.
    context.spawnClient = undefined;
    const d = newRoom();
    d.spawn();
    assert.ok(d.process instanceof childProcess.ChildProcess, 'direct spawn');
    assert.strictEqual(typeof d.process_pid, 'number');
    await until(() => d.established, 3000, 'established');
    d.process.kill();
    await until(() => d.deletes === 1, 2000, 'delete after exit');

    client.dispose();
    console.log('all spawn room tests passed');
  } finally {
    helper.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
