// Page-side bugs P1-P9. Several drive the injected page functions directly
// (pagePrepScroll, pageScrollTo, ...) from the worker: whitebox, but those
// names exist in every version.
const { sleep } = require("../../lib/env");

// Run a worker-global page function (or an inline one) in a tab.
const inject = (env, fnName, args = [], opts = {}) =>
  env.swEval(
    async ([name, args, o]) => {
      const tabs = await chrome.tabs.query({ url: o.url });
      const r = await chrome.scripting.executeScript({ target: { tabId: tabs[0].id, allFrames: !!o.allFrames }, func: self[name], args });
      return o.allFrames ? r.map((x) => x.result) : r[0].result;
    },
    [fnName, args, { url: env.url, allFrames: opts.allFrames }]
  );
// Inline snippets run in the page's isolated world via the bridge page (the
// worker's CSP forbids eval, the bridge's evaluate() is not subject to it).
const snippet = async (env, name) => {
  const tid = await env.tabId();
  const b = await env.openBridge();
  return b.evaluate(
    ([name, tid]) => {
      const fns = {
        setTopScroll: () => { window.__fpsTopScroll = { x: 0, y: 400 }; window.scrollTo(0, 1500); },
        endSelection: () => { window.dispatchEvent(new Event("__fps_cancel_selection")); window.dispatchEvent(new Event("__fps_remove_overlay")); },
      };
      return chrome.scripting.executeScript({ target: { tabId: tid }, func: fns[name] }).then((r) => r[0].result);
    },
    [name, tid]
  );
};
const headerVis = (env) => env.page.evaluate(() => getComputedStyle(document.querySelector("header")).visibility);
const SO = { preHide: true, hideFixed: true, settle: 20 };

module.exports = [
  {
    id: "P1", title: "re-running page setup over an existing session loses what it must undo (fixed header stays hidden)",
    async run(env, t) {
      await inject(env, "pagePrepScroll", [false, "g1"]);
      await inject(env, "pageScrollTo", [0, { ...SO, gen: "g1" }]);
      await inject(env, "pageScrollTo", [500, { ...SO, gen: "g1" }]);
      t.eq(await headerVis(env), "hidden", "precondition: header not hidden by the first session");
      await inject(env, "pagePrepScroll", [false, "g2"]); // second setup over the first
      await inject(env, "pageRestoreScroll", ["g2"]);
      t.eq(await headerVis(env), "visible", "header stuck hidden after restoring the second session");
    },
  },
  {
    id: "P2", title: "pageScrollTo with no session hides elements with no undo",
    async run(env, t) {
      await inject(env, "pageScrollTo", [500, { ...SO, gen: null }]).catch(() => {});
      await inject(env, "pageScrollTo", [500, { ...SO, gen: "ghost" }]).catch(() => {});
      t.eq(await headerVis(env), "visible", "pageScrollTo without a session hid the header");
    },
  },
  {
    id: "P3", title: "leftover top-scroll (from pageAnalyzeTop) is not restored",
    async run(env, t) {
      await snippet(env, "setTopScroll");
      await sleep(100);
      // Whatever a version calls its restore entry point, one of these must put the page back.
      await inject(env, "pageRestoreScroll", ["leftover"]).catch(() => {});
      const y = await env.page.evaluate(() => window.scrollY);
      t.eq(Math.round(y), 400, "scroll position not restored after restore with no session");
    },
  },
  {
    id: "P4", title: "cleanup only in frame 0 / only for full captures (visible and selection never clean a leftover locked page)",
    timeout: 120000,
    async run(env, t) {
      for (const mode of ["visible", "selection"]) {
        await env.reset();
        await env.page.evaluate(() => {
          const f = document.createElement("iframe");
          f.id = "kid";
          f.srcdoc = '<div id="fx" style="position:fixed;top:0;left:0;width:80px;height:30px;background:red">kid</div><div style="height:2000px"></div>';
          f.style.cssText = "width:300px;height:200px;position:absolute;top:100px;left:100px";
          document.body.append(f);
        });
        await sleep(400);
        // Leave a locked page behind in the top frame and in the child frame.
        await inject(env, "pagePrepScroll", [false, "old"], { allFrames: true });
        await inject(env, "pageScrollTo", [500, { ...SO, gen: "old" }], { allFrames: true });
        const kidBefore = await env.page.evaluate(() => getComputedStyle(document.getElementById("kid").contentDocument.getElementById("fx")).visibility);
        t.eq(await headerVis(env), "hidden", `${mode}: precondition (top header)`);
        await env.start({ mode, after: "preview" });
        if (mode === "selection") {
          await env.waitFor(async () => (await env.page.evaluate(() => document.querySelectorAll('[style*="2147483647"]').length)) > 0, 8000, 50);
          await env.cancelAsPopup();
        }
        await env.waitTerminal();
        await sleep(500);
        const top = await headerVis(env);
        const kid = await env.page.evaluate(() => getComputedStyle(document.getElementById("kid").contentDocument.getElementById("fx")).visibility);
        t.eq(top, "visible", `${mode}: leftover top-frame lock not cleaned`);
        t.ok(kid === "visible" || kidBefore === "visible", `${mode}: leftover child-frame lock not cleaned`);
      }
    },
  },
  {
    id: "P5", title: "Esc listener left in one tab cancels another tab's capture / sends no job id",
    timeout: 120000,
    async run(env, t) {
      const B = await env.ctx.newPage();
      await B.goto(env.url);
      try {
        // Tab A (env.page) keeps an Esc listener from some earlier capture.
        await inject(env, "pageEsc", [true, "stale-job"]);
        env.frontPage = B;
        await B.bringToFront();
        await env.start({ mode: "full", after: "preview" });
        await sleep(600);
        await env.page.evaluate(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
        await sleep(300);
        const fin = await env.waitTerminal();
        t.eq(fin.phase, "done", `Esc in an unrelated tab ended the capture as ${fin.phase}`);
      } finally {
        env.frontPage = null;
        await B.close().catch(() => {});
        await env.front();
      }
    },
  },
  {
    id: "P6", title: "a second selection stacks a second overlay",
    async run(env, t) {
      const tid = await env.tabId();
      const fire = () =>
        env.swEval((tid) => { self.__selP = chrome.scripting.executeScript({ target: { tabId: tid }, func: pageSelectRegion, args: [60000] }).catch(() => {}); }, tid);
      await fire();
      await env.waitFor(async () => (await env.pageState()).overlays > 0, 5000, 30);
      await fire();
      await sleep(600);
      const n = (await env.pageState()).overlays;
      await snippet(env, "endSelection");
      t.eq(n, 1, `${n} selection overlays after starting two selections`);
    },
  },
  {
    id: "P7", title: "late-arriving page setup after restore installs scroll/pointer blockers",
    async run(env, t) {
      await inject(env, "pageRestoreScroll", ["late"]); // job gave up first...
      await inject(env, "pagePrepScroll", [false, "late"]).catch(() => {}); // ...then its queued setup arrives
      const p = await env.pageState();
      const blocked = await env.page.evaluate(() => {
        // A wheel event on a locked page is preventDefault()ed by the session.
        const e = new WheelEvent("wheel", { deltaY: 100, cancelable: true, bubbles: true });
        window.dispatchEvent(e);
        return e.defaultPrevented;
      });
      t.ok(!p.styles && !blocked, `late setup installed blockers (styles=${p.styles}, wheelBlocked=${blocked})`);
    },
  },
  {
    id: "P8", title: "failed restore is ignored (no retry), leaving the page locked", whitebox: "fault injection (pageRestoreScroll fails repeatedly)",
    timeout: 120000,
    async run(env, t) {
      await env.faults({ restoreFail: 4 });
      await env.start({ mode: "full", after: "preview" });
      await env.waitTerminal();
      await sleep(800);
      const p = await env.pageState();
      t.ok(env.pristine(p), `page left locked after a failed restore: ${JSON.stringify(p)}`);
    },
  },
  {
    id: "P9", title: "selection overlay 4 s backstop timer expires before a slow capture", whitebox: "fault injection (slow captureVisible)",
    timeout: 120000,
    async run(env, t) {
      await env.swEval(() => {
        if (!self.__origCV) { self.__origCV = captureVisible; }
        captureVisible = async (...a) => { await new Promise((r) => setTimeout(r, 6500)); return self.__origCV(...a); };
      });
      try {
        await env.start({ mode: "selection", after: "preview" });
        await env.waitFor(async () => (await env.pageState()).overlays > 0, 8000, 30);
        await env.page.mouse.move(100, 200);
        await env.page.mouse.down();
        await env.page.mouse.move(400, 450, { steps: 4 });
        await env.page.mouse.up();
        await sleep(5200);
        const ov = (await env.pageState()).overlays;
        t.ok(ov > 0, "overlay gone 5.2 s after the selection although the capture hadn't happened yet");
        await env.waitTerminal();
      } finally {
        await env.swEval(() => { if (self.__origCV) captureVisible = self.__origCV; });
      }
    },
  },
];
