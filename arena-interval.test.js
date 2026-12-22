'use strict';

// The arena ready countdown (room.waiting_for_player_interval): it must stop once the room is gone or the duel has
// started, and must not change the countdown or the kick while the room waits in BEGIN.
// Runs the HS_PLAYER_CHANGE handler and wait_room_start_arena from ygopro-server.coffee with fake timers.
// Room.delete's clear is not covered here (the class needs the whole server).

const assert = require('assert').strict;
const fs = require('fs');
const vm = require('vm');
const coffee = require('coffeescript');

const source = fs.readFileSync(require.resolve('./ygopro-server.coffee'), 'utf8');
function definition(prefix) {
  const start = source.indexOf(prefix);
  assert.notEqual(start, -1, prefix);
  return source.slice(start).split(/\n(?=[a-z#])/i, 1)[0];
}

const DUEL_STAGE = { BEGIN: 0, FINGER: 1, FIRSTGO: 2, DUELING: 3, SIDING: 4, END: 5 };
const READY_TIME = 6;
const stoc = new Map();
const timers = new Set();
const chats = [];
const kicks = [];
const context = {
  ROOM_all: [],
  ygopro: {
    constants: { DUEL_STAGE, COLORS: { RED: 'red', LIGHTBLUE: 'lightblue' } },
    stoc_follow: (proto, _waits, callback) => stoc.set(proto, callback),
    stoc_send_chat: (player, msg) => chats.push([player.name, msg]),
    stoc_send_chat_to_room: (_room, msg) => chats.push(['room', msg]),
  },
  settings: { modules: { athletic_check: { enabled: false }, arena_mode: { ready_time: READY_TIME } } },
  CLIENT_kick: (client) => kicks.push(client.name),
  setInterval(callback, ms) {
    assert.equal(ms, 1000);
    const handle = { callback };
    timers.add(handle);
    return handle;
  },
  clearInterval: (handle) => timers.delete(handle),
};
context.global = context;
vm.createContext(context);
vm.runInContext(
  coffee.compile(
    ["ygopro.stoc_follow 'HS_PLAYER_CHANGE'", 'wait_room_start_arena ='].map(definition).join('\n\n'),
    { bare: true },
  ),
  context,
);

const READY = 9;
const NOT_READY = 10;
function makeRoom(rid) {
  const host = { name: 'host', pos: 0, rid, is_host: true };
  const guest = { name: 'guest', pos: 1, rid, is_host: false };
  const room = {
    arena: 'athletic',
    max_player: 2,
    hostinfo: { mode: 0 },
    duel_stage: DUEL_STAGE.BEGIN,
    players: [host, guest],
    getMaskedPlayerName: (player) => player.name,
  };
  context.ROOM_all[rid] = room;
  return { room, host, guest };
}
// what the pos-0 client receives when the player at pos changes readiness
const change = (receiver, pos, status) => stoc.get('HS_PLAYER_CHANGE')(null, { status: (pos << 4) | status }, receiver, {});
const tick = () => { for (const handle of [...timers]) handle.callback(); };
const reset = () => { timers.clear(); chats.length = 0; kicks.length = 0; context.ROOM_all.length = 0; };

async function startedDuelStopsIt() {
  reset();
  const { room, host } = makeRoom(0);
  await change(host, 1, READY); // guest ready: the host is waited for
  assert.equal(timers.size, 1);
  assert.equal(room.waiting_for_player, host);
  tick();
  assert.equal(room.waiting_for_player_time, READY_TIME - 1);
  room.duel_stage = DUEL_STAGE.FINGER; // DUEL_START / SELECT_HAND
  tick();
  assert.equal(timers.size, 0, 'interval still registered after the duel started');
  assert.equal(room.waiting_for_player_interval, null);
  assert.equal(room.waiting_for_player_time, READY_TIME - 1);
  assert.deepEqual(kicks, []);
}

async function deletedRoomStopsIt() {
  reset();
  const { host } = makeRoom(0);
  await change(host, 1, READY);
  assert.equal(timers.size, 1);
  context.ROOM_all[0] = null; // Room.delete
  tick();
  assert.equal(timers.size, 0, 'interval still registered after the room was deleted');
}

async function countdownAndKickUnchanged() {
  reset();
  const { room, host } = makeRoom(0);
  await change(host, 1, READY);
  for (let i = 1; i < READY_TIME; i++) tick();
  assert.equal(room.waiting_for_player_time, 1);
  assert.deepEqual(kicks, []);
  assert.deepEqual(chats.map(([to, msg]) => [to, msg.slice(0, 2)]), [['host', ' 5'], ['guest', ' 5']]);
  tick();
  assert.deepEqual(kicks, ['host']);
  assert.equal(timers.size, 0);
  assert.equal(room.waiting_for_player_interval, null);
}

async function unreadyPausesItAsBefore() {
  reset();
  const { room, host } = makeRoom(0);
  await change(host, 1, READY);
  tick();
  await change(host, 1, NOT_READY); // nobody ready: nobody waited for, the interval stays and does nothing
  assert.equal(room.waiting_for_player, null);
  assert.equal(room.waiting_for_player_time, READY_TIME);
  assert.equal(timers.size, 1);
  tick();
  assert.equal(room.waiting_for_player_time, READY_TIME);
  assert.equal(timers.size, 1);
  await change(host, 1, NOT_READY); // the same again: now it is cleared (3165-3168)
  assert.equal(timers.size, 0);
  assert.deepEqual(kicks, []);
}

async function otherRoomUntouched() {
  reset();
  const { host } = makeRoom(0);
  await change(host, 1, READY);
  const other = makeRoom(1);
  await change(other.host, 1, READY);
  assert.equal(timers.size, 2);
  host.rid = 1; // a second JOIN_GAME from the same socket rewrites client.rid
  context.ROOM_all[0] = null;
  tick();
  assert.equal(timers.size, 1);
  assert.equal(other.room.waiting_for_player_time, READY_TIME - 1, 'the other room counted down twice');
  assert.equal(typeof other.room.waiting_for_player_interval, 'object');
  assert.ok(timers.has(other.room.waiting_for_player_interval));
}

(async () => {
  for (const test of [startedDuelStopsIt, deletedRoomStopsIt, countdownAndKickUnchanged, unreadyPausesItAsBefore,
    otherRoomUntouched]) {
    await test();
    console.log('ok', test.name);
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
