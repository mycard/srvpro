WebSocketServer = require('ws').Server
url = require('url')
settings = global.settings

server = null
# with modules.http.ssl.worker the room-list websockets live in https-worker-thread; this module only builds
# the messages and hands them over
worker_host = null

# In a match room a player has also what the arena service gave on joining (client.arena_score): pt (D.P), exp, arena_rank and
# the athletic wins, losses and draws, so that nobody who shows the list has to ask for each player. Without an answer from it
# they are left out.
user_data = (client, room)->
  user = {username: client.name, position: client.pos}
  Object.assign(user, client.arena_score) if room.arena
  user

room_data = (room)->
  id: room.name,
  title: room.title || room.name,
  user: {username: room.username}
  users: (user_data(client, room) for client in room.players),
  options: room.get_roomlist_hostinfo(), # Should be updated when MyCard client updates
  arena: settings.modules.arena_mode.enabled && room.arena && settings.modules.arena_mode.mode
  start_time: room.start_time # ISO 8601 with the offset; left out before the duel has started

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

# A player's score that came only after the duel had started. Not an 'update': no duel that has started ever had one, and MDPro3
# (1.4.10 and before) would write it over another duel in its list.
scored = (room)->
  broadcast('score', room_data(room), 'started')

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
  scored: scored
  delete: _delete
