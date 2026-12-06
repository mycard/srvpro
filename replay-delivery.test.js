'use strict';

// Regression test for the delayed replays of a match (replay_delay, match mode) reaching the players.
// When the match ends, the DUEL_END handler sends the replays one by one, awaiting each write, while the ygopro
// process exits right after DUEL_END. Whenever a write calls back asynchronously (always on TLS, so wss Neos clients;
// on plain TCP only when the connection is backed up), the close event of the server socket runs in between, and its
// handler used to kick the player at once, so the remaining replays, usually the last duel's, were never sent.
// This test runs the actual close handler from ygopro-server.coffee against a queued DUEL_END-like task.

const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const coffee = require('coffeescript');
const PQueue = require('p-queue').default;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const source = fs.readFileSync(require.resolve('./ygopro-server.coffee'), 'utf8');
const begin = source.indexOf("  server.on 'close', (had_error) ->");
const end = source.indexOf("  server.on 'error', (error)->");
assert.ok(begin > 0 && end > begin, 'server close handler not found in ygopro-server.coffee');
const handlerSource = source
  .slice(begin, end)
  .split('\n')
  .map((line) => line.replace(/^ {2}/, ''))
  .join('\n');

function setup(options = {}) {
  const events = [];
  const client = { rid: 0, isClosed: false };
  const server = {
    client,
    handlers: {},
    on(event, handler) {
      this.handlers[event] = handler;
    },
  };
  const context = {
    server,
    server_data_queue: new PQueue({ concurrency: 1 }),
    ROOM_all: [{}],
    ygopro: {
      constants: { COLORS: {} },
      stoc_send_chat: () => events.push('chat'),
    },
    CLIENT_kick: () => events.push('kick'),
    SERVER_clear_disconnect: () => {},
    setTimeout: options.setTimeout || setTimeout,
    clearTimeout: options.clearTimeout || clearTimeout,
    Promise,
  };
  vm.createContext(context);
  vm.runInContext(coffee.compile(handlerSource, { bare: true }), context);
  return { client, server, queue: context.server_data_queue, events };
}

// A DUEL_END-like task: sends the replays of a three-game match, each write completing asynchronously.
function queueReplays(queue, events, count = 3) {
  queue.add(async () => {
    for (let i = 0; i < count; i++) {
      await sleep(20);
      events.push('replay');
    }
  });
}

(async () => {
  // The replays already queued before the server socket closed all reach the player before the kick.
  {
    const { server, queue, events } = setup();
    queueReplays(queue, events);
    await sleep(5);
    await server.handlers.close(false);
    assert.deepStrictEqual(events, ['chat', 'replay', 'replay', 'replay', 'kick']);
  }

  // Nothing queued: kick at once, as before.
  {
    const { server, events } = setup();
    await server.handlers.close(false);
    assert.deepStrictEqual(events, ['chat', 'kick']);
  }

  // The fallback timer does not outlive the wait once the queue is idle.
  {
    const pending = new Set();
    const { server, queue, events } = setup({
      setTimeout: (callback, ms) => {
        const timer = setTimeout(() => {
          pending.delete(timer);
          callback();
        }, ms);
        pending.add(timer);
        return timer;
      },
      clearTimeout: (timer) => {
        pending.delete(timer);
        clearTimeout(timer);
      },
    });
    queueReplays(queue, events, 1);
    await sleep(5);
    await server.handlers.close(false);
    assert.deepStrictEqual(events, ['chat', 'replay', 'kick']);
    assert.strictEqual(pending.size, 0);
  }

  // The player left while the replays were being sent: no kick on an already closed client.
  {
    const { client, server, queue, events } = setup();
    queueReplays(queue, events);
    setTimeout(() => {
      client.isClosed = true;
    }, 30);
    await server.handlers.close(false);
    assert.strictEqual(events.includes('kick'), false);
  }

  // A reconnection detached this server from its client meanwhile: no kick, and no TypeError.
  {
    const { server, queue, events } = setup();
    queueReplays(queue, events, 1);
    setTimeout(() => {
      server.client = null;
    }, 5);
    await server.handlers.close(false);
    assert.strictEqual(events.includes('kick'), false);
  }

  // A stuck queue does not keep the connection open forever: the kick follows the timeout.
  {
    const { server, queue, events } = setup({ setTimeout: (callback) => setTimeout(callback, 10) });
    queue.add(() => new Promise(() => {}));
    await server.handlers.close(false);
    assert.deepStrictEqual(events, ['chat', 'kick']);
  }

  console.log('Replay delivery regression tests passed');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
