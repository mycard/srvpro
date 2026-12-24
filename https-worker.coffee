# modules.http.ssl.worker: the HTTPS port (TLS handshakes, encryption, the room-list websockets) runs in a worker
# thread (https-worker-thread.js), so the main thread no longer encrypts every room-list event once per subscriber.
# The main thread sends each room-list message once; plain HTTP requests on the HTTPS port are forwarded by the
# thread to the HTTP port on 127.0.0.1, served by the same httpRequestListener as before.
{ Worker } = require 'worker_threads'
path = require 'path'

worker = null
init_message = null
log = null
stopped = false
ever_listened = false
delay = 1000        # next restart delay; doubles up to MAX_DELAY, back to 1 s after STABLE ms of running
MAX_DELAY = 60000
STABLE = 60000

# options: {cert, key, port, http_port, roomlist}; logger: bunyan-like (info, warn, error)
start = (options, logger)->
  log = logger
  spawn = ->
    w = new Worker(path.join(__dirname, 'https-worker-thread.js'), {workerData: options})
    worker = w
    last_error = null
    listened_at = null
    w.on 'message', (msg)->
      # a new room-list connection: answer with the init message built now; the thread drops for that connection
      # every event that arrives before this answer (already contained in it) and sends every one after it
      if msg.type == 'init'
        message = if init_message then init_message(msg.filter) else null
        w.postMessage {type: 'init', id: msg.id, message: message}
      else if msg.type == 'listening'
        listened_at = Date.now()
        ever_listened = true
        log.info 'https worker listening', options.port
      return
    w.on 'error', (err)->
      last_error = err
      log.error 'https worker error', err?.stack or String(err)
      return
    w.on 'exit', (code)->
      worker = null if worker == w
      return if stopped
      unless ever_listened
        # the HTTPS port never came up (port in use, bad certificate, ...): fail like the in-process server did
        setImmediate -> throw (last_error or new Error("https worker exited with code #{code} before listening"))
        return
      delay = 1000 if listened_at and Date.now() - listened_at >= STABLE
      log.error 'https worker exited', code, "restarting in #{delay} ms"
      setTimeout spawn, delay
      delay = Math.min(delay * 2, MAX_DELAY)
      return
    return
  spawn()
  return

set_init_message = (fn)->
  init_message = fn
  return

broadcast = (filter, message)->
  worker.postMessage {type: 'broadcast', filter: filter, message: message} if worker
  return

module.exports =
  start: start
  set_init_message: set_init_message
  broadcast: broadcast
  # for roomlist-worker.test.js
  _test:
    worker: -> worker
    initMessage: -> init_message
    stats: -> new Promise (resolve)->
      w = worker
      handler = (msg)->
        if msg.type == 'stats'
          w.off 'message', handler
          resolve msg
        return
      w.on 'message', handler
      w.postMessage {type: 'stats'}
      return
    stop: ->
      stopped = true
      worker.terminate() if worker
      return
