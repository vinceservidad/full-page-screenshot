# Regression matrix

One automated test per bug fixed in this repo's history (`npm run test:regress -- <extDir>`, one line per bug).
Results below are from real runs against `git archive` copies of each commit (Chromium via Playwright; 4 runs in parallel, so timings are noisy).

Commits: `aa132da` original code; `ae35d01` explicit state machines; `3254819` round-2 fixes; `7f3858d` round-3 fixes (HEAD).

Meaning of a cell: FAIL = the test detects the bug on that commit; PASS = bug absent. A bug introduced by a later commit shows PASS on the earlier ones (not applicable there).

| bug | description | test (file / id) | black-box? | aa132da | ae35d01 | 3254819 | 7f3858d | first fixed in |
|---|---|---|---|---|---|---|---|---|
| B1 | cancel sent before the job is claimed is lost | test/regress/tests/worker.js / B1 | yes | FAIL | PASS | PASS | PASS | ae35d01 |
| B2 | cancel at start of a selection lost / overlay after cancel | test/regress/tests/worker.js / B2 | no (fault: slow Esc install) | FAIL | PASS | PASS | PASS | ae35d01 |
| B3 | worker restart mid-capture: stuck running state, page locked | test/regress/tests/worker.js / B3 | yes | FAIL | PASS | PASS | PASS | ae35d01 |
| B4 | GET_STATUS during claim returns running with previous outcome | test/regress/tests/worker.js / B4 | yes | PASS | PASS | PASS | PASS | (never committed) |
| B5 | cancelled capture leaves its IndexedDB record | test/regress/tests/worker.js / B5 | no (fault: delay after store) | FAIL | PASS | PASS | PASS | ae35d01 |
| B6 | prune fire-and-forget | test/regress/tests/worker.js / B6 | no (fault: slow prune) | FAIL | PASS | PASS | PASS | ae35d01 |
| B7 | cancel after store evicts an older good capture | test/regress/tests/worker.js / B7 | no (fault: delay put/prune) | FAIL | FAIL | FAIL | PASS | 7f3858d |
| B8 | late cancel accepted (ok:true) but job ends done | test/regress/tests/worker.js / B8 | no (fault: slow preview) | FAIL | FAIL | PASS | PASS | 3254819 |
| B9 | record orphaned on error / worker death after store | test/regress/tests/worker.js / B9 | no (fault: blobToBase64) | FAIL | FAIL | PASS | PASS | 3254819 |
| B10 | STOP accepted when nothing can stop it | test/regress/tests/worker.js / B10 | yes | FAIL | PASS | PASS | PASS | ae35d01 |
| B11 | extension page with a tab (popup window) refused as page sender | test/regress/tests/worker.js / B11 | yes | PASS | FAIL | PASS | PASS | 3254819 (introduced ae35d01) |
| P1 | page setup over existing session loses what to undo | test/regress/tests/page.js / P1 | no (page fns) | FAIL | PASS | PASS | PASS | ae35d01 |
| P2 | pageScrollTo with no session hides elements, no undo | test/regress/tests/page.js / P2 | no (page fns) | FAIL | PASS | PASS | PASS | ae35d01 |
| P3 | leftover top-scroll not restored | test/regress/tests/page.js / P3 | no (page fns) | FAIL | PASS | PASS | PASS | ae35d01 |
| P4 | cleanup only frame 0 / only full captures | test/regress/tests/page.js / P4 | no (page fns) | FAIL | PASS | PASS | PASS | ae35d01 |
| P5 | stale Esc listener cancels another tab's capture | test/regress/tests/page.js / P5 | no (pageEsc) | FAIL | PASS | PASS | PASS | ae35d01 |
| P6 | second selection stacks a second overlay | test/regress/tests/page.js / P6 | no (pageSelectRegion) | FAIL | PASS | PASS | PASS | ae35d01 |
| P7 | late page setup after restore installs blockers | test/regress/tests/page.js / P7 | no (page fns) | FAIL | FAIL | PASS | PASS | 3254819 |
| P8 | failed restore ignored (no retry) | test/regress/tests/page.js / P8 | no (fault: restore fails) | FAIL | FAIL | PASS | PASS | 3254819 |
| P9 | selection overlay 4 s timer expires before slow capture | test/regress/tests/page.js / P9 | no (fault: slow captureVisible) | FAIL | FAIL | PASS | PASS | 3254819 |
| U1 | Capture enabled before status known / Cancel hidden in selection | test/regress/tests/popup.js / U1 | yes | FAIL | PASS | PASS | PASS | ae35d01 |
| U2 | Stop never shows 'Stopping…' | test/regress/tests/popup.js / U2 | yes | FAIL | PASS | PASS | PASS | ae35d01 |
| U3 | old preview link visible while starting | test/regress/tests/popup.js / U3 | yes | PASS | PASS | PASS | PASS | ? |
| U4 | cancel during starting lost | test/regress/tests/popup.js / U4 | yes | FAIL | FAIL | PASS | PASS | 3254819* |
| U5 | settings change before load overwritten | test/regress/tests/popup.js / U5 | yes | FAIL | PASS | PASS | PASS | ae35d01 |
| U6 | stale 'blocked' after the active tab changed | test/regress/tests/popup.js / U6 | yes | FAIL | FAIL | PASS | PASS | 3254819 |
| U7 | mode buttons clickable mid-capture | test/regress/tests/popup.js / U7 | yes | FAIL | PASS | PASS | PASS | ae35d01 |
| U8 | done rendered red when blocked | test/regress/tests/popup.js / U8 | yes | PASS | PASS | PASS | PASS | ? |
| U9 | ordering by wall clock freezes after clock step back | test/regress/tests/popup.js / U9 | yes (injected CAPTURE_STATE) | PASS | FAIL | PASS | PASS | 3254819 (introduced ae35d01) |
| U10 | live error erased within ~40 ms (equal seq) | test/regress/tests/popup.js / U10 | yes | PASS | PASS | FAIL | PASS | 7f3858d (introduced 3254819) |
| U11 | restarted worker's lower seq dropped (epoch) | test/regress/tests/popup.js / U11 | yes (injected CAPTURE_STATE) | PASS | PASS | FAIL | PASS | 7f3858d (introduced 3254819) |
| U12 | failed Stop/Cancel send leaves 'Stopping…' stuck | test/regress/tests/popup.js / U12 | yes | PASS | FAIL | FAIL | PASS | 7f3858d (3254819 partly) |
| U13 | no unreachable/Retry when GET_STATUS never answers | test/regress/tests/popup.js / U13 | yes | FAIL | FAIL | PASS | PASS | 3254819 |
| V1 | createObjectURL/record throw leaves 'Loading…' | test/regress/tests/viewer.js / V1 | yes | FAIL | FAIL | PASS | PASS | 3254819 |
| V2 | no image onerror | test/regress/tests/viewer.js / V2 | yes | FAIL | FAIL | PASS | PASS | 3254819 |
| V3 | Download toast says saved when nothing saved | test/regress/tests/viewer.js / V3 | yes | FAIL | FAIL | PASS | PASS | 3254819 |
| V4 | Ctrl+C re-enters copy / bypasses disabled | test/regress/tests/viewer.js / V4 | yes | FAIL | FAIL | PASS | PASS | 3254819 |
| V5 | object URL never revoked | test/regress/tests/viewer.js / V5 | yes | FAIL | FAIL | PASS | PASS | 3254819 |
| V6 | hardcoded '5' | test/regress/tests/viewer.js / V6 | no (source check) | FAIL | FAIL | PASS | PASS | 3254819 |
| D1 | fpsOpenDb no onblocked/versionchange | test/regress/tests/viewer.js / D1 | no (idb.js in page) | FAIL | FAIL | PASS | PASS | 3254819 |
| D2 | onupgradeneeded not versioned | test/regress/tests/viewer.js / D2 | no (idb.js in page) | FAIL | FAIL | PASS | PASS | 3254819 |
| D3 | fpsTx doesn't abort when callback rejects | test/regress/tests/viewer.js / D3 | no (idb.js in page) | FAIL | FAIL | PASS | PASS | 3254819 |
| D4 | prune evicts the capture it just stored (backwards clock) | test/regress/tests/viewer.js / D4 | yes | FAIL | FAIL | FAIL | PASS | 7f3858d |

## Summary

| commit | PASS | FAIL |
|---|---|---|
| aa132da | 8 | 35 |
| ae35d01 | 21 | 22 |
| 3254819 | 38 | 5 |
| 7f3858d | 43 | 0 |

## Not detectable / caveats

- **B4** (GET_STATUS during claim returns running with previous outcome): passes on every commit. The window only existed while ae35d01 was being developed (claim before first transition); no committed version has it. Kept as a regression guard (tight GET_STATUS polling right after START).
- **U3** (old preview link visible while starting): passes on aa132da too, so not detectable there: the base popup re-renders on click, hiding the link. Guard only.
- **U8** (done rendered red when blocked): passes on every commit. It needs the popup to hold `blocked=true` when a done state arrives, which none of the committed popups can reach through public behaviour (RUNNING broadcasts clear `blocked`; refresh-after-terminal only arrived in 3254819, which also fixed the colouring). Guard only.
- **B11 / U9 / U10 / U11 / U12**: introduced after aa132da (B11, U9 by ae35d01; U10, U11 by 3254819), so PASS on the commits that predate them. U12 shows FAIL on ae35d01 and 3254819 (Stop send failure handling was only completed in 7f3858d).
- **U4 on ae35d01**: FAIL is B11 masking: the popup runs in a tab in this harness, ae35d01 refuses its cancel (sender.tab + no job id). On 3254819+ the cancel is accepted. Treat as 'fixed in 3254819' for this harness. `env.cancel()` falls back to the worker's own `cancel()` only for the non-B11 tests, so B11 does not distort them; B1 on ae35d01 is satisfied by an honest `ok:false` reply.
- **B7** needs two variants (cancel while storing, cancel while pruning): ae35d01 fails the first, 3254819 the second, 7f3858d neither.
- **P5**: exercised by leaving a stale `pageEsc` listener in tab A and capturing in tab B; also covers the missing job id.
- Tests tagged white-box in the 'black-box?' column inject faults into worker globals (`fpsPutCapture`, `fpsPruneCaptures`, `openPreview`, `escAllFrames`, `blobToBase64`, `execRaw`, `captureVisible`) or call injected page functions directly; these names exist in every version, so they work on all commits.
- D1-D3 run `idb.js` from the version under test inside the plain test page (its own origin), so version/upgrade behaviour can be exercised without touching the extension's database.

## Property / fuzz layer

`npm run test:fuzz -- <extDir> --seed=1 --budget=300 --shrink=90 --out=<dir>`; `node test/fuzz/summ.js <dir>` summarises. Invariants I1-I7 are listed at the top of `test/fuzz/fuzz.js`. Replay of failing sequences is shrunk and confirmed 3x.

| extension | sequences (300 s budget) | steps | invariant violations |
|---|---|---|---|
| aa132da | 16 | 262 | 127 (I3 59, I6 59, I2 7, I4 1, I1 1) |
| 7f3858d (HEAD) | 97 | 1557 | 0 (only notes: committed hand-over failure keeps its record) |

aa132da has no job ids or sender rules, so the fuzzer emulates them through an adapter; its violations are dominated by cancel/stop replies `ok:true` where the model says they must be refused (B8, B10) plus stuck jobs (I1). Sequences are slow on aa132da because stuck jobs wait out a 60 s quiescence timeout.
