// Seeded, model-based fuzzer for the capture job machine (property test).
// Runs random action sequences (start / cancel / stop in many sender shapes,
// waits, injected faults, orphaned-job recovery, selection drags) against the
// real extension in Chromium and checks invariants after every step:
//   I1 a single job; job is null iff the published state is terminal
//   I2 published transitions are legal and seq increases
//   I3 cancel accepted only when it can still win; committed => cancel refused
//      and the job ends done; a refused cancel never yields "cancelled"
//   I4 terminal => page pristine (no styles/hidden/overlay, scroll restored),
//      persisted lastState == in-memory state
//   I5 IndexedDB count <= 5, no orphan record, cancelled run evicts nothing
//   I6 STOP accepted only while a full capture is scrolling
//   I7 a cancelled capture is never published as done
// Failing sequences are shrunk (delta debugging) and replayed 3x.
//
// usage: node test/fuzz/fuzz.js <extDir> [--seed=1] [--budget=300] [--shrink=120] [--name=w0] [--out=dir]
//        (or the legacy positional form: <extDir> <seedStart> <budgetSec> <name> <shrinkSec>)
// Runs against any version: aa132da lacks job ids / handleCancel etc., so an
// adapter below emulates the calls; there the model is expected to fail.
const { chromium } = require("playwright");
const http = require("http"), fs = require("fs"), os = require("os"), path = require("path");
const argv = process.argv.slice(2);
const named = (n, d) => { const a = argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.split("=").slice(1).join("=") : d; };
const pos = argv.filter((x) => !x.startsWith("--"));
const extDir = path.resolve(pos[0] || path.join(__dirname, "..", ".."));
const seedStart = +named("seed", pos[1] || 1);
const budget = +named("budget", pos[2] || 300) * 1000;
const wname = named("name", pos[3] || "w0");
const shrinkBudget = +named("shrink", pos[4] || 120) * 1000;
const outDir = path.resolve(named("out", path.join(os.tmpdir(), "fps-fuzz")));
fs.mkdirSync(outDir, { recursive: true });
const ROWS = +process.env.ROWS || 12;
const OUT = path.join(outDir, `log-${wname}.jsonl`);
const PAGE = `<!doctype html><html><head><style>
body{margin:0;font:16px sans-serif} header{position:fixed;top:0;left:0;right:0;height:50px;background:#36c;color:#fff}
.row{height:300px;border-bottom:1px solid #ccc;padding-top:60px}</style></head><body><header>Fixed header</header>
${Array.from({ length: ROWS }, (_, i) => `<div class="row">Row ${i}</div>`).join("")}</body></html>`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logf = (o) => fs.appendFileSync(OUT, JSON.stringify(o) + "\n");

function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

const CANCEL_SHAPES = ["ext-noid", "ext-id", "ext-fn", "ext-wrongid", "page-ok", "page-noid", "page-wrongtab", "page-wrongid", "page-exturl"];
const FAULTS = ["put-throw", "put-delay", "preview-throw", "preview-delay", "tabscreate-throw", "scroll-slow", "prune-delay"];
function gen(seed) {
  if (process.env.BIAS === "prune") { const r = rng(seed); return [{ a: "fault", kind: "prune-delay", n: 1 }, { a: "start", mode: "visible", after: "preview" }, { a: "wait", ms: 150 + Math.floor(r() * 900) }, { a: "cancel", shape: "ext-noid" }, { a: "wait", ms: 800 }]; }
  const r = rng(seed), pick = (a) => a[Math.floor(r() * a.length)];
  const n = 8 + Math.floor(r() * 18), acts = [];
  for (let i = 0; i < n; i++) {
    const x = r();
    if (x < 0.26) acts.push({ a: "start", mode: pick(["full", "full", "visible", "visible", "selection"]), after: pick(["preview", "download"]) });
    else if (x < 0.46) acts.push({ a: "cancel", shape: pick(CANCEL_SHAPES) });
    else if (x < 0.58) acts.push({ a: "stop", shape: pick(CANCEL_SHAPES) });
    else if (x < 0.80) acts.push({ a: "wait", ms: Math.floor(r() * (r() < 0.5 ? 300 : 1500)) });
    else if (x < 0.88) acts.push({ a: "fault", kind: pick(FAULTS), n: 1 + Math.floor(r() * 2) });
    else if (x < 0.92) acts.push({ a: "orphan", phase: pick(["starting", "capturing", "saving"]), stored: r() < 0.7 });
    else if (x < 0.96) acts.push({ a: "cleanup" });
    else acts.push({ a: "select" });
  }
  return acts;
}

let ctx, page, sw, tabId, extId, server, url;
async function getSW() {
  let cur = ctx.serviceWorkers()[0];
  if (!cur) cur = await ctx.waitForEvent("serviceworker", { timeout: 15000 });
  let ok = false;
  try { ok = await cur.evaluate(() => !!self.__F); } catch (_) {}
  if (!ok) { await install(cur); }
  sw = cur; return cur;
}
async function install(s) {
  await s.evaluate(() => {
    const F = (self.__F = { log: [], faults: {}, puts: [], origPut: fpsPutCapture, origOpen: openPreview, origCreate: chrome.tabs.create.bind(chrome.tabs), origExecRaw: execRaw, origPrune: fpsPruneCaptures });
    // Adapter for versions without job ids (aa132da): give each job a synthetic id.
    self.__fid = 0;
    self.__ensureId = () => { if (job && !job.id) job.id = "b" + ++self.__fid; };
    const origSet = setState;
    setState = function (state) {
      self.__ensureId();
      if (job && state.jobId == null && !("jobId" in state)) state = { ...state, jobId: job.id };
      const j = job;
      origSet(state);
      F.log.push({ t: Date.now(), s: { ...lastState, jobId: lastState.jobId != null ? lastState.jobId : (j && j.id) }, jc: j && j.id === state.jobId ? j.cancelled : null, jm: j && j.id === state.jobId ? j.committed : null, hasJob: !!j });
    };
    const take = (k) => { if (F.faults[k] > 0) { F.faults[k]--; return true; } return false; };
    const sl = (ms) => new Promise((r) => setTimeout(r, ms));
    fpsPutCapture = async (rec) => {
      if (take("put-delay")) await sl(800);
      if (take("put-throw")) throw new Error("fault put");
      if (!String(rec.id).startsWith("seed") && !String(rec.id).startsWith("orphrec")) F.puts.push({ id: rec.id, jobId: job && job.id });
      return F.origPut(rec);
    };
    openPreview = async (...a) => {
      if (take("preview-delay")) await sl(800);
      if (take("preview-throw")) throw new Error("fault preview");
      return F.origOpen(...a);
    };
    chrome.tabs.create = async (...a) => { if (take("tabscreate-throw")) throw new Error("fault tabs.create"); return F.origCreate(...a); };
    execRaw = async (tgt, func, args, timeout) => {
      if (func === pageScrollTo && take("scroll-slow")) await sl(1500);
      return F.origExecRaw(tgt, func, args, timeout);
    };
    fpsPruneCaptures = async () => { const r = await F.origPrune(); if (take("prune-delay")) await sl(600); return r; };
  });
}

const pageState = () => page.evaluate(() => ({
  styles: !!document.getElementById("__fps-style") || !!document.getElementById("__fps-nohover"),
  hidden: getComputedStyle(document.querySelector("header")).visibility,
  overlay: !!document.querySelector('[style*="2147483647"]'),
  y: window.scrollY,
}));
const isoState = () => sw.evaluate(async (id) => {
  try {
    const r = await chrome.scripting.executeScript({ target: { tabId: id, allFrames: true }, func: () => ({ fps: !!window.__fps, esc: !!window.__fpsEsc, tgt: !!window.__fpsTarget }) });
    return r.map((x) => x.result);
  } catch (e) { return [{ err: String(e) }]; }
}, tabId);
const dbList = () => sw.evaluate(() => fpsTx("readonly", async (st) => (await fpsReq(st.getAll())).map((r) => r.id)));

// ---- Executor ---------------------------------------------------------------
async function runSeq(acts, label) {
  const V = []; // violations
  const trace = [];
  const viol = (inv, detail) => { V.push({ inv, detail, at: trace.length }); };
  await getSW();
  // reset
  for (let i = 0; i < 60; i++) { const j = await sw.evaluate(() => !!job); if (!j) break; await sw.evaluate(() => { try { cancel(); } catch (_) {} }); await sleep(500); }
  await sw.evaluate(() => { const F = self.__F; F.faults = {}; F.log = []; F.puts = []; });
  await closePreviews();
  await page.bringToFront();
  await page.evaluate(() => window.scrollTo(0, 400));
  const nSeed = (label.seedsN != null) ? label.seedsN : 0;
  await sw.evaluate(async (n) => {
    await fpsTx("readwrite", async (store) => { for (const r of await fpsReq(store.getAll())) store.delete(r.id); });
    for (let i = 0; i < n; i++) await self.__F.origPut({ id: "seed" + i, blob: new Blob(["x"], { type: "image/png" }), filename: "x.png", width: 1, height: 1, url: "", title: "", notes: [], createdAt: 1000 + i });
    setState({ phase: "idle" });
  }, nSeed);
  await sw.evaluate(async (id) => { if (typeof cleanupPage === "function") await cleanupPage(id); else await exec(target(id), pageRestoreScroll, [], 5000).catch(() => {}); }, tabId);
  self_log = [];
  const phaseOf = new Map(); let lastSeq = 0;
  const accepted = new Set(), finals = new Map(), committedJobs = new Set(), cancelledSeen = new Set();
  const jobsStarted = []; let faultsUsed = new Set(); let usedOrphan = false;
  let sawOrphanLive = false;
  const drain = async () => {
    const log = await sw.evaluate(() => { const l = self.__F.log; self.__F.log = []; return l; });
    for (const e of log) {
      const s = e.s;
      if (typeof s.seq === "number" && s.seq <= lastSeq) viol("I2", `seq not increasing ${lastSeq} -> ${s.seq} (${s.phase})`);
      if (typeof s.seq === "number") lastSeq = s.seq;
      if (s.phase === "idle" && !s.jobId) continue;
      const jid = s.jobId;
      const prev = phaseOf.get(jid);
      const orphanErr = /^dead/.test(jid || "") && s.phase === "error";
      if (!orphanErr && s.phase !== "idle") {
        if (prev === undefined) { if (s.phase !== "starting" && !(s.phase === "selecting" || s.phase === "capturing")) viol("I2", `job ${jid} first state ${s.phase}`); }
        else if (!TRANS[prev].includes(s.phase)) viol("I2", `job ${jid.slice(0, 6)}: ${prev} -> ${s.phase} not allowed`);
      }
      phaseOf.set(jid, s.phase);
      if (s.phase === "starting") jobsStarted.push(jid);
      if (e.jm) committedJobs.add(jid);
      if (e.jc) cancelledSeen.add(jid);
      if (s.phase === "done" && (e.jc || accepted.has(jid))) viol("I7", `job ${jid.slice(0, 6)} published done though cancel accepted/jc=${e.jc}`);
      if (["done", "error", "cancelled"].includes(s.phase)) finals.set(jid, { ...s, committed: e.jm, cancelFlag: e.jc });
    }
  };
  const TRANS = { idle: ["starting"], starting: ["waiting", "selecting", "capturing", "error", "cancelled"], waiting: ["waiting", "capturing", "error", "cancelled"], selecting: ["capturing", "error", "cancelled"], capturing: ["capturing", "saving", "error", "cancelled"], saving: ["saving", "done", "error", "cancelled"], done: [], error: [], cancelled: [] };
  const stepInv = async () => {
    await drain();
    const x = await sw.evaluate(() => ({ job: !!job, jid: job && job.id, jphase: job && job.phase, ls: { phase: lastState.phase, jobId: lastState.jobId } }));
    const term = ["done", "error", "cancelled", "idle"].includes(x.ls.phase);
    if (x.job === term) viol("I1", `job=${x.job} jobPhase=${x.jphase} lastState=${x.ls.phase}`);
    if (x.job && x.ls.jobId !== x.jid) viol("I1", `live job ${String(x.jid).slice(0, 6)} but lastState.jobId=${String(x.ls.jobId).slice(0, 6)} phase ${x.ls.phase}`);
    const ids = await dbList();
    if (ids.length > 5) viol("I5-transient", `db count ${ids.length} during run (${ids.join(",")})`);
    return x;
  };

  for (let i = 0; i < acts.length; i++) {
    const A = acts[i]; let res;
    try {
      if (A.a === "start") {
        if (Math.random() < 0.7) { await closePreviews(); await page.bringToFront(); }
        res = await sw.evaluate(async ([id, m, af]) => { const r = begin.length >= 3 ? await begin(m, () => chrome.tabs.get(id), async () => ({ mode: m, after: af })) : await begin(await chrome.tabs.get(id), { mode: m, after: af }); self.__ensureId(); return r; }, [tabId, A.mode, A.after]);
      } else if (A.a === "cancel" || A.a === "stop") {
        res = await sw.evaluate(([kind, shape, id, ext]) => {
          self.__ensureId();
          const j = job;
          const cur = j ? j.id : "none";
          const RUN = typeof RUNNING !== "undefined" ? RUNNING : ["starting", "capturing", "saving", "selecting", "waiting"];
          const own = chrome.runtime.getURL("");
          let msg = {}, sender;
          switch (shape) {
            case "ext-noid": msg = {}; sender = undefined; break;
            case "ext-id": msg = { jobId: cur }; sender = { id: chrome.runtime.id }; break;
            case "ext-fn": msg = { jobId: cur }; sender = undefined; break;
            case "ext-wrongid": msg = { jobId: "nope" }; sender = undefined; break;
            case "page-ok": msg = { jobId: cur }; sender = { tab: { id } }; break;
            case "page-noid": msg = {}; sender = { tab: { id } }; break;
            case "page-wrongtab": msg = { jobId: cur }; sender = { tab: { id: 999999 } }; break;
            case "page-wrongid": msg = { jobId: "nope" }; sender = { tab: { id } }; break;
            case "page-exturl": msg = { jobId: cur }; sender = { tab: { id: 424242 }, url: own + "popup.html" }; break;
          }
          const isPage = !!(sender && sender.tab && !(typeof sender.url === "string" && sender.url.startsWith(own)));
          const pre = j ? { id: j.id, phase: j.phase, mode: j.mode, scrolling: j.scrolling, committed: j.committed, cancelled: j.cancelled, stopping: j.stopping } : null;
          const idOk = msg.jobId == null || (j && msg.jobId === j.id);
          const pageOk = !(isPage && (msg.jobId == null || !j || !j.tab || sender.tab.id !== j.tab.id));
          let expected, out;
          if (kind === "cancel") {
            expected = !!j && RUN.includes(j.phase) && !j.committed && idOk && pageOk;
            out = typeof handleCancel === "function" ? handleCancel(msg, sender) : (cancel(), { ok: true });
          } else {
            expected = !!j && !j.cancelled && !j.committed && j.phase === "capturing" && j.mode === "full" && j.scrolling && idOk && pageOk;
            out = typeof handleStop === "function" ? handleStop(msg, sender) : (j && (j.stopEarly = true), { ok: true });
          }
          return { out, pre, expected };
        }, [A.a, A.shape, tabId]);
        const { out, pre, expected } = res;
        if (out.ok !== expected) viol(A.a === "stop" ? "I6" : "I3", `${A.a}/${A.shape} returned ok=${out.ok}, model expects ${expected}; pre=${JSON.stringify(pre)}`);
        if (pre && out.ok && A.a === "cancel") { accepted.add(pre.id); if (pre.committed) viol("I3", `cancel accepted after commit ${JSON.stringify(pre)}`); }
        if (pre && out.ok && A.a === "stop" && !(pre.phase === "capturing" && pre.mode === "full" && pre.scrolling)) viol("I6", `STOP accepted outside capturing/full/scrolling ${JSON.stringify(pre)}`);
      } else if (A.a === "wait") await sleep(A.ms);
      else if (A.a === "fault") { faultsUsed.add(A.kind); await sw.evaluate(([k, n]) => { self.__F.faults[k] = n; }, [A.kind, A.n]); }
      else if (A.a === "orphan") {
        const live = await sw.evaluate(() => !!job || typeof recoverOrphanedJob !== "function");
        if (live) { res = "skipped(live job / no recovery in this version)"; }
        else {
          usedOrphan = true;
          res = await sw.evaluate(async ([ph, stored, id, k]) => {
            const sid = "orphrec" + k;
            if (stored) await self.__F.origPut({ id: sid, blob: new Blob(["x"], { type: "image/png" }), filename: "x.png", width: 1, height: 1, url: "", title: "", notes: [], createdAt: Date.now() });
            await chrome.storage.session.set({ lastState: { phase: ph, percent: 40, jobId: "dead" + k, tabId: id, storedId: stored ? sid : undefined, mode: "full", at: Date.now(), seq: Date.now() } });
            await recoverOrphanedJob();
            return { ls: lastState.phase, job: !!job };
          }, [A.phase, A.stored, tabId, i]);
          const ids = await dbList();
          if (res.ls !== "error") viol("I1", `orphan recovery left phase ${res.ls}`);
          if (A.stored && ids.includes("orphrec" + i)) viol("I5", "orphan stored record not deleted");
        }
      } else if (A.a === "cleanup") { await closePreviews(); await page.bringToFront(); }
      else if (A.a === "select") {
        const ph = await sw.evaluate(() => job && job.phase);
        res = ph;
        if (ph === "selecting") { try { await page.mouse.move(100, 200); await page.mouse.down(); await page.mouse.move(400, 450, { steps: 4 }); await page.mouse.up(); } catch (e) { res = "mouse " + e.message; } }
      }
    } catch (e) { res = "EXC " + String(e.message || e).slice(0, 200); viol("HARNESS", `${A.a}: ${res}`); }
    trace.push({ i, A, res: typeof res === "object" ? JSON.stringify(res).slice(0, 300) : res });
    try { await stepInv(); } catch (e) { viol("HARNESS", "stepInv " + e.message); }
  }

  // ---- quiescence
  let quiet = false;
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    const x = await sw.evaluate(() => ({ job: !!job, ph: job && job.phase }));
    if (!x.job) { quiet = true; break; }
    if (x.ph === "selecting") { const cj = await sw.evaluate(() => { const id = job && job.id; return cancel() ? id : null; }); if (cj) accepted.add(cj); trace.push({ A: "quiesce-cancel-selecting" }); }
    await sleep(300);
  }
  if (!quiet) {
    const x = await sw.evaluate(() => ({ ph: job && job.phase, ls: lastState, jm: job && job.mode, sc: job && job.scrolling, c: job && job.committed }));
    viol("I1", `job stuck 60s after sequence: ${JSON.stringify(x)}`);
    { const cj = await sw.evaluate(() => { const id = job && job.id; return cancel() ? id : null; }); if (cj) accepted.add(cj); } await sleep(3000);
  }
  await sleep(400);
  await stepInv();
  const ls = await sw.evaluate(() => lastState);
  // I1 at quiescence
  if (!["done", "error", "cancelled", "idle"].includes(ls.phase)) viol("I1", `quiescent but lastState=${ls.phase}`);
  // I3 / I7 per finished job
  for (const [jid, f] of finals) {
    if (f.phase === "cancelled" && !accepted.has(jid)) viol("I3", `job ${jid.slice(0, 6)} cancelled but no cancel was accepted (refused cancel yielded cancelled)`);
    if (committedJobs.has(jid) && f.phase === "cancelled") viol("I3", `committed job ${jid.slice(0, 6)} ended cancelled`);
    if (committedJobs.has(jid) && f.phase === "error") viol("I3-note", `committed job ${jid.slice(0, 6)} ended error: ${f.message} (faults: ${[...faultsUsed]})`);
    if (accepted.has(jid) && f.phase === "done") viol("I7", `job ${jid.slice(0, 6)} cancel accepted but ended done`);
  }
  // I4
  const check4 = async (tag) => {
    const pg = await pageState(); const iso = await isoState();
    const bad = pg.styles || pg.hidden !== "visible" || pg.overlay || pg.y !== 400;
    const leak = iso.some((x) => x.fps || x.esc || x.tgt);
    const st = await sw.evaluate(async () => (await chrome.storage.session.get("lastState")).lastState);
    const mism = st && ls && (st.phase !== ls.phase || st.seq !== ls.seq || st.jobId !== ls.jobId);
    return { pg, iso, bad, leak, st: st && { phase: st.phase, seq: st.seq, jobId: st.jobId }, mism };
  };
  let c4 = await check4();
  if (c4.bad || c4.leak) { await sleep(2500); const c4b = await check4(); if (c4b.bad || c4b.leak) viol("I4", `page dirty (persistent) ${JSON.stringify({ pg: c4b.pg, iso: c4b.iso })}`); else viol("I4-transient", `page dirty at quiescence, clean 2.5s later ${JSON.stringify({ pg: c4.pg, iso: c4.iso })}`); }
  if (c4.mism) viol("I4", `persisted lastState ${JSON.stringify(c4.st)} != memory ${ls.phase}/${ls.seq}/${ls.jobId}`);
  // I5
  const ids = await dbList();
  if (ids.length > 5) viol([...finals.values()].some((f) => f.phase === "error" && f.committed) ? "I5-note" : "I5", `db count ${ids.length} at quiescence${[...finals.values()].some((f) => f.phase === "error" && f.committed) ? " (a committed hand-over failed: its record is kept, never pruned)" : ""}`);
  const fin = [...finals.values()];
  const puts = await sw.evaluate(() => self.__F.puts);
  const byJob = new Map(); for (const p of puts) { if (!byJob.has(p.jobId)) byJob.set(p.jobId, new Set()); byJob.get(p.jobId).add(p.id); }
  for (const [jid, f] of finals) {
    const mine = [...(byJob.get(jid) || [])];
    const left = mine.filter((x) => ids.includes(x));
    if (f.phase === "cancelled" || (f.phase === "error" && !f.committed)) { if (left.length) viol("I5", `${f.phase} job ${jid.slice(0, 6)} left record(s) ${left.join(",")}`); }
    else if (f.phase === "error" && f.committed) { if (left.length) viol("I5-note", `committed-error job ${jid.slice(0, 6)} left record ${left.join(",")} (never opened)`); }
    else if (f.phase === "done" && puts.length <= 5 - 0 && mine.length && !left.length) viol("I5", `done job ${jid.slice(0, 6)} record missing from db`);
  }
  for (const f of fin) if (f.phase === "done" && f.previewId && puts.length <= 5 && !ids.includes(f.previewId)) viol("I5", `done previewId ${f.previewId} missing from db`);
  const putJobs = new Set(puts.map((p) => p.jobId));
  const onlyCancelledPut = [...putJobs].every((jid) => finals.get(jid) && finals.get(jid).phase === "cancelled");
  if (putJobs.size && onlyCancelledPut && nSeed >= 5) {
    const lostSeeds = []; for (let k = 0; k < nSeed; k++) if (!ids.includes("seed" + k)) lostSeeds.push("seed" + k);
    if (lostSeeds.length) viol("I5-evict", `cancelled run evicted older captures ${lostSeeds.join(",")}`);
  }
  await sw.evaluate(() => { self.__F.faults = {}; });
  return { V, trace, finals: fin.map((f) => f.phase), nJobs: jobsStarted.length };
}
let self_log = [];
async function closePreviews() {
  for (const p of ctx.pages()) if (p !== page && p.url().startsWith("chrome-extension://")) await p.close().catch(() => {});
}

async function launch() {
  server = http.createServer((q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end(PAGE); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}/`;
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "fpsfuzz-" + wname + "-"));
  ctx = await chromium.launchPersistentContext(userDir, { headless: true, channel: "chromium", viewport: { width: 1000, height: 700 }, args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`] });
  let [s] = ctx.serviceWorkers(); if (!s) s = await ctx.waitForEvent("serviceworker");
  page = await ctx.newPage(); await page.goto(url); await page.bringToFront();
  sw = s; await getSW();
  tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0].id, url);
  extId = new URL(sw.url()).host;
}

const counts = {}; let nSeq = 0, nSteps = 0;
const firstSeen = new Map();
(async () => {
  await launch();
  const T0 = Date.now();
  let seed = seedStart;
  const done = [];
  while (Date.now() - T0 < budget) {
    const acts = gen(seed);
    const label = { seedsN: process.env.BIAS === 'prune' ? 5 : Math.floor(rng(seed + 7)() * 6) };
    let r;
    try { r = await runSeq(acts, label); } catch (e) { r = { V: [{ inv: "HARNESS", detail: String(e.stack || e).slice(0, 300) }], trace: [] }; try { await getSW(); } catch (_) {} }
    nSeq++; nSteps += acts.length;
    for (const v of r.V) counts[v.inv] = (counts[v.inv] || 0) + 1;
    logf({ seed, label, acts, V: r.V, finals: r.finals, trace: r.V.length ? r.trace : undefined });
    for (const v of r.V) { const k = v.inv + "|" + v.detail.replace(/[0-9a-f]{6}/g, "X").slice(0, 60); if (!firstSeen.has(k) && !/^(HARNESS|I4-transient|I5-transient)/.test(v.inv)) firstSeen.set(k, { seed, acts, label, inv: v.inv, detail: v.detail }); }
    seed++;
  }
  console.log(`${wname}: sequences=${nSeq} steps=${nSteps} counts=${JSON.stringify(counts)}`);
  // ---- shrink distinct violations
  const S0 = Date.now();
  for (const [k, f] of firstSeen) {
    if (Date.now() - S0 > shrinkBudget) break;
    let cur = f.acts.slice(); let trials = 0;
    const repro = async (a) => { trials++; const r = await runSeq(a, f.label); return r.V.some((v) => v.inv === f.inv); };
    // confirm first
    if (!(await repro(cur))) { logf({ shrink: k, note: "NOT reproduced on first replay (flaky)", seed: f.seed }); continue; }
    let chunk = Math.max(1, Math.floor(cur.length / 2));
    while (chunk >= 1 && Date.now() - S0 < shrinkBudget) {
      let progress = false;
      for (let i = 0; i + chunk <= cur.length && Date.now() - S0 < shrinkBudget; ) {
        const cand = cur.slice(0, i).concat(cur.slice(i + chunk));
        if (cand.length && (await repro(cand))) { cur = cand; progress = true; } else i += chunk;
      }
      if (!progress) chunk = Math.floor(chunk / 2);
    }
    let conf = 0; for (let t = 0; t < 3; t++) if (await repro(cur)) conf++;
    logf({ shrink: k, seed: f.seed, inv: f.inv, minimal: cur, confirmed: `${conf}/3`, trials, detail: f.detail, label: f.label });
    console.log(`${wname} SHRUNK ${k} -> ${JSON.stringify(cur)} confirmed ${conf}/3`);
  }
  await ctx.close(); server.close();
  process.exit(0);
})().catch((e) => { console.error("FATAL", e); process.exit(2); });
