---------------------------- MODULE SpawnHelper ----------------------------
(* srvpro (client, spawn-client.ts) + spawn-helper (main.rs) + the OS process table.
   Pids are few, so they are reused; every process start gets a fresh epoch (its start time).
   Checked: no signal reaches another room's process; at most one terminal event per room; after PM2's SIGINT,
   once the helper has worked off its input, no room srvpro still tracks is running; after srvpro is gone by any
   means, no room of a connection that closed without D is running. *)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS Rooms, Pids, MaxCrashes, MaxDrops, None

VARIABLES
  cst,        \* client state per room: idle waiting helper direct orphan fallback done failed
  cpid,       \* pid the client knows for the room (None if not known)
  cep,        \* start time the client read for that pid at P (None if unreadable)
  pend,       \* kill() asked before the pid was known (pendingSignal)
  abandoned,  \* rooms the client gave up on (timeout): a late P gets SIGKILL
  ready, gen, quitting, alive, sigintDeath, confirmed,
  chan,       \* client -> helper lines, in order: <<kind, room, conn>>
  rchan,      \* helper -> client lines: <<kind, room, pid, conn>>
  hup, table, crashes, drops,
  proc,       \* pid -> [st, room, par, ep]
  epoch, badSignal, terminal

vars == <<cst, cpid, cep, pend, abandoned, ready, gen, quitting, alive, sigintDeath, confirmed,
          chan, rchan, hup, table, crashes, drops, proc, epoch, badSignal, terminal>>

Free == [st |-> "free", room |-> None, par |-> None, ep |-> None]

Init ==
  /\ cst = [r \in Rooms |-> "idle"] /\ cpid = [r \in Rooms |-> None] /\ cep = [r \in Rooms |-> None]
  /\ pend = [r \in Rooms |-> FALSE] /\ abandoned = {}
  /\ ready = TRUE /\ gen = 1 /\ quitting = FALSE /\ alive = TRUE /\ sigintDeath = FALSE /\ confirmed = FALSE
  /\ chan = <<>> /\ rchan = <<>> /\ hup = TRUE /\ table = {} /\ crashes = 0 /\ drops = 0
  /\ proc = [p \in Pids |-> Free] /\ epoch = 0 /\ badSignal = FALSE /\ terminal = [r \in Rooms |-> 0]

\* Signal pid p meaning room r: wrong if p is a live process of another room.
SigProc(pr, p, r) ==
  IF pr[p].st = "run" THEN [pr EXCEPT ![p].st = "zombie"] ELSE pr
Bad(pr, p, r) == pr[p].st # "free" /\ pr[p].room # r

\* Same process as when the client read its start time (pid, comm, start time check).
Same(r) == cpid[r] # None /\ cep[r] # None /\ proc[cpid[r]].st = "run" /\ proc[cpid[r]].ep = cep[r]

Term(r) == terminal' = [terminal EXCEPT ![r] = @ + 1]

\* ---------------- client: Room asks for a room ----------------
Request(r) ==
  /\ alive /\ ~quitting /\ cst[r] = "idle"
  /\ IF ready
       THEN /\ cst' = [cst EXCEPT ![r] = "waiting"]
            /\ chan' = Append(chan, <<"S", r, gen>>)
            /\ UNCHANGED <<cpid, proc, epoch, terminal>>
       ELSE \E p \in Pids :
              /\ proc[p].st = "free"
              /\ proc' = [proc EXCEPT ![p] = [st |-> "run", room |-> r, par |-> "srvpro", ep |-> epoch]]
              /\ epoch' = epoch + 1
              /\ cst' = [cst EXCEPT ![r] = "direct"] /\ cpid' = [cpid EXCEPT ![r] = p]
              /\ UNCHANGED <<chan, terminal>>
  /\ UNCHANGED <<cep, pend, abandoned, ready, gen, quitting, alive, sigintDeath, confirmed, rchan, hup, table,
                 crashes, drops, badSignal>>

\* ---------------- client: Room calls kill() ----------------
Kill(r) ==
  /\ alive /\ ~pend[r] /\ cst[r] \in {"waiting", "helper", "direct", "orphan", "fallback"}
  /\ pend' = [pend EXCEPT ![r] = TRUE]
  /\ CASE cst[r] \in {"waiting", "helper"} /\ ready ->
            /\ chan' = Append(chan, <<"K", r, gen>>) /\ UNCHANGED <<proc, badSignal>>
       [] cst[r] = "direct" ->
            \* Node's ChildProcess.kill on its own unreaped child
            /\ proc' = IF proc[cpid[r]].par = "srvpro" /\ proc[cpid[r]].room = r THEN SigProc(proc, cpid[r], r) ELSE proc
            /\ UNCHANGED <<chan, badSignal>>
       [] cst[r] \in {"helper", "orphan"} ->
            /\ IF Same(r) THEN /\ badSignal' = (badSignal \/ Bad(proc, cpid[r], r)) /\ proc' = SigProc(proc, cpid[r], r)
                          ELSE UNCHANGED <<proc, badSignal>>
            /\ UNCHANGED chan
       [] OTHER -> UNCHANGED <<chan, proc, badSignal>>
  /\ UNCHANGED <<cst, cpid, cep, abandoned, ready, gen, quitting, alive, sigintDeath, confirmed, rchan, hup, table,
                 crashes, drops, epoch, terminal>>

\* ---------------- helper: one input line ----------------
HelperRecv ==
  /\ hup /\ chan # <<>>
  /\ LET m == Head(chan) IN
     /\ chan' = Tail(chan)
     /\ CASE m[1] = "S" ->
              \* the helper connects to srvpro's output socket before starting: srvpro gone -> E, nothing starts
              IF alive /\ \E p \in Pids : proc[p].st = "free"
                THEN \E p \in Pids :
                       /\ proc[p].st = "free"
                       /\ proc' = [proc EXCEPT ![p] = [st |-> "run", room |-> m[2], par |-> "helper", ep |-> epoch]]
                       /\ epoch' = epoch + 1
                       /\ table' = table \cup {<<m[2], p, m[3]>>}
                       \* P carries the start time, read while the room is the helper's unreaped child
                       /\ rchan' = Append(rchan, <<"P", m[2], p, m[3], epoch>>)
                       /\ UNCHANGED badSignal
                ELSE /\ rchan' = Append(rchan, <<"E", m[2], None, m[3]>>)
                     /\ UNCHANGED <<proc, epoch, table, badSignal>>
          [] m[1] = "K" ->
              \* only a room of this connection that is still in the table (not reaped)
              /\ LET hits == {e \in table : e[1] = m[2] /\ e[3] = m[3]} IN
                 /\ badSignal' = (badSignal \/ \E e \in hits : Bad(proc, e[2], e[1]))
                 /\ proc' = [p \in Pids |-> IF \E e \in hits : e[2] = p /\ proc[p].st = "run"
                                            THEN [proc[p] EXCEPT !.st = "zombie"] ELSE proc[p]]
              /\ UNCHANGED <<epoch, table, rchan>>
          [] m[1] = "Q" ->
              /\ LET hits == {e \in table : e[3] = m[3]} IN
                 /\ badSignal' = (badSignal \/ \E e \in hits : Bad(proc, e[2], e[1]))
                 /\ proc' = [p \in Pids |-> IF \E e \in hits : e[2] = p /\ proc[p].st = "run"
                                            THEN [proc[p] EXCEPT !.st = "zombie"] ELSE proc[p]]
              /\ rchan' = Append(rchan, <<"Q", None, None, m[3]>>)
              /\ UNCHANGED <<epoch, table>>
          [] m[1] = "EOF" ->
              \* the connection closed without D: srvpro is gone, SIGINT the rooms it still has in the table
              /\ LET hits == {e \in table : e[3] = m[3]} IN
                 /\ badSignal' = (badSignal \/ \E e \in hits : Bad(proc, e[2], e[1]))
                 /\ proc' = [p \in Pids |-> IF \E e \in hits : e[2] = p /\ proc[p].st = "run"
                                            THEN [proc[p] EXCEPT !.st = "zombie"] ELSE proc[p]]
              /\ UNCHANGED <<epoch, table, rchan>>
          [] m[1] = "DEOF" ->
              \* D, then close: the rooms stay; connection 0 marks rooms kept on purpose
              /\ table' = {IF e[3] = m[3] THEN <<e[1], e[2], 0>> ELSE e : e \in table}
              /\ UNCHANGED <<proc, epoch, rchan, badSignal>>
  /\ UNCHANGED <<cst, cpid, cep, pend, abandoned, ready, gen, quitting, alive, sigintDeath, confirmed, hup, crashes,
                 drops, terminal>>

\* ---------------- client: one reply line ----------------
ClientRecv ==
  /\ alive /\ rchan # <<>>
  /\ LET m == Head(rchan) r == m[2] IN
     /\ rchan' = Tail(rchan)
     /\ IF m[4] # gen \/ ~ready
          THEN UNCHANGED <<cst, cpid, cep, abandoned, chan, confirmed, terminal>>
        ELSE IF m[1] = "Q"
          THEN /\ confirmed' = TRUE /\ UNCHANGED <<cst, cpid, cep, abandoned, chan, terminal>>
        ELSE IF r \in abandoned
          THEN /\ abandoned' = abandoned \ {r}
               /\ chan' = IF m[1] = "P" THEN Append(chan, <<"K", r, gen>>) ELSE chan
               /\ UNCHANGED <<cst, cpid, cep, confirmed, terminal>>
        ELSE CASE m[1] = "P" /\ cst[r] = "waiting" ->
                    /\ cst' = [cst EXCEPT ![r] = "helper"]
                    /\ cpid' = [cpid EXCEPT ![r] = m[3]]
                    /\ cep' = [cep EXCEPT ![r] = m[5]]
                    /\ UNCHANGED <<abandoned, chan, confirmed, terminal>>
               [] m[1] = "E" /\ cst[r] = "waiting" ->
                    /\ cst' = [cst EXCEPT ![r] = "fallback"]
                    /\ UNCHANGED <<cpid, cep, abandoned, chan, confirmed, terminal>>
               [] m[1] = "X" /\ cst[r] = "helper" ->
                    /\ cst' = [cst EXCEPT ![r] = "done"] /\ Term(r)
                    /\ UNCHANGED <<cpid, cep, abandoned, chan, confirmed>>
               [] OTHER -> UNCHANGED <<cst, cpid, cep, abandoned, chan, confirmed, terminal>>
  /\ UNCHANGED <<pend, ready, gen, quitting, alive, sigintDeath, hup, table, crashes, drops, proc, epoch, badSignal>>

\* ---------------- client: start directly (E, timeout, lost connection) ----------------
Fallback(r) ==
  /\ alive /\ cst[r] = "fallback"
  /\ IF quitting \/ ~(\E p \in Pids : proc[p].st = "free")
       THEN /\ cst' = [cst EXCEPT ![r] = "failed"] /\ Term(r) /\ UNCHANGED <<cpid, proc, epoch, badSignal>>
       ELSE \E p \in Pids :
              /\ proc[p].st = "free"
              /\ LET started == [proc EXCEPT ![p] = [st |-> "run", room |-> r, par |-> "srvpro", ep |-> epoch]] IN
                   proc' = IF pend[r] THEN SigProc(started, p, r) ELSE started
              /\ epoch' = epoch + 1
              /\ cst' = [cst EXCEPT ![r] = "direct"] /\ cpid' = [cpid EXCEPT ![r] = p]
              /\ UNCHANGED <<terminal, badSignal>>
  /\ UNCHANGED <<cep, pend, abandoned, ready, gen, quitting, alive, sigintDeath, confirmed, chan, rchan, hup, table,
                 crashes, drops>>

\* Given up: K SIGKILL at once (the helper may still start it from buffered input).
Timeout(r) ==
  /\ alive /\ ready /\ cst[r] = "waiting"
  /\ cst' = [cst EXCEPT ![r] = "fallback"] /\ abandoned' = abandoned \cup {r}
  /\ chan' = Append(chan, <<"K", r, gen>>)
  /\ UNCHANGED <<cpid, cep, pend, ready, gen, quitting, alive, sigintDeath, confirmed, rchan, hup, table,
                 crashes, drops, proc, epoch, badSignal, terminal>>

RECURSIVE SeqOfSet(_)
SeqOfSet(S) == IF S = {} THEN <<>> ELSE LET x == CHOOSE x \in S : TRUE IN <<x>> \o SeqOfSet(S \ {x})

\* onDisconnect: the connection is gone (helper crash or the client dropped a silent helper)
Disconnect ==
  /\ cst' = [r \in Rooms |-> CASE cst[r] = "waiting" -> "fallback"
                               [] cst[r] = "helper" -> "orphan"
                               [] OTHER -> cst[r]]
  /\ ready' = FALSE /\ gen' = gen + 1 /\ abandoned' = {}

\* The client drops a silent helper: K SIGKILL for every room still waiting, then D and close.
ClientDrop ==
  /\ alive /\ ready /\ drops < MaxDrops /\ drops' = drops + 1 /\ Disconnect
  /\ LET w == SeqOfSet({r \in Rooms : cst[r] = "waiting"}) IN
       chan' = chan \o [i \in 1..Len(w) |-> <<"K", w[i], gen>>] \o <<<<"DEOF", None, gen>>>>
  /\ UNCHANGED <<cpid, cep, pend, quitting, alive, sigintDeath, confirmed, rchan, hup, table, crashes, proc,
                 epoch, badSignal, terminal>>

HelperCrash ==
  /\ hup /\ crashes < MaxCrashes /\ crashes' = crashes + 1
  /\ hup' = FALSE /\ table' = {} /\ chan' = <<>> /\ rchan' = <<>>
  /\ proc' = [p \in Pids |-> IF proc[p].par = "helper" THEN [proc[p] EXCEPT !.par = "init"] ELSE proc[p]]
  /\ IF alive /\ ready THEN Disconnect ELSE UNCHANGED <<cst, ready, gen, abandoned>>
  /\ UNCHANGED <<cpid, cep, pend, quitting, alive, sigintDeath, confirmed, drops, epoch, badSignal, terminal>>

HelperRestart ==
  /\ ~hup /\ hup' = TRUE
  /\ UNCHANGED <<cst, cpid, cep, pend, abandoned, ready, gen, quitting, alive, sigintDeath, confirmed, chan, rchan,
                 table, crashes, drops, proc, epoch, badSignal, terminal>>

Reconnect ==
  /\ alive /\ ~quitting /\ ~ready /\ hup /\ ready' = TRUE
  /\ UNCHANGED <<cst, cpid, cep, pend, abandoned, gen, quitting, alive, sigintDeath, confirmed, chan, rchan, hup,
                 table, crashes, drops, proc, epoch, badSignal, terminal>>

\* ---------------- processes ----------------
Exit(p) ==
  /\ proc[p].st = "run" /\ proc' = [proc EXCEPT ![p].st = "zombie"]
  /\ UNCHANGED <<cst, cpid, cep, pend, abandoned, ready, gen, quitting, alive, sigintDeath, confirmed, chan, rchan,
                 hup, table, crashes, drops, epoch, badSignal, terminal>>

HelperReap(p) ==
  /\ hup /\ proc[p].st = "zombie" /\ proc[p].par = "helper"
  /\ proc' = [proc EXCEPT ![p] = Free]
  /\ table' = {e \in table : e[2] # p}
  /\ rchan' = rchan \o [i \in 1..Cardinality({e \in table : e[2] = p}) |->
                          LET e == CHOOSE x \in table : x[2] = p IN <<"X", e[1], p, e[3]>>]
  /\ UNCHANGED <<cst, cpid, cep, pend, abandoned, ready, gen, quitting, alive, sigintDeath, confirmed, chan, hup,
                 crashes, drops, epoch, badSignal, terminal>>

SrvproReap(p) ==
  /\ alive /\ proc[p].st = "zombie" /\ proc[p].par = "srvpro"
  /\ LET r == proc[p].room IN
     /\ proc' = [proc EXCEPT ![p] = Free]
     /\ IF cst[r] = "direct" /\ cpid[r] = p
          THEN cst' = [cst EXCEPT ![r] = "done"] /\ Term(r)
          ELSE UNCHANGED <<cst, terminal>>
  /\ UNCHANGED <<cpid, cep, pend, abandoned, ready, gen, quitting, alive, sigintDeath, confirmed, chan, rchan, hup,
                 table, crashes, drops, epoch, badSignal>>

InitReap(p) ==
  /\ proc[p].st = "zombie" /\ proc[p].par = "init" /\ proc' = [proc EXCEPT ![p] = Free]
  /\ UNCHANGED <<cst, cpid, cep, pend, abandoned, ready, gen, quitting, alive, sigintDeath, confirmed, chan, rchan,
                 hup, table, crashes, drops, epoch, badSignal, terminal>>

\* client polls /proc for rooms of an earlier connection
OrphanEnd(r) ==
  /\ alive /\ cst[r] = "orphan" /\ ~Same(r)
  /\ cst' = [cst EXCEPT ![r] = "done"] /\ Term(r)
  /\ UNCHANGED <<cpid, cep, pend, abandoned, ready, gen, quitting, alive, sigintDeath, confirmed, chan, rchan, hup,
                 table, crashes, drops, proc, epoch, badSignal>>

\* ---------------- PM2 stop, crash ----------------
Sigint ==   \* PM2 treekill: SIGINT to srvpro and its process tree
  /\ alive /\ ~quitting /\ quitting' = TRUE
  /\ proc' = [p \in Pids |-> IF proc[p].par = "srvpro" /\ proc[p].st = "run" THEN [proc[p] EXCEPT !.st = "zombie"]
                             ELSE proc[p]]
  /\ chan' = IF ready THEN Append(chan, <<"Q", None, gen>>) ELSE chan
  /\ UNCHANGED <<cst, cpid, cep, pend, abandoned, ready, gen, alive, sigintDeath, confirmed, rchan, hup, table,
                 crashes, drops, epoch, badSignal, terminal>>

\* finish(): on Q confirmed, or at any time (quit_timeout, or the connection dropped)
Finish ==
  /\ alive /\ quitting
  /\ LET mine == {r \in Rooms : (~confirmed /\ cst[r] = "helper") \/ cst[r] = "orphan"}
         hit  == {r \in mine : Same(r)} IN
     /\ badSignal' = (badSignal \/ \E r \in hit : Bad(proc, cpid[r], r))
     /\ proc' = [p \in Pids |->
                  IF \E r \in hit : cpid[r] = p
                    THEN [proc[p] EXCEPT !.st = IF proc[p].st = "run" THEN "zombie" ELSE @,
                                         !.par = IF @ = "srvpro" THEN "init" ELSE @]
                    ELSE IF proc[p].par = "srvpro" THEN [proc[p] EXCEPT !.par = "init"] ELSE proc[p]]
  /\ alive' = FALSE /\ sigintDeath' = TRUE
  /\ chan' = IF ready THEN Append(chan, <<"EOF", None, gen>>) ELSE chan   \* srvpro exits: close, no D
  /\ UNCHANGED <<cst, cpid, cep, pend, abandoned, ready, gen, quitting, confirmed, rchan, hup, table, crashes,
                 drops, epoch, terminal>>

Crash ==
  /\ alive /\ ~quitting /\ alive' = FALSE
  /\ proc' = [p \in Pids |-> IF proc[p].par = "srvpro" THEN [proc[p] EXCEPT !.par = "init"] ELSE proc[p]]
  /\ chan' = IF ready THEN Append(chan, <<"EOF", None, gen>>) ELSE chan   \* the kernel closes the socket, no D
  /\ UNCHANGED <<cst, cpid, cep, pend, abandoned, ready, gen, quitting, sigintDeath, confirmed, rchan, hup,
                 table, crashes, drops, epoch, badSignal, terminal>>

Next ==
  \/ \E r \in Rooms : Request(r) \/ Kill(r) \/ Fallback(r) \/ Timeout(r) \/ OrphanEnd(r)
  \/ HelperRecv \/ ClientRecv \/ ClientDrop \/ HelperCrash \/ HelperRestart \/ Reconnect
  \/ \E p \in Pids : Exit(p) \/ HelperReap(p) \/ SrvproReap(p) \/ InitReap(p)
  \/ Sigint \/ Finish \/ Crash

Spec == Init /\ [][Next]_vars

\* ---------------- properties ----------------
NoWrongSignal == ~badSignal
AtMostOneEnd == \A r \in Rooms : terminal[r] <= 1

\* A process the client still tracks as a room of srvpro: a direct room is srvpro's own child (re-parented to init
\* after srvpro ended); a helper room is the process whose start time the client read at P.
Tracked(p) == \E r \in Rooms :
  /\ cpid[r] = p /\ proc[p].room = r
  /\ \/ cst[r] = "direct" /\ proc[p].par \in {"srvpro", "init"} /\ proc[p].par # "helper"
     \/ cst[r] \in {"helper", "orphan"} /\ cep[r] # None /\ proc[p].ep = cep[r]
\* No room the helper started is lost: once both channels are empty, every running helper room is tracked by srvpro.
NoLostHelperRoom ==
  (alive /\ hup /\ chan = <<>> /\ rchan = <<>>) => \A p \in Pids : (proc[p].st = "run" /\ proc[p].par = "helper") => Tracked(p)

\* After PM2's SIGINT, once the helper has worked off its input (or is gone), no tracked room runs.
SigintEndsRooms ==
  (sigintDeath /\ (chan = <<>> \/ ~hup)) => \A p \in Pids : (proc[p].st = "run" => ~Tracked(p))

\* srvpro gone by any means: once the helper has worked off its input, no room the helper holds for a connection
\* that closed without D still runs. (Rooms kept by D, and rooms of a crashed helper, are not covered.)
GoneEndsRooms ==
  (~alive /\ hup /\ chan = <<>>) => \A e \in table : e[3] # 0 => proc[e[2]].st # "run"
=============================================================================
