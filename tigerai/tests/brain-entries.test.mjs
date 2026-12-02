// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
// node --experimental-transform-types --import ./tigerai/tests/register.mjs --test tigerai/tests/brain-entries.test.mjs
import assert from "node:assert/strict";
import { addBrainMessage, installRoomLocalSequences } from "./fixtures/brain-rooms.mjs";
import { Worker } from "node:worker_threads";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "tg-brain-entries-"));
process.env.TIGERAI_DATA_DIR = join(dir, "data");
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.TIGERAI_ENABLED = "1";
process.env.TIGERAI_BRAIN_ENABLED = "1";
const { dbPath, getDb, closeDb } = await import("../db/store.ts");
const accounts = await import("../accounts/service.ts");
const rooms = await import("../rooms/service.ts");
const entries = await import("../knowledge/entries/service.ts");
const { handle } = await import("../api/router.ts");
const { purge } = await import("../accounts/purge.ts");
after(() => { closeDb(); rmSync(dir, { recursive: true, force: true }); });

const user = (name, role = "member") => accounts.createUser(null, {
  email: `${name}@brain.test`, name, role, mustChange: false, password: "Test-Pass-12345!",
}).user;
const ref = (m) => ({ roomId: m.room_id, seq: m.seq });
const company = { kind: "company" };
const day = (s) => Date.parse(s);
const act = (u, e, action, data, time) => entries.changeEntry(u.id, e.id, { revision: e.revision, action, ...data }, time);
const create = (u, sources, rest = {}, time) => entries.createEntry(u.id, {
  type: "fact", content: "A supported fact", scope: company, sources: sources.map(ref), ...rest,
}, time);
async function api(user, path = "entries", method = "GET", data) {
  const segments = ["brain", ...path.split("/")];
  return handle(new Request(`http://localhost/api/tg/${segments.join("/")}`, {
    method, headers: { "x-tg-uid": user.id, "x-tg-token-version": String(user.token_version ?? 0), "Content-Type": "application/json" },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  }), segments);
}

let admin, author, reviewer, secondAdmin, reader, outsider, groupA, groupB, shared, privateRoom, sharedMessage, privateMessage;

test("migrates a pre-Brain database, preserves legacy data, and reopens without duplicating schema", () => {
  mkdirSync(process.env.TIGERAI_DATA_DIR, { recursive: true });
  const legacy = new DatabaseSync(dbPath());
  legacy.exec(`
    CREATE TABLE room_messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL, author_id TEXT NOT NULL,
      text TEXT NOT NULL, mentions TEXT NOT NULL DEFAULT '[]', ts INTEGER NOT NULL);
    INSERT INTO room_messages (room_id,author_id,text,ts) VALUES ('legacy','old','existing',1);
  `);
  legacy.close();
  for (let i = 0; i < 2; i++) {
    assert.equal(getDb().prepare("SELECT text FROM room_messages WHERE seq=1").get().text, "existing");
    const brainTables = getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'brain_%' ORDER BY name").all();
    for (const name of ["entries", "sources", "dependencies", "rule_versions", "completions", "reports", "entities", "entity_refs"]) {
      assert.ok(brainTables.some((table) => table.name === "brain_" + name));
    }
    assert.equal(brainTables.filter(({ name }) => !name.startsWith("brain_suggestion_")).length, 17);
    assert.deepEqual(brainTables.filter(({ name }) => name.startsWith("brain_suggestion_")).map(({ name }) => name),
      ["brain_suggestion_cards", "brain_suggestion_todos"]);
    assert.equal(getDb().prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
    closeDb();
  }
  admin = user("admin", "admin");
  secondAdmin = user("second", "admin");
  author = user("author");
  reviewer = user("reviewer");
  reader = user("reader");
  outsider = user("outsider");
  groupA = accounts.createGroup(admin.id, { name: "Shipping" });
  groupB = accounts.createGroup(admin.id, { name: "Finance" });
  accounts.setMembership(admin.id, groupB.id, author.id, true);
  accounts.setMembership(admin.id, groupB.id, reviewer.id, true, true);
  accounts.setMembership(admin.id, groupB.id, outsider.id, true, true);
  shared = rooms.createRoom(admin, "Shared", [secondAdmin.id, author.id, reviewer.id, reader.id], groupA.id);
  privateRoom = rooms.createRoom(admin, "Private", [secondAdmin.id, author.id, reviewer.id]);
  installRoomLocalSequences(getDb());
  sharedMessage = addBrainMessage(getDb(), shared.id, author.id, "這是跨部門的來源");
  privateMessage = addBrainMessage(getDb(), privateRoom.id, author.id, "這個來源需要另一個頻道");
});

test("requires every exact human source and sends no hidden count or distinguishing 404", async () => {
  assert.equal(sharedMessage.seq, privateMessage.seq);
  const before = await (await api(reader)).text();
  const hiddenRes = await api(author, "entries", "POST", {
    content: "Hidden content", type: "decision", scope: company, sources: [ref(sharedMessage), ref(privateMessage)],
  });
  assert.equal(hiddenRes.status, 201);
  const { entry: hiddenDraft } = await hiddenRes.json();
  const hidden = act(admin, hiddenDraft, "confirm");
  assert.deepEqual(hidden.sources.map((source) => source.text).sort(), [sharedMessage.text, privateMessage.text].sort());
  const after = await api(reader);
  assert.equal(after.headers.get("Cache-Control"), "no-store");
  assert.equal(await after.text(), before);
  assert.equal((await api(outsider, `sources/${shared.id}`)).status, 404);
  const invisible = await api(reader, `entries/${hidden.id}`);
  const nonexistent = await api(reader, "entries/does-not-exist");
  assert.equal(invisible.status, 404);
  assert.equal(await invisible.text(), await nonexistent.text());
  const ownRoomCandidate = create(author, [sharedMessage]);
  assert.equal((await api(reader, `entries/${ownRoomCandidate.id}`)).status, 404);
  const denied = await api(reader, `entries/${hidden.id}`, "PATCH", { action: "report", revision: 1, kind: "error", text: "x" });
  assert.equal(denied.status, 404);
  assert.throws(() => create(author, [{ ...privateMessage, room_id: "missing-room" }]), { status: 404 });
  assert.throws(() => create(author, []), { status: 404 });
  const system = addBrainMessage(getDb(), shared.id, author.id, "System text", { kind: "system" });
  assert.throws(() => create(author, [system]), { status: 404 });
});

test("cross-department reviewer must have all evidence and cannot confirm their own or draft their own approval", () => {
  const scope = { kind: "dept", groupId: groupA.id };
  const ownWords = addBrainMessage(getDb(), shared.id, reviewer.id, "主管自己的話");
  const draft = create(author, [sharedMessage], { scope });
  assert.throws(() => act(author, draft, "confirm"), { code: "self_confirm" });
  assert.throws(() => act(outsider, draft, "confirm"), { status: 404 });
  assert.throws(() => act(admin, draft, "confirm"), { status: 403 });
  assert.equal(act(reviewer, draft, "confirm").storedStatus, "confirmed");
  const draftByOther = create(admin, [ownWords], { scope });
  assert.throws(() => act(reviewer, draftByOther, "confirm"), { code: "self_confirm" });
  assert.equal(act(secondAdmin, draftByOther, "confirm").storedStatus, "confirmed");

  const parent = accounts.createGroup(admin.id, { name: "Operations" });
  const child = accounts.createGroup(admin.id, { name: "Operations West", parentId: parent.id });
  accounts.setMembership(admin.id, parent.id, reviewer.id, true, true);
  const local = rooms.createRoom(admin, "Operations sources", [reader.id, author.id, reviewer.id], child.id);
  const source = addBrainMessage(getDb(), local.id, reader.id, "這個部門沒有直屬確認人");
  const escalated = create(author, [source], { scope: { kind: "dept", groupId: child.id } });
  assert.throws(() => act(admin, escalated, "confirm"), { status: 403 });
  assert.equal(act(reviewer, escalated, "confirm").storedStatus, "confirmed");
});

test("commits only one confirmation across separate database connections with the same revision", async () => {
  const draft = create(author, [sharedMessage], { type: "commitment" });
  const input = { action: "confirm", revision: draft.revision };
  const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const run = (u) => new Promise((resolve, reject) => {
    const code = `
      import { parentPort, workerData } from "node:worker_threads";
      import { changeEntry } from ${JSON.stringify(new URL("../knowledge/entries/service.ts", import.meta.url).href)};
      const ready = new Int32Array(workerData.barrier);
      if (Atomics.add(ready, 0, 1) === 0) {
        if (Atomics.wait(ready, 0, 1, 5000) === "timed-out") throw new Error("Concurrent writer did not start");
      } else {
        Atomics.notify(ready, 0);
      }
      try {
        changeEntry(workerData.userId, workerData.entryId, workerData.input);
        parentPort.postMessage("confirmed");
      } catch (error) {
        if (error.code !== "entry_changed") throw error;
        parentPort.postMessage(error.code);
      }
    `;
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(code)}`), {
      workerData: { userId: u.id, entryId: draft.id, input, barrier },
      execArgv: ["--experimental-transform-types", "--import", new URL("./register.mjs", import.meta.url).href],
    });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (status) => { if (status !== 0) reject(new Error(`Worker exit ${status}`)); });
  });
  assert.deepEqual((await Promise.all([run(admin), run(secondAdmin)])).sort(), ["confirmed", "entry_changed"]);
  const done = entries.getEntry(admin.id, draft.id);
  assert.equal(done.revision, 2);
  assert.equal(done.dueUnknown, true);
  assert.equal(done.validTo, null);
});

test("unknown due dates stay empty, overdue is computed at read time, and completion evidence is mandatory", () => {
  const now = day("2026-03-01");
  const draft = create(author, [sharedMessage], { type: "commitment" }, now);
  const confirmed = act(admin, draft, "confirm", {}, now);
  assert.equal(confirmed.dueUnknown, true);
  assert.equal(confirmed.overdue, false);
  const dated = act(admin, confirmed, "validity", { validTo: "2026-03-02" }, now);
  assert.equal(dated.dueUnknown, false);
  assert.equal(dated.overdue, false);
  const future = day("2026-03-03");
  assert.equal(entries.getEntry(reader.id, dated.id, future).overdue, true);
  const proposed = act(author, dated, "proposeCompletion", { source: ref(privateMessage) }, future);
  assert.throws(() => entries.getEntry(reader.id, dated.id), { status: 404 });
  assert.throws(() => act(author, proposed, "complete"), { code: "self_confirm" });
  const completed = act(secondAdmin, proposed, "complete", {}, future);
  assert.equal(completed.completion.completedAt, future);
  assert.equal(completed.overdue, false);
});

test("publishes rules with separate effective and known dates and selects only readable versions", () => {
  const baseDraft = create(author, [sharedMessage], { type: "rule", effectiveFrom: "2026-01-01" });
  const base = act(admin, baseDraft, "confirm", {}, day("2026-01-02"));
  const newerDraft = create(author, [privateMessage], { type: "rule", ruleId: base.id, effectiveFrom: "2026-02-01" });
  const newer = act(admin, newerDraft, "confirm", {}, day("2026-02-04"));
  const select = (u, effective, known) => entries.getRuleAsOf(u.id, base.id, day(effective), day(known)).id;
  assert.equal(select(admin, "2026-02-05", "2026-02-03"), base.id);
  assert.equal(select(admin, "2026-02-05", "2026-02-05"), newer.id);
  assert.equal(select(reader, "2026-02-05", "2026-02-05"), base.id);
  const sameDay = create(author, [privateMessage], { type: "rule", ruleId: base.id, effectiveFrom: "2026-02-01" });
  const latest = act(admin, sameDay, "confirm", {}, day("2026-02-04"));
  assert.equal(select(admin, "2026-02-05", "2026-02-05"), latest.id);
  assert.equal(select(reader, "2026-02-05", "2026-02-05"), base.id);
});

test("maintains independent homonyms, private correction reports, and transitive withdrawal and restoration", () => {
  const base = act(admin, create(author, [sharedMessage], {
    entities: [{ name: "Mercury", qualifier: "Project" }, { name: "Mercury", qualifier: "Product" }],
  }), "confirm");
  assert.equal(base.entities.length, 2);
  assert.notEqual(base.entities[0].id, base.entities[1].id);
  const middle = act(admin, create(author, [privateMessage], { entityRefs: [base.entities[0].id] }), "confirm");
  assert.deepEqual(middle.entities, [base.entities[0]]);
  const end = create(author, [sharedMessage], { dependencies: [middle.id] });
  assert.throws(() => entries.getEntry(reader.id, end.id), { status: 404 });
  const reported = act(reader, base, "report", { kind: "correction", text: "Suggested correction" });
  assert.equal(reported.reports.length, 1);
  assert.equal(entries.getEntry(admin.id, base.id).reports.length, 1);
  assert.deepEqual(entries.getEntry(author.id, base.id).reports, []);
  assert.equal(reported.revision, base.revision);
  const withdrawn = act(admin, base, "withdraw");
  assert.throws(() => entries.getEntry(admin.id, end.id), { status: 404 });
  act(admin, withdrawn, "restore");
  assert.equal(entries.getEntry(admin.id, end.id).id, end.id);
});

test("channel purge clears source and derivative markers from SQLite and WAL", async () => {
  const room = rooms.createRoom(admin, "Purge fixture", [author.id, reviewer.id]);
  const markers = ["PurgeRaw_573", "PurgeEntry_573", "PurgeEntity_573", "PurgeReport_573"];
  const [raw, content, entity, report] = markers;
  const source = addBrainMessage(getDb(), room.id, author.id, raw);
  const entry = act(admin, create(author, [source], { content, entities: [{ name: entity, qualifier: "fixture" }] }), "confirm");
  getDb().prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  assert.ok(markers.slice(0, 3).every((marker) => readFileSync(dbPath()).includes(marker)));
  act(reviewer, entry, "report", { kind: "correction", text: report });
  const wal = dbPath() + "-wal";
  assert.ok(readFileSync(wal).includes(report));

  const call = (path, method, data) => handle(new Request(`http://localhost/api/tg/${path}`, {
    method, headers: { "x-tg-uid": admin.id, "Content-Type": "application/json" },
    body: data && JSON.stringify(data),
  }), path.split("/"));
  assert.equal((await call(`rooms/${room.id}`, "DELETE")).status, 200);
  const response = await call(`admin/rooms/${room.id}/purge`, "POST", { confirm: true, typedName: room.name });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, logicalPurge: "complete", mediaPurge: "complete", sessionPurge: "complete" });
  assert.equal((await api(admin, `entries/${entry.id}`)).status, 404);
  for (const path of [dbPath(), wal]) {
    if (path === wal && !existsSync(path)) continue;
    const bytes = readFileSync(path);
    for (const marker of markers) assert.ok(!bytes.includes(marker), `${path}: ${marker}`);
  }
});

test("account purge reports media incomplete when a WAL reader blocks truncation", async () => {
  const target = user("busy-purge-target");
  accounts.updateUser(admin.id, target.id, { status: "disabled" });
  const readerConnection = new DatabaseSync(dbPath());
  readerConnection.exec("BEGIN");
  assert.ok(readerConnection.prepare("SELECT id FROM users WHERE id=?").get(target.id));
  try {
    const result = await purge(admin, target.id, target.email, { deleteSession: async () => true });
    assert.equal(result.logicalPurge, "complete");
    assert.equal(result.mediaPurge, "incomplete");
    assert.equal(accounts.userById(target.id), null);
  } finally {
    readerConnection.close();
  }
  const { finishSecurePurge } = await import("../db/secure-purge.ts");
  assert.equal((await finishSecurePurge()).mediaPurge, "complete");
});

test("revokes access on disable, exit and archive; legally erases room and account derivatives", async () => {
  const draft = act(admin, create(author, [sharedMessage]), "confirm");
  accounts.updateUser(admin.id, reader.id, { status: "disabled" });
  assert.equal((await api(reader)).status, 401);
  accounts.updateUser(admin.id, reader.id, { status: "active" });
  assert.equal((await api(reader, `entries/${draft.id}`)).status, 401);
  const freshReader = accounts.userById(reader.id);
  assert.equal((await api(freshReader, `entries/${draft.id}`)).status, 200);
  rooms.removeMember(admin, shared.id, reader.id);
  assert.equal((await api(freshReader, `entries/${draft.id}`)).status, 404);
  rooms.deleteRoom(admin, shared.id);
  assert.equal((await api(admin, `entries/${draft.id}`)).status, 404);
  rooms.restoreRoom(admin, shared.id);
  assert.equal((await api(admin, `entries/${draft.id}`)).status, 200);
  const hidden = create(author, [privateMessage]);
  rooms.deleteRoom(admin, privateRoom.id);
  await rooms.purgeRoom(admin, privateRoom.id, { confirm: true, typedName: privateRoom.name });
  assert.equal(getDb().prepare("SELECT 1 FROM brain_entries WHERE id=?").get(hidden.id), undefined);
  accounts.updateUser(admin.id, author.id, { status: "disabled" });
  process.env.TIGERAI_BRAIN_ENABLED = "0";
  assert.equal((await api(admin)).status, 404);
  await purge(admin, author.id, author.email, { deleteSession: async () => true });
  assert.equal(getDb().prepare("SELECT 1 FROM brain_entries WHERE id=?").get(draft.id), undefined);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM brain_sources").get().n, 1, "unrelated evidence remains");
  assert.equal(getDb().prepare("SELECT 1 FROM brain_sources WHERE room_id=? AND seq=?").get(shared.id, sharedMessage.seq), undefined);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM brain_entities").get().n, 0);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM brain_reports").get().n, 0);
  assert.deepEqual(getDb().prepare("PRAGMA foreign_key_check").all(), []);
});
