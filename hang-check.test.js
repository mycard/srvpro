'use strict';

// The two hang checks (random_duel and mycard arena): a waited-for player is warned 20 and 10 s before hang_timeout and
// kicked at hang_timeout, counted from the whole second of the room's last activity; and the checks parse no date
// strings, since they run for every room every second.
// Runs the clock, the checks and Room.refreshLastActiveTime from ygopro-server.coffee on a fake clock.

const assert = require('assert').strict;
const fs = require('fs');
const vm = require('vm');
const coffee = require('coffeescript');
const realMoment = require('moment');

const source = fs.readFileSync(require.resolve('./ygopro-server.coffee'), 'utf8');
// the block that starts with this text, up to the next line indented as much or less
function block(start, indent) {
  const from = source.indexOf('\n' + ' '.repeat(indent) + start);
  assert.notEqual(from, -1, start);
  const lines = source.slice(from + 1).split('\n');
  let end = 1;
  while (end < lines.length && (/^\s*$/.test(lines[end]) || /^ *,/.test(lines[end]) || lines[end].search(/\S/) > indent)) end++;
  return lines.slice(0, end).map((line) => line.slice(indent)).join('\n');
}

const HANG_TIMEOUT = 90;
const DUEL_STAGE = { BEGIN: 0, FINGER: 1, FIRSTGO: 2, DUELING: 3, SIDING: 4, END: 5 };
let now = 0;
let parsed = 0; // date strings given to moment(), or to diff(), which parses them itself
function moment(...args) {
  if (typeof args[0] === 'string') parsed++;
  return args.length ? realMoment(...args) : realMoment(now);
}
const realDiff = realMoment.prototype.diff;
realMoment.prototype.diff = function (input, ...rest) {
  if (typeof input === 'string') parsed++;
  return realDiff.call(this, input, ...rest);
};

function makeServer() {
  const timers = [];
  const events = [];
  const context = {
    moment,
    ROOM_all: [],
    ygopro: {
      constants: { DUEL_STAGE, COLORS: {} },
      stoc_send_chat_to_room: (room, msg) => events.push([now, room.name, msg.replace(/^\S+ /, '')]),
      stoc_send_chat: () => {},
    },
    settings: { modules: { random_duel: { enabled: true, hang_timeout: HANG_TIMEOUT }, mycard: { enabled: true }, side_timeout: 0 } },
    ROOM_ban_player: async () => {},
    ROOM_unwelcome: () => {},
    CLIENT_send_replays_and_kick: (player, room) => { events.push([now, room.name, 'kick ' + player.name]); room.waiting_for_player = null; },
    setInterval: (callback, ms) => timers.push({ callback, ms }),
  };
  context.global = context;
  vm.createContext(context);
  const declarations = source.split('\n').filter((line) => /^(moment_|active_time_)\w+ = /.test(line));
  assert.ok(declarations.length >= 2);
  vm.runInContext(coffee.compile([
    ...declarations,
    'class Room',
    block('refreshLastActiveTime: ', 2).replace(/^/gm, '  '),
    'global.Room = Room',
    block('setInterval ()->\n    moment_now = ', 2),
    block('if settings.modules.random_duel.enabled\n    setInterval', 2),
    block('if settings.modules.mycard.enabled\n    setInterval', 2),
  ].join('\n'), { bare: true }), context);
  assert.deepEqual(timers.map((timer) => timer.ms), [500, 1000, 1000]);
  return {
    context,
    events,
    async tick(ms) { // the clock is set first, then the checks that are due
      now = ms;
      for (const timer of timers) if (ms % timer.ms === 0) timer.callback();
      await new Promise(setImmediate); // the random_duel check awaits the ban before its kick
    },
    room(name, kind, stage) {
      const room = Object.assign(new context.Room(), {
        name, [kind]: kind === 'arena' ? 'athletic' : 'M', duel_stage: stage, players: [], scores: {}, recovered: false,
        waiting_for_player: { name: 'slow', name_vpass: 'slow$1', ip: '' },
        get_disconnected_count: () => 0, get_playing_player: () => [],
      });
      context.ROOM_all.push(room);
      return room;
    },
  };
}

const START = 1798387200000; // a whole second
async function run(kind, longAgo) {
  const server = makeServer();
  const room = server.room('room', kind, DUEL_STAGE.DUELING);
  room.refreshLastActiveTime(longAgo);
  await server.tick(START);
  assert.deepEqual(server.events, [], 'nothing before the first activity');
  await server.tick(START + 500);
  room.refreshLastActiveTime(longAgo); // active at START + 0.5 s: counted from START
  parsed = 0;
  for (let ms = 1000; ms <= 200000; ms += 500) await server.tick(START + ms);
  assert.equal(parsed, 0, 'date strings parsed by the checks');
  return server.events.map(([ms, , text]) => [(ms - START) / 1000, text]);
}

(async () => {
  for (const kind of ['random_type', 'arena']) {
    const at = (seconds) => [
      [seconds, `\${afk_warn_part1}20\${afk_warn_part2}`],
      [seconds + 10, `\${afk_warn_part1}10\${afk_warn_part2}`],
      [seconds + 20, `\${kicked_by_system}`],
      [seconds + 20, 'kick slow'],
    ];
    assert.deepEqual(await run(kind, false), at(HANG_TIMEOUT - 20));
    console.log('ok', kind, 'activity now');
    // longAgo: as if the last activity was hang_timeout - 19 s ago, so 19 s are left: no 20 s warning
    assert.deepEqual(await run(kind, true), at(HANG_TIMEOUT - 20 - (HANG_TIMEOUT - 19)).slice(1));
    console.log('ok', kind, 'activity long ago');
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
