// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { NextRequest } from "next/server";
import { addBrainRoom } from "./fixtures/brain-rooms.mjs";

const dir = mkdtempSync(join(tmpdir(), "tg-brain-integration-"));
process.env.TIGERAI_DATA_DIR = join(dir, "data");
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.TIGERAI_ENABLED = process.env.TIGERAI_BRAIN_ENABLED = "1";
delete process.env.TIGERAI_BRAIN_COMPLIANCE_ADMINS;

const account = await import("../accounts/service.ts");
const { createSessionCookie, SESSION_COOKIE } = await import("../accounts/session.ts");
const { closeDb, dbPath, getDb } = await import("../db/store.ts");
const { createEntry, changeEntry } = await import("../knowledge/entries/service.ts");
const { generateSuggestions } = await import("../brain/suggestions/service.ts");
const { proxyGate, pendingRoleFor } = await import("../adapter/index.ts");
const { ensureGenieRole, GENIE_ROLE_ID } = await import("../brain/genie-role.ts");
const { createBrainExtension } = await import("../brain/extension.ts");
const { BRAIN_SESSION_KIND, forgetBrainEvidence, markLiveBrainSession, rememberBrainEvidence } = await import("../brain/session.ts");
const { registerBrainRpcSession } = await import("../brain/rpc-registry.ts");
const { reconcileNightScheduler } = await import("../knowledge/nightly/scheduler.ts");
const route = await import("../../app/api/tg/[...path]/route.ts");
const db = getDb();
ensureGenieRole();
const person = (name, role = "member", mustChange = false) => account.createUser(null, {
  email: `${name}@integration.test`, name, role, mustChange, password: "Fixture-Pass-12345!",
}).user;
const owner = person("owner", "admin");
const reviewer = person("reviewer", "admin");
const admin = person("admin", "admin");
const member = person("member");
const disabled = person("disabled", "admin");
const vendor = person("vendor", "admin");
const forced = person("forced", "admin", true);
db.prepare("UPDATE users SET is_vendor=1 WHERE id=?").run(vendor.id);
account.updateUser(owner.id, disabled.id, { status: "disabled" });
const group = account.createGroup(owner.id, { name: "Integration scope" });
const room = "private-room";
const absent = "missing";
addBrainRoom(db, room, owner.id, [owner.id, reviewer.id, member.id, disabled.id, vendor.id, forced.id], group.id);
addBrainRoom(db, "copy-room", owner.id, [owner.id, reviewer.id]);
const marker = "陳述甲整合驗收";
const copied = "人工抄寫抹除標記";
function message(roomId, text) {
  const { seq } = db.prepare(`INSERT INTO room_messages(room_id,author_id,text,ts,kind)
    VALUES (?,?,?,1,'human') RETURNING seq`).get(roomId, owner.id, text);
  return { roomId, seq };
}
const source = message(room, marker + " " + copied);
const copySource = message("copy-room", "完全不同的來源");
const ruleInput = {
  type: "rule", content: marker, scope: { kind: "company" }, effectiveFrom: "2000-01-01", sources: [source],
  entities: [{ name: marker, qualifier: "product" }],
};
const draft = createEntry(owner.id, ruleInput);
const rule = changeEntry(reviewer.id, draft.id, { action: "confirm", revision: draft.revision }, Date.now() - 10_000);
const center = "entity:" + rule.entities[0].id;
changeEntry(owner.id, rule.id, { action: "report", revision: rule.revision, kind: "error", text: marker });
db.prepare("INSERT INTO brain_fact_cards VALUES (?,?)").run("fact", marker);
db.prepare("INSERT INTO brain_fact_sources VALUES (?,?,?)").run("fact", room, source.seq);
const copy = createEntry(owner.id, {
  type: "fact", content: copied, scope: { kind: "company" }, sources: [copySource],
  entities: [{ name: copied, qualifier: "project" }],
});
const copyReport = changeEntry(owner.id, copy.id, { action: "report", revision: copy.revision, kind: "correction", text: copied }).reports[0];

const accept = async (_stage, _system, input) => {
  const { code, kind } = JSON.parse(input);
  return JSON.stringify({ code, kind });
};
const suggestion = (await generateSuggestions(owner.id, room, new AbortController().signal, accept)).cards.find((card) => card.kind === "gap");
assert.ok(suggestion);

function request(user, path, method, body, headers = {}) {
  return new NextRequest(`http://localhost/api/tg/${path}`, {
    method,
    headers: {
      ...(user && { cookie: `${SESSION_COOKIE}=${createSessionCookie(user.id, user.token_version)}` }),
      ...(body !== undefined && { "Content-Type": "application/json" }),
      ...headers,
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

async function call(user, path, method = "GET", body, direct = false) {
  const req = request(user, path, method, body);
  const headers = new Headers(req.headers);
  if (direct) {
    if (user) {
      headers.set("x-tg-uid", user.id);
      headers.set("x-tg-token-version", String(user.token_version));
      headers.set("x-tg-token-expiry", String(Date.now() + 60_000));
    }
  } else {
    const gate = await proxyGate(req);
    if (!gate?.headers.has("x-middleware-next")) return gate;
    for (const key of ["x-tg-uid", "x-tg-token-version", "x-tg-token-expiry"]) {
      const value = gate.headers.get("x-middleware-request-" + key);
      assert.ok(value, key);
      headers.set(key, value);
    }
  }
  return route[method](new NextRequest(req, { headers }), { params: Promise.resolve({ path: path.split("?")[0].split("/") }) });
}
const brain = (user, path, method, body, direct) => call(user, "brain/" + path, method, body, direct);
async function ok(response, status = 200) {
  const res = await response;
  const raw = await res.text();
  assert.equal(res.status, status, raw);
  return JSON.parse(raw);
}
async function missingSame(actual, unknown) {
  const describe = async (response) => {
    const res = await response;
    return [res.status, res.headers.get("cache-control"), await res.text()];
  };
  const seen = await describe(actual);
  assert.equal(seen[0], 404, seen[2]);
  assert.deepEqual(seen, await describe(unknown));
}

const { todoId } = await ok(brain(owner, `suggestions/${room}/cards/${suggestion.id}`, "POST", { action: "adopt" }, true));
const otherSession = "brain-private-owned-by-owner";
let destroySession;
function liveSession(id, user) {
  db.prepare("INSERT INTO session_owner VALUES (?,?,NULL,?,NULL,1)").run(id, user.id, BRAIN_SESSION_KIND);
  db.prepare("INSERT INTO session_roles VALUES (?,?,?,1)").run(id, GENIE_ROLE_ID, user.id);
  markLiveBrainSession(id, user.token_version);
  rememberBrainEvidence(id, [source]);
  registerBrainRpcSession(user.id, {
    sessionId: id,
    isAlive: () => true,
    onDestroy: (fn) => { destroySession = fn; },
    onEvent: () => () => {},
  });
}
after(() => {
  process.env.TIGERAI_BRAIN_ENABLED = "0";
  reconcileNightScheduler();
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});

const hidden = [
  [`citation/${room}/${source.seq}`, `citation/${absent}/${source.seq}`],
  [`entries/${rule.id}`, `entries/${absent}`],
  [`entries/${rule.id}`, `entries/${absent}`, "PATCH", { action: "withdraw", revision: rule.revision }],
  [`rules/${rule.id}`, `rules/${absent}`],
  [`sources/${room}`, `sources/${absent}`],
  [`map/evidence?center=${center}&target=company`, `map/evidence?center=${absent}&target=${absent}`],
  [`graph/radial?center=${center}`, `graph/radial?center=${absent}`],
  [`graph/evidence?center=${center}&target=${center}`, `graph/evidence?center=${absent}&target=${absent}`],
  [`suggestions/${room}`, `suggestions/${absent}`],
  [`suggestions/${room}`, `suggestions/${absent}`, "POST", {}],
];
const privateTargets = [
  [`suggestions/${room}/cards/${suggestion.id}`, `suggestions/${room}/cards/${absent}`, "POST", { action: "dismiss" }],
  ...["todos", "notifications"].map((resource) =>
    [`suggestions/${room}/${resource}/${todoId}`, `suggestions/${room}/${resource}/${absent}`]),
  [`session-events/${otherSession}`, `session-events/brain-private-${absent}`],
];
const broad = [
  ["ask", "POST", { question: marker }], ["entries"], ["entries", "POST", ruleInput],
  ["map/summary"], ["map/matrix"], ["practices"], ["nightly"], ["nightly", "PUT", {}],
  ["nightly/run", "POST", {}], ["nightly/retry", "POST", { job: "extract", roomId: room }],
  ["admin-search", "POST", { query: marker }],
  ["admin-search/clear", "POST", { query: marker, kind: "entry", id: rule.id, action: "withdraw" }],
];
const all = [...hidden.concat(privateTargets).map(([path, , method, body]) => [path, method, body]), ...broad];

test("CE handout upload/read, room reads, account disable and hook contract remain intact", async () => {
  const { hooks } = JSON.parse(readFileSync(new URL("../adapter/hooks.json", import.meta.url)));
  const root = new URL("../../", import.meta.url);
  for (const id of ["H02", "H06", "H08", "H13", "H31"]) {
    const registered = hooks.filter((hook) => hook.id === id);
    assert.ok(registered.length > 0, id);
    for (const { file, anchor, expectCount } of registered) {
      const lines = readFileSync(new URL(file, root), "utf8").split("\n");
      const marks = lines.flatMap((line, index) => line.includes("TG-HOOK:" + id) ? [index] : []);
      assert.equal(marks.length, expectCount, `${file} ${id}`);
      assert.ok(marks.some((index) => lines.slice(Math.max(0, index - 10), index + 11).some((line) => line.includes(anchor))));
    }
  }
  process.env.TIGERAI_BRAIN_ENABLED = "0";
  try {
    const { role } = await ok(call(owner, "knowledge/roles", "POST", { name: "HandoutFixture", group_id: group.id }), 201);
    const path = `knowledge/roles/${role.id}/files/handout.md`;
    const put = new Request(`http://localhost/api/tg/${path}`, {
      method: "PUT", headers: { "x-tg-uid": owner.id }, body: "# Existing lesson handout",
    });
    assert.equal((await route.PUT(put, { params: Promise.resolve({ path: path.split("/") }) })).status, 200);
    assert.equal(await (await call(owner, path)).text(), "# Existing lesson handout");
    assert.ok((await ok(call(member, `rooms/${room}`))).messages.some(({ text }) => text.includes(marker)));
    assert.equal((await call(disabled, `rooms/${room}`)).status, 401);
    assert.equal((await call(disabled, "knowledge/roles")).status, 401);
  } finally {
    process.env.TIGERAI_BRAIN_ENABLED = "1";
  }
});

test("Brain route matrix enforces scope and sends identical missing-object responses", async () => {
  const outOfRoom = async () => {
    for (const [target, unknown, method, body] of hidden.concat(privateTargets)) {
      await missingSame(brain(admin, target, method, body), brain(admin, unknown, method, body));
    }
    assert.deepEqual(await ok(brain(admin, "ask", "POST", { question: marker })), { mode: "empty", parts: [] });
    assert.ok(!(await ok(brain(admin, "entries"))).entries.some(({ id }) => id === rule.id));
    assert.equal((await ok(brain(admin, "map/summary"))).entryCount, 0);
    assert.doesNotMatch(JSON.stringify(await ok(brain(admin, "map/matrix"))), new RegExp(marker));
    assert.deepEqual(await ok(brain(admin, "practices")), { pages: [] });
    const nightly = await ok(brain(admin, "nightly"));
    assert.equal(nightly.status, null);
    assert.deepEqual(nightly.rooms, []);
    assert.equal((await brain(admin, "nightly/run", "POST", {})).status, 404);
    await missingSame(brain(admin, "nightly/retry", "POST", { job: "extract", roomId: room }),
      brain(admin, "nightly/retry", "POST", { job: "extract", roomId: absent }));
    assert.equal((await brain(admin, "entries", "POST", ruleInput)).status, 404);
    assert.deepEqual(await ok(brain(admin, "admin-search", "POST", { query: marker })),
      { hits: [], total: 0, nextOffset: null, compliance: false });
  };
  await outOfRoom();
  db.prepare("INSERT INTO room_members VALUES (?,?,?,1)").run(room, admin.id, owner.id);
  liveSession(otherSession, owner);
  for (const user of [admin, member]) {
    for (const [path, , method] of hidden.slice(0, 9)) if (!method) await ok(brain(user, path));
    assert.equal((await ok(brain(user, "map/summary"))).entryCount, 1);
    assert.match(JSON.stringify(await ok(brain(user, "map/matrix"))), new RegExp(marker));
    assert.match(JSON.stringify(await ok(brain(user, "practices"))), new RegExp(marker));
    assert.deepEqual(await ok(brain(user, `suggestions/${room}`)), { cards: [], todos: [], notifications: [] });
    for (const [target, unknown, method, body] of privateTargets) {
      await missingSame(brain(user, target, method, body), brain(user, unknown, method, body));
    }
    const ask = await ok(brain(user, "ask", "POST", { question: marker }));
    assert.ok(ask.parts.some(({ citations }) => citations.some(({ room_id, seq }) => room_id === room && seq === source.seq)));
  }
  const ownerEvents = await brain(owner, `session-events/${otherSession}`);
  assert.equal(ownerEvents.status, 200);
  await ownerEvents.body.cancel();
  assert.equal((await ok(brain(admin, "nightly"))).rooms[0].id, room);
  assert.equal((await brain(member, "nightly")).status, 403);
  assert.equal((await brain(member, "admin-search", "POST", { query: marker })).status, 404);
  assert.equal((await ok(brain(admin, "admin-search", "POST", { query: marker }))).total, 4);
  const created = (await ok(brain(member, "entries", "POST", {
    type: "fact", content: "Scoped draft", scope: { kind: "company" }, sources: [source],
  }), 201)).entry;
  assert.equal((await ok(brain(admin, `entries/${created.id}`, "PATCH", {
    action: "withdraw", revision: created.revision,
  }))).entry.storedStatus, "withdrawn");
  const settings = (await ok(brain(owner, "nightly"))).settings;
  await ok(brain(owner, "nightly", "PUT", { ...settings, groups: [group.id], rooms: [room] }));
  assert.equal((await brain(owner, "nightly/run", "POST", {})).status, 409);
  assert.equal((await brain(owner, "nightly/retry", "POST", { job: "extract", roomId: room })).status, 409);
  await missingSame(brain(owner, "nightly/retry", "POST", { job: "extract", roomId: "copy-room" }),
    brain(owner, "nightly/retry", "POST", { job: "extract", roomId: absent }));
  db.prepare("DELETE FROM room_members WHERE room_id=? AND user_id=?").run(room, admin.id);
  await outOfRoom();
  await missingSame(brain(owner, `session-events/${otherSession}`), brain(owner, `session-events/brain-private-${absent}`));
  destroySession();
  forgetBrainEvidence(otherSession);

  for (const [user, status] of [[disabled, 401], [vendor, 403], [forced, 403]]) {
    for (const [path, method, body] of all) {
      assert.equal((await brain(user, path, method, body)).status, status, `gate: ${user.name} ${path}`);
      assert.equal((await brain(user, path, method, body, true)).status, status, `route: ${user.name} ${path}`);
    }
  }
});

test("search isolates hidden matches, audits compliance access and clears manually copied text", async () => {
  const search = (user, query = marker) => brain(user, "admin-search", "POST", { query });
  const clear = (user, hit, query, action = "delete") => brain(user, "admin-search/clear", "POST", { query, kind: hit.kind, id: hit.id, action });
  const hiddenSearch = await ok(search(admin));
  assert.deepEqual(hiddenSearch, await ok(search(admin, "未曾出現的文字")));
  await missingSame(clear(admin, { kind: "entry", id: rule.id }, marker, "withdraw"),
    clear(admin, { kind: "entry", id: absent }, marker, "withdraw"));
  process.env.TIGERAI_BRAIN_COMPLIANCE_ADMINS = ` ${admin.id}, ${member.id} `;
  try {
    const result = await ok(search(admin));
    assert.equal(result.compliance, true);
    assert.deepEqual(new Set(result.hits.map(({ kind }) => kind)), new Set(["entry", "entity", "report", "fact", "suggestion", "todo"]));
    assert.ok(result.hits.every(({ sources }) => sources.some(({ roomId, seq }) => roomId === room && seq === source.seq)));
    assert.equal((await search(member)).status, 404);
    assert.equal((await brain(admin, `citation/${room}/${source.seq}`)).status, 404, "compliance does not extend normal Brain APIs");
    const hit = (kind) => result.hits.find((row) => row.kind === kind);
    assert.equal((await ok(clear(admin, hit("todo"), marker))).mediaPurge, "complete");
    assert.equal((await brain(owner, `suggestions/${room}/todos/${todoId}`)).status, 404);
    assert.equal((await ok(clear(admin, hit("suggestion"), marker))).mediaPurge, "complete");
    assert.equal((await ok(clear(admin, hit("fact"), marker))).mediaPurge, "complete");

    assert.equal((await call(owner, `rooms/${room}`, "DELETE")).status, 200);
    assert.equal((await ok(call(owner, `admin/rooms/${room}/purge`, "POST", { confirm: true, typedName: room }))).mediaPurge, "complete");
    assert.equal((await ok(search(admin))).total, 0);
    const copies = await ok(search(admin, copied));
    assert.deepEqual(new Set(copies.hits.map(({ kind }) => kind)), new Set(["entry", "entity", "report"]));
    assert.ok(copies.hits.every(({ entryId, sources }) => entryId === copy.id && sources[0].roomId === "copy-room"));
    const entryHit = copies.hits.find(({ kind }) => kind === "entry");
    assert.deepEqual(await ok(clear(admin, entryHit, copied, "withdraw")), { withdrawn: true });
    assert.equal((await ok(brain(owner, `entries/${copy.id}`))).entry.storedStatus, "withdrawn");
    const entityHit = copies.hits.find(({ kind }) => kind === "entity");
    assert.equal((await ok(clear(admin, entityHit, copied))).mediaPurge, "complete");
    assert.equal((await ok(clear(admin, { kind: "report", id: copyReport.id }, copied))).mediaPurge, "complete");
    assert.equal((await ok(clear(admin, entryHit, copied))).mediaPurge, "complete");
    assert.equal((await ok(search(admin, copied))).total, 0);
    for (const file of [dbPath(), dbPath() + "-wal"]) {
      assert.equal(readFileSync(file).includes(Buffer.from(copied)), false, file);
    }
    const audit = db.prepare("SELECT action,extra FROM audit WHERE actor_id=? AND action LIKE 'brain.admin_%'").all(admin.id);
    assert.ok(audit.some(({ action }) => action === "brain.admin_search"));
    assert.ok(audit.some(({ action }) => action === "brain.admin_withdraw"));
    assert.ok(audit.some(({ action }) => action === "brain.admin_delete"));
    assert.ok(audit.every(({ extra }) => extra === null), "audit contains no term, result or hidden count");
  } finally {
    delete process.env.TIGERAI_BRAIN_COMPLIANCE_ADMINS;
  }
});

test("Brain flag closes all routes and the Genie hook and tears down an existing schedule", async () => {
  db.prepare("INSERT OR REPLACE INTO brain_night_config VALUES(1,1,?,?)").run(owner.id, JSON.stringify({ extract: true }));
  const timer = Symbol.for("tigerai:brain-nightly");
  reconcileNightScheduler();
  assert.ok(globalThis[timer]);
  process.env.TIGERAI_BRAIN_ENABLED = "0";
  reconcileNightScheduler();
  assert.equal(globalThis[timer], undefined);
  for (const [path, method, body] of all) {
    assert.equal((await brain(owner, path, method, body)).status, 404, path);
    assert.equal((await brain(owner, path, method, body, true)).status, 404, path);
  }
  for (const path of [
    `/api/agent/${otherSession}/events`, `/api/sessions/${otherSession}/context`,
    `/api/agent/${otherSession}/lease`, `/api/agent/debug?session=${otherSession}`,
  ]) {
    assert.equal((await proxyGate(new NextRequest(new URL(path, "http://localhost")))).status, 404, path);
  }
  const start = new NextRequest("http://localhost/api/agent/new", { method: "POST", headers: { "x-agent-role": GENIE_ROLE_ID } });
  assert.equal((await proxyGate(start)).status, 404);
  const req = new Request("http://localhost/api/agent/new", { headers: { "x-agent-role": GENIE_ROLE_ID, "x-tg-uid": owner.id } });
  assert.equal((await pendingRoleFor(req, "off", dir)).status, 404);
  assert.equal(createBrainExtension({ owner: owner.id, cwd: dir }, ""), undefined);
});
