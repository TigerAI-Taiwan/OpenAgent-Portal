// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
// Run after every upstream sync:  node tigerai/adapter/check-hooks.mjs
// 1. every TG-HOOK marker listed in hooks.json is present the expected number of times, with its anchor nearby
// 2. no unlisted marker exists
// 3. "leak" watch: places that create sessions or list session ids, compared with the recorded set
// 4. upstream API routes added or removed since the last gate review
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const spec = JSON.parse(readFileSync(join(root, "tigerai/adapter/hooks.json"), "utf8"));
const relativePath = (base, path) => relative(base, path).split(sep).join("/");
const problems = [];
const notes = [];

const perFile = new Map();
for (const h of spec.hooks) {
  const path = join(root, h.file);
  if (!existsSync(path)) { problems.push(`${h.id}: file missing: ${h.file}`); continue; }
  const lines = readFileSync(path, "utf8").split("\n");
  const marks = lines.map((l, i) => (l.includes(`TG-HOOK:${h.id}`) ? i : -1)).filter((i) => i >= 0);
  perFile.set(`${h.file}`, (perFile.get(h.file) ?? new Set()).add(h.id));
  if (marks.length !== h.expectCount) problems.push(`${h.id}: ${h.file} has ${marks.length} marker(s), expected ${h.expectCount}`);
  const near = marks.some((i) => lines.slice(Math.max(0, i - 10), i + 11).some((l) => l.includes(h.anchor)));
  if (marks.length && !near) problems.push(`${h.id}: anchor "${h.anchor}" not within 10 lines of a marker in ${h.file} (upstream moved the code?)`);
}
// stray markers
function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if ([".git", "node_modules", ".next", "tigerai"].includes(entry.name)) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (entry.isFile() && /\.(ts|tsx|mjs|js|json)$/.test(entry.name)) out.push(p);
  }
  return out;
}
const markerRe = /TG-HOOK:(H\d\d)/g;
const seenIds = new Set();
for (const f of walk(root)) {
  const text = readFileSync(f, "utf8");
  if (!text.includes("TG-HOOK:")) continue;
  const rel = relativePath(root, f);
  for (const m of text.matchAll(markerRe)) {
    seenIds.add(m[1]);
    if (!perFile.get(rel)?.has(m[1])) problems.push(`${m[1]}: marker in ${rel} is not listed in hooks.json`);
  }
}
for (const id of new Set(spec.hooks.map((h) => h.id))) {
  if (!seenIds.has(id)) problems.push(`${id}: no marker found anywhere`);
}
const proxy = readFileSync(join(root, spec.matcher.file), "utf8");
if (!proxy.includes(spec.matcher.mustInclude)) problems.push(`proxy matcher no longer contains ${spec.matcher.mustInclude}`);

// Read source files directly so the check also works without Git subprocesses.
const { grep, dirs, recorded } = spec.startRpcSessionCallers;
const callers = new Map();
for (const dir of dirs) {
  for (const file of walk(join(root, dir))) {
    if (file.includes(".test.")) continue;
    const lines = readFileSync(file, "utf8").split("\n");
    const count = lines.filter((line) => line.includes(grep)
      && !/^\s*(?:\/\/|\/\*|\*|export async function startRpcSession\()/.test(line)).length;
    if (count) callers.set(relativePath(root, file), count);
  }
}
for (const file of new Set([...callers.keys(), ...Object.keys(recorded)])) {
  const actual = callers.get(file) ?? 0;
  const expected = recorded[file] ?? 0;
  if (actual !== expected) problems.push(`startRpcSession call sites in ${file}: ${actual}, recorded ${expected}. Review session ownership.`);
}
notes.push(`startRpcSession call sites outside tests: ${[...callers.values()].reduce((sum, count) => sum + count, 0)}`);

const routes = walk(join(root, "app/api")).filter((file) => basename(file) === "route.ts");
for (const file of routes) {
  const source = readFileSync(file, "utf8");
  if (/\b(?:listAllSessions|listSessionSummaries|getRpcSessionInfos|getRunningRpcSessionIds|getAwaitingInputRpcSessionIds|getCompletionNotificationSuppressedRpcSessionIds)\b/.test(source)
    && !/TG-HOOK:H0[345]\b/.test(source)) {
    problems.push(`leak watch: ${relativePath(root, file)} lists sessions without an identity filter hook`);
  }
}

const actualRoutes = new Set(routes.map((file) => "/" + relativePath(join(root, "app"), dirname(file)))
  .filter((route) => !route.startsWith("/api/tg/") && !route.startsWith("/api/tigerai/")));
const reviewedRoutes = new Set(spec.reviewedUpstreamRoutes);
for (const route of actualRoutes) {
  if (!reviewedRoutes.has(route)) problems.push(`new upstream route: ${route}. Review the gate before adding it to hooks.json.`);
}
for (const route of reviewedRoutes) {
  if (!actualRoutes.has(route)) problems.push(`reviewed route removed: ${route}. Review the gate and update hooks.json.`);
}
notes.push(`reviewed upstream API routes: ${actualRoutes.size}`);

for (const n of notes) console.log("note:", n);
if (problems.length) { for (const p of problems) console.error("FAIL:", p); process.exit(1); }
const markerCount = spec.hooks.reduce((sum, hook) => sum + hook.expectCount, 0);
console.log(`ok: ${seenIds.size} hook ids, ${spec.hooks.length} locations, ${markerCount} markers`);
