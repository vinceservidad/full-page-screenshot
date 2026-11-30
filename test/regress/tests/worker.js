// Capture job / worker bugs B1-B11. Black-box unless marked `whitebox`.
const { sleep, assert } = require("../../lib/env");

const RUNNING = ["starting", "capturing", "saving", "selecting", "waiting"];
const jobIdOf = async (env) => {
  const st = await env.status();
  return st && st.state && st.state.jobId;
};
const overlay = (env) => env.pageState().then((p) => p.overlays);

module.exports = [
  {
    id: "B1", title: "cancel sent before the job is claimed is lost",
    async run(env, t) {
      const [startReply, cancelReply] = await env.sendBurst([
        { type: "START_CAPTURE", options: { mode: "full", after: "preview" } },
        { type: "CANCEL_CAPTURE" },
      ]);
      const fin = await env.waitTerminal();
      // A cancel that says ok must end the job as cancelled; otherwise it must say no.
      t.ok(cancelReply && cancelReply.ok === false || fin.phase === "cancelled",
        `cancel replied ${JSON.stringify(cancelReply)} but job ended ${fin.phase} (start reply ${JSON.stringify(startReply)})`);
    },
  },
  {
    id: "B2", title: "cancel at the start of a selection is lost / overlay appears after cancel",
    whitebox: "fault injection (slow Esc-listener install widens the start window)",
    timeout: 150000,
    async run(env, t) {
      // Cancel at several offsets from the moment the job exists, as the popup would.
      for (const delay of [0, 100, 300]) {
        await env.reset();
        await env.faults({ escDelay: 500 });
        await env.start({ mode: "selection" });
        await env.waitFor(async () => (await env.events()).esc, 5000, 10);
        await sleep(delay);
        const t0 = Date.now();
        await env.cancelAsPopup();
        const fin = await env.waitTerminal(12000);
        const took = Date.now() - t0;
        await sleep(1000);
        const ov = await overlay(env);
        t.ok(fin.phase === "cancelled" && took < 3000, `delay ${delay} ms: ended ${fin.phase} after ${took} ms (expected cancelled promptly)`);
        t.eq(ov, 0, `delay ${delay} ms: selection overlay present after cancel`);
      }
    },
  },
  {
    id: "B3", title: "worker restart mid-capture leaves running state / locked page",
    timeout: 120000,
    async run(env, t) {
      await env.start({ mode: "full", after: "preview" });
      const locked = await env.waitFor(() => env.pageState().then((p) => p.styles), 20000);
      t.ok(locked, "precondition: page never got locked");
      await env.killWorker();
      let st = await env.status(); // wakes the new worker
      const clean = await env.waitFor(() => env.pageState().then((p) => env.pristine(p)), 10000, 200);
      st = await env.status();
      const badge = await env.swEval(() => chrome.action.getBadgeText({}));
      t.ok(!st.running, "status still running after worker restart");
      t.ok(!st.state || !RUNNING.includes(st.state.phase), `state stuck in ${st.state && st.state.phase}`);
      t.ok(clean, "page still locked/styled 10 s after the worker restarted");
      t.ok(badge === "" || !/%|…|\.\.\./.test(badge), `badge stuck: ${badge}`);
    },
  },
  {
    id: "B4", title: "GET_STATUS while a job is being claimed returns running with the previous job's outcome",
    timeout: 120000,
    async run(env, t) {
      // Finish one capture so a stale "done" exists.
      await env.start({ mode: "visible", after: "preview" });
      const f1 = await env.waitTerminal();
      t.eq(f1.phase, "done", "setup capture");
      await env.closeExtPages();
      await env.front();
      for (let round = 0; round < 3; round++) {
        await env.sendNoWait({ type: "START_CAPTURE", options: { mode: "full", after: "preview" } });
        const bad = [];
        const t0 = Date.now();
        while (Date.now() - t0 < 700) {
          const st = await env.status();
          if (st.running && st.state && !RUNNING.includes(st.state.phase)) bad.push(st.state.phase);
        }
        await env.cancel();
        await env.waitTerminal();
        await env.closeExtPages();
        await env.front();
        t.ok(!bad.length, `status said running while showing a ${bad[0]} state (round ${round})`);
      }
    },
  },
  {
    id: "B5", title: "cancelled capture leaves its IndexedDB record", whitebox: "fault injection (delay after store)",
    async run(env, t) {
      await env.faults({ putAfter: 1500 });
      await env.start({ mode: "visible", after: "preview" });
      const stored = await env.waitFor(async () => (await env.events()).put, 20000, 40);
      t.ok(stored, "precondition: capture never reached the store");
      const r = await env.cancel();
      const fin = await env.waitTerminal();
      const ids = await env.dbIds();
      if (fin.phase === "done") t.na(`cancel ok:${r && r.ok} but the job ended done (that is B8); record then legitimately kept`);
      t.eq(fin.phase, "cancelled");
      t.eq(ids.length, 0, `cancelled capture left record(s): ${ids}`);
    },
  },
  {
    id: "B6", title: "prune is fire-and-forget (not finished when the job reports done)", whitebox: "fault injection (slow prune)",
    async run(env, t) {
      for (let i = 0; i < 5; i++) await env.putRecord("seed" + i, 1000 + i);
      await env.faults({ pruneBefore: 1500 });
      await env.start({ mode: "visible", after: "preview" });
      // The moment the worker says done, the store must already be pruned to 5.
      let n = null;
      const end = Date.now() + 40000;
      while (Date.now() < end) {
        const st = await env.status();
        if (!st.running && st.state && st.state.phase === "done") { n = (await env.dbIds()).length; break; }
        await sleep(40);
      }
      t.ok(n !== null, "capture never finished");
      t.ok(n <= 5, `job reported done while ${n} records were stored (prune still pending)`);
    },
  },
  {
    id: "B7", title: "cancel after store evicts an older good capture", whitebox: "fault injection (delay after store / after prune)",
    timeout: 120000,
    async run(env, t) {
      for (const variant of ["put", "prune"]) {
        await env.reset();
        for (let i = 0; i < 5; i++) await env.putRecord("seed" + i, 1000 + i);
        await env.faults(variant === "put" ? { putAfter: 1500 } : { pruneAfter: 2500 });
        await env.start({ mode: "visible", after: "preview" });
        const ev = variant === "put" ? "put" : "pruneDone";
        const hit = await env.waitFor(async () => (await env.events())[ev], 20000, 30);
        t.ok(hit, `${variant}: capture never reached ${ev}`);
        await env.cancel();
        const fin = await env.waitTerminal();
        if (fin.phase !== "cancelled") continue; // cancel refused (committed) is fine
        const ids = await env.dbIds();
        const lost = [0, 1, 2, 3, 4].map((i) => "seed" + i).filter((s) => !ids.includes(s));
        t.ok(!lost.length, `${variant}: cancelled capture evicted ${lost.join(",")}`);
      }
    },
  },
  {
    id: "B8", title: "late cancel accepted (ok:true) but the job still ends done", whitebox: "fault injection (slow preview open)",
    async run(env, t) {
      await env.faults({ previewDelay: 1500 });
      await env.start({ mode: "visible", after: "preview" });
      const hit = await env.waitFor(async () => (await env.events()).preview, 20000, 30);
      t.ok(hit, "capture never reached the preview step");
      const r = await env.cancelAsPopup();
      const fin = await env.waitTerminal();
      t.ok(!(r && r.ok === true && fin.phase === "done"), `cancel replied ok:true yet the job ended ${fin.phase}`);
    },
  },
  {
    id: "B9", title: "record orphaned when the job errors, or the worker dies, after store", whitebox: "fault injection (blobToBase64 throw/delay)",
    timeout: 120000,
    async run(env, t) {
      // (a) error after store, before hand-over
      await env.faults({ base64Throw: true });
      await env.start({ mode: "visible", after: "download" });
      let fin = await env.waitTerminal();
      let ids = await env.dbIds();
      t.ok(fin.phase === "error", `(a) expected injected error, got ${fin.phase}`);
      t.eq(ids.length, 0, `(a) errored job left record(s): ${ids}`);
      // (b) worker dies after store
      await env.reset();
      await env.faults({ base64Delay: 20000 });
      await env.start({ mode: "visible", after: "download" });
      const hit = await env.waitFor(async () => (await env.events()).base64, 20000, 30);
      t.ok(hit, "(b) never reached the download step");
      await env.killWorker();
      await env.status();
      await sleep(1500);
      ids = await env.dbIds();
      t.eq(ids.length, 0, `(b) worker death left record(s): ${ids}`);
    },
  },
  {
    id: "B10", title: "STOP accepted when nothing can stop it",
    async run(env, t) {
      const r0 = await env.stop();
      t.ok(r0 && r0.ok === false, `STOP with no job replied ${JSON.stringify(r0)}`);
      await env.faults({ putAfter: 1500 });
      await env.start({ mode: "visible", after: "preview" });
      await env.waitFor(async () => (await env.events()).put, 20000, 30);
      const r1 = await env.stop();
      t.ok(r1 && r1.ok === false, `STOP during saving of a visible capture replied ${JSON.stringify(r1)}`);
    },
  },
  {
    id: "B11", title: "extension page opened with a tab (popup window) treated as a page sender",
    async run(env, t) {
      await env.start({ mode: "full", after: "preview" });
      await env.waitFor(async () => { const s = await env.status(); return s.running; }, 5000);
      const jobId = await jobIdOf(env);
      await sleep(400);
      // The bridge is chrome-extension://…/viewer.html in a tab: sender.tab is set.
      const r1 = await env.send({ type: "CANCEL_CAPTURE", ...(jobId ? { jobId } : {}) });
      t.ok(r1 && r1.ok === true, `cancel from an extension page in a tab replied ${JSON.stringify(r1)}`);
      const fin = await env.waitTerminal();
      t.eq(fin.phase, "cancelled");
    },
  },
];
