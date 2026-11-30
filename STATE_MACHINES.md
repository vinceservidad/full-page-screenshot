# State machines and invariants (as at HEAD)

Scope: `background.js` (B), `popup.js` (P), `viewer.js` (V), `idb.js` (I), `manifest.json`. Line numbers are for HEAD.

Evidence tags used below:
- **EMPIRICAL** = exercised by a bounded run: fuzz I1-I7 (~700 random sequences), observation of 327 runs, page-fault suite, 960 IDB interleavings, `test/e2e/smoke.js`. The numbers come from the audit runs; this document did not re-run them. What was re-done here is reading the code to confirm the enforcement point exists and says what is claimed.
- **READ** = verified by reading the code only; no run exercised it.
- **VIOLATION** = a known scenario that breaks the invariant as literally worded.

## 0. Architecture in one paragraph

One MV3 service worker holds at most one in-memory `job` (B:62). Every change of job phase goes through `transition()` (B:95), which calls `setState()` (B:85): stamp `seq`/`epoch`, broadcast `CAPTURE_STATE` to the popup, update the badge, persist to `storage.session`. The popup (P) is a pure renderer of the last accepted state plus a local `pending` overlay. Page-side code is injected per call and keeps its own session on `window.__fps`. Finished captures are handed to the preview tab (V) via IndexedDB (I). Nothing in the page or popup is authoritative: if the worker dies, the in-memory job is gone and `recoverOrphanedJob()` (B:2091) reconciles from `storage.session` on the next wake.

---

## 1. Capture job (worker, B:62-125, 1873-2005)

### 1.1 Phase machine

`RUNNING = starting, waiting, selecting, capturing, saving` (B:66). `TERMINAL = done, error, cancelled` (B:67). `TRANSITIONS` (B:70-80):

| from \ to | starting | waiting | selecting | capturing | saving | done | error | cancelled |
|---|---|---|---|---|---|---|---|---|
| idle | Y | | | | | | | |
| starting | | Y | Y | Y | | | Y | Y |
| waiting | | Y | | Y | | | Y | Y |
| selecting | | | | Y | | | Y | Y |
| capturing | | | | Y | Y | | Y | Y |
| saving | | | | | Y | Y | Y | Y |
| done / error / cancelled | | | | | | | | |

```mermaid
stateDiagram-v2
  [*] --> starting: begin() claims job slot (sync)
  starting --> waiting: visible + delay
  starting --> selecting: selection mode
  starting --> capturing: full / visible
  waiting --> waiting: countdown tick
  waiting --> capturing
  selecting --> capturing: rect chosen
  capturing --> capturing: progress / STOP
  capturing --> saving
  saving --> saving: progress / commit()
  saving --> done
  starting --> error
  waiting --> error
  selecting --> error
  capturing --> error
  saving --> error
  starting --> cancelled
  waiting --> cancelled
  selecting --> cancelled
  capturing --> cancelled
  saving --> cancelled
  done --> [*]
  error --> [*]
  cancelled --> [*]
```

An illegal transition is logged and returns false (B:96-99). `finish()` and the done path then fall back to a raw `setState` (B:1860, 1865, 1890). That fallback is the only way a terminal state is ever written without a legal edge.

### 1.2 Flags outside the phase (all on the job object `j`, created B:1913-1931)

| flag | set | meaning |
|---|---|---|
| `cancelled` | `cancel()` B:1976 | a cancel was accepted; every await point re-checks it and throws `Cancelled` |
| `stopEarly`, `stopping` | `handleStop` B:1999-2000 | user asked to keep what is captured; `stopEarly` read by `shouldStop` (B:1637), `stopping` copied into every RUNNING state (B:102) |
| `selecting`, `abortSelection` | `runSelection` B:1713-1716; cleared in `finally` B:1733-1734 | overlay is live; `abortSelection` resolves the race so a cancel never waits on the page |
| `scrolling` | `runFull` B:1617; cleared B:1648/1651 | the tile loop owns the page |
| `target` | `runFull` B:1571 | `page`, `inner panel`, `embedded frame` (display only) |
| `storedId` | `deliver` B:1804 | id of the IndexedDB record this job wrote |
| `committed` | `commit()` B:1776 | point of no return: cancel/stop refused, record no longer owned by the job |

### 1.3 Implicit sub-states (flags, not phases)

None of these has a phase name. They were observed in the 327-run observation.
- **cancelling**: `phase` in RUNNING and `cancelled=true`. Between `cancel()` accepting and `finish()` writing `cancelled`. `cancel()` broadcasts nothing, so the popup still shows the running phase until the terminal state arrives. Known gap G6.
- **selecting-teardown**: `phase=selecting`, `selecting=false`, `abortSelection=null` (B:1733-1741) while the overlay is taken down.
- **capturing-restore**: `phase=capturing`, `scrolling=false` after the tile loop, while the page is restored (B:1650-1662). STOP is refused here but the popup still shows "Stop & save" (it cannot see `scrolling`); the refusal makes it re-sync (P:325-331).
- **stopping carried into saving**: `stopping=true` survives into `saving` states, not into terminal ones (B:102).
- **committed-but-not-done**: `phase=saving`, `committed=true`, `storedId` set on the job but absent from broadcast states (B:105, 1779).
- **stop + cancel together**: STOP accepted, then CANCEL. Ends `cancelled` (B:1856: `Cancelled` or `cancelled && !committed`). STOP after CANCEL is refused (B:1991).

### 1.4 Where state lives
`job` B:62; `lastState` B:63; `lastSeq` B:83; `WORKER_EPOCH` B:84; persisted copy `chrome.storage.session.lastState` (B:92, 2009).

### 1.5 Invariants

| # | Invariant | Enforced at | Status |
|---|---|---|---|
| J1 | At most one job. The slot is claimed synchronously before any await and released only by `finish()` or the done path. | B:1906-1932 (check and set with no await between), release B:1869, 1893 | EMPIRICAL (fuzz I1-I7 include concurrent START/command/cancel; observation) |
| J2 | Phase only changes along `TRANSITIONS`; terminal phases are absorbing. | B:95-100 | EMPIRICAL (fuzz; late progress calls after saving are dropped, observed) |
| J3 | Every accepted job ends in exactly one terminal state and then `job === null`. | `finish` `finally` B:1868-1870, `run` B:1892-1894 | EMPIRICAL (327 runs, all terminated) |
| J4 | While `job != null`, `job.phase` is in RUNNING (no await between writing a terminal phase and nulling `job`). | B:1859-1870, 1889-1894 | READ |
| J5 | `committed` => `cancel()` returns false and STOP returns `ok:false`; the job cannot end `cancelled`. | B:1972 (cancel), B:1992 (stop), `finish` B:1856 | EMPIRICAL (fuzz I-series commit vs cancel; observation) |
| J6 | `committed` => the job ends `done`. | none | **VIOLATION**: `openPreview` throws after `commit()` (B:1844) => `finish()` writes `error` and keeps the record (B:1852 skips deletion when committed). The record stays and is viewable by id. Gap G3 |
| J7 | A `cancelled` or `error` job that did not commit leaves no record it wrote. | `finish` deletes `storedId` first (B:1852-1855) | EMPIRICAL (fuzz, page-fault suite, observation). Narrow exception: worker killed between `fpsPutCapture` (B:1803) and the persist of the state carrying `storedId` (B:1806) leaves an unreferenced record. It is bounded only by the prune. READ |
| J8 | `storedId` is present in every RUNNING state until commit, absent after. | B:105-106, 1779 | EMPIRICAL (recovery tests; observation) |
| J9 | STOP is accepted only when `capturing` + `mode=full` + `scrolling` + not cancelled + not committed. | B:1991-1996 | EMPIRICAL (fuzz) |
| J10 | `begin()` while a job exists returns `busy` and does not touch the running job. Via a keyboard command the refusal is silent (no state change, return value dropped). | B:1906-1912, 2075-2084 | EMPIRICAL / READ (silence is READ) |
| J11 | A web page may cancel/stop only the job in its own tab, naming the job id. The popup (an extension page that also has `sender.tab`) is trusted. | B:1963-1967, 1975, 1997 | READ (page-fault suite sends from the page, not a forged tab) |
| J12 | Cancel latency is bounded: `captureVisible` does not poll `cancelled` during its quota backoff (worst case sum of 600*(n+1) ms for 6 tries = 12.6 s) or its 10 s timeout. | B:152-173 | READ |
| J13 | A job whose `finish()` blocks (IDB open hangs; no timeout) holds the slot until the worker dies. Every later START returns `busy`. | B:1852, I:8-26 | **VIOLATION (theoretical)**: not reproduced; see G5 |

---

## 2. lastState persistence, ordering, badge, recovery

### 2.1 States and keys
`lastState` is the last object passed to `setState`, plus `{at, seq, epoch}` (B:88). `seq = max(lastSeq+1, Date.now())` (B:86): strictly increasing within a worker, and loosely anchored to wall-clock across restarts. `epoch` is a fresh UUID per worker start (B:84). `seen: true` is added only by `markErrorSeen` (B:2007-2011), which does not change `seq`/`at` and does not broadcast.

```mermaid
stateDiagram-v2
  [*] --> idle0: worker start, lastState={idle,at:0}
  idle0 --> orphanError: recovery finds RUNNING in storage.session
  idle0 --> live: a job runs (setState per transition)
  live --> terminal: done / error / cancelled
  terminal --> shown: GET_STATUS within 20 s (done, cancelled) or unseen error
  shown --> hidden: age >= 20 s, or error marked seen
  orphanError --> seen: first GET_STATUS or popup ERROR_SEEN
```

### 2.2 Display rule (GET_STATUS, B:2042-2065)
`show = job || (error && !seen) || (phase != error && age < 20 s)`. Otherwise the reply carries an idle state that reuses the real `at`/`seq`/`epoch`, so it can never look newer than the state the popup already shows. An unseen error is marked seen on first read (B:2057), which also clears the `!` badge.

### 2.3 Badge (B:117-144)
`updateBadge` always `clearTimeout(badgeTimer)` first. `done` sets "✓" and a 4 s timer. `error` sets "!" with no timer; it stays until seen or until the next state overwrites it. The timer is in memory and dies with the worker; recovery clears a stored `done` badge (B:2109-2112).

### 2.4 Recovery (B:2091-2116)
`const recovery = recoverOrphanedJob()` runs once per worker start. `begin()`, `run()` and `GET_STATUS` all `await recovery` before reading state. If storage holds a RUNNING state with no live job: clean the page in `stored.tabId`, delete `stored.storedId`, then write error "The previous capture was interrupted" (guards re-check `job` after each await: B:2096, 2098, 2101).

### 2.5 Invariants

| # | Invariant | Enforced at | Status |
|---|---|---|---|
| S1 | `seq` strictly increases across `setState` calls within one epoch. | B:86-87 | EMPIRICAL (fuzz I-series, ordered broadcasts observed) |
| S2 | Every state written through `setState` is persisted and broadcast; persistence is fire-and-forget (`.catch(()=>{})`). | B:89-92 | READ (a dropped write is possible and is exactly what J7's exception refers to) |
| S3 | `markErrorSeen` leaves `seq`, `at`, `epoch` unchanged. | B:2008 | READ |
| S4 | A state is displayed at most 20 s after `at`, except an unseen error which is shown once. | B:2052-2056 | EMPIRICAL (observation) |
| S5 | After a worker restart mid-job, the next wake yields exactly one error "interrupted", the page is cleaned, and the stored record is deleted. | B:2095-2107 | EMPIRICAL (recovery tests, page-fault suite) |
| S6 | Recovery never overwrites a live job's state. | B:2096, 2098, 2101 | EMPIRICAL (START racing recovery; fuzz) |
| S7 | GET_STATUS marks an error seen before the popup has rendered it. If the popup closes in between, that error is never shown again (it is also not shown by the badge, which was cleared). | B:2057-2058 | **VIOLATION** (gap G7). The popup's own live receive path (`ERROR_SEEN`, P:305) is the safe one |
| S8 | `lastCaptureAt` resets to 0 at worker start, so the 520 ms spacing is not remembered across a restart. | B:150 | READ (consequence is a possible quota retry, which `captureVisible` absorbs) |

---

## 3. Page-side session and selection overlay

### 3.1 `window.__fps` session (injected into the scroller's frame, isolated world)

```mermaid
stateDiagram-v2
  [*] --> absent
  absent --> prepped: pagePrepScroll(gen) B:712
  prepped --> restoring: st.restore() B:766 (idempotent)
  restoring --> absent: deleted from window
  absent --> absent: pagePrepScroll refused if gen in __fpsDead B:715
  prepped --> restoring: new pagePrepScroll for any gen restores the prior session B:719
```

Auxiliary page state:
- `__fpsDead`: set of generations (job ids) that must never install a session (cap 20, B:1106-1108, 1134-1137).
- `__fpsTarget`: panel chosen by `pageAnalyzeTop` (B:541, 666); cleared by `pageTopRestore`, `pageRestoreScroll`, `pageCleanup`.
- `__fpsTopScroll`: scroll to put back after bringing an embedded iframe into view (B:637, 1091, 1114, 1141).
- `__fpsEsc`: Esc listener installed in every frame by `pageEsc` (B:691-700). Separate from the session's own `st.onKey`.
- injected nodes: `<style id="__fps-style">` and `<style id="__fps-nohover">` (B:801-814); inline `visibility:hidden` on hidden fixed elements (B:934); wheel/touch/scroll-key blockers (B:751-788).

### 3.2 Selection overlay (`pageSelectRegion`, B:294-495)

```mermaid
stateDiagram-v2
  [*] --> unsupported: SVG/XML document, resolves immediately
  [*] --> armed: overlay shown, 3 min timer
  armed --> dragging: pointerdown button 0
  dragging --> armed: pointerup < 5 px (a click)
  dragging --> done: pointerup big enough, 30 s backstop starts
  armed --> tornDown: Esc, timeout, pagehide, __fps_cancel_selection
  done --> tornDown: __fps_remove_overlay (worker), or the 30 s backstop
```

In `done` the overlay is invisible but still on top and still swallows pointer events (B:412, 468-475), so the element under the pointer does not turn `:hover` during the screenshot.

### 3.3 Invariants

| # | Invariant | Enforced at | Status |
|---|---|---|---|
| P1 | At most one live session per window; a new prep restores the previous one first. | B:719-723, 789 | EMPIRICAL (page-fault suite) |
| P2 | A prep that arrives after its generation was restored installs nothing. | B:715, 1106 | EMPIRICAL (late-setup fault test) |
| P3 | `restore()` is idempotent and, once run, any in-flight `pageScrollTo` returns `{lost:true}` without touching the page. | B:767, 877-878, 989-1032 | EMPIRICAL (page-fault suite) |
| P4 | A restore for generation g does not touch a session of generation g' != g. | B:1111 | EMPIRICAL |
| P5 | Terminal state of a job => page pristine (scroll positions restored, styles removed, hidden elements un-hidden, Esc listeners and overlay gone). Restore is tried, retried once, then `cleanupPage` (not awaited). | B:1650-1662, 1686-1689, 1733-1741, 1753 | EMPIRICAL for completion/cancel/errors in a live worker (page-fault suite, observation). **VIOLATION after a real worker kill**: see G1. READ for the un-awaited last-resort path |
| P6 | `cleanupPage` runs in every frame before every job and in recovery, and handles any generation. | B:1131-1156, 1488-1496, 1877, 2097 | EMPIRICAL |
| P7 | The worker removes the selection overlay before any later job starts (awaited, with a 30 s page backstop). | B:1752-1753, 454-474 | EMPIRICAL (observation) |
| P8 | Only one overlay per frame: a new `pageSelectRegion` cancels any earlier one first. | B:297-298 | READ |
| P9 | After a worker kill the overlay is not removed by the worker: armed overlay can outlive until Esc / 3 min timer / pagehide / next job's `pageCleanup`; a `done` overlay until its 30 s backstop. During that time it swallows pointer events. | B:474, 484 | **VIOLATION** (gap G2); the 30 s figure applies to the `done` state, up to 3 min to armed |

---

## 4. `captureTiles` loop (B:1267-1389)

States: calibrating (no `dev` yet) -> tiling -> one of {normal end, `stopped`, `stalled`, `height`, `tiles`, throw}.

```mermaid
stateDiagram-v2
  [*] --> scroll
  scroll --> scroll: retry (page moved), max 3 consecutive
  scroll --> capture
  capture --> calibrate: first tile sets s, u, pinU, dev
  calibrate --> scroll
  capture --> scroll: next tile
  scroll --> endNormal: scroll did not advance, no more content
  scroll --> stalled: scroll did not advance, more content remains
  scroll --> stopped: shouldStop and tiles >= 1
  capture --> height: tile.T + h reaches MAX_DIM*s
  capture --> tiles: 150 tiles and more content
  scroll --> error: lost / navigated / resized / retries > 3
  scroll --> cancelled: info.cancelled or j.cancelled
```

`truncated` reasons: `stopped` (B:1287), `stalled` (B:1303), `height` (B:1373), `tiles` (B:1387). Each adds a note in `runFull` (B:1674-1684). Step size: first 0.5 of a viewport, afterwards clamp(0.88*view - recent bands, 0.35, 0.8) of a viewport (B:1382). A page that does not scroll takes one tile and then one extra scroll call to learn it (B:1298).

| # | Invariant | Enforced at | Status |
|---|---|---|---|
| T1 | `tiles.length <= MAX_TILES` (150). | B:1285 | READ |
| T2 | Tile `top` is strictly increasing (tolerance 0.5 px); otherwise the loop ends. | B:1298 | EMPIRICAL (stalled-page runs) |
| T3 | A retry never records a tile; more than 3 consecutive retries throw. | B:1315-1321 | EMPIRICAL (page-fault suite, scroll-during-capture) |
| T4 | `stopped` implies at least one tile (so stitch has input). | B:1286 | READ |
| T5 | All tiles share bitmap size; a change throws "resized". | B:1336-1339 | EMPIRICAL |
| T6 | Tile rows kept never exceed the overlap with the neighbour, so nothing is lost. | `planRows` B:1395-1411 | READ |
| T7 | A STOP that arrives while the last tile is captured is ignored by the loop (no "stopped early" note), the job completes normally. | B:1286 (check only at loop top) | READ (benign) |

### Rate limiter (B:150-173)
`lastCaptureAt` is set before every attempt; gap `MIN_CAPTURE_GAP = 520 ms`; per-call timeout 10 s; up to 6 attempts, sleeping `600*(n+1)` ms on `MAX_CAPTURE`/quota errors; any other error is thrown. The tile loop also pre-sleeps so page settle overlaps the gap (B:1623).

| # | Invariant | Enforced at | Status |
|---|---|---|---|
| R1 | Consecutive `captureVisibleTab` calls inside one worker start >= 520 ms apart. | B:154-156 | EMPIRICAL (timestamp observation) |
| R2 | A quota error is retried at most 6 times, then fails with a friendly error. | B:153, 172 | READ |

---

## 5. Popup UI machine (popup.js)

State (P:24-29): `mode`, `state` (latest accepted worker state, null until known), `pending` (null | `starting` | `stopping`), `unreachable`, `blocked`, `settingsReady`.

```mermaid
stateDiagram-v2
  [*] --> loading: state=null, controls disabled
  loading --> unreachable: first GET_STATUS times out (4 s)
  unreachable --> loading: Retry
  loading --> idle: first status arrives
  idle --> starting: click, pending=starting
  starting --> running: worker state with at >= click time
  starting --> idle: refused (busy shows running job)
  running --> stopping: Stop & save (full + capturing), pending=stopping
  stopping --> running: refused / stopping flag seen / job changed
  running --> terminal: done / error / cancelled
  terminal --> idle: 20 s, or a new start
```

Refresh paths: `init` (P:272), terminal broadcast (P:302), start reply/busy (P:360, 370), refused STOP (P:330), refused CANCEL (P:339), Retry (P:384). There is no polling; a missed broadcast is fixed only by one of these.

`applyState` (P:170-195): across epochs always accept; within an epoch order by `seq` and reject `seq <=` shown (an equal seq is the same state again); if either side lacks a seq use `at`.

| # | Invariant | Enforced at | Status |
|---|---|---|---|
| U1 | The UI is a pure function of `{state, pending, blocked, settingsReady, mode, unreachable}`; only `render()` writes the controls. | P:134-166 | READ |
| U2 | An older or equal-seq state never replaces a newer one. | P:179-181 | EMPIRICAL (fuzz with shuffled/duplicated deliveries) |
| U3 | A state from a different epoch is always accepted. | P:174 | EMPIRICAL (restart tests) |
| U4 | Main button is "Stop & save" only for `capturing` + `full`; Start is disabled when `blocked` or settings not loaded or running; mode buttons are disabled while running. | P:70-87, 144-148 | EMPIRICAL for Stop/Cancel visibility (smoke.js:158-170); READ for the rest |
| U5 | Cancel is visible iff a job is running or starting. | P:154 | READ |
| U6 | `pending=starting` clears when a state with `at >= click time` arrives; `pending=stopping` clears on `stopping` flag, phase change, or other job id. | P:185-193 | READ |
| U7 | The popup closes itself after start only for selection or delayed-visible. | P:364 | READ |
| U8 | The popup never stays frozen on an old state after a worker restart. | epoch check P:174 | READ; freezing would need a state with no epoch and `seq` <= shown. Worker always stamps an epoch (B:88), so only stale data written by an older extension build could do it. Gap G8 |
| U9 | The popup shows "Stop & save" during capturing-restore even though the worker will refuse STOP; the refusal is recovered by a refresh. | P:80, B:1994 | READ (harmless) |

---

## 6. Viewer (viewer.js)

Flags: `ready`, `copying`, `record`, `objectUrl` (V:15-19). There is no `loading` variable: "loading" means `ready=false` with `empty` hidden, buttons disabled from the markup (viewer.html:100-101). "Error" and "missing" are the same function (`showMissing`, V:47) with different text, so there are really 4 observable states.

```mermaid
stateDiagram-v2
  [*] --> loading: buttons disabled
  loading --> missing: no id / not found / IDB error / bad blob / throw
  loading --> ready: blob displayed, setReady(true)
  ready --> copying: Copy
  copying --> ready: success or failure
  ready --> missing: img onerror (late)
  missing --> [*]
```

| # | Invariant | Enforced at | Status |
|---|---|---|---|
| V1 | Download and Copy are enabled only when `ready`; Copy also not while `copying`. | V:21-24, 56, 78 | READ |
| V2 | The viewer never deletes or modifies the IDB record. | no write call in V | READ (grep) |
| V3 | The object URL is revoked on `pagehide`, and on a display failure inside `load`. | V:137, 145-148 | READ |
| V4 | A pruned or deleted id shows "no longer available" instead of an exception. | V:101-103 | READ (the e2e opens a bad-bytes record, not an evicted id) |
| V5 | A late `img` error after `ready` calls `showMissing`: `ready=false`, buttons disabled. It does not revoke the URL (revoked at pagehide), and does not hide the notes line or reset `document.title`. | V:109-111 | READ (minor inconsistency) |

---

## 7. IndexedDB record lifecycle (idb.js)

DB `fps-captures`, version 1, store `captures` keyed by `id`, `FPS_KEEP = 5` (I:6-9).

Record: `absent -> stored (put, B:1803) -> committed/handed over (commit(), B:1776) -> pruned (I:70-81) | deleted (finish before commit, B:1852; recovery, B:2100)`.

```mermaid
stateDiagram-v2
  [*] --> absent
  absent --> stored: fpsPutCapture (deliver)
  stored --> deleted: cancel/error before commit (finish) or recovery
  stored --> handedOver: commit(): storedId dropped from broadcast
  handedOver --> pruned: fpsPruneCaptures keeps newest 5, keepId always kept
  handedOver --> handedOver: error after commit keeps record
```

Connection: `fpsOpenDb` opens per operation and `fpsTx` closes it in `finally` (I:24-48). `onversionchange` closes the connection; `onblocked` rejects (I:19). `fpsTx` resolves on `tx.oncomplete`, rejects on error/abort.

| # | Invariant | Enforced at | Status |
|---|---|---|---|
| D1 | A cancelled/failed pre-commit job leaves no record. | B:1852-1855 | EMPIRICAL (see J7; smoke.js:198-213 covers cancel-after-store) |
| D2 | Count <= `FPS_KEEP` at quiescence; 6 is transient between `put` and the post-handover prune, by design. | prune B:1887, I:77-81 | EMPIRICAL (960 IDB interleavings). **VIOLATION at quiescence** in two cases: error after commit skips the prune (B:1884-1887), and a worker kill between put and prune. Both self-heal at the next successful job's prune |
| D3 | The record just stored survives its own prune, even under a backwards clock step. | I:76-79 (`keepId` sorts first) | EMPIRICAL (per the audit's IDB interleavings; not re-run here) |
| D4 | A cancelled capture can never evict an older one (prune runs only after handover). | B:1884-1887 | EMPIRICAL |
| D5 | Recovery deletes a stored record only if the dead worker had not committed. | B:105, 1779, 2100 | EMPIRICAL |
| D6 | If the database exists at a version > 1 (e.g. a future build, then a rollback), every `open` fails with `VersionError`, so every put/get/delete rejects; captures then fail at the save step. | I:11-27 | **VIOLATION**-by-design (gap G4); READ |
| D7 | `fpsOpenDb` has no timeout; if the open request never settles the caller waits forever (and J13 follows). | I:11-27 | READ (gap G5) |
| D8 | `onblocked` rejects but does not close a connection that opens later; the leaked connection is closed on the next `versionchange`. | I:19-22 | READ |
| D9 | `fpsTx`: a callback that throws synchronously rejects the promise but does not abort the transaction (auto-commits whatever was queued); a callback that awaits non-IDB work lets the transaction finish early, and a later failure may be swallowed. Current callers (`put/get/delete`, prune awaiting only IDB requests) avoid both. | I:35-44 | READ (latent, G9) |

---

## 8. Service-worker lifecycle

```mermaid
stateDiagram-v2
  [*] --> cold: browser start / idle death / extension reload
  cold --> woken: command, popup message (GET_STATUS/START/...), page Esc message
  woken --> recovering: script evaluates, recovery starts (B:2116)
  recovering --> serving: recovery settles
  serving --> cold: idle (no events), or killed mid-job
```

- Listeners (`onMessage`, `onCommand`) are registered synchronously at top level (B:2018, 2075), so any event wakes the worker and is delivered.
- A command on a cold worker: `begin()` claims the slot at once; every step awaits `recovery` first (B:1935, 1875).
- Death mid-job: the in-memory job is gone; the page keeps its session (blockers, no-hover style, hidden fixed elements, scroll offset) and any overlay; `storage.session` keeps the RUNNING state.
- What heals a locked page: **any wake** (recovery runs `cleanupPage` on the stored tab, B:2097), concretely a popup open (GET_STATUS), the user pressing Esc on the locked page (its `st.onKey` sends `CANCEL_CAPTURE`, which wakes the worker), a keyboard command, or the next capture (B:1877). Nothing heals it by itself.

| # | Invariant | Enforced at | Status |
|---|---|---|---|
| L1 | After a worker wake, the stored RUNNING state is reconciled exactly once (error + cleanup + record delete). | B:2091-2116 | EMPIRICAL (recovery tests; kill-worker runs) |
| L2 | A worker kill never leaves a second job slot: `job` is memory-only, so a new worker starts with none. | B:62 | EMPIRICAL |
| L3 | Between a real worker kill and the next wake, the page stays locked (scroll/wheel/keys blocked, pointer-events off, fixed elements hidden). | none (by construction no code runs) | **KNOWN GAP G1** |

---

## 9. Known remaining gaps (summary)

- **G1** Page stays locked after a real worker kill until something wakes the worker (popup, Esc, command, next capture). Invariant P5/L3.
- **G2** The selection overlay can swallow clicks after a worker kill: up to 30 s in `done` state, up to 3 min in `armed` unless Esc/pagehide.
- **G3** A committed job whose `openPreview` fails ends `error` and keeps the record (J6, D2).
- **G4** IndexedDB at a version above 1 breaks all calls (D6).
- **G5** `fpsOpenDb` has no timeout; a stuck open would hold the job slot (D7, J13).
- **G6** `cancelling` is a flag, not a phase, and is not broadcast (1.3).
- **G7** GET_STATUS marks an error seen before the popup renders it (S7).
- **G8** Popup could freeze on an old state only if a state without an epoch and with a lower or equal seq was accepted first (U8).
- **G9** Latent `fpsTx` issues with sync-throwing or non-IDB-awaiting callbacks (D9).

## 10. How to check

`package.json` scripts at HEAD: `npm run test:e2e` (`node test/e2e/smoke.js`, loads the unpacked extension in Chromium and drives `begin()`, `handleCancel()`, `cancel()`, `recoverOrphanedJob()` from the service worker, so renaming those breaks the test). Needs `npx playwright install chromium`. `test:regress` and `test:fuzz` are not in `package.json` at the time of writing.

The fuzz (I1-I7), 327-run observation, page-fault suite and 960 IDB interleavings referred to above were one-off audit runs; their scripts are not part of the repository at this commit unless listed above.

## 11. What this does NOT prove

All EMPIRICAL statuses rest on bounded runs: a few hundred to ~700 random sequences, 327 observed captures, 960 IDB interleavings, and one e2e smoke script. They sample the state space; they do not enumerate it. Every run used headless Chromium on Linux with Playwright, a driven service worker and local test pages; none used a headed profile, macOS or Windows (overlay scrollbars, DPR, window focus and minimize behaviour differ), managed-enterprise policy, a real worker idle-kill timing under load, or real-world heavy sites. Real `captureVisibleTab` quota behaviour, popup lifetime, and `storage.session` durability across browser restarts were modelled or read, not measured. READ-verified items mean only that the code says so. There is no formal model, proof, or exhaustive model-checking; an invariant marked EMPIRICAL means no counterexample was found, not that none exists.
