//! spawn-helper: starts room processes for srvpro, so that the large srvpro process never forks.
//! Runs as its own service (e.g. systemd srvpro-spawn-helper@<instance>), one per srvpro instance.
//!
//! Usage: spawn-helper <listen socket path>
//!
//! srvpro connects to the socket (at most MAX_CONNECTIONS at a time; more are closed at once). Lines, TAB-separated:
//!   in:  H <output socket path>        first line: where room output goes            -> R
//!        S <id> <token> <cwd> <cmd> [arg...]
//!                                      start <cmd> in <cwd>               -> P <id> <pid> <start> | E <id> <errno>
//!                                      (<start>: field 22 of /proc/<pid>/stat, read while the room is our unreaped
//!                                      child so its pid cannot have been reused; "-" if unreadable)
//!        K <id> <signal number>        signal one room of this connection
//!        Q                             SIGINT every room of this connection           -> Q <count>
//!        D                             srvpro detaches on purpose: keep the rooms when the connection closes
//!   out: X <id> <code> <signal>        a room exited: code (or -1), signal (or 0)
//!
//! (A connection's read wakes every READ_TICK; that is all the helper does while idle.)
//!
//! Each room's stdout and stderr are two connections to the output socket, each starting with a header line
//! "<id> 1 <token>\n" or "<id> 2 <token>\n" written here (token: 1-64 hex digits chosen by srvpro per room, so
//! another local process cannot pose as a room); after that the room writes to them directly. stdin is /dev/null.
//! The helper never reads room output.
//!
//! Lifetime: rooms belong to the connection that started them, and a room is no use without its srvpro. Q (sent by
//! srvpro when PM2 stops it with SIGINT) SIGINTs them at once. A connection that closes without D (srvpro ended in
//! any way: crash, SIGKILL, exit) gets its rooms SIGINTed too. Only after D (srvpro drops a silent helper and keeps
//! tracking those rooms itself) do they keep running. The helper reaps all rooms; replies to a closed connection
//! are dropped.
//!
//! Memory: the room table (MAX_CHILDREN slots) and the connection table are allocated once and never grow; line and
//! reply buffers are fixed arrays. Starting a room allocates only inside std's Command, freed when the start returns.
//!
//! Rooms are reaped only here (try_wait every REAP_INTERVAL). A pid is not reused before it is reaped, and K and Q
//! check "not reaped yet" under the table lock, so a signal never reaches another process.
//!
//! Stopping (SIGTERM from systemctl stop, or SIGINT): the helper first works off what srvpro has already sent (every
//! S it reads gets its P or E, every K is carried out), until each connection has been quiet for READ_TICK, at most
//! STOP_DRAIN; then it exits holding the table lock, so never between starting a room and sending its P. Rooms keep
//! running (srvpro tracks them by pid). A request it did not read is started directly by srvpro. If SIGKILL or a
//! crash leaves a started room unreported, srvpro finds it after the connection is lost by its environment
//! (SRVPRO_SPAWN_OWNER = srvpro's output socket path, SRVPRO_SPAWN_TOKEN = the room's token) and kills it.

use std::ffi::OsStr;
use std::io::{self, Cursor, Read, Write};
use std::os::fd::OwnedFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

const MAX_CHILDREN: usize = 4096;
const MAX_CONNECTIONS: usize = 4;
const MAX_LINE: usize = 8192;
const MAX_FIELDS: usize = 68;
const MAX_PATH: usize = 108; // sockaddr_un.sun_path
const REAP_INTERVAL: Duration = Duration::from_millis(100);
const CONNECTION_STACK: usize = 128 * 1024;
const EAGAIN: i64 = 11;
const EINVAL: i64 = 22;
const EIO: i64 = 5;
const SIGINT: i32 = 2;
const SIGTERM: i32 = 15;
const SIG_BLOCK: i32 = 0;
const SIG_SETMASK: i32 = 2;
/// Reads wake up this often, so a stopping helper notices a quiet connection.
const READ_TICK: Duration = Duration::from_millis(100);
/// Longest a stop waits for connections to go quiet.
const STOP_DRAIN: Duration = Duration::from_secs(2);
const WRITE_TIMEOUT: Duration = Duration::from_secs(1);

/// sigset_t of Linux (glibc and musl): 1024 bits.
#[repr(C)]
struct SigSet([u64; 16]);

impl SigSet {
    fn of(signals: &[i32]) -> SigSet {
        let mut set = SigSet([0; 16]);
        for &signal in signals {
            set.0[0] |= 1 << (signal - 1);
        }
        set
    }
}

extern "C" {
    // std's Child::kill sends only SIGKILL; rooms are stopped with SIGTERM or SIGINT.
    fn kill(pid: i32, sig: i32) -> i32;
    fn pthread_sigmask(how: i32, set: *const SigSet, old: *mut SigSet) -> i32;
    fn sigprocmask(how: i32, set: *const SigSet, old: *mut SigSet) -> i32;
    fn sigwait(set: *const SigSet, sig: *mut i32) -> i32;
}

static STOPPING: AtomicBool = AtomicBool::new(false);
/// Test only (SPAWN_HELPER_TEST_PAUSE_MS): pause between starting a room and sending its P.
static TEST_PAUSE_MS: AtomicU64 = AtomicU64::new(0);

/// A connection's token: never reused, so the rooms of a closed connection never pass to a later one.
type Token = u64;

struct Slot {
    id: i64,
    connection: Token,
    child: Child,
}

/// Room table. Lock order: TABLE before WRITERS.
static TABLE: Mutex<Vec<Option<Slot>>> = Mutex::new(Vec::new());
/// Reply side of each open connection, with its token; None when free.
static WRITERS: Mutex<[Option<(Token, UnixStream)>; MAX_CONNECTIONS]> = Mutex::new([const { None }; MAX_CONNECTIONS]);
static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// Writes one reply line to a connection from a stack buffer. A closed connection gets nothing.
fn reply(connection: Token, fields: &[&dyn std::fmt::Display]) {
    let mut buffer = [0u8; 96];
    let length = {
        let mut cursor = Cursor::new(&mut buffer[..]);
        for (i, field) in fields.iter().enumerate() {
            if write!(cursor, "{}{}", if i == 0 { "" } else { "\t" }, field).is_err() {
                return;
            }
        }
        if cursor.write_all(b"\n").is_err() {
            return;
        }
        cursor.position() as usize
    };
    let mut writers = lock(&WRITERS);
    if let Some((_, stream)) = writers.iter_mut().flatten().find(|(token, _)| *token == connection) {
        // A failed write means the connection is closing; its reader thread frees the entry.
        let _ = stream.write_all(&buffer[..length]);
    }
}

/// Opens one output connection to srvpro and writes its header.
fn open_output(socket: &Path, id: i64, stream: u8, token: &[u8]) -> io::Result<OwnedFd> {
    let mut connection = UnixStream::connect(socket)?;
    let mut header = [0u8; 128];
    let length = {
        let mut cursor = Cursor::new(&mut header[..]);
        write!(cursor, "{} {} ", id, stream)?;
        cursor.write_all(token)?;
        cursor.write_all(b"\n")?;
        cursor.position() as usize
    };
    connection.write_all(&header[..length])?;
    Ok(OwnedFd::from(connection))
}

fn errno_of(error: &io::Error) -> i64 {
    error.raw_os_error().map_or(EIO, i64::from)
}

/// Field 22 (start time) of /proc/<pid>/stat, read with fixed buffers into `out`.
fn start_time(pid: u32, out: &mut [u8; 24]) -> Option<&str> {
    let mut path = [0u8; 32];
    let path_length = {
        let mut cursor = Cursor::new(&mut path[..]);
        write!(cursor, "/proc/{}/stat", pid).ok()?;
        cursor.position() as usize
    };
    let mut stat = [0u8; 1024];
    let mut file = std::fs::File::open(Path::new(OsStr::from_bytes(&path[..path_length]))).ok()?;
    let mut length = 0;
    loop {
        match file.read(&mut stat[length..]) {
            Ok(0) => break,
            Ok(n) => {
                length += n;
                if length == stat.len() {
                    break;
                }
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return None,
        }
    }
    let stat = &stat[..length];
    // After the command name "(...)": field 3 (state) onwards; the start time is the 20th of those.
    let close = stat.iter().rposition(|&b| b == b')')?;
    let field = stat.get(close + 2..)?.split(|&b| b == b' ').nth(19)?;
    if field.is_empty() || field.len() > out.len() || !field.iter().all(|b| b.is_ascii_digit()) {
        return None;
    }
    out[..field.len()].copy_from_slice(field);
    std::str::from_utf8(&out[..field.len()]).ok()
}

fn valid_token(token: &[u8]) -> bool {
    (1..=64).contains(&token.len()) && token.iter().all(|b| b.is_ascii_hexdigit())
}

fn start_room(connection: Token, output: &Path, id: i64, token: &[u8], cwd: &[u8], command: &[u8], args: &[&[u8]]) {
    if !valid_token(token) {
        return reply(connection, &[&'E', &id, &EINVAL]);
    }
    let mut table = lock(&TABLE);
    let Some(index) = table.iter().position(|slot| slot.is_none()) else {
        return reply(connection, &[&'E', &id, &EAGAIN]);
    };
    let out = match open_output(output, id, 1, token) {
        Ok(fd) => fd,
        Err(error) => return reply(connection, &[&'E', &id, &errno_of(&error)]),
    };
    let err = match open_output(output, id, 2, token) {
        Ok(fd) => fd,
        Err(error) => return reply(connection, &[&'E', &id, &errno_of(&error)]),
    };
    let cwd = Path::new(OsStr::from_bytes(cwd));
    let command = OsStr::from_bytes(command);
    // A relative program with a '/' (e.g. "./ygopro") is resolved against the room's cwd, as Node's spawn does;
    // argv[0] stays as given.
    let program = if command.as_bytes().contains(&b'/') && !command.as_bytes().starts_with(b"/") {
        cwd.join(command)
    } else {
        Path::new(command).to_path_buf()
    };
    let mut command_line = Command::new(&program);
    command_line
        .arg0(command)
        .args(args.iter().map(|a| OsStr::from_bytes(a)))
        .current_dir(cwd)
        // srvpro finds rooms by these after a connection is lost, and kills any it does not know (e.g. the helper was
        // killed between starting a room and sending its P).
        .env("SRVPRO_SPAWN_OWNER", output)
        .env("SRVPRO_SPAWN_TOKEN", OsStr::from_bytes(token))
        .stdin(Stdio::null())
        .stdout(Stdio::from(out))
        .stderr(Stdio::from(err));
    // SAFETY: the closure runs in the child between fork and exec and only calls sigprocmask(2), which is
    // async-signal-safe. The helper blocks SIGTERM and SIGINT in all its threads (see main); std does not reset the
    // mask, so without this every room would start with them blocked and srvpro could not stop it.
    unsafe {
        command_line.pre_exec(|| {
            let empty = SigSet([0; 16]);
            if sigprocmask(SIG_SETMASK, &empty, std::ptr::null_mut()) == 0 {
                Ok(())
            } else {
                Err(io::Error::last_os_error())
            }
        });
    }
    let spawned = command_line.spawn();
    match spawned {
        Ok(child) => {
            let pid = child.id();
            // Under the table lock, before the reaper can see the child: the pid is still this room's.
            let mut start = [0u8; 24];
            let start = start_time(pid, &mut start).unwrap_or("-");
            table[index] = Some(Slot { id, connection, child });
            let pause = TEST_PAUSE_MS.load(Ordering::Relaxed);
            if pause > 0 {
                thread::sleep(Duration::from_millis(pause));
            }
            reply(connection, &[&'P', &id, &pid, &start]);
        }
        Err(error) => reply(connection, &[&'E', &id, &errno_of(&error)]),
    }
}

/// Sends `signal` to the unreaped rooms of `connection` (one room when `id` is given). Returns how many.
fn signal_rooms(connection: Token, id: Option<i64>, signal: i32) -> usize {
    let mut table = lock(&TABLE);
    let mut count = 0;
    for slot in table.iter_mut().flatten() {
        if slot.connection != connection || id.is_some_and(|id| id != slot.id) {
            continue;
        }
        // Not reaped yet (checked under the table lock): the pid is still this room's.
        if let Ok(None) = slot.child.try_wait() {
            // SAFETY: plain kill(2) on a pid that is our unreaped child.
            if unsafe { kill(slot.child.id() as i32, signal) } == 0 {
                count += 1;
            }
        }
    }
    count
}

fn reap_rooms() -> ! {
    loop {
        thread::sleep(REAP_INTERVAL);
        let mut table = lock(&TABLE);
        for slot in table.iter_mut() {
            let ended = match slot {
                Some(s) => match s.child.try_wait() {
                    Ok(Some(status)) => {
                        let code = status.code().map_or(-1, i64::from);
                        let signal = status.signal().map_or(0, i64::from);
                        reply(s.connection, &[&'X', &s.id, &code, &signal]);
                        true
                    }
                    Ok(None) => false,
                    Err(_) => {
                        reply(s.connection, &[&'X', &s.id, &-1i64, &0i64]);
                        true
                    }
                },
                None => false,
            };
            if ended {
                *slot = None;
            }
        }
    }
}

/// Waits for SIGTERM or SIGINT, lets the connections work off their input (see the stopping notes above), then exits
/// holding the table lock, so never between starting a room and sending its P.
fn stop_on_signal(signals: SigSet) -> ! {
    let mut signal = 0;
    // SAFETY: plain sigwait(3) on a set blocked in every thread.
    while unsafe { sigwait(&signals, &mut signal) } != 0 {}
    STOPPING.store(true, Ordering::Relaxed);
    let deadline = Instant::now() + STOP_DRAIN;
    while Instant::now() < deadline && lock(&WRITERS).iter().any(|w| w.is_some()) {
        thread::sleep(Duration::from_millis(20));
    }
    let _table = lock(&TABLE);
    std::process::exit(0);
}

fn parse_number(field: &[u8]) -> Option<i64> {
    std::str::from_utf8(field).ok()?.parse().ok()
}

/// One srvpro connection: H first, then S / K / Q / D. Returns when the connection closes: true if srvpro sent D,
/// or if the helper is stopping (its rooms keep running).
fn serve(connection: Token, mut stream: UnixStream) -> bool {
    let mut output = [0u8; MAX_PATH];
    let mut output_length = 0;
    let mut input = [0u8; MAX_LINE];
    let mut length = 0;
    let mut skipping = false;
    let mut detached = false;
    if stream.set_read_timeout(Some(READ_TICK)).is_err() {
        return detached;
    }
    loop {
        let got = match stream.read(&mut input[length..]) {
            Ok(0) => return detached,
            Ok(n) => n,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {
                // Quiet for READ_TICK: everything srvpro sent so far is handled.
                if STOPPING.load(Ordering::Relaxed) {
                    return true;
                }
                continue;
            }
            Err(_) => return detached,
        };
        length += got;
        let mut start = 0;
        while let Some(offset) = input[start..length].iter().position(|&b| b == b'\n') {
            let end = start + offset;
            if !skipping {
                let line = &input[start..end];
                let mut fields: [&[u8]; MAX_FIELDS] = [&[]; MAX_FIELDS];
                let mut count = 0;
                let mut too_many = false;
                for field in line.split(|&b| b == b'\t') {
                    if count == MAX_FIELDS {
                        too_many = true;
                        break;
                    }
                    fields[count] = field;
                    count += 1;
                }
                if !too_many && fields[0].len() == 1 {
                    match (fields[0][0], output_length) {
                        (b'H', _) if count == 2 && !fields[1].is_empty() && fields[1].len() < MAX_PATH => {
                            output[..fields[1].len()].copy_from_slice(fields[1]);
                            output_length = fields[1].len();
                            reply(connection, &[&'R']);
                        }
                        (b'D', _) if count == 1 => detached = true,
                        (b'H', _) | (_, 0) => {}
                        (b'S', _) => match parse_number(fields.get(1).copied().unwrap_or(&[])) {
                            Some(id) if count >= 5 => {
                                let out_path = Path::new(OsStr::from_bytes(&output[..output_length]));
                                start_room(connection, out_path, id, fields[2], fields[3], fields[4], &fields[5..count]);
                            }
                            Some(id) => reply(connection, &[&'E', &id, &EINVAL]),
                            None => {}
                        },
                        (b'K', _) if count == 3 => {
                            if let (Some(id), Some(signal)) = (parse_number(fields[1]), parse_number(fields[2])) {
                                if let Ok(signal) = i32::try_from(signal) {
                                    signal_rooms(connection, Some(id), signal);
                                }
                            }
                        }
                        (b'Q', _) if count == 1 => {
                            let signalled = signal_rooms(connection, None, SIGINT);
                            reply(connection, &[&'Q', &signalled]);
                        }
                        _ => {}
                    }
                }
            }
            skipping = false;
            start = end + 1;
        }
        if start > 0 {
            input.copy_within(start..length, 0);
            length -= start;
        } else if length == MAX_LINE {
            // A line longer than the buffer: drop it up to its newline.
            skipping = true;
            length = 0;
        }
    }
}

fn main() {
    let mut argv = std::env::args_os();
    let path = match (argv.nth(1), argv.next()) {
        (Some(path), None) => path,
        _ => {
            eprintln!("usage: spawn-helper <listen socket path>");
            std::process::exit(2);
        }
    };
    let path = Path::new(&path);
    // A socket left by a previous run is replaced; any other file is not touched.
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_socket() {
            let _ = std::fs::remove_file(path);
        }
    }
    let listener = match UnixListener::bind(path) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("spawn-helper: cannot listen on {}: {}", path.display(), error);
            std::process::exit(1);
        }
    };
    if let Err(error) = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)) {
        eprintln!("spawn-helper: cannot set permissions on {}: {}", path.display(), error);
        std::process::exit(1);
    }
    {
        let mut table = lock(&TABLE);
        table.reserve_exact(MAX_CHILDREN);
        table.resize_with(MAX_CHILDREN, || None);
    }
    if let Some(ms) = std::env::var_os("SPAWN_HELPER_TEST_PAUSE_MS").and_then(|v| v.to_str()?.parse().ok()) {
        TEST_PAUSE_MS.store(ms, Ordering::Relaxed);
    }
    // SIGTERM and SIGINT are taken by the stopping thread only: blocked here, before any other thread starts, so
    // every thread inherits the mask. (Rooms start with an empty mask: std resets it in the child.)
    let stop_signals = SigSet::of(&[SIGTERM, SIGINT]);
    // SAFETY: plain pthread_sigmask(3) with a valid set; no old set wanted.
    if unsafe { pthread_sigmask(SIG_BLOCK, &stop_signals, std::ptr::null_mut()) } != 0 {
        eprintln!("spawn-helper: cannot block SIGTERM/SIGINT");
        std::process::exit(1);
    }
    thread::spawn(move || stop_on_signal(stop_signals));
    thread::spawn(|| reap_rooms());
    for stream in listener.incoming() {
        let Ok(stream) = stream else {
            // e.g. EMFILE: do not spin
            thread::sleep(Duration::from_millis(100));
            continue;
        };
        let Ok(writer) = stream.try_clone() else { continue };
        // A srvpro that stops reading cannot hold a reply (and the table lock) for long.
        if writer.set_write_timeout(Some(WRITE_TIMEOUT)).is_err() {
            continue;
        }
        let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
        let index = {
            let mut writers = lock(&WRITERS);
            let Some(index) = writers.iter().position(|w| w.is_none()) else {
                continue; // full: the stream is dropped (closed)
            };
            writers[index] = Some((token, writer));
            index
        };
        let started = thread::Builder::new().stack_size(CONNECTION_STACK).spawn(move || {
            let detached = serve(token, stream);
            lock(&WRITERS)[index] = None;
            if !detached {
                // srvpro is gone: its rooms are of no use any more.
                signal_rooms(token, None, SIGINT);
            }
        });
        if started.is_err() {
            lock(&WRITERS)[index] = None;
        }
    }
}
