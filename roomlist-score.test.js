'use strict';

// The D.P (pt), exp, rank and athletic record of the players in the room list: the arena service's answer to the question each player's joining
// asks anyway. Runs the JOIN_GAME handler from ygopro-server.coffee with a stand-in for the service, and roomlist.js.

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
const settings = {
  modules: {
    arena_mode: { enabled: true, mode: 'athletic', get_score: 'http://arena/user?username=' },
    random_duel: {}, http: { websocket_roomlist: true }, welcome: '', cloud_replay: {},
  },
};
global.settings = settings;
const roomlist = require('./roomlist.js');

const sent = [];
let initMessage;
const ROOM_all = [];
roomlist.init_worker({
  broadcast: (filter, message) => sent.push({ filter, ...JSON.parse(message) }),
  set_init_message: (build) => { initMessage = build; },
}, ROOM_all);

const stoc = new Map();
const asked = []; // {name, answer(error, body)}
const recorded = []; // what the handler does with the recorder's data, one for each room without a recorder
const context = {
  global: {},
  ROOM_all, settings, roomlist,
  ygopro: {
    constants: { DUEL_STAGE, COLORS: {} },
    stoc_follow: (proto, _waits, callback) => stoc.set(proto, callback),
    stoc_send_chat: () => {},
  },
  _: require('underscore'),
  log: { warn: () => {}, info: () => {} },
  net: { connect: () => ({ on: (event, handler) => event === 'data' && recorded.push(handler) }) },
  request: ({ url }, callback) => asked.push({
    name: decodeURIComponent(url.split('=')[1]),
    answer: (error, body) => callback(error, { statusCode: 200 }, body),
  }),
};
vm.createContext(context);
vm.runInContext(coffee.compile(definition("ygopro.stoc_follow 'JOIN_GAME', false"), { bare: true }), context);
vm.runInContext(coffee.compile(definition('import_datas = ') + '\n' + definition('CLIENT_import_data = '), { bare: true }), context);

function makeRoom(arena, names) {
  const room = {
    name: `R${ROOM_all.length}`, username: names[0], established: true, private: false, arena, duel_stage: DUEL_STAGE.BEGIN,
    recorder: {}, watcher: {}, dueling_players: [], get_roomlist_hostinfo: () => ({ mode: 1 }),
    get_playing_player: () => room.players.filter((player) => player.pos < 4),
  };
  room.players = names.map((name, pos) => ({ name, pos, rid: ROOM_all.length }));
  ROOM_all.push(room);
  return room;
}
const joined = []; // the handler goes on after it has asked: what it throws then is seen at the end
const join = (room) => room.players.forEach((client) => joined.push(stoc.get('JOIN_GAME')(Buffer.alloc(0), {}, client, {}, [])));
const START_TIME = '2026-12-30T21:00:00+08:00';
const start = (room) => { Object.assign(room, { duel_stage: DUEL_STAGE.FINGER, start_time: START_TIME }); roomlist.start(room); };
const started = () => sent.splice(0).filter((message) => message.filter === 'started');
const answer = (name, error, body) => asked.splice(asked.findIndex((one) => one.name === name), 1)[0].answer(error, body);
// as the arena service answers, and what of it is in the list
const listed = (pt, exp) => ({ pt, exp, arena_rank: 335, athletic_win: 23, athletic_lose: 1, athletic_draw: 2 });
const body = (pt, exp) => ({ ...listed(pt, exp), exp_rank: 1685, athletic_all: 26, athletic_wl_ratio: '88.46', entertain_win: 7 });
const user = (username, position, score = {}) => ({ username, position, ...score });

// 1. both answers are there when the duel starts: 'create', and 'init' for who opens the list later
{
  const room = makeRoom('athletic', ['甲', 'b']);
  join(room);
  answer('甲', null, body(1752.85, 2044.5));
  answer('b', null, body(1000, 0));
  assert.deepEqual(started(), [], 'nothing about a room that has not started');
  start(room);
  const users = [user('甲', 0, listed(1752.85, 2044.5)), user('b', 1, listed(1000, 0))];
  const [create, ...more] = started();
  assert.equal(create.event, 'create');
  assert.deepEqual(create.data.users, users);
  assert.equal(create.data.start_time, START_TIME);
  assert.deepEqual(more, []);
  roomlist.create(makeRoom('athletic', ['waits']));
  assert.equal('start_time' in sent.pop().data, false, 'not in a room that waits');
  assert.deepEqual(JSON.parse(initMessage('started')).data.map((one) => one.users), [users]);
}

// 2. an answer that comes after the start is sent as a 'score' (MDPro3 breaks its list at an 'update' of a started duel); one that never comes leaves the names alone
{
  const room = makeRoom('athletic', ['late', 'failed']);
  join(room);
  start(room);
  assert.deepEqual(started()[0].data.users, [user('late', 0), user('failed', 1)]);
  answer('failed', null, { message: 'internal server error' });
  assert.deepEqual(started(), [], 'an answer without a score');
  assert.equal('arena_score' in room.players[1], false);
  answer('late', null, body(1500, 3));
  const [score, ...more] = started();
  assert.equal(score.event, 'score');
  assert.equal(score.data.id, room.name);
  assert.deepEqual(score.data.users, [user('late', 0, listed(1500, 3)), user('failed', 1)]);
  assert.deepEqual(more, []);
}

// 3. an answer for a room that is gone, or for a player who has left, tells nobody anything
{
  const gone = makeRoom('athletic', ['g']);
  join(gone);
  start(gone);
  Object.assign(gone, { deleted: true, players: [] });
  const left = makeRoom('athletic', ['l', 'stays']);
  join(left);
  start(left);
  left.players.shift();
  started();
  answer('g', new Error('timeout'));
  answer('l', null, body(1, 1));
  assert.deepEqual(started(), []);
  answer('stays', null, body(1, 1));
  assert.deepEqual(started(), [], 'nor for the one who is left alone: a client may read two players');
}

// 3b. the recorder's data comes after the room was deleted, and then the answer: nothing throws, it would end the server
{
  const room = makeRoom('athletic', ['r', 's']);
  delete room.recorder;
  join(room);
  start(room);
  started();
  assert.equal(recorded.length, 1);
  Object.assign(room, { deleted: true, players: [] });
  ROOM_all[ROOM_all.indexOf(room)] = null;
  recorded[0](Buffer.alloc(0));
  answer('r', null, body(1, 1));
  answer('s', null, body(1, 1));
  assert.deepEqual(started(), []);
}

// 4. a room that is no match room has no scores
{
  const room = makeRoom(undefined, ['x', 'y']);
  join(room);
  answer('x', null, body(1234, 5));
  start(room);
  answer('y', null, body(1234, 5));
  assert.deepEqual(started().map((message) => [message.event, message.data.users]), [['create', [user('x', 0), user('y', 1)]]]);
}

// 5. a player who reconnects keeps the score, and gets it too when the answer comes only after that
{
  const room = makeRoom('athletic', ['before', 'after']);
  join(room);
  answer('before', null, body(1200, 1));
  start(room);
  started();
  for (const old of room.players.slice()) {
    const client = { name: old.name };
    context.CLIENT_import_data(client, old, room);
    assert.equal(room.players[old.pos], client);
  }
  answer('after', null, body(1300, 2));
  assert.deepEqual(started().map((message) => [message.event, message.data.users]),
    [['score', [user('before', 0, listed(1200, 1)), user('after', 1, listed(1300, 2))]]]);
}

Promise.all(joined).then(() => {
  console.log('ok: pt and exp of match rooms in create, init and score');
  process.exit(0);
}, (error) => {
  console.error(error);
  process.exit(1);
});
