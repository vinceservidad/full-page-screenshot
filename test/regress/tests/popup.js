// Popup bugs U1-U13. The real popup.html is opened in a tab (the active tab is
// kept on the test page) and driven through its DOM; the worker is real.
const { sleep } = require("../../lib/env");

async function openPopup(env, init) {
  await env.front(); // the test page, not the popup tab, must be the active tab
  const p = await env.ctx.newPage();
  await env.front();
  if (init) await p.addInitScript(init.fn, init.arg);
  await p.goto(`chrome-extension://${env.extId}/popup.html`);
  await env.front();
  return p;
}
const ui = (p) =>
  p.evaluate(() => {
    const $ = (id) => document.getElementById(id);
    return {
      text: $("capture").textContent, disabled: $("capture").disabled, action: $("capture").dataset.action,
      cancelHidden: $("cancel").hidden, status: $("status").textContent, statusClass: $("status").parentElement.className,
      previewHidden: $("openPreview").hidden, modesDisabled: Array.from(document.querySelectorAll(".modes button")).map((b) => b.disabled),
      format: $("format").value, formatDisabled: $("format").disabled,
    };
  });
const waitUi = async (env, p, pred, ms = 15000) => {
  let last;
  const ok = await env.waitFor(async () => { last = await ui(p); return pred(last); }, ms, 60);
  return ok ? last : null;
};
// Wait for a terminal state WITHOUT bringing the test page to the front (the
// preview tab opened by the capture must stay the active tab).
const quietTerminal = async (env, ms = 40000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const st = await env.bridge.evaluate(() => chrome.runtime.sendMessage({ type: "GET_STATUS" })).catch(() => null);
    if (st && !st.running && st.state && ["done", "error", "cancelled"].includes(st.state.phase)) return st.state;
    await sleep(150);
  }
  return { phase: "timeout" };
};
const inject = (env, state) =>
  env.swEval((s) => chrome.runtime.sendMessage({ type: "CAPTURE_STATE", state: s }).catch(() => {}), state);

module.exports = [
  {
    id: "U1", title: "Capture enabled before status known; Cancel hidden / button wrong during a selection",
    async run(env, t) {
      const p = await openPopup(env, {
        fn: () => {
          const o = chrome.runtime.sendMessage.bind(chrome.runtime);
          chrome.runtime.sendMessage = (m, ...a) =>
            m && m.type === "GET_STATUS" ? new Promise((r) => setTimeout(() => r(o(m, ...a)), 1500)) : o(m, ...a);
        },
      });
      await sleep(400);
      const early = await ui(p);
      t.ok(early.disabled, `Capture button enabled (${early.text}) before the first status arrived`);
      await waitUi(env, p, (u) => !u.disabled, 8000);
      // A selection in progress must show Cancel and a disabled main button.
      await env.start({ mode: "selection" });
      await env.waitFor(async () => (await env.pageState()).overlays > 0, 8000, 50);
      const p2 = await openPopup(env);
      const u = await waitUi(env, p2, (x) => x.status.length > 0 || !x.cancelHidden, 6000);
      await env.cancelAsPopup();
      t.ok(u && !u.cancelHidden, `Cancel hidden during a selection (status "${u && u.status}")`);
      t.ok(u && u.disabled, "Capture button enabled during a selection");
    },
  },
  {
    id: "U2", title: "Stop never shows 'Stopping…' (re-enabled by the next progress update)",
    timeout: 120000,
    async run(env, t) {
      await env.start({ mode: "full", after: "preview" });
      const p = await openPopup(env);
      const u = await waitUi(env, p, (x) => /stop/i.test(x.text) && !x.disabled, 25000);
      t.ok(u, "no Stop button appeared during a full capture");
      await p.click("#capture");
      const seen = await env.waitFor(async () => /stopping/i.test((await ui(p)).text), 1500, 30);
      await sleep(1500);
      const later = await ui(p);
      await env.waitTerminal();
      t.ok(seen, "'Stopping…' was never shown after clicking Stop");
      t.ok(!(later.action === "stop"), "Stop button re-enabled while the worker was still stopping");
    },
  },
  {
    id: "U3", title: "old preview link visible while a new capture is starting",
    async run(env, t) {
      await env.start({ mode: "visible", after: "download" });
      t.eq((await env.waitTerminal()).phase, "done", "setup capture");
      await env.closeExtPages(); await env.front();
      const p = await openPopup(env);
      await waitUi(env, p, (x) => !x.previewHidden, 6000);
      const r = await p.evaluate(async () => {
        const link = document.getElementById("openPreview");
        const before = !link.hidden;
        document.getElementById("capture").click();
        await new Promise((r) => setTimeout(r, 20));
        return { before, during: !link.hidden };
      });
      await env.cancelAsPopup().catch(() => {});
      await env.waitTerminal();
      t.ok(r.before, "precondition: no preview link after a finished capture");
      t.ok(!r.during, "old preview link still visible while the next capture starts");
    },
  },
  {
    id: "U4", title: "cancel during 'starting' is lost",
    async run(env, t) {
      const p = await openPopup(env);
      await waitUi(env, p, (x) => !x.disabled, 8000);
      await p.evaluate(async () => {
        document.getElementById("capture").click();
        const c = document.getElementById("cancel");
        if (!c.hidden) c.click();
      });
      const cancelShown = await p.evaluate(() => true);
      const fin = await env.waitTerminal(40000);
      t.ok(fin.phase === "cancelled", `cancel clicked while starting, but the capture ended ${fin.phase}${env.b11Fallback ? "" : ""}`);
    },
  },
  {
    id: "U5", title: "settings changed before the stored options load are overwritten",
    async run(env, t) {
      await env.swEval(() => chrome.storage.local.set({ options: { mode: "full", format: "png", after: "preview", quality: 0.92, delay: 0 } }));
      const p = await openPopup(env, {
        fn: () => {
          const g = chrome.storage.local.get.bind(chrome.storage.local);
          chrome.storage.local.get = (...a) => { const pr = g(...a); return new Promise((r) => setTimeout(() => r(pr), 1200)); };
        },
      });
      await sleep(300);
      const r = await p.evaluate(() => {
        const f = document.getElementById("format");
        const wasDisabled = f.disabled;
        if (!wasDisabled) { f.value = "jpeg"; f.dispatchEvent(new Event("change", { bubbles: true })); }
        return wasDisabled;
      });
      await sleep(1800);
      const after = await ui(p);
      t.ok(r || after.format === "jpeg", "a setting changed before load was silently overwritten (and the control was not disabled)");
    },
  },
  {
    id: "U6", title: "stale 'blocked': popup keeps the button enabled after the active tab became uncapturable (the preview tab)",
    timeout: 120000,
    async run(env, t) {
      const p = await openPopup(env);
      await waitUi(env, p, (x) => !x.disabled, 8000);
      await env.start({ mode: "visible", after: "preview" }); // the preview tab opens and becomes the active tab
      const fin = await quietTerminal(env);
      await sleep(1500);
      const u = await ui(p);
      await env.front();
      t.eq(fin.phase, "done", "setup capture");
      t.ok(u.disabled, `popup still offers Capture although the active tab is the preview page: "${u.text}" enabled, status "${u.status}"`);
    },
  },
  {
    id: "U7", title: "mode buttons clickable mid-capture",
    async run(env, t) {
      await env.start({ mode: "full", after: "preview" });
      const p = await openPopup(env);
      const u = await waitUi(env, p, (x) => !x.cancelHidden, 8000);
      await env.cancelAsPopup();
      await env.waitTerminal();
      t.ok(u, "popup never showed a running capture");
      t.ok(u.modesDisabled.every(Boolean), `mode buttons enabled mid-capture: ${JSON.stringify(u.modesDisabled)}`);
    },
  },
  {
    id: "U8", title: "done rendered red (error style) when the tab is blocked",
    async run(env, t) {
      const p = await openPopup(env);
      await waitUi(env, p, (x) => !x.disabled, 8000);
      await env.start({ mode: "visible", after: "preview" });
      const fin = await quietTerminal(env);
      await sleep(1500);
      const u = await ui(p);
      await env.front();
      t.eq(fin.phase, "done");
      t.ok(/✓|Opened/.test(u.status), `popup does not show the finished capture: "${u.status}"`);
      t.ok(!/\berr\b/.test(u.statusClass), `finished capture rendered as an error: class "${u.statusClass}", text "${u.status}"`);
    },
  },
  {
    id: "U9", title: "popup orders states by wall clock: freezes after a backwards clock step",
    async run(env, t) {
      await env.start({ mode: "visible", after: "preview" });
      await env.waitTerminal();
      await env.closeExtPages(); await env.front();
      const p = await openPopup(env);
      await waitUi(env, p, (x) => /✓|Opened/.test(x.status), 6000);
      const st = (await env.status()).state;
      // A newer state (higher seq) whose wall-clock time is an hour earlier.
      await inject(env, { ...st, phase: "capturing", mode: "full", jobId: "clockjob", percent: 20, seq: (st.seq || 0) + 5, at: (st.at || Date.now()) - 3600000, message: undefined });
      const u = await waitUi(env, p, (x) => /Capturing|Stop/i.test(x.status + x.text), 3000);
      t.ok(u, "popup ignored a newer state because its timestamp was older (clock stepped back)");
      await inject(env, { ...st, phase: "cancelled", jobId: "clockjob", seq: (st.seq || 0) + 6, at: (st.at || Date.now()) - 3600000 });
    },
  },
  {
    id: "U10", title: "a live error is erased from the open popup within ~40 ms",
    async run(env, t) {
      const p = await openPopup(env);
      await waitUi(env, p, (x) => !x.disabled, 8000);
      await env.faults({ base64Throw: true });
      await env.start({ mode: "visible", after: "download" });
      await env.waitTerminal();
      await sleep(1500);
      const u = await ui(p);
      t.ok(/error/i.test(u.status), `error vanished from the popup: status "${u.status}"`);
    },
  },
  {
    id: "U11", title: "a restarted worker's lower seq is dropped (no epoch)",
    async run(env, t) {
      await env.start({ mode: "visible", after: "preview" });
      await env.waitTerminal();
      await env.closeExtPages(); await env.front();
      const p = await openPopup(env);
      await waitUi(env, p, (x) => /✓|Opened/.test(x.status), 6000);
      const st = (await env.status()).state;
      // What a freshly started worker sends: new epoch, counters restarted low.
      await inject(env, { phase: "capturing", mode: "full", jobId: "newworker", percent: 10, seq: 1, at: Date.now() + 1, epoch: "restarted-" + Date.now() });
      const u = await waitUi(env, p, (x) => /Capturing|Stop/i.test(x.status + x.text), 3000);
      t.ok(u, "state from a restarted worker (new epoch, lower seq) was dropped");
      await inject(env, { phase: "cancelled", mode: "full", jobId: "newworker", seq: 2, at: Date.now() + 2, epoch: "restarted-x" });
    },
  },
  {
    id: "U12", title: "failed Stop/Cancel send leaves 'Stopping…' stuck",
    timeout: 120000,
    async run(env, t) {
      await env.start({ mode: "full", after: "preview" });
      const p = await openPopup(env, {
        fn: () => {
          const o = chrome.runtime.sendMessage.bind(chrome.runtime);
          chrome.runtime.sendMessage = (m, ...a) =>
            m && (m.type === "STOP_CAPTURE" || m.type === "CANCEL_CAPTURE") ? Promise.reject(new Error("injected send failure")) : o(m, ...a);
        },
      });
      const u = await waitUi(env, p, (x) => /stop/i.test(x.text) && !x.disabled, 25000);
      t.ok(u, "no Stop button appeared");
      await p.click("#capture");
      await sleep(1200);
      const later = await ui(p);
      await env.waitTerminal();
      t.ok(!/stopping/i.test(later.text + later.status) || later.action === "stop", `popup stuck on "${later.text}" after the Stop message failed`);
    },
  },
  {
    id: "U13", title: "no 'unreachable / Retry' when GET_STATUS never answers",
    async run(env, t) {
      const p = await openPopup(env, {
        fn: () => {
          const o = chrome.runtime.sendMessage.bind(chrome.runtime);
          chrome.runtime.sendMessage = (m, ...a) => (m && m.type === "GET_STATUS" ? new Promise(() => {}) : o(m, ...a));
        },
      });
      const u = await waitUi(env, p, (x) => /retry/i.test(x.text), 9000);
      const last = await ui(p);
      t.ok(u, `popup never offered Retry while the background was unreachable (button "${last.text}", status "${last.status}")`);
    },
  },
];
