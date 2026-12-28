# spawn-helper

A small service that starts srvpro's room processes (`ygopro`) so that srvpro itself never forks.

## Why

srvpro starts every room with `child_process.spawn`: a fork of the whole Node process, then an exec. The fork copies
srvpro's page tables and the child tears its copy down again at exec; srvpro's event loop waits for both, and the
wait grows with srvpro's memory. Measured on a production server: with srvpro at 1.8 GB resident every room start
blocked the event loop for 123-293 ms (median 238), at 0.6 GB for 64-92 ms. Players saw it as lag.

With spawn-helper, srvpro writes one line to a unix socket and goes on; the helper (about 0.6 MB resident, no
dependencies) starts the room. A room's stdout and stderr go straight to srvpro over a unix socket; the helper
never reads them.

It is worth turning on when srvpro is large or starts rooms often. Linux only.

## How it works

- One helper per srvpro instance, run by systemd (`srvpro-spawn-helper@<instance>.service`), listening on
  `/run/srvpro-spawn-helper/<instance>.sock`.
- srvpro (`modules.spawn_helper.enabled`) connects to that socket and asks it to start rooms. Whenever the helper
  cannot (not running, not answering, an error), srvpro starts the room directly, as without the helper, and keeps
  reconnecting. So starting the service turns the feature on and stopping it turns it off, without restarting
  srvpro, and the order in which you enable things does not matter.
- Rooms belong to the srvpro that asked for them:
  - srvpro stopped by PM2 (SIGINT): srvpro has the helper SIGINT its rooms, as PM2 does for rooms srvpro started;
  - srvpro killed or crashed: its connection closes and the helper SIGINTs its rooms;
  - the helper stopped or restarted: rooms keep running and srvpro keeps tracking them;
  - the helper killed while starting a room: srvpro finds and kills a room it was never told about.
- Limits: 4096 rooms and 4 srvpro connections per helper; above that, rooms start directly.

The protocol is described at the top of `src/main.rs`; srvpro's side is `spawn-client.ts`.

## Requirements

- srvpro with `modules.spawn_helper` (mycard/srvpro master since !32).
- The helper runs as **the same user as srvpro**: its socket directory and srvpro's output socket are private to
  that user.
- srvpro and the helper see the same `/tmp` (more exactly srvpro's `os.tmpdir()`, where its output socket is):
  no `PrivateTmp=` on either, and not srvpro in a container with the helper outside.

## Docker images

The images contain the helper and start it with srvpro (`data/docker-start.sh` in the lite image, PM2 in the full
one). It is not used until `config/config.json` says so; set this and restart the container:

```json
"spawn_helper": {
  "enabled": true,
  "helper_socket": "/run/srvpro-spawn-helper/ygopro-server.sock"
}
```

A container started with its own command instead of the image's has no helper running; srvpro then starts rooms
directly. The rest of this page up to "Check" is for srvpro installed on a host.

## Install

1. Get the binary for your architecture (static, runs on any Linux of that architecture):
   - from CI, built from master's latest successful pipeline, through the API (the web page links answer
     command-line clients with a bot check page, not the file), and checked against its `.sha256`:

     ```sh
     A=x86_64   # or aarch64
     U="https://code.moenext.com/api/v4/projects/mycard%2Fsrvpro/jobs/artifacts/master/raw/dist/spawn-helper-$A"
     curl -fL -o "spawn-helper-$A" "$U?job=spawn_helper_$A"
     curl -fL -o "spawn-helper-$A.sha256" "$U.sha256?job=spawn_helper_$A"
     sha256sum -c "spawn-helper-$A.sha256"
     ```

     or
   - build it yourself (needs Docker): `sh spawn-helper/build-release.sh OUTDIR`. It builds twice in a pinned Rust
     image and fails if the two builds differ, so you get the same bytes as CI for the same source; or
   - with Rust 1.83 (`rust-toolchain.toml`): `cargo build --release --locked` in `spawn-helper/` gives
     `target/release/spawn-helper` (linked to the host's glibc).

   ```sh
   install -m 0755 spawn-helper-x86_64 /usr/local/bin/srvpro-spawn-helper
   ```

2. Install the unit and point it at your user and binary:

   ```sh
   install -m 0644 spawn-helper/srvpro-spawn-helper@.service /etc/systemd/system/
   systemctl edit srvpro-spawn-helper@.service
   ```

   ```ini
   [Service]
   User=ygopro
   Group=ygopro
   ExecStart=
   ExecStart=/usr/local/bin/srvpro-spawn-helper /run/srvpro-spawn-helper/%i.sock
   ```

   Rooms inherit the helper's environment and limits instead of srvpro's. The unit sets `LANG=en_US.UTF-8` and
   open files 1048576, core and processes unlimited; compare with `/proc/<pid>/environ` and `/proc/<pid>/limits`
   of a room srvpro started directly, and change them in the same drop-in if yours differ.

3. In srvpro's `config/config.json` (srvpro writes the defaults into it at start; then edit and restart srvpro
   once):

   ```json
   "spawn_helper": {
     "enabled": true,
     "helper_socket": "/run/srvpro-spawn-helper/<instance>.sock",
     "request_timeout": 2000,
     "reconnect_interval": 2000,
     "orphan_poll_interval": 5000,
     "quit_timeout": 200
   }
   ```

   | Key | Meaning |
   | --- | --- |
   | `enabled` | use the helper (default `false`: srvpro starts rooms itself, as before) |
   | `helper_socket` | the helper's socket for this instance |
   | `request_timeout` | ms to wait for the helper to start a room; after that the room starts directly and a silent helper is dropped |
   | `reconnect_interval` | ms between connection attempts while the helper is away |
   | `orphan_poll_interval` | ms between checks on rooms left from a lost connection |
   | `quit_timeout` | ms srvpro waits, when stopping, for the helper to confirm it signalled the rooms |

4. Start it, and at boot:

   ```sh
   systemctl enable --now srvpro-spawn-helper@<instance>
   ```

## Check

- srvpro's log: `SPAWN HELPER CONNECTED <socket>` within `reconnect_interval` of the start.
  `SPAWN HELPER NOT USED, starting rooms directly` is logged once when a room starts while the helper is away.
- New rooms are the helper's children: `ps -o ppid= -p <room pid>` prints the helper's pid
  (`systemctl show -p MainPID srvpro-spawn-helper@<instance>`).
- Other log lines: `SPAWN HELPER DISCONNECTED`, `SPAWN HELPER FALLBACK <id> <reason>` and `SPAWN HELPER TIMEOUT <id>`
  (that room started directly), `SPAWN HELPER SILENT, RECONNECTING`, `SPAWN HELPER UNKNOWN ROOM, KILLING <pid>`.

## Turn off

- At once: `systemctl stop srvpro-spawn-helper@<instance>`. New rooms start directly; running rooms keep running.
  Add `systemctl disable` so it stays off after a reboot.
- For good: `"enabled": false` and restart srvpro.

## Tests

`spawn-helper.test.js` (in the repository root; Linux, needs the built binary, `SPAWN_HELPER_BIN` to point at it)
runs the helper and `spawn-client.js` together: starts, failures, a stalled or killed helper, PM2 stop, srvpro
killed, the switch on with no helper, and memory that does not grow over 100,000 rooms. `tla/` is a TLA+ model of
the room lifetime (`Crash.cfg`, `Drop.cfg`).
