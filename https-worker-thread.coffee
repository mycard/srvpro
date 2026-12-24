# The worker thread of https-worker.js: owns the HTTPS port.
# - websocket upgrades (with roomlist on): the room-list connections; messages come from the main thread
# - every other request: forwarded to the HTTP port on 127.0.0.1 (the main thread's httpRequestListener)
{ parentPort, workerData } = require 'worker_threads'
https = require 'https'
http = require 'http'
url = require 'url'
WebSocketServer = require('ws').Server

{ cert, key, port, http_port, roomlist } = workerData

# hop-by-hop headers are not forwarded (RFC 9110 7.6.1), nor the ones a Connection header names; node sets its own
HOP = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade']

# [name, value] pairs of a rawHeaders list without the hop-by-hop ones
raw_pairs = (raw)->
  hop = new Set(HOP)
  for i in [0...raw.length] by 2 when raw[i].toLowerCase() == 'connection'
    for token in raw[i + 1].split(',') when token.trim()
      hop.add token.trim().toLowerCase()
  ([raw[i], raw[i + 1]] for i in [0...raw.length] by 2 when not hop.has(raw[i].toLowerCase()))

# one entry per header name (any case): the name as first seen, every value in order
grouped = (pairs)->
  out = new Map()
  for [name, value] in pairs
    lower = name.toLowerCase()
    if out.has(lower) then out.get(lower).values.push(value) else out.set(lower, {name: name, values: [value]})
  Array.from(out.values())

one_or_all = (values)-> if values.length == 1 then values[0] else values

agent = new http.Agent {keepAlive: true}

forward = (request, response)->
  headers = {}
  for {name, values} in grouped(raw_pairs(request.rawHeaders))
    headers[name] = one_or_all(values)
  upstream = http.request {host: '127.0.0.1', port: http_port, method: request.method, path: request.url, headers: headers, agent: agent}, (res)->
    response.statusCode = res.statusCode
    response.statusMessage = res.statusMessage
    for {name, values} in grouped(raw_pairs(res.rawHeaders))
      response.setHeader name, one_or_all(values)
    # the main thread's side closed before the whole response came: do not leave the client waiting
    res.on 'aborted', -> response.destroy()
    res.on 'close', -> response.destroy() unless res.complete
    res.pipe response
    return
  upstream.on 'error', ->
    unless response.headersSent
      response.statusCode = 502
      response.end()
    else
      response.destroy()
    return
  # the client went away before its response was complete: drop the request to the main thread too
  request.on 'aborted', -> upstream.destroy()
  response.on 'close', -> upstream.destroy() unless response.writableFinished
  request.pipe upstream
  return

server = https.createServer {cert: Buffer.from(cert), key: Buffer.from(key)}, forward

# id -> {connection, filter, ready}; ready once the init message from the main thread has been sent
clients = new Map()
next_id = 0
skipped = 0 # broadcasts not sent to a connection still waiting for its init (they are in that init)

if roomlist
  wss = new WebSocketServer {server: server}
  wss.on 'connection', (connection, upgradeReq)->
    id = ++next_id
    filter = url.parse(upgradeReq.url, true).query.filter || 'waiting'
    clients.set id, {connection: connection, filter: filter, ready: false}
    connection.on 'close', -> clients.delete id
    # a protocol error from one client closes that connection (ws does that); without a listener it would throw
    connection.on 'error', ->
    parentPort.postMessage {type: 'init', id: id, filter: filter}
    return

parentPort.on 'message', (msg)->
  if msg.type == 'init'
    client = clients.get msg.id
    return unless client and msg.message?
    try
      client.connection.send msg.message
    client.ready = true
  else if msg.type == 'broadcast'
    for client from clients.values() when client.filter == msg.filter
      unless client.ready
        skipped++
        continue
      try
        client.connection.send msg.message
  else if msg.type == 'stats'
    parentPort.postMessage {type: 'stats', clients: clients.size, skipped: skipped}
  return

server.listen port, -> parentPort.postMessage {type: 'listening'}
