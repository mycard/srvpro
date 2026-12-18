#!/bin/sh
# Release build of spawn-helper: a static (musl) binary for the host's architecture, built in the pinned Rust image
# with the locked dependencies, twice; the two builds must be identical, and the binary is smoke-tested.
#
# Usage:
#   spawn-helper/build-release.sh OUTDIR            on a host with Docker: runs the build in $IMAGE
#   spawn-helper/build-release.sh --inside OUTDIR   already inside $IMAGE (CI uses this as its job image)
# Output: OUTDIR/spawn-helper-<arch> and OUTDIR/spawn-helper-<arch>.sha256 (arch: x86_64 or aarch64).
#
# The build path is fixed (/build/spawn-helper): the same source gives the same bytes.
set -eu

IMAGE=rust@sha256:540c902e99c384163b688bbd8b5b8520e94e7731b27f7bd0eaa56ae1960627ab # rust:1.83.0-slim-bookworm
# A different libc and no Rust: the binary must start there on its own (host mode only).
SMOKE_IMAGE=busybox@sha256:ab3c17bffe320906cb217e1ef8d840a2c188a4a133b53216f6f10acb6360981d # busybox:1.37.0-musl

case "$(uname -m)" in
  x86_64) ARCH=x86_64 ;;
  aarch64 | arm64) ARCH=aarch64 ;;
  *) echo "unsupported architecture: $(uname -m)" >&2; exit 2 ;;
esac
TARGET="$ARCH-unknown-linux-musl"
SRC=$(cd "$(dirname "$0")" && pwd)
BIN="spawn-helper-$ARCH"

# Listens on its socket and stops on SIGTERM (run with sh in the environment under test).
SMOKE='
  h=$1
  "$h" /tmp/spawn-helper-smoke.sock & pid=$!
  i=0; while [ ! -S /tmp/spawn-helper-smoke.sock ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
  [ -S /tmp/spawn-helper-smoke.sock ] || { echo "smoke: no socket" >&2; exit 1; }
  kill -TERM $pid; wait $pid; code=$?
  [ $code -eq 0 ] || { echo "smoke: exit code $code after SIGTERM" >&2; exit 1; }
  rm -f /tmp/spawn-helper-smoke.sock
  echo "smoke: listened, stopped on SIGTERM" >&2
'

inside() {
  out=$1
  mkdir -p "$out"
  [ "$(rustc --version | cut -d' ' -f2)" = 1.83.0 ] || { echo "not in $IMAGE (rustc $(rustc --version))" >&2; exit 2; }
  rustup target add "$TARGET" </dev/null >&2
  for n in 1 2; do
    rm -rf /build/spawn-helper && mkdir -p /build/spawn-helper
    (cd "$SRC" && tar -cf - Cargo.toml Cargo.lock rust-toolchain.toml src) | tar -C /build/spawn-helper -xf -
    (cd /build/spawn-helper && cargo build --release --locked --target "$TARGET" </dev/null >&2)
    cp "/build/spawn-helper/target/$TARGET/release/spawn-helper" "$out/$BIN.$n"
  done
  cmp "$out/$BIN.1" "$out/$BIN.2" || { echo "the two builds differ" >&2; exit 1; }
  mv "$out/$BIN.1" "$out/$BIN"
  rm "$out/$BIN.2"
  chmod 0755 "$out/$BIN"
  # Static: ldd says "statically linked" (static-pie, x86_64) or "not a dynamic executable" (aarch64); a dynamic
  # binary gets its libraries listed instead.
  ldd "$out/$BIN" 2>&1 | grep -q -e 'statically linked' -e 'not a dynamic executable' ||
    { echo "not static: $(ldd "$out/$BIN" 2>&1)" >&2; exit 1; }
  sh -c "$SMOKE" smoke "$out/$BIN"
  (cd "$out" && sha256sum "$BIN" >"$BIN.sha256")
  cat "$out/$BIN.sha256"
}

if [ "${1:-}" = --inside ]; then
  [ $# -eq 2 ] || { echo "usage: $0 --inside OUTDIR" >&2; exit 2; }
  inside "$2"
  exit 0
fi

[ $# -eq 1 ] || { echo "usage: $0 OUTDIR" >&2; exit 2; }
OUT=$1
mkdir -p "$OUT"
# The source and this script go in as a tar on stdin, the results come back as a tar on stdout: no bind mounts.
(cd "$SRC" && tar --exclude=./target -cf - build-release.sh Cargo.toml Cargo.lock rust-toolchain.toml src) |
  docker run -i --rm "$IMAGE" sh -c '
    set -e
    mkdir -p /src /out
    tar -C /src -xf -
    sh /src/build-release.sh --inside /out >&2
    tar -C /out -cf - .
  ' | tar -C "$OUT" -xf -
docker run -i --rm -e SMOKE="$SMOKE" "$SMOKE_IMAGE" sh -c 'cat >/h && chmod 0755 /h && sh -c "$SMOKE" smoke /h' <"$OUT/$BIN"
cat "$OUT/$BIN.sha256"
