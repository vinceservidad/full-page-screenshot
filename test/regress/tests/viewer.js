// Viewer (V1-V6) and IndexedDB (D1-D4) bugs.
const fs = require("fs");
const path = require("path");
const { sleep } = require("../../lib/env");

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
async function putRaw(env, id, kind) {
  await env.swEval(
    async ([id, kind, png]) => {
      let blob;
      if (kind === "png") blob = await (await fetch("data:image/png;base64," + png)).blob();
      else if (kind === "garbage") blob = new Blob(["this is not a png"], { type: "image/png" });
      else blob = "not-a-blob";
      await fpsPutCapture({ id, blob, filename: "x.png", width: 1, height: 1, url: "", title: "t", notes: [], createdAt: Date.now() });
    },
    [id, kind, PNG]
  );
}
async function openViewer(env, id, init) {
  const p = await env.ctx.newPage();
  if (init) await p.addInitScript(init);
  await p.goto(`chrome-extension://${env.extId}/viewer.html?id=${id}`);
  await env.front();
  return p;
}
const vstate = (p) =>
  p.evaluate(() => ({
    meta: document.getElementById("meta").textContent,
    empty: document.getElementById("empty").hidden ? "" : document.getElementById("empty").textContent,
    copyDisabled: document.getElementById("copy").disabled,
    dlDisabled: document.getElementById("download").disabled,
    toast: document.getElementById("toast").textContent,
  }));

// Run idb.js from the extension under test inside the plain test page (origin
// 127.0.0.1, its own IndexedDB) so version/upgrade behaviour can be exercised.
const idbSrc = (env) => fs.readFileSync(path.join(env.extDir, "idb.js"), "utf8");
async function loadIdb(env, { version } = {}) {
  let src = idbSrc(env);
  if (version) src = src.replace(/indexedDB\.open\(FPS_DB_NAME, \d+\)/, `indexedDB.open(FPS_DB_NAME, ${version})`);
  await env.page.evaluate((src) => {
    // eslint-disable-next-line no-new-func
    window.__idb = new Function(src + "; return { fpsOpenDb, fpsTx, fpsReq, fpsPutCapture, fpsPruneCaptures, fpsGetCapture };")();
  }, src);
}

module.exports = [
  {
    id: "V1", title: "createObjectURL / bad record throws and leaves 'Loading…' forever",
    async run(env, t) {
      await putRaw(env, "v1", "string");
      const p = await openViewer(env, "v1");
      await sleep(1200);
      const s = await vstate(p);
      t.ok(s.meta !== "Loading…" || s.empty, `viewer stuck on "${s.meta}" for an unreadable record`);
    },
  },
  {
    id: "V2", title: "no image onerror: undecodable image leaves Copy/Download enabled and no message",
    async run(env, t) {
      await putRaw(env, "v2", "garbage");
      const p = await openViewer(env, "v2");
      await sleep(1500);
      const s = await vstate(p);
      t.ok(s.dlDisabled && s.copyDisabled && s.empty, `broken image: copyDisabled=${s.copyDisabled} dlDisabled=${s.dlDisabled} message="${s.empty}"`);
    },
  },
  {
    id: "V3", title: "Download toast says 'Saved' when nothing was saved",
    async run(env, t) {
      await putRaw(env, "v3", "garbage");
      const p = await openViewer(env, "v3");
      await sleep(1200);
      await p.evaluate(() => document.getElementById("download").click());
      await p.keyboard.press("Control+s");
      await sleep(300);
      const s = await vstate(p);
      t.ok(!/saved/i.test(s.toast), `toast "${s.toast}" for an image that could not be displayed`);
    },
  },
  {
    id: "V4", title: "Ctrl+C re-enters copy / bypasses the disabled state",
    async run(env, t) {
      await putRaw(env, "v4", "png");
      const p = await openViewer(env, "v4", () => {
        window.__writes = 0;
        Object.defineProperty(navigator, "clipboard", {
          value: { write: () => { window.__writes++; return new Promise((r) => setTimeout(r, 1500)); } },
          configurable: true,
        });
      });
      await env.waitFor(async () => !(await vstate(p)).copyDisabled, 5000);
      await p.keyboard.press("Control+c");
      await p.keyboard.press("Control+c");
      await sleep(200);
      const n = await p.evaluate(() => window.__writes);
      t.eq(n, 1, "clipboard writes started by two quick Ctrl+C presses");
    },
  },
  {
    id: "V5", title: "object URL never revoked",
    async run(env, t) {
      await putRaw(env, "v5", "png");
      const p = await openViewer(env, "v5", () => {
        window.__revoked = 0;
        const o = URL.revokeObjectURL.bind(URL);
        URL.revokeObjectURL = (u) => { window.__revoked++; return o(u); };
      });
      await env.waitFor(async () => !(await vstate(p)).dlDisabled, 5000);
      await p.evaluate(() => window.dispatchEvent(new Event("pagehide")));
      const n = await p.evaluate(() => window.__revoked);
      t.ok(n >= 1, "URL.revokeObjectURL was never called when the viewer was closed");
    },
  },
  {
    id: "V6", title: "hardcoded '5' in the 'no longer available' message", whitebox: "static source check",
    async run(env, t) {
      const src = await env.bridge.evaluate((id) => fetch(`chrome-extension://${id}/viewer.js`).then((r) => r.text()), env.extId);
      t.ok(!/only the \d+ most recent/.test(src), "viewer.js hardcodes the number of kept captures");
    },
  },
  {
    id: "D1", title: "fpsOpenDb has no onblocked / versionchange handling (a newer connection hangs forever)", fresh: true,
    async run(env, t) {
      await loadIdb(env);
      const r = await env.page.evaluate(async () => {
        const db1 = await window.__idb.fpsOpenDb(); // a held connection, as an open viewer tab has
        const up = await Promise.race([
          new Promise((res) => { const q = indexedDB.open("fps-captures", 2); q.onsuccess = () => { q.result.close(); res("upgraded"); }; q.onblocked = () => res("blocked"); q.onerror = () => res("error"); }),
          new Promise((res) => setTimeout(() => res("hung"), 2500)),
        ]);
        try { db1.close(); } catch (_) {}
        return up;
      });
      t.eq(r, "upgraded", "a second connection wanting a new version");
    },
  },
  {
    id: "D2", title: "onupgradeneeded not versioned ('object store already exists' on upgrade)", fresh: true,
    async run(env, t) {
      await loadIdb(env);
      await env.page.evaluate(async () => { (await window.__idb.fpsOpenDb()).close(); });
      await loadIdb(env, { version: 2 }); // same code, schema version bumped
      const r = await env.page.evaluate(async () => {
        try { (await window.__idb.fpsOpenDb()).close(); return "ok"; } catch (e) { return "failed: " + (e && (e.name || e.message)); }
      });
      t.eq(r, "ok", "opening an existing store at a higher version");
    },
  },
  {
    id: "D3", title: "fpsTx doesn't abort when the callback rejects (partial writes commit)", fresh: true,
    async run(env, t) {
      await loadIdb(env);
      const r = await env.page.evaluate(async () => {
        const I = window.__idb;
        try { await I.fpsTx("readwrite", async (st) => { st.put({ id: "partial", createdAt: 1 }); throw new Error("boom"); }); } catch (_) {}
        return (await I.fpsTx("readonly", (st) => I.fpsReq(st.get("partial")))) ? "committed" : "aborted";
      });
      t.eq(r, "aborted", "write done before the callback threw");
    },
  },
  {
    id: "D4", title: "prune evicts the capture it just stored under a backwards clock step",
    async run(env, t) {
      const future = Date.now() + 1e10;
      for (let i = 0; i < 5; i++) await env.putRecord("seed" + i, future + i);
      await env.start({ mode: "visible", after: "preview" });
      const fin = await env.waitTerminal();
      t.eq(fin.phase, "done", "capture");
      const ids = await env.dbIds();
      t.ok(ids.some((x) => !x.startsWith("seed")), `the new capture was pruned away immediately (db: ${ids.join(",")})`);
    },
  },
];
