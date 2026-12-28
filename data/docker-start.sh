#!/bin/sh
# Start command of the lite image: spawn-helper in the background, then srvpro (`npm start`) in the foreground.
# srvpro uses the helper only with modules.spawn_helper.enabled in config/config.json; otherwise the helper idles
# (about 0.6 MB). A helper that ends is started again; meanwhile srvpro starts rooms itself.
# The full image runs the helper under PM2 instead (pm2-docker.json).
S=/run/srvpro-spawn-helper
mkdir -p "$S" && chmod 700 "$S"
(
  while :; do
    srvpro-spawn-helper "$S/ygopro-server.sock"
    echo "spawn-helper ended ($?), starting it again" >&2
    sleep 1
  done
) &
exec npm start
