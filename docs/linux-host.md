# A busy srvpro on a Linux host

Three switches against lag, for a srvpro installed on a host and run by PM2. All are off by default and independent
of each other. For the Docker images see the README; jemalloc is not for them (below).

| Switch | What it removes | Worth it when |
| --- | --- | --- |
| spawn-helper | the pause at every room start: srvpro forks itself, longer the larger it is | srvpro is large or starts rooms often |
| `modules.http.ssl.worker` | encrypting every room-list change once per viewer on the main thread | HTTPS is on and many clients watch the room list |
| jemalloc | memory that only grows during the day (glibc heap fragmentation) | srvpro's RSS keeps climbing until its restart, on glibc |

## spawn-helper

See [spawn-helper/README.md](../spawn-helper/README.md).

## The HTTPS port in its own thread

In `config/config.json`, with `modules.http.ssl.enabled` already on, set `modules.http.ssl.worker` to `true` and
restart srvpro. The log then has `https worker listening <port>`. If the thread ends later, srvpro logs
`https worker exited` and starts it again; if the port cannot be opened at start, srvpro stops, as without the thread.

To turn it off, set it to `false` and restart.

## jemalloc

Only for glibc systems (Debian, Ubuntu, ...). On a production server in December 2026, two srvpro processes that had
grown 28-105 MB an hour on glibc grew 6-12 MB an hour on jemalloc, and gave memory back after the evening peak. (An
arena timer leak was fixed in the same days, so not all of it is jemalloc.)

Install it, then restart srvpro once with it preloaded and save that in PM2:

```sh
apt-get install libjemalloc2
```

```sh
# as the user PM2 runs as
LD_PRELOAD=/usr/lib/$(uname -m)-linux-gnu/libjemalloc.so.2 pm2 restart ygopro-server --update-env
pm2 save
```

Check that it is loaded; `0` means it is not:

```sh
grep -c libjemalloc /proc/$(pm2 pid ygopro-server)/maps
```

It stays on across `pm2 restart` and `pm2 resurrect`.

### When the check says 0

`getcap "$(readlink -f "$(command -v node)")"` probably prints `cap_net_bind_service`, set so that node can listen on
a port below 1024. The loader ignores `LD_PRELOAD` for a program with capabilities, without a message, and PM2's own
command line runs on that node too. Use a copy of node without the capability, for srvpro and for this one command:

```sh
install -D -m 0755 "$(readlink -f "$(command -v node)")" /usr/local/lib/node-nocap/node
```

```sh
# as the user PM2 runs as
N=/usr/local/lib/node-nocap/node
LD_PRELOAD=/usr/lib/$(uname -m)-linux-gnu/libjemalloc.so.2 \
  $N "$(readlink -f "$(command -v pm2)")" restart ygopro-server --interpreter $N --update-env
pm2 save
```

- That srvpro can then only listen on ports from 1024 up.
- The copy is not updated with node: copy it again after an upgrade.

### Not in the Docker images

The images are Alpine, whose musl has its own allocator. Measured on 2026-12-28 with the lite image: 3000 room-list
clients and 20 WindBot matches at a time, 25 minutes a run, two runs each way. No database, and far fewer rooms than a
busy server: the probe times compare the two columns, they are not what to expect in production.

| | musl's malloc | jemalloc 5.3.0 |
| --- | --- | --- |
| srvpro RSS at the end | 605 and 442 MB | 672 and 670 MB |
| main-thread probe p99 | 2.1 and 2.4 ms | 2.5 and 2.2 ms |
| CPU | 0.19 and 0.21 cores | 0.20 and 0.19 cores |
