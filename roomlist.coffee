WebSocketServer = require('ws').Server
url = require('url')
settings = global.settings

server = null
# with modules.http.ssl.worker the room-list websockets live in https-worker-thread; this module only builds
# the messages and hands them over
worker_host = null

room_data = (room)->
  id: room.name,
  title: room.title || room.name,
  user: {username: room.username}
  users: ({username: client.name, position: client.pos} for client in room.players),
  options: room.get_roomlist_hostinfo(), # Should be updated when MyCard client updates
  arena: settings.modules.arena_mode.enabled && room.arena && settings.modules.arena_mode.mode

clients = new Set()

init_message = (filter, ROOM_all)->
  JSON.stringify
    event: 'init'
    data: room_data(room) for room in ROOM_all when room and room.established and (filter == 'started' or !room.private) and ((room.duel_stage != 0) == (filter == 'started'))

init = (http_server, ROOM_all)->
  server = new WebSocketServer
    server: http_server

  server.on 'connection', (connection, upgradeReq) ->
    connection.filter = url.parse(upgradeReq.url, true).query.filter || 'waiting'
    connection.send init_message(connection.filter, ROOM_all)
    clients.add connection
    connection.on('close', () -> clients.delete connection if clients.has connection)

# host: https-worker.js; it asks for a new connection's init message with the filter that connection gave
init_worker = (host, ROOM_all)->
  worker_host = host
  host.set_init_message (filter)-> init_message(filter, ROOM_all)

create = (room)->
  broadcast('create', room_data(room), 'waiting') if !room.private

update = (room)->
  broadcast('update', room_data(room), 'waiting') if !room.private

start = (room)->
  broadcast('delete', room.name, 'waiting') if !room.private
  broadcast('create', room_data(room), 'started')

_delete = (room)->
  if(room.duel_stage != 0)
    broadcast('delete', room.name, 'started')
  else
    broadcast('delete', room.name, 'waiting') if !room.private

broadcast = (event, data, filter)->
  return if !server and !worker_host
  message = JSON.stringify
    event: event
    data: data
  if worker_host
    worker_host.broadcast(filter, message)
    return
  for connection in Array.from(clients.values()) when connection.filter == filter
    try
      connection.send message

module.exports =
  init: init
  init_worker: init_worker
  create: create
  update: update
  start: start
  delete: _delete
