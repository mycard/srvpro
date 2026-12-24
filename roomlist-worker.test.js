'use strict';

// modules.http.ssl.worker: the room-list websockets and the HTTPS port in a worker thread.
// 1. the same room events and connections give every client exactly the same frames in-process and in the worker
// 2. connections racing with events: each client gets an init built at some moment and exactly the events after it
//    (and the race really happened: some events reached a connection before its init and were not sent to it)
// 3. plain requests on the HTTPS port reach the HTTP listener and come back unchanged; disconnects on either side
//    are passed on; one kept-alive connection to the HTTP port; repeated and Connection-listed headers
// 4. a killed worker is restarted, with growing delays
// 5. a worker that cannot listen (port in use) makes the process fail, as the in-process server did
// Needs `openssl` for a throwaway self-signed certificate. FRAMES_OUT=<file> writes test 1's frames (to compare with
// another roomlist.js); ONLY_INPROC=1 stops after writing them.

const assert = require('assert').strict;
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const { execFileSync, spawn } = require('child_process');
const WebSocket = require('ws');

global.settings = { modules: { arena_mode: { enabled: true, mode: 'athletic' } } };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roomlist-worker-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
  '-keyout', path.join(tmp, 'key.pem'), '-out', path.join(tmp, 'cert.pem')], { stdio: 'ignore' });
const cert = fs.readFileSync(path.join(tmp, 'cert.pem'));
const key = fs.readFileSync(path.join(tmp, 'key.pem'));

const fresh = (name) => {
  delete require.cache[require.resolve(name)];
  return require(name);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const freePort = async () => { const s = http.createServer(); const p = await listen(s); await new Promise((r) => s.close(r)); return p; };
const until = async (fn, what, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error(`timeout: ${what}`); await sleep(5); }
};
const quietLog = () => { const lines = []; return { lines, info() {}, warn(...a) { lines.push(a.join(' ')); }, error(...a) { lines.push(a.join(' ')); } }; };

function room(name, extra = {}) {
  return Object.assign({
    name, title: `t-${name}`, username: `host-${name}`, players: [{ name: `p-${name}`, pos: 0 }],
    get_roomlist_hostinfo() { return { mode: 1, rule: 0, lflist: 0, ...this.opts }; },
    opts: {}, arena: false, established: true, private: false, duel_stage: 0,
  }, extra);
}

// a mock of the main thread's httpRequestListener on the HTTP port
function apiServer() {
  const st = { connections: 0, bigWritten: 0, bigClosed: 0, bigRes: null };
  const server = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Max-Age': '86400' });
      res.end();
      return;
    }
    if (req.url === '/big') {
      // like /api/archive.zip: writes 64 KB chunks and ignores backpressure; up to 256 MB
      st.bigRes = res;
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      const chunk = Buffer.alloc(65536, 1);
      const iv = setInterval(() => {
        if (st.bigWritten >= 256 << 20) { clearInterval(iv); res.end(); return; }
        for (let k = 0; k < 4; k++) { res.write(chunk); st.bigWritten += chunk.length; }
      }, 1);
      res.on('close', () => { st.bigClosed++; clearInterval(iv); });
      return;
    }
    if (req.url === '/cut') {
      // promises 100000 bytes, sends 1000, then the connection dies
      res.writeHead(200, { 'Content-Length': '100000' });
      res.write('x'.repeat(1000));
      setTimeout(() => req.socket.destroy(), 50);
      return;
    }
    if (req.url === '/304') {
      res.writeHead(304, { ETag: '"e1"' });
      res.end();
      return;
    }
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      res.setHeader('X-Custom-Header', 'Yes');
      res.setHeader('Set-Cookie', ['a=1', 'b=2']);
      res.writeHead(req.url.startsWith('/missing') ? 404 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ method: req.method, url: req.url, host: req.headers.host, body, x: req.headers['x-client'],
        cookie: req.headers.cookie, secret: req.headers['x-secret'] }));
    });
  });
  server.on('connection', () => { st.connections++; });
  server.st = st;
  return server;
}

// opens a room-list client; frames[] collects every message
function client(port, query) {
  const frames = [];
  const ws = new WebSocket(`wss://127.0.0.1:${port}/${query}`, { rejectUnauthorized: false });
  ws.on('message', (data) => frames.push(data.toString()));
  const opened = new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  return { ws, frames, opened };
}

function request(mod, port, p, opts = {}) {
  return new Promise((resolve, reject) => {
    const req = mod.request({ host: '127.0.0.1', port, path: p, method: opts.method || 'GET', headers: opts.headers || {}, rejectUnauthorized: false, agent: false }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, rawHeaders: res.rawHeaders, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}
const get = (port, p, opts) => request(https, port, p, opts);

// mode 'inproc': roomlist.init on an https server in this thread; mode 'worker': https-worker + roomlist.init_worker
async function setup(mode, ROOM_all, logger = quietLog()) {
  const roomlist = fresh('./roomlist.js');
  const api = apiServer();
  const httpPort = await listen(api);
  if (mode === 'inproc') {
    const server = https.createServer({ cert, key }, (req, res) => { res.end('inproc'); });
    const port = await listen(server);
    roomlist.init(server, ROOM_all);
    return { roomlist, port, close: () => { server.close(); api.close(); } };
  }
  const host = fresh('./https-worker.js');
  const port = await freePort();
  host.start({ cert, key, port, http_port: httpPort, roomlist: true }, logger);
  roomlist.init_worker(host, ROOM_all);
  for (let i = 0; ; i++) {
    try { await get(port, '/ready'); break; } catch (e) { if (i > 200) throw e; await sleep(10); }
  }
  return { roomlist, host, port, httpPort, api, logger, close: () => { host._test.stop(); api.close(); } };
}

// test 1: a fixed script
async function script(mode) {
  const ROOM_all = [room('a'), room('b', { private: true }), room('c', { duel_stage: 2 }), null, room('d', { established: false })];
  const s = await setup(mode, ROOM_all);
  const rl = s.roomlist;
  const queries = ['?filter=waiting', '?filter=started', '', '?filter=bogus', '?filter=started&filter=waiting'];
  const clients = [];
  for (const q of queries) { const c = client(s.port, q); await c.opened; await until(() => c.frames.length === 1, `init ${q}`); clients.push(c); }
  const e = room('e');
  ROOM_all.push(e); rl.create(e);
  e.players.push({ name: 'p2', pos: 1 }); rl.update(e);
  e.opts = { mode: 2 }; rl.update(e);
  const f = room('f', { private: true });
  ROOM_all.push(f); rl.create(f); rl.update(f);
  e.duel_stage = 1; rl.start(e);
  f.duel_stage = 1; rl.start(f);
  rl.delete(ROOM_all[0]); ROOM_all[0] = null;
  rl.delete(e);
  rl.delete(f);
  const late = client(s.port, '?filter=started'); await late.opened;
  await until(() => late.frames.length === 1, 'late init');
  // sentinels, one per filter
  const z = room('zz'); ROOM_all.push(z); rl.create(z); z.duel_stage = 1; rl.start(z);
  const sentinel = (c) => c.frames.some((m) => m.includes('"zz"'));
  await until(() => sentinel(clients[0]) && sentinel(clients[1]) && sentinel(clients[2]) && sentinel(late), 'sentinels');
  await sleep(100);
  const frames = [...clients, late].map((c) => c.frames.slice());
  for (const c of [...clients, late]) c.ws.terminate();
  s.close();
  return frames;
}

// test 2: connections racing with events (worker)
async function race() {
  const ROOM_all = [room('r0')];
  const s = await setup('worker', ROOM_all);
  const record = [];
  const realBroadcast = s.host.broadcast;
  s.host.broadcast = (filter, message) => { record.push({ kind: 'event', filter, message }); realBroadcast(filter, message); };
  const realInit = s.host._test.initMessage();
  s.host.set_init_message((filter) => { const m = realInit(filter); record.push({ kind: 'init', filter, message: m }); return m; });
  const clients = [];
  let n = 0;
  const pump = setInterval(() => {
    for (let k = 0; k < 3; k++) {
      const r = room(`x${n++}`); ROOM_all.push(r); s.roomlist.create(r);
      if (n % 2) { r.duel_stage = 1; s.roomlist.start(r); }
      if (n % 5 === 0) { const victim = ROOM_all[ROOM_all.length - 3]; if (victim) { s.roomlist.delete(victim); ROOM_all[ROOM_all.length - 3] = null; } }
    }
  }, 1);
  for (let i = 0; i < 60; i++) { clients.push(client(s.port, i % 2 ? '?filter=started' : '')); if (i % 6 === 0) await sleep(3); }
  await Promise.all(clients.map((c) => c.opened));
  await sleep(300);
  clearInterval(pump);
  const z = room('zz'); ROOM_all.push(z); s.roomlist.create(z); z.duel_stage = 1; s.roomlist.start(z);
  await until(() => clients.every((c) => c.frames.some((m) => m.includes('"zz"'))), 'race sentinels');
  for (const [i, c] of clients.entries()) {
    const filter = i % 2 ? 'started' : 'waiting';
    const at = record.findIndex((r) => r.kind === 'init' && r.message === c.frames[0] && !r.used);
    assert.notEqual(at, -1, `client ${i}: first frame is no init the main thread built`);
    record[at].used = true;
    const expected = record.slice(at + 1).filter((r) => r.kind === 'event' && r.filter === filter).map((r) => r.message);
    assert.deepEqual(c.frames.slice(1), expected, `client ${i}: frames after init are not exactly the later events`);
  }
  const stats = await s.host._test.stats();
  assert.ok(stats.skipped > 0, 'no event ever reached a connection before its init: the race was not exercised');
  for (const c of clients) c.ws.terminate();
  s.close();
  return `${clients.length} clients, ${stats.skipped} events held back until init`;
}

// test 3: plain requests through the worker vs directly on the HTTP port
async function forwarding() {
  const s = await setup('worker', []);
  const direct = (p, opts) => request(http, s.httpPort, p, opts);
  const names = (raw) => raw.filter((_, i) => i % 2 === 0 && !['Date', 'Connection', 'Keep-Alive', 'Transfer-Encoding'].includes(raw[i]));
  const cases = [
    ['/api/getrooms?username=u&pass=p', {}],
    ['/missing', {}],
    ['/api/message', { method: 'POST', body: 'hello=1&x=%E4%B8%AD', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Client': 'c1' } }],
    ['/api/x', { method: 'OPTIONS', headers: { 'Access-Control-Request-Headers': 'x-a' } }],
    ['/api/x', { method: 'HEAD' }],
    ['/304', {}],
  ];
  for (const [p, opts] of cases) {
    const a = await get(s.port, p, opts);
    const b = await direct(p, opts);
    const what = `${opts.method || 'GET'} ${p}`;
    assert.equal(a.status, b.status, what);
    const strip = (body) => body.replace(/"host":"[^"]*"/, '"host":"-"');
    assert.equal(strip(a.body), strip(b.body), what);
    assert.deepEqual(names(a.rawHeaders), names(b.rawHeaders), `${what}: header names or order`);
    for (const h of ['x-custom-header', 'set-cookie', 'content-type', 'content-length', 'etag', 'access-control-allow-origin', 'access-control-max-age']) {
      assert.deepEqual(a.headers[h], b.headers[h], `${what}: ${h}`);
    }
  }

  // repeated header names in any case keep every value; headers named by Connection are not forwarded
  const raw = await new Promise((resolve, reject) => {
    const sock = tls.connect({ host: '127.0.0.1', port: s.port, rejectUnauthorized: false }, () => {
      sock.write('GET /echo HTTP/1.1\r\nHost: h\r\nCookie: a=1\r\ncookie: b=2\r\nConnection: close, X-Secret\r\nX-Secret: s\r\n\r\n');
    });
    let data = '';
    sock.on('data', (d) => { data += d; });
    sock.on('end', () => resolve(data));
    sock.on('error', reject);
  });
  const echoed = JSON.parse(raw.slice(raw.indexOf('\r\n\r\n') + 4).replace(/^[0-9a-f]+\r\n/, '').replace(/\r\n0\r\n\r\n$/, ''));
  assert.equal(echoed.cookie, 'a=1; b=2', 'both cookie values');
  assert.equal(echoed.secret, undefined, 'a header named by Connection was forwarded');

  // one kept-alive connection to the HTTP port for sequential requests
  const before = s.api.st.connections;
  for (let i = 0; i < 5; i++) await get(s.port, '/api/getrooms');
  assert.ok(s.api.st.connections - before <= 1, `${s.api.st.connections - before} new connections for 5 requests`);

  // the client goes away during a large download: the main thread's response is closed and stops growing
  await new Promise((resolve, reject) => {
    const req = https.get({ host: '127.0.0.1', port: s.port, path: '/big', rejectUnauthorized: false, agent: false }, (res) => {
      res.once('data', () => { req.destroy(); resolve(); });
    });
    req.on('error', () => {});
    setTimeout(() => reject(new Error('no data from /big')), 5000);
  });
  await sleep(1000);
  assert.equal(s.api.st.bigClosed, 1, 'the main thread side of an aborted download is still open');
  assert.ok(s.api.st.bigRes.socket === null || s.api.st.bigRes.socket.destroyed, 'its socket is not destroyed');
  assert.ok(s.api.st.bigWritten < 64 << 20, `${s.api.st.bigWritten} bytes written for a client that left`);

  // the main thread's side dies mid-response: the client sees it within 2 s
  const cut = await new Promise((resolve) => {
    const req = https.get({ host: '127.0.0.1', port: s.port, path: '/cut', rejectUnauthorized: false, agent: false }, (res) => {
      res.on('aborted', () => resolve('aborted'));
      res.on('end', () => resolve('end'));
      res.on('data', () => {});
    });
    req.on('error', (e) => resolve(`error ${e.code}`));
    setTimeout(() => resolve('still waiting'), 2000);
  });
  assert.ok(cut === 'aborted' || cut.startsWith('error'), `client of a cut response: ${cut}`);
  s.close();
  return `${cases.length} compared, raw headers, keep-alive, both disconnects`;
}

// test 4: kill the worker twice; restarts after 1 s, then 2 s
async function restart() {
  const ROOM_all = [room('k')];
  const s = await setup('worker', ROOM_all);
  const init0 = client(s.port, '');
  await init0.opened;
  await until(() => init0.frames.length === 1, 'init before');
  for (const expectDelay of [1000, 2000]) {
    const t0 = Date.now();
    await s.host._test.worker().terminate();
    let after;
    for (let i = 0; ; i++) {
      try { after = client(s.port, ''); await after.opened; break; } catch (e) { if (i > 500) throw e; await sleep(20); }
    }
    const took = Date.now() - t0;
    assert.ok(took >= expectDelay - 50 && took < expectDelay + 2000, `restart after ${took} ms, expected about ${expectDelay}`);
    assert.ok(s.logger.lines.some((l) => l.includes(`restarting in ${expectDelay} ms`)), `no log line for a ${expectDelay} ms restart`);
    await until(() => after.frames.length === 1, 'init after restart');
    assert.equal(after.frames[0], init0.frames[0]);
    s.roomlist.update(ROOM_all[0]);
    await until(() => after.frames.length === 2, 'event after restart');
    after.ws.terminate();
  }
  s.close();
}

// test 5: the port is taken; the process must exit with an error
async function cannotListen() {
  const blocker = net.createServer();
  const port = await listen(blocker);
  const child = spawn(process.execPath, ['-e', `
    const fs = require('fs');
    require(${JSON.stringify(path.join(__dirname, 'https-worker.js'))}).start({
      cert: fs.readFileSync(${JSON.stringify(path.join(tmp, 'cert.pem'))}), key: fs.readFileSync(${JSON.stringify(path.join(tmp, 'key.pem'))}),
      port: ${port}, http_port: 1, roomlist: false }, { info() {}, warn() {}, error() {} });
    setTimeout(() => { console.log('still running'); process.exit(0); }, 10000);
  `], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const code = await new Promise((resolve) => child.on('exit', resolve));
  blocker.close();
  assert.notEqual(code, 0, `exit code ${code}: ${out}`);
  assert.ok(/EADDRINUSE/.test(out), `no EADDRINUSE in the output: ${out}`);
  return `exit code ${code}`;
}

(async () => {
  const inproc = await script('inproc');
  if (process.env.FRAMES_OUT) fs.writeFileSync(process.env.FRAMES_OUT, JSON.stringify(inproc, null, 1));
  if (process.env.ONLY_INPROC) process.exit(0); // run against another roomlist.js
  const worker = await script('worker');
  assert.deepEqual(worker, inproc, 'frames differ between in-process and worker');
  assert.ok(inproc[0].length > 3 && inproc[1].length > 3, 'script produced too few frames to mean anything');
  console.log('ok 1 same frames in-process and in the worker:', inproc.map((f) => f.length).join(' '));
  console.log('ok 2 racing connections:', await race());
  console.log('ok 3 forwarding:', await forwarding());
  await restart();
  console.log('ok 4 worker restarted after 1 s, then 2 s');
  console.log('ok 5 port in use:', await cannotListen());
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
