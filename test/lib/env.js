// Shared Playwright harness: launches Chromium with the unpacked extension in
// <extDir>, serves a tall test page with a fixed header, and exposes black-box
// helpers (chrome.runtime messages from an extension page, DOM, storage, IDB).
// Works against any version of the extension (including the original code).
const { chromium } = require("playwright");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TERMINAL = ["done", "error", "cancelled"];

class Assertion extends Error {}

function pageHtml(rows) {
  return `<!doctype html><html><head><style>
body{margin:0;font:16px sans-serif} header{position:fixed;top:0;left:0;right:0;height:50px;background:#36c;color:#fff}
.row{height:300px;border-bottom:1px solid #ccc;padding-top:60px}</style></head><body><header>Fixed header</header>
${Array.from({ length: rows }, (_, i) => `<div class="row">Row ${i}</div>`).join("")}</body></html>`;
}

async function launch(extDir, { rows = 12, tag = "fps" } = {}) {
  extDir = path.resolve(extDir);
  const server = http.createServer((q, r) => {
    r.writeHead(200, { "content-type": "text/html" });
    r.end(pageHtml(rows));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), `${tag}-`));
  const ctx = await chromium.launchPersistentContext(userDir, {
    headless: true,
    channel: "chromium",
    viewport: { width: 1000, height: 700 },
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
  let [sw0] = ctx.serviceWorkers();
  if (!sw0) sw0 = await ctx.waitForEvent("serviceworker");
  const extId = new URL(sw0.url()).host;
  const page = await ctx.newPage();
  await page.goto(url);
  const env = { ctx, page, url, extId, extDir, server, sleep, userDir };

  env.sw = async () => {
    let cur = ctx.serviceWorkers().find((w) => w.url().startsWith(`chrome-extension://${extId}/`));
    if (!cur) cur = await ctx.waitForEvent("serviceworker", { timeout: 15000 });
    return cur;
  };
  env.swEval = async (fn, arg) => (await env.sw()).evaluate(fn, arg);
  env.tabId = async () => env.swEval(async (u) => (await chrome.tabs.query({ url: u }))[0].id, url);

  // The bridge: an extension page (viewer.html without an id) that stays open
  // in the background and sends messages as the extension.
  env.bridge = null;
  env.openBridge = async () => {
    if (env.bridge && !env.bridge.isClosed()) return env.bridge;
    env.bridge = await ctx.newPage();
    await env.bridge.goto(`chrome-extension://${extId}/viewer.html`);
    return env.bridge;
  };
  env.frontPage = null;
  env.front = async () => {
    await (env.frontPage || page).bringToFront();
  };
  env.send = async (msg) => {
    const b = await env.openBridge();
    await env.front();
    return b.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  };
  // Fire-and-forget variant: returns a promise for the reply, without waiting.
  env.sendNoWait = async (msg) => {
    const b = await env.openBridge();
    await env.front();
    await b.evaluate((m) => { window.__p = chrome.runtime.sendMessage(m).then((r) => r, (e) => ({ err: String(e) })); }, msg);
  };
  // Sends several messages in the same tick (no gap between them); resolves to the replies.
  env.sendBurst = async (msgs) => {
    const b = await env.openBridge();
    await env.front();
    return b.evaluate((ms) => Promise.all(ms.map((m) => chrome.runtime.sendMessage(m))), msgs);
  };
  env.status = async () => env.send({ type: "GET_STATUS" });
  env.start = async (options) => env.send({ type: "START_CAPTURE", options });
  // Cancel through the message API. On the intermediate commit that refused
  // extension-page senders carrying a tab (B11) the cancel is retried through
  // the worker's own function so unrelated tests don't inherit that bug.
  env.cancel = async (jobId) => {
    const r = await env.send({ type: "CANCEL_CAPTURE", ...(jobId ? { jobId } : {}) });
    if (r && r.ok === false) {
      const st = await env.status();
      if (st && st.running && !(await env.swEval(() => typeof job !== "undefined" && job && job.committed))) {
        env.b11Fallback = true;
        await env.swEval(() => cancel());
      }
    }
    return r;
  };
  // Cancel exactly as the real popup sends it: from an extension page WITHOUT a
  // tab (the bridge page has one, which the intermediate commit refused).
  env.cancelAsPopup = async (jobId) =>
    env.swEval((jobId) => (typeof handleCancel === "function" ? handleCancel({ jobId }, { id: chrome.runtime.id }) : (cancel(), { ok: true })), jobId || undefined);
  env.stop = async (jobId) => env.send({ type: "STOP_CAPTURE", ...(jobId ? { jobId } : {}) });
  env.waitTerminal = async (ms = 60000) => {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) {
      try {
        last = await env.status();
      } catch (_) {}
      if (last && !last.running && last.state && TERMINAL.includes(last.state.phase)) return last.state;
      await sleep(150);
    }
    return { phase: "timeout", last };
  };
  env.waitFor = async (fn, ms = 15000, step = 80) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try {
        const v = await fn();
        if (v) return v;
      } catch (_) {}
      await sleep(step);
    }
    return null;
  };
  env.pageState = async () =>
    page.evaluate(() => ({
      styles: !!document.getElementById("__fps-style") || !!document.getElementById("__fps-nohover"),
      hidden: getComputedStyle(document.querySelector("header")).visibility,
      overlays: document.querySelectorAll('[style*="2147483647"]').length,
      y: window.scrollY,
    }));
  env.pristine = (p) => !p.styles && p.hidden === "visible" && p.overlays === 0;
  env.dbIds = async () =>
    env.swEval(() => fpsTx("readonly", async (st) => (await fpsReq(st.getAll())).map((r) => r.id)));
  env.dbRecords = async () =>
    env.swEval(() =>
      fpsTx("readonly", async (st) =>
        (await fpsReq(st.getAll())).map((r) => ({ id: r.id, createdAt: r.createdAt }))
      )
    );
  env.putRecord = async (id, createdAt) =>
    env.swEval(
      ([id, createdAt]) =>
        fpsPutCapture({
          id, blob: new Blob(["x"], { type: "image/png" }), filename: "x.png", width: 1, height: 1,
          url: "", title: "", notes: [], createdAt,
        }),
      [id, createdAt]
    );
  env.closeExtPages = async () => {
    for (const p of ctx.pages()) {
      if (p !== page && p !== env.bridge && p.url().startsWith("chrome-extension://")) await p.close().catch(() => {});
    }
  };
  env.killWorker = async () => {
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("ServiceWorker.enable");
    await cdp.send("ServiceWorker.stopAllWorkers");
    await sleep(800);
    await cdp.detach().catch(() => {});
  };
  env.reset = async () => {
    await env.openBridge();
    await env.front();
    for (let i = 0; i < 40; i++) {
      let st;
      try { st = await env.status(); } catch (_) { st = null; }
      if (st && !st.running) break;
      try { await env.cancel(); } catch (_) {}
      await sleep(400);
    }
    await sleep(300);
    await env.closeExtPages();
    for (const p of ctx.pages()) if (p !== page && p !== env.bridge && !p.url().startsWith("chrome-extension://")) await p.close().catch(() => {});
    await page.reload();
    await page.evaluate(() => window.scrollTo(0, 400));
    await env.front();
    await env.swEval(async () => {
      await fpsTx("readwrite", async (store) => { for (const r of await fpsReq(store.getAll())) store.delete(r.id); });
    });
    env.b11Fallback = false;
    env.frontPage = null;
    await env.swEval(() => { self.__faults = {}; self.__events = {}; });
  };
  env.close = async () => {
    await ctx.close().catch(() => {});
    server.close();
    try { fs.rmSync(userDir, { recursive: true, force: true }); } catch (_) {}
  };
  env.faults = async (f) => {
    await installFaults(env);
    await env.swEval((f) => { self.__faults = f; self.__events = {}; }, f);
  };
  env.events = async () => env.swEval(() => self.__events || {});
  await env.openBridge();
  await env.front();
  await page.evaluate(() => window.scrollTo(0, 400));
  return env;
}

function assert(cond, msg) {
  if (!cond) throw new Assertion(msg || "assertion failed");
}

module.exports = { launch, sleep, assert, Assertion, TERMINAL, pageHtml };

// ---- white-box fault injection (service-worker globals; any version) -------
// Installs wrappers once per worker lifetime; behaviour is driven by
// self.__faults = { putAfter: ms, pruneAfter: ms, previewDelay: ms,
// base64Throw: bool, base64Delay: ms, ... } and self.__events (flags).
async function installFaults(env) {
  const sw = await env.sw();
  await sw.evaluate(() => {
    if (self.__faultsInstalled) return;
    self.__faultsInstalled = true;
    self.__faults = {};
    self.__events = {};
    const sl = (ms) => new Promise((r) => setTimeout(r, ms));
    const take = (k) => {
      const v = self.__faults[k];
      if (v) { if (typeof v === "number" && v < 0) return false; }
      return v;
    };
    const op = fpsPutCapture;
    fpsPutCapture = async (rec) => {
      const r = await op(rec);
      self.__events.put = true;
      const d = take("putAfter");
      if (d) await sl(d);
      return r;
    };
    const opr = fpsPruneCaptures;
    fpsPruneCaptures = async (...a) => {
      self.__events.pruneStart = true;
      const db = take("pruneBefore");
      if (db) await sl(db);
      const r = await opr(...a);
      self.__events.pruneDone = true;
      const d = take("pruneAfter");
      if (d) await sl(d);
      return r;
    };
    const opv = openPreview;
    openPreview = async (...a) => {
      self.__events.preview = true;
      const d = take("previewDelay");
      if (d) await sl(d);
      return opv(...a);
    };
    if (typeof execRaw === "function") {
      const oxr = execRaw;
      execRaw = async (tgt, func, args, timeout) => {
        if (func === pageRestoreScroll && take("restoreFail")) {
          self.__faults.restoreFail--;
          throw new Error("injected restore failure");
        }
        return oxr(tgt, func, args, timeout);
      };
    }
    if (typeof escAllFrames === "function") {
      const oe = escAllFrames;
      escAllFrames = async (tabId, on, ...rest) => {
        if (on) {
          self.__events.esc = true;
          const d = take("escDelay");
          if (d) await sl(d);
        }
        return oe(tabId, on, ...rest);
      };
    }
    if (typeof blobToBase64 === "function") {
      const ob = blobToBase64;
      blobToBase64 = async (...a) => {
        self.__events.base64 = true;
        const d = take("base64Delay");
        if (d) await sl(d);
        if (take("base64Throw")) throw new Error("injected base64 failure");
        return ob(...a);
      };
    }
  });
}
module.exports.installFaults = installFaults;
