/**
 * wiki-v2 issue 1032 — loads modules in a FRESH node process (its own module registry, as the converter child and
 * the engine have) and reports what they loaded. Used by import-prepass.child-safety.spec.ts and
 * import-prepass.fitness.spec.ts. Run with ts-node's transpile-only register and tsconfig-paths, as the real child is
 * run from sources.
 *
 * argv[2]: JSON `{ entries: string[], watch: string[] }` — absolute module paths to require, in order, and package
 * names whose loads are recorded with the file that required them. argv[3]: the file it writes its report to, as JSON:
 * `{ ok, error?, loads: [{ request, parent }], files: string[] }` (`files`: every module file in require.cache).
 */
'use strict';
const fs = require('fs');
const Module = require('module');

const { entries, watch } = JSON.parse(process.argv[2]);
const out = process.argv[3];
const watched = new Set(watch);
const loads = [];
const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const pkg = request.startsWith('@') ? request.split('/').slice(0, 2).join('/') : request.split('/')[0];
  if (watched.has(pkg)) loads.push({ request, parent: parent && parent.filename });
  return realLoad.apply(this, arguments);
};

let ok = true;
let error;
try {
  for (const entry of entries) require(entry);
} catch (err) {
  ok = false;
  error = String((err && err.stack) || err).slice(0, 2000);
}
fs.writeFileSync(out, JSON.stringify({ ok, error, loads, files: Object.keys(require.cache) }));
process.exit(0);
