// Summarise fuzz logs: node test/fuzz/summ.js [dir]   (violation counts by invariant, distinct examples, shrunk repros)
const fs = require("fs"), path = require("path"), os = require("os");
const dir = path.resolve(process.argv[2] || path.join(os.tmpdir(), "fps-fuzz"));
const c = {}; let n = 0, steps = 0; const ex = {};
for (const f of fs.readdirSync(dir).filter((x) => /^log-.*\.jsonl$/.test(x)))
  for (const l of fs.readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean)) {
    const o = JSON.parse(l);
    if (o.acts) {
      n++; steps += o.acts.length;
      for (const v of o.V) {
        if (/^(HARNESS|I4-transient|I5-transient)/.test(v.inv)) { c[v.inv] = (c[v.inv] || 0) + 1; continue; }
        c[v.inv] = (c[v.inv] || 0) + 1;
        const k = v.inv + "|" + v.detail.replace(/[0-9a-f]{6,}/g, "X").slice(0, 90);
        (ex[k] = ex[k] || []).push(o.seed);
      }
    } else if (o.shrink) console.log("SHRINK", JSON.stringify(o));
  }
const bad = Object.entries(c).filter(([k]) => !/^(HARNESS|I4-transient|I5-transient|I3-note|I5-note)/.test(k)).reduce((a, [, v]) => a + v, 0);
console.log(`sequences=${n} steps=${steps} violations=${bad}`, c);
for (const k in ex) console.log(ex[k].length, k, ex[k].slice(0, 4));
