// Regression suite: one test per bug fixed in this repo's history.
//   node test/regress/run.js [extDir] [--only=B1,P3] [--json=out.json]
//   npm run test:regress -- <extDir>
// Prints one line per bug:  ID  PASS|FAIL|ERROR|n.a.  detail
const path = require("path");
const fs = require("fs");
const { launch, installFaults, Assertion, sleep } = require("../lib/env");

class NotApplicable extends Error {}
const args = process.argv.slice(2);
const flag = (n) => (args.find((a) => a.startsWith(`--${n}=`)) || "").split("=").slice(1).join("=");
const extDir = path.resolve(args.find((a) => !a.startsWith("--")) || path.join(__dirname, "..", ".."));
const only = flag("only") ? flag("only").split(",") : null;
const jsonOut = flag("json");

const tests = [];
for (const f of ["worker", "page", "popup", "viewer"]) tests.push(...require(`./tests/${f}`));

const t = {
  ok(c, m) { if (!c) throw new Assertion(m || "assertion failed"); },
  eq(a, b, m) { if (a !== b) throw new Assertion(`${m || "eq"}: got ${JSON.stringify(a)} expected ${JSON.stringify(b)}`); },
  na(why) { throw new NotApplicable(why); },
};

(async () => {
  const results = [];
  let env = null;
  const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`test timeout ${ms}ms`)), ms))]);
  for (const test of tests) {
    if (only && !only.includes(test.id)) continue;
    const t0 = Date.now();
    let status, detail = "";
    try {
      if (test.fresh || !env) {
        // fresh-browser tests get their own launch
      }
      const own = test.fresh ? await launch(extDir, { tag: "fpsr-" + test.id }) : null;
      let e = own;
      if (!e) {
        if (!env) env = await launch(extDir, { tag: "fpsr" });
        e = env;
        try { await e.reset(); } catch (err) { try { await e.close(); } catch (_) {} env = await launch(extDir, { tag: "fpsr" }); e = env; await e.reset(); }
      }
      try {
        await withTimeout(test.run(e, t), test.timeout || 90000);
        status = "PASS";
      } finally {
        if (own) await own.close();
      }
    } catch (err) {
      if (err instanceof NotApplicable) { status = "n.a."; detail = err.message; }
      else if (err instanceof Assertion) { status = "FAIL"; detail = err.message; }
      else { status = "ERROR"; detail = String((err && err.message) || err).split("\n")[0].slice(0, 200); }
    }
    results.push({ id: test.id, status, detail, ms: Date.now() - t0 });
    console.log(`${test.id.padEnd(4)} ${status.padEnd(5)} ${detail}`.trimEnd());
  }
  if (env) await env.close();
  const counts = {};
  for (const r of results) counts[r.status] = (counts[r.status] || 0) + 1;
  console.log(`SUMMARY ${path.basename(extDir)} ${JSON.stringify(counts)}`);
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ extDir, results }, null, 1));
  process.exit(0);
})().catch((e) => { console.error("FATAL", e); process.exit(2); });
