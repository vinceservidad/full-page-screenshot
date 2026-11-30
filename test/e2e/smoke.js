// End-to-end smoke test: loads the unpacked extension in Chromium and drives
// the service worker directly (it calls begin(), handleCancel(), cancel() and
// recoverOrphanedJob() from background.js, so renaming those breaks the test).
//
//   npm run test:e2e              # tests the extension at the repo root
//   node test/e2e/smoke.js <dir>  # or any unpacked extension directory
//
// Needs Playwright with a Chromium build (`npx playwright install chromium`).
const { chromium } = require("playwright");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");

const extDir = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
const PAGE = `<!doctype html><html><head><style>
body{margin:0;font:16px sans-serif} header{position:fixed;top:0;left:0;right:0;height:50px;background:#36c;color:#fff}
.row{height:300px;border-bottom:1px solid #ccc;padding-top:60px}
</style></head><body><header>Fixed header</header>
${Array.from({ length: 40 }, (_, i) => `<div class="row">Row ${i}</div>`).join("")}</body></html>`;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

(async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(PAGE);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "fps-"));
  const ctx = await chromium.launchPersistentContext(userDir, {
    headless: true, channel: "chromium",
    viewport: { width: 1000, height: 700 },
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
  try {
    let [sw] = ctx.serviceWorkers();
    if (!sw) sw = await ctx.waitForEvent("serviceworker");
    const page = await ctx.newPage();
    await page.goto(url);
    await page.bringToFront();
    await page.evaluate(() => window.scrollTo(0, 400));

    const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0].id, url);
    const waitTerminal = async (ms = 60000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const s = await sw.evaluate(() => ({ phase: lastState.phase, message: lastState.message, running: !!job }));
        if (!s.running && ["done", "error", "cancelled"].includes(s.phase)) return s;
        await new Promise((r) => setTimeout(r, 200));
      }
      return { phase: "timeout" };
    };
    const pageClean = () =>
      page.evaluate(() => ({
        styles: !!document.getElementById("__fps-style") || !!document.getElementById("__fps-nohover"),
        hidden: getComputedStyle(document.querySelector("header")).visibility,
        overlay: !!document.querySelector('[style*="2147483647"]'),
        y: window.scrollY,
      }));
    const startCapture = (opts) =>
      sw.evaluate(
        async ([id, o]) => {
          return begin(o.mode, () => chrome.tabs.get(id), async () => o);
        },
        [tabId, opts]
      );

    // 1. Full capture completes and restores the page.
    let r = await startCapture({ mode: "full", after: "preview" });
    check("full: start accepted with jobId", r && r.ok && typeof r.jobId === "string", JSON.stringify(r));
    let s = await waitTerminal();
    check("full: completes", s.phase === "done", JSON.stringify(s));
    let c = await pageClean();
    check("full: page restored", !c.styles && c.hidden === "visible" && c.y === 400, JSON.stringify(c));
    // close any preview tabs opened
    for (const p of ctx.pages()) if (p.url().startsWith("chrome-extension://")) await p.close();
    await page.bringToFront();

    // 2. Cancel immediately after start (the "starting" window).
    r = await startCapture({ mode: "full" });
    await sw.evaluate(() => cancel());
    s = await waitTerminal();
    check("full: cancel during starting -> cancelled", s.phase === "cancelled", JSON.stringify(s));
    c = await pageClean();
    check("full: page clean after early cancel", !c.styles && c.hidden === "visible" && c.y === 400, JSON.stringify(c));

    // 3. A cancel with a foreign jobId is ignored.
    r = await startCapture({ mode: "full" });
    const ignored = await sw.evaluate(() => {
      const before = job && job.cancelled;
      // Route through the real message handler logic if exposed; else call cancel with a wrong id.
      return { before, id: job && job.id };
    });
    await sw.evaluate(() => (typeof handleCancel === "function" ? handleCancel({ jobId: "not-this-job" }, {}) : null));
    let stillRunning = await sw.evaluate(() => !!job && !job.cancelled);
    check("cancel: foreign jobId ignored", stillRunning, JSON.stringify(ignored));
    await new Promise((r) => setTimeout(r, 300)); // let the tab resolve
    await sw.evaluate(() => handleCancel({ jobId: job.id }, { tab: { id: 999999 } }));
    stillRunning = await sw.evaluate(() => !!job && !job.cancelled);
    check("cancel: page cancel from another tab ignored", stillRunning);
    await sw.evaluate((id) => handleCancel({}, { tab: { id } }), tabId);
    stillRunning = await sw.evaluate(() => !!job && !job.cancelled);
    check("cancel: page cancel without jobId ignored", stillRunning);
    await sw.evaluate(() => cancel());
    s = await waitTerminal();
    check("cancel: own cancel works", s.phase === "cancelled", JSON.stringify(s));

    // 4. Selection cancelled right away never leaves an overlay.
    r = await startCapture({ mode: "selection" });
    await sw.evaluate(() => cancel());
    s = await waitTerminal();
    await new Promise((r) => setTimeout(r, 800));
    c = await pageClean();
    check("selection: early cancel -> cancelled", s.phase === "cancelled", JSON.stringify(s));
    check("selection: no overlay left", !c.overlay, JSON.stringify(c));

    // 5. A leftover session from an interrupted capture is cleaned by the next (visible) run.
    await sw.evaluate(async (id) => {
      await chrome.scripting.executeScript({ target: { tabId: id }, func: pagePrepScroll, args: [false, "stale-gen"] });
      await chrome.scripting.executeScript({
        target: { tabId: id },
        func: pageScrollTo,
        args: [700, { preHide: false, hideFixed: true, settle: 0, gen: "stale-gen" }],
      });
    }, tabId);
    c = await pageClean();
    check("leftover: simulated stale session is dirty", c.styles && c.hidden === "hidden", JSON.stringify(c));
    r = await startCapture({ mode: "visible", after: "preview" });
    s = await waitTerminal();
    c = await pageClean();
    check("leftover: visible capture done", s.phase === "done", JSON.stringify(s));
    check("leftover: cleaned before visible capture", !c.styles && c.hidden === "visible" && c.y === 400, JSON.stringify(c));
    for (const p of ctx.pages()) if (p.url().startsWith("chrome-extension://")) await p.close();
    await page.bringToFront();

    // 6. Orphan recovery: a persisted running state with no job becomes an error.
    const rec = await sw.evaluate(async (id) => {
      await chrome.storage.session.set({ lastState: { phase: "capturing", percent: 40, jobId: "dead", tabId: id, at: Date.now() } });
      if (typeof recoverOrphanedJob !== "function") return { skipped: true, names: Object.keys(self).filter((k) => /recover/i.test(k)) };
      await recoverOrphanedJob();
      return (await chrome.storage.session.get("lastState")).lastState;
    }, tabId);
    check("recovery: orphaned running state -> error", rec.skipped ? false : rec.phase === "error", JSON.stringify(rec));

    // 6b. Stop mid-capture: stopping flag broadcast, ends done with partial note.
    r = await startCapture({ mode: "full", after: "preview" });
    for (let i = 0; i < 100; i++) {
      const ph = await sw.evaluate(() => job && job.phase);
      if (ph === "capturing" && (await sw.evaluate(() => lastState.percent > 10))) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    // Popup opened mid-capture shows the running job with Cancel visible.
    const extId0 = new URL(sw.url()).host;
    const popP = ctx.waitForEvent("page");
    await sw.evaluate((u) => chrome.windows.create({ url: u, type: "popup", width: 360, height: 500 }), `chrome-extension://${extId0}/popup.html`);
    const pop = await popP;
    await pop.waitForLoadState();
    await pop.waitForTimeout(500);
    const mid = await pop.evaluate(() => ({ cancelHidden: document.getElementById("cancel").hidden, btn: document.getElementById("capture").textContent }));
    check("popup mid-capture: Cancel visible, Stop offered", !mid.cancelHidden && /Stop/.test(mid.btn), JSON.stringify(mid));
    await pop.click("#capture");
    await pop.waitForTimeout(300);
    const after = await pop.evaluate(() => ({ btn: document.getElementById("capture").textContent, disabled: document.getElementById("capture").disabled }));
    check("popup: Stop shows Stopping… disabled", /Stopping/.test(after.btn) && after.disabled, JSON.stringify(after));
    s = await waitTerminal();
    const msg = await sw.evaluate(() => lastState.message || "");
    check("stop: ends done", s.phase === "done", JSON.stringify(s));
    await pop.close();
    for (const p of ctx.pages()) if (p.url().startsWith("chrome-extension://")) await p.close();
    await page.bringToFront();
    c = await pageClean();
    check("stop: page restored", !c.styles && c.hidden === "visible" && c.y === 400, JSON.stringify(c));

    // ---- Round-2 regressions -------------------------------------------------
    const clearDb = () =>
      sw.evaluate(() =>
        fpsTx("readwrite", async (store) => {
          for (const r of await fpsReq(store.getAll())) store.delete(r.id);
        })
      );
    const dbIds = () => sw.evaluate(() => fpsTx("readonly", (store) => fpsReq(store.getAllKeys())));
    const seed = (n, prefix) =>
      sw.evaluate(
        async ([n, prefix]) => {
          for (let i = 0; i < n; i++) {
            await fpsPutCapture({ id: `${prefix}${i}`, blob: new Blob(["x"], { type: "image/png" }), filename: "x.png", width: 1, height: 1, url: "", title: "", notes: [], createdAt: 1000 + i });
          }
        },
        [n, prefix]
      );

    // R1. A capture cancelled right after it was stored must not evict an older good one.
    await clearDb();
    await seed(5, "keep");
    await sw.evaluate(() => {
      self.__origPut = fpsPutCapture;
      fpsPutCapture = async (rec) => {
        await self.__origPut(rec);
        if (job) cancel(job.id);
      };
    });
    await startCapture({ mode: "visible", after: "preview" });
    s = await waitTerminal();
    await sw.evaluate(() => { fpsPutCapture = self.__origPut; });
    let ids = await dbIds();
    check("cancel after store: ends cancelled", s.phase === "cancelled", JSON.stringify(s));
    check("cancel after store: no older capture evicted, new one deleted", ids.length === 5 && ids.every((i) => i.startsWith("keep")), JSON.stringify(ids));
    for (const p of ctx.pages()) if (p.url().startsWith("chrome-extension://")) await p.close();
    await page.bringToFront();

    // R2. Once handed over, a cancel is refused and the job ends done.
    await clearDb();
    await sw.evaluate(() => {
      self.__origOpen = openPreview;
      openPreview = async (...a) => {
        self.__lateCancel = handleCancel({}, undefined);
        return self.__origOpen(...a);
      };
    });
    await startCapture({ mode: "visible", after: "preview" });
    s = await waitTerminal();
    const late = await sw.evaluate(() => { openPreview = self.__origOpen; return self.__lateCancel; });
    check("late cancel: refused once committed", late && late.ok === false, JSON.stringify(late));
    check("late cancel: job still ends done", s.phase === "done", JSON.stringify(s));
    for (const p of ctx.pages()) if (p.url().startsWith("chrome-extension://")) await p.close();
    await page.bringToFront();

    // R3. A page-setup call that arrives after its generation was restored installs nothing.
    await sw.evaluate(async (id) => {
      const run = (func, args) => chrome.scripting.executeScript({ target: { tabId: id }, func, args });
      await run(pageRestoreScroll, ["late-gen"]);
      self.__lateSetup = (await run(pagePrepScroll, [false, "late-gen"]))[0].result;
    }, tabId);
    c = await pageClean();
    const lateSetup = await sw.evaluate(() => self.__lateSetup);
    check("late setup: dead generation installs nothing", lateSetup === null && !c.styles && c.hidden === "visible", JSON.stringify({ lateSetup, c }));

    // R4. Stop is refused unless a full capture is actually scrolling.
    await startCapture({ mode: "full" });
    const stopEarly = await sw.evaluate(() => handleStop({}, undefined));
    check("stop: refused before scrolling starts", stopEarly && stopEarly.ok === false, JSON.stringify(stopEarly));
    await sw.evaluate(() => cancel());
    await waitTerminal();

    // R5. Recovery deletes a record stored by the orphaned job.
    await clearDb();
    await seed(1, "orph");
    await sw.evaluate(async (id) => {
      await chrome.storage.session.set({ lastState: { phase: "saving", percent: 95, jobId: "dead2", storedId: "orph0", tabId: id, at: Date.now(), seq: Date.now() } });
      await recoverOrphanedJob();
    }, tabId);
    ids = await dbIds();
    check("recovery: orphaned job's stored record deleted", ids.length === 0, JSON.stringify(ids));

    // R6. States carry a monotonic seq.
    const seqs = await sw.evaluate(() => {
      setState({ phase: "idle" });
      const a = lastState.seq;
      setState({ phase: "idle" });
      return [a, lastState.seq];
    });
    check("state: seq is monotonic", typeof seqs[0] === "number" && seqs[1] > seqs[0], JSON.stringify(seqs));

    // R7. Viewer: a record whose bytes aren't an image shows an error, not "Loading…" forever.
    await clearDb();
    await sw.evaluate(() => fpsPutCapture({ id: "bad", blob: new Blob(["not an image"], { type: "image/png" }), filename: "bad.png", width: 1, height: 1, url: "", title: "", notes: [], createdAt: Date.now() }));
    const extIdV = new URL(sw.url()).host;
    const viewer = await ctx.newPage();
    await viewer.goto(`chrome-extension://${extIdV}/viewer.html?id=bad`);
    await viewer.waitForTimeout(1200);
    const v = await viewer.evaluate(() => ({
      meta: document.getElementById("meta").textContent,
      empty: document.getElementById("empty").textContent,
      copyDisabled: document.getElementById("copy").disabled,
      dlDisabled: document.getElementById("download").disabled,
    }));
    check("viewer: undecodable image -> error state", v.meta !== "Loading…" && v.copyDisabled && v.dlDisabled, JSON.stringify(v));
    await viewer.goto(`chrome-extension://${extIdV}/viewer.html?id=does-not-exist`);
    await viewer.waitForTimeout(600);
    const vm = await viewer.evaluate(() => document.getElementById("empty").textContent);
    check("viewer: missing record -> message", /no longer available/.test(vm), vm);
    await viewer.close();
    await clearDb();

    // ---- Round-3 regressions (found by the empirical fuzz/observation runs) ----
    // E1. A live error must stay visible in an open popup (it used to be erased
    // within ~40 ms when ERROR_SEEN beat the popup's own GET_STATUS refresh).
    await clearDb();
    const popE = ctx.waitForEvent("page");
    await sw.evaluate((u) => chrome.windows.create({ url: u, type: "popup", width: 360, height: 500 }), `chrome-extension://${new URL(sw.url()).host}/popup.html`);
    const popup2 = await popE;
    await popup2.waitForLoadState();
    await popup2.waitForTimeout(500);
    await sw.evaluate(() => {
      self.__origCap = captureVisible;
      captureVisible = async () => { throw new Error("injected capture failure"); };
    });
    await startCapture({ mode: "visible", after: "preview" });
    s = await waitTerminal();
    await popup2.waitForTimeout(800);
    const errText = await popup2.evaluate(() => document.getElementById("status").textContent);
    await sw.evaluate(() => { captureVisible = self.__origCap; });
    check("popup: live error stays visible", s.phase === "error" && /injected capture failure|Error/i.test(errText), JSON.stringify({ phase: s.phase, errText }));
    await popup2.close();

    // E2. Backwards clock step: five future-dated records must not make the new capture prune itself.
    await clearDb();
    await sw.evaluate(async () => {
      for (let i = 0; i < 5; i++) await fpsPutCapture({ id: `future${i}`, blob: new Blob(["x"], { type: "image/png" }), filename: "x.png", width: 1, height: 1, url: "", title: "", notes: [], createdAt: Date.now() + 3600e3 + i });
    });
    await startCapture({ mode: "visible", after: "preview" });
    s = await waitTerminal();
    ids = await dbIds();
    const fresh = ids.filter((i) => !i.startsWith("future"));
    check("clock step: new capture survives its own prune", s.phase === "done" && fresh.length === 1 && ids.length === 5, JSON.stringify({ phase: s.phase, ids }));
    for (const p of ctx.pages()) if (p.url().startsWith("chrome-extension://")) await p.close();
    await page.bringToFront();

    // E3. Pruning happens only after hand-over: a cancel during a slow prune is refused,
    // the job ends done, and exactly the oldest record is evicted (none before that point).
    await clearDb();
    await seed(5, "keep");
    await sw.evaluate(() => {
      self.__origPrune = fpsPruneCaptures;
      self.__pruneCalls = 0;
      fpsPruneCaptures = async (...a) => {
        self.__pruneCalls++;
        await new Promise((r) => setTimeout(r, 600));
        return self.__origPrune(...a);
      };
    });
    await startCapture({ mode: "visible", after: "preview" });
    for (let i = 0; i < 200 && !(await sw.evaluate(() => self.__pruneCalls)); i++) await new Promise((r) => setTimeout(r, 30));
    const duringPrune = await sw.evaluate(() => handleCancel({}, undefined));
    s = await waitTerminal();
    await sw.evaluate(() => { fpsPruneCaptures = self.__origPrune; });
    ids = await dbIds();
    check("prune window: cancel refused after hand-over", duringPrune.ok === false && s.phase === "done", JSON.stringify({ duringPrune, phase: s.phase }));
    check("prune window: only the oldest evicted", ids.length === 5 && !ids.includes("keep0") && ["keep1", "keep2", "keep3", "keep4"].every((k) => ids.includes(k)), JSON.stringify(ids));
    for (const p of ctx.pages()) if (p.url().startsWith("chrome-extension://")) await p.close();
    await page.bringToFront();
    await clearDb();

    // 7. Popup renders from background state.
    const popup = await ctx.newPage();
    const extId = new URL(sw.url()).host;
    await popup.goto(`chrome-extension://${extId}/popup.html`);
    await popup.waitForTimeout(800);
    const p = await popup.evaluate(() => ({ btn: document.getElementById("capture").textContent, disabled: document.getElementById("capture").disabled }));
    check("popup: loads and settles", typeof p.btn === "string" && p.btn.length > 0, JSON.stringify(p));
    const errs = [];
    popup.on("pageerror", (e) => errs.push(String(e)));
    await popup.reload();
    await popup.waitForTimeout(800);
    check("popup: no page errors", errs.length === 0, errs.join(" | "));
  } catch (e) {
    check("harness", false, String(e && e.stack || e));
  } finally {
    await ctx.close();
    server.close();
    const failed = results.filter((x) => !x.ok).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    process.exit(failed ? 1 : 0);
  }
})();
