import { spawn, ChildProcess } from "child_process";
import { EventEmitter } from "events";
import { StringDecoder } from "string_decoder";
import crypto from "crypto";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";

// Starts room processes through spawn-helper (spawn-helper/, a small Rust service run by systemd, one per srvpro
// instance) instead of forking this process, whose fork + exec cost grows with its memory. The helper never touches
// room output: each room's stdout and stderr are connections to a unix socket of this process, in a private
// directory, each opened with a per-room random token. rawSpawn returns a SpawnedProcess, which offers the part of
// ChildProcess that Room uses: pid, 'spawn', 'error', 'exit', 'close', stdout/stderr ('data', 'end', setEncoding)
// and kill().
//
// Whenever the helper cannot start a room (not connected, an error, no answer in time, the connection drops before
// the pid arrives), the room is started directly, as before, and the SpawnedProcess follows that ChildProcess.
//
// Lifetime of rooms: a room is no use without its srvpro.
// - PM2 stops srvpro with SIGINT to its whole process tree. Rooms started by the helper are not in that tree, so on
//   SIGINT this process stops starting rooms, asks the helper to SIGINT the rooms it started (Q), SIGINTs itself
//   any room the helper did not confirm (after checking pid, comm and start time), then ends itself with SIGINT.
// - srvpro ending any other way (crash, SIGKILL when its loop is blocked at a PM2 stop, process.exit): its
//   connection closes without D, and the helper SIGINTs the rooms of that connection.
// - Dropping a silent helper on purpose sends D first: those rooms keep running and are tracked here.
// Rooms started directly (fallback) are this process's children, as before: PM2's tree kill reaches them; a crash
// leaves them running, as before.

export interface SpawnHelperConfig {
	enabled: boolean;
	helper_socket: string;
	request_timeout: number;
	reconnect_interval?: number;
	orphan_poll_interval?: number;
	quit_timeout?: number;
}

interface Logger {
	info(...args: any[]): void;
	warn(...args: any[]): void;
	error(...args: any[]): void;
}

// Number -> name, first name wins (as Node reports: 6 is SIGABRT, not SIGIOT).
const signalNames = new Map<number, string>();
for (const [name, num] of Object.entries(os.constants.signals)) {
	if (!signalNames.has(num as number)) {
		signalNames.set(num as number, name);
	}
}

const MAX_LINE = 7000; // the helper drops lines over 8192 bytes
// After a lost helper connection: when to look for rooms the helper started that this process does not know.
const SWEEP_DELAYS = [0, 200, 1000, 5000];

class ProxyStream extends EventEmitter {
	private decoder: StringDecoder = null;
	ended = false;
	setEncoding(encoding: BufferEncoding) {
		this.decoder = new StringDecoder(encoding);
		return this;
	}
	push(chunk: Buffer) {
		if (this.decoder) {
			const text = this.decoder.write(chunk);
			if (text.length) {
				this.emit("data", text);
			}
		} else {
			this.emit("data", chunk);
		}
	}
	end() {
		if (this.ended) {
			return;
		}
		this.ended = true;
		this.emit("end");
	}
}

interface SpawnRequest {
	command: string;
	args: string[];
	cwd: string;
}

export class SpawnedProcess extends EventEmitter {
	pid: number = undefined;
	stdout = new ProxyStream();
	stderr = new ProxyStream();
	exitCode: number = null;
	signalCode: string = null;
	killed = false;
	// internal
	generation: number;
	token: string = null;
	request: SpawnRequest = null;
	startTime: string = null;
	exited = false;
	failed = false;
	closed = false;
	direct: ChildProcess = null;
	pendingSignal: number = null;
	lastSignal: number = null;
	attached = [false, false];
	sockets: net.Socket[] = [];
	timer: NodeJS.Timeout = null;
	constructor(private client: SpawnClient, readonly id: number, readonly comm: string) {
		super();
	}
	kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
		return this.client.kill(this, signal);
	}
}

export class SpawnClient {
	private connection: net.Socket = null;
	private ready = false;
	private quitting = false;
	private generation = 0;
	private nextId = 1;
	private processes = new Map<number, SpawnedProcess>();
	private abandoned = new Set<number>();
	private orphans = new Set<SpawnedProcess>();
	private orphanTimer: NodeJS.Timeout = null;
	private reconnectTimer: NodeJS.Timeout = null;
	// Sweeps after a lost connection (SWEEP_DELAYS): one series at a time, a new loss starts it again; a sweep never
	// runs while another is reading /proc, it runs once more after it instead.
	private sweepTimers: NodeJS.Timeout[] = [];
	private sweeping = false;
	private sweepAgain = false;
	private lastMessageAt = Date.now();
	private quitWaiter: (confirmed: boolean) => void = null;
	private disposed = false;
	private warnedDirect = false;
	private server: net.Server = null;
	private socketDir: string = null;
	private socketPath: string = null;

	constructor(private config: SpawnHelperConfig, private log: Logger) {
		if (!config.helper_socket) {
			this.disposed = true;
			this.log.error("SPAWN HELPER: modules.spawn_helper.helper_socket is not set; starting rooms directly");
			return;
		}
		// A fresh directory (mode 0700) nobody else can enter or occupy.
		try {
			this.socketDir = fs.mkdtempSync(path.join(os.tmpdir(), "srvpro-spawn-"));
		} catch (error) {
			this.disposed = true;
			this.log.error("SPAWN HELPER: cannot create the output socket directory:", error.toString(), "- starting rooms directly");
			return;
		}
		this.socketPath = path.join(this.socketDir, "output.sock");
		this.server = net.createServer((socket) => this.onOutput(socket));
		this.server.on("error", (error) => {
			this.log.error("SPAWN HELPER OUTPUT SOCKET ERROR", error.toString(), "- starting rooms directly");
			this.disposed = true;
		});
		this.server.listen(this.socketPath, () => this.connect());
		process.once("exit", this.removeSocket);
		process.on("SIGINT", this.onSigint);
	}

	spawn(command: string, args: any[], cwd: string): ChildProcess | SpawnedProcess {
		const request: SpawnRequest = { command, args: args.map(String), cwd };
		if (this.quitting) {
			// Stopping (SIGINT): as before, when srvpro was already gone, no room starts.
			const proc = new SpawnedProcess(this, this.nextId++, path.basename(command).slice(0, 15));
			setImmediate(() => this.fail(proc, Object.assign(new Error("srvpro is stopping"), { code: "ESHUTDOWN" })));
			return proc;
		}
		const token = crypto.randomBytes(16).toString("hex");
		const id = this.nextId++;
		const fields = ["S", String(id), token, cwd, command, ...request.args];
		const line = fields.join("\t") + "\n";
		if (this.disposed || !this.ready || fields.some((f) => /[\t\n\0]/.test(f)) || Buffer.byteLength(line) > MAX_LINE) {
			if (!this.warnedDirect && !this.disposed) {
				this.warnedDirect = true;
				this.log.warn("SPAWN HELPER NOT USED, starting rooms directly");
			}
			return spawn(command, args, { cwd });
		}
		const proc = new SpawnedProcess(this, id, path.basename(command).slice(0, 15));
		proc.generation = this.generation;
		proc.token = token;
		proc.request = request;
		this.processes.set(proc.id, proc);
		// Timers run before socket reads in Node's loop: after a stall, let replies already received be handled first.
		proc.timer = setTimeout(() => setImmediate(() => this.onTimeout(proc)), this.config.request_timeout);
		this.write(line);
		return proc;
	}

	kill(proc: SpawnedProcess, signal: NodeJS.Signals | number = "SIGTERM"): boolean {
		if (proc.exited || proc.failed) {
			return false;
		}
		const signalNumber = typeof signal === "number" ? signal : os.constants.signals[signal];
		if (signalNumber === undefined) {
			throw new TypeError(`Unknown signal: ${signal}`);
		}
		proc.killed = true;
		if (proc.direct) {
			return proc.direct.kill(signalNumber);
		}
		if (proc.pid === undefined) {
			// Kept in case the room ends up started directly.
			proc.pendingSignal = signalNumber;
		}
		if (proc.generation === this.generation && this.ready && this.processes.get(proc.id) === proc) {
			// The helper handles lines in order: after the room's S, so even before its pid arrived here. It
			// signals only a room it has not reaped.
			this.write(`K\t${proc.id}\t${signalNumber}\n`);
			// Sent again directly if the connection drops before the helper may have read it.
			proc.lastSignal = signalNumber;
			return true;
		}
		if (proc.pid === undefined) {
			return true;
		}
		// Room of an earlier connection: signal it directly, after checking it is still the same process.
		if (!this.isSameProcessSync(proc)) {
			return false;
		}
		try {
			process.kill(proc.pid, signalNumber);
			return true;
		} catch (e) {
			return false;
		}
	}

	dispose() {
		this.disposed = true;
		this.ready = false;
		process.removeListener("SIGINT", this.onSigint);
		process.removeListener("exit", this.removeSocket);
		clearTimeout(this.reconnectTimer);
		this.sweepTimers.forEach((t) => clearTimeout(t));
		this.sweepTimers = [];
		if (this.orphanTimer) {
			clearInterval(this.orphanTimer);
		}
		// Events of the current connection, including its 'close', are ignored from here.
		this.generation++;
		if (this.connection) {
			// D: rooms of this connection keep running (dispose is not srvpro ending).
			this.connection.end("D\n");
		}
		if (this.server) {
			this.server.close();
		}
		this.removeSocket();
	}

	private removeSocket = () => {
		if (!this.socketDir) {
			return;
		}
		try {
			fs.unlinkSync(this.socketPath);
		} catch (e) {
		}
		try {
			fs.rmdirSync(this.socketDir);
		} catch (e) {
		}
	};

	// PM2 stop: SIGINT the rooms (they are not in our process tree), then end with SIGINT.
	private onSigint = () => {
		process.removeListener("SIGINT", this.onSigint);
		this.quitting = true;
		const finish = (confirmed: boolean) => {
			this.quitWaiter = null;
			const unconfirmed = confirmed ? [] : Array.from(this.processes.values());
			for (const proc of unconfirmed.concat(Array.from(this.orphans))) {
				if (proc.pid !== undefined && !proc.exited && !proc.direct && this.isSameProcessSync(proc)) {
					try {
						process.kill(proc.pid, "SIGINT");
					} catch (e) {
					}
				}
			}
			this.removeSocket();
			process.kill(process.pid, "SIGINT");
		};
		if (!this.ready) {
			finish(false);
			return;
		}
		const timer = setTimeout(() => finish(false), this.config.quit_timeout || 200);
		this.quitWaiter = (confirmed) => {
			clearTimeout(timer);
			finish(confirmed);
		};
		this.write("Q\n");
	};

	private connect() {
		if (this.disposed || this.quitting) {
			return;
		}
		const generation = ++this.generation;
		const connection = net.createConnection(this.config.helper_socket);
		this.connection = connection;
		this.lastMessageAt = Date.now();
		let buffered = "";
		connection.setEncoding("ascii");
		connection.on("connect", () => {
			connection.write(`H\t${this.socketPath}\n`);
		});
		connection.on("data", (data: string) => {
			buffered += data;
			let newline: number;
			while ((newline = buffered.indexOf("\n")) >= 0) {
				const line = buffered.slice(0, newline);
				buffered = buffered.slice(newline + 1);
				this.onMessage(generation, line.split("\t"));
			}
		});
		connection.on("error", () => {});
		connection.on("close", () => this.onDisconnect(generation));
	}

	private write(line: string) {
		try {
			this.connection.write(line);
		} catch (e) {
		}
	}

	// A connection from a room process: "<id> <1|2> <token>\n", then that stream's bytes.
	private onOutput(socket: net.Socket) {
		let header = Buffer.alloc(0);
		let proc: SpawnedProcess = null;
		let stream: ProxyStream = null;
		socket.on("data", (chunk: Buffer) => {
			if (stream) {
				stream.push(chunk);
				return;
			}
			header = Buffer.concat([header, chunk]);
			const newline = header.indexOf(10);
			if (newline < 0) {
				if (header.length > 100) {
					socket.destroy();
				}
				return;
			}
			const [idText, fdText, token] = header.slice(0, newline).toString("ascii").split(" ");
			const candidate = this.processes.get(Number(idText));
			const index = fdText === "1" ? 0 : fdText === "2" ? 1 : -1;
			if (!candidate || index < 0 || candidate.failed || candidate.direct || token !== candidate.token || candidate.attached[index]) {
				socket.destroy();
				return;
			}
			proc = candidate;
			proc.attached[index] = true;
			stream = index === 0 ? proc.stdout : proc.stderr;
			proc.sockets.push(socket);
			const rest = header.slice(newline + 1);
			if (rest.length) {
				stream.push(rest);
			}
		});
		socket.on("error", () => {});
		socket.on("close", () => {
			if (stream) {
				stream.end();
				this.maybeClose(proc);
			}
		});
	}

	private maybeClose(proc: SpawnedProcess) {
		if (proc.closed || !proc.exited || !proc.stdout.ended || !proc.stderr.ended) {
			return;
		}
		proc.closed = true;
		if (this.processes.get(proc.id) === proc) {
			this.processes.delete(proc.id);
		}
		if (!proc.failed) {
			proc.emit("close", proc.exitCode, proc.signalCode);
		}
	}

	private fail(proc: SpawnedProcess, error: Error) {
		if (proc.failed || proc.exited) {
			return;
		}
		proc.failed = true;
		clearTimeout(proc.timer);
		for (const socket of proc.sockets) {
			socket.destroy();
		}
		if (this.processes.get(proc.id) === proc) {
			this.processes.delete(proc.id);
		}
		proc.emit("error", error);
	}

	// The helper could not start the room: start it directly and follow that ChildProcess.
	private startDirectly(proc: SpawnedProcess, reason: string) {
		clearTimeout(proc.timer);
		if (this.processes.get(proc.id) === proc) {
			this.processes.delete(proc.id);
		}
		for (const socket of proc.sockets) {
			socket.destroy();
		}
		if (this.quitting) {
			this.fail(proc, Object.assign(new Error("srvpro is stopping"), { code: "ESHUTDOWN" }));
			return;
		}
		this.log.warn("SPAWN HELPER FALLBACK", proc.id, reason);
		const { command, args, cwd } = proc.request;
		let child: ChildProcess;
		try {
			child = spawn(command, args, { cwd });
		} catch (error) {
			// Inside Room.spawn this would have reached its try/catch; here it becomes the room's 'error'.
			this.fail(proc, error);
			return;
		}
		proc.direct = child;
		// Node 14 returns a ChildProcess without stdio when spawn fails at once (e.g. EMFILE); 'error' follows.
		if (child.stdout) {
			child.stdout.on("data", (chunk: Buffer) => proc.stdout.push(chunk));
			child.stdout.on("end", () => proc.stdout.end());
		}
		if (child.stderr) {
			child.stderr.on("data", (chunk: Buffer) => proc.stderr.push(chunk));
			child.stderr.on("end", () => proc.stderr.end());
		}
		child.on("error", (error) => {
			if (child.pid === undefined) {
				this.fail(proc, error);
			} else {
				proc.emit("error", error);
			}
		});
		child.on("exit", (code, signal) => this.markExit(proc, code, signal));
		child.on("close", () => this.maybeClose(proc));
		if (child.pid !== undefined) {
			proc.pid = child.pid;
			proc.emit("spawn");
			if (proc.pendingSignal !== null) {
				child.kill(proc.pendingSignal);
			}
		}
	}

	private onTimeout(proc: SpawnedProcess) {
		if (proc.pid !== undefined || this.processes.get(proc.id) !== proc) {
			return;
		}
		this.log.warn("SPAWN HELPER TIMEOUT", proc.id);
		const connected = proc.generation === this.generation && this.connection !== null && this.ready;
		// A helper that has said nothing for a whole timeout is taken as hung: the connection is dropped below.
		const silent = connected && Date.now() - this.lastMessageAt >= this.config.request_timeout;
		// Rooms given up here may still be started later by the helper from its buffered input, even after the
		// connection is closed. Kill them now with K: the helper handles it right after the room's S.
		const givenUp = silent
			? Array.from(this.processes.values()).filter((p) => p.generation === proc.generation && p.pid === undefined)
			: [proc];
		if (connected) {
			for (const p of givenUp) {
				this.write(`K\t${p.id}\t${os.constants.signals.SIGKILL}\n`);
				this.abandoned.add(p.id);
			}
		}
		this.startDirectly(proc, "timeout");
		if (silent) {
			this.log.warn("SPAWN HELPER SILENT, RECONNECTING");
			// D: we close on purpose and keep tracking its rooms, so the helper must not end them. end() sends D before
			// the close even if the helper reads late (destroy() could drop it). This side treats the connection as
			// gone at once; onDisconnect moves to a new generation, so the later 'close' is ignored.
			this.connection.end("D\n");
			this.onDisconnect(proc.generation);
		}
	}

	private onMessage(generation: number, fields: string[]) {
		if (generation !== this.generation) {
			return;
		}
		this.lastMessageAt = Date.now();
		switch (fields[0]) {
			case "R":
				this.ready = true;
				this.warnedDirect = false;
				this.log.info("SPAWN HELPER CONNECTED", this.config.helper_socket);
				return;
			case "Q":
				if (this.quitWaiter) {
					this.quitWaiter(true);
				}
				return;
		}
		const id = Number(fields[1]);
		if (this.abandoned.has(id)) {
			if (fields[0] === "P") {
				this.write(`K\t${id}\t${os.constants.signals.SIGKILL}\n`);
			}
			if (fields[0] === "P" || fields[0] === "E") {
				this.abandoned.delete(id);
			}
			return;
		}
		const proc = this.processes.get(id);
		if (!proc || proc.generation !== generation) {
			return;
		}
		switch (fields[0]) {
			case "P":
				proc.pid = Number(fields[2]);
				clearTimeout(proc.timer);
				// Read by the helper while the room was its unreaped child (reading /proc here could see a reused pid).
				proc.startTime = fields[3] && fields[3] !== "-" ? fields[3] : null;
				proc.emit("spawn");
				break;
			case "E":
				this.startDirectly(proc, `helper errno ${fields[2]}`);
				break;
			case "X": {
				const code = Number(fields[2]);
				const signalNumber = Number(fields[3]);
				this.markExit(proc, code >= 0 ? code : null, signalNumber ? signalNames.get(signalNumber) || String(signalNumber) : null);
				break;
			}
		}
	}

	private markExit(proc: SpawnedProcess, code: number, signal: string) {
		if (proc.exited) {
			return;
		}
		proc.exited = true;
		proc.exitCode = code;
		proc.signalCode = signal;
		if (!proc.failed) {
			proc.emit("exit", code, signal);
		}
		this.maybeClose(proc);
	}

	private onDisconnect(generation: number) {
		if (generation !== this.generation) {
			return;
		}
		// Later events of this connection (its 'close' after a drop, late lines) belong to an older generation now.
		this.generation++;
		const wasReady = this.ready;
		this.ready = false;
		this.connection = null;
		this.abandoned.clear();
		if (wasReady) {
			this.log.warn("SPAWN HELPER DISCONNECTED");
		}
		// First account for every room of this connection, then let a waiting SIGINT finish.
		for (const proc of Array.from(this.processes.values())) {
			if (proc.generation !== generation) {
				continue;
			}
			if (proc.pid === undefined) {
				this.startDirectly(proc, "disconnected");
			} else if (!proc.exited) {
				this.orphans.add(proc);
				// A K written to this connection may never have been read: send the signal again, directly.
				if (proc.lastSignal !== null && this.isSameProcessSync(proc)) {
					try {
						process.kill(proc.pid, proc.lastSignal);
					} catch (e) {
					}
				}
			}
		}
		if (this.quitWaiter) {
			this.quitWaiter(false);
		}
		if (this.orphans.size && !this.orphanTimer) {
			this.orphanTimer = setInterval(() => this.pollOrphans(), this.config.orphan_poll_interval || 5000);
		}
		// The helper may have left a room it never reported (killed between starting it and sending P), or not yet
		// carried out a K for a room given up. A room that has only just been forked shows its environment once it has
		// exec'd: look again a little later. Only a connection that was ready can have been asked for rooms (S and K
		// are sent only then): a connection that never got there (no helper listening) leaves nothing to look for.
		if (wasReady) {
			this.scheduleSweeps();
		}
		if (!this.disposed && !this.quitting) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = setTimeout(() => this.connect(), this.config.reconnect_interval || 2000);
		}
	}

	// Same process as when it started: exists, not a zombie, same comm, same start time.
	private isSameProcessSync(proc: SpawnedProcess): boolean {
		try {
			const stat = fs.readFileSync(`/proc/${proc.pid}/stat`, "utf8");
			const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
			const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			if (fields[0] === "Z" || fields[0] === "X" || comm !== proc.comm) {
				return false;
			}
			return proc.startTime !== null && fields[19] === proc.startTime;
		} catch (e) {
			return false;
		}
	}

	// Debounced: a series already pending is dropped and the whole series starts again from now.
	private scheduleSweeps() {
		this.sweepTimers.forEach((t) => clearTimeout(t));
		this.sweepTimers = SWEEP_DELAYS.map((delay) => setTimeout(() => this.runSweep(), delay));
	}

	private runSweep() {
		if (this.sweeping) {
			this.sweepAgain = true;
			return;
		}
		this.sweeping = true;
		this.sweepUnknownRooms().finally(() => {
			this.sweeping = false;
			if (this.sweepAgain) {
				this.sweepAgain = false;
				this.runSweep();
			}
		});
	}

	// Rooms the helper started for this process (SRVPRO_SPAWN_OWNER is our output socket path) whose token is not one
	// of the rooms tracked here: of no use to anyone (no player knows their port: their output was refused), so
	// SIGKILL. Process names are read asynchronously; a candidate's environment is read and the kill sent at once.
	private async sweepUnknownRooms() {
		if (this.disposed || !this.socketPath) {
			return;
		}
		const comms = new Set<string>(["ygopro"]);
		for (const proc of Array.from(this.processes.values()).concat(Array.from(this.orphans))) {
			comms.add(proc.comm);
		}
		let pids: string[];
		try {
			pids = (await fs.promises.readdir("/proc")).filter((name) => /^\d+$/.test(name));
		} catch (e) {
			return;
		}
		const owner = `SRVPRO_SPAWN_OWNER=${this.socketPath}`;
		for (const pid of pids) {
			let stat: string;
			try {
				stat = await fs.promises.readFile(`/proc/${pid}/stat`, "utf8");
			} catch (e) {
				continue;
			}
			if (!comms.has(stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")))) {
				continue;
			}
			// From here on synchronous: the environment, the tracked rooms as they are now, and the kill.
			let environ: string[];
			try {
				environ = fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
			} catch (e) {
				continue;
			}
			if (!environ.includes(owner)) {
				continue;
			}
			const token = (environ.find((entry) => entry.startsWith("SRVPRO_SPAWN_TOKEN=")) || "").slice("SRVPRO_SPAWN_TOKEN=".length);
			const tracked = Array.from(this.processes.values()).concat(Array.from(this.orphans)).some((proc) => proc.token === token);
			if (tracked) {
				continue;
			}
			this.log.warn("SPAWN HELPER UNKNOWN ROOM, KILLING", pid);
			try {
				process.kill(Number(pid), "SIGKILL");
			} catch (e) {
			}
		}
	}

	private pollOrphans() {
		for (const proc of Array.from(this.orphans)) {
			if (!this.isSameProcessSync(proc)) {
				this.orphans.delete(proc);
				this.markExit(proc, null, null);
			}
		}
		if (!this.orphans.size && this.orphanTimer) {
			clearInterval(this.orphanTimer);
			this.orphanTimer = null;
		}
	}
}
