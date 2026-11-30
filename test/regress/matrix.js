// Runs the regression suite against several extension dirs and prints the
// result matrix as a markdown table.
//   node test/regress/matrix.js label=dir label=dir ...
const { execFileSync } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path");
const specs = process.argv.slice(2).map((a) => a.split("="));
const res = {};
for (const [label, dir] of specs) {
  const out = path.join(os.tmpdir(), `regress-${label}.json`);
  try { execFileSync("node", [path.join(__dirname, "run.js"), dir, `--json=${out}`], { stdio: "inherit" }); } catch (_) {}
  res[label] = Object.fromEntries(JSON.parse(fs.readFileSync(out, "utf8")).results.map((r) => [r.id, r.status]));
}
const ids = Object.keys(res[specs[0][0]]);
console.log(["bug", ...specs.map((s) => s[0])].join(" | "));
for (const id of ids) console.log([id, ...specs.map(([l]) => res[l][id])].join(" | "));
