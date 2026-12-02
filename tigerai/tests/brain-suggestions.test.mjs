// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import assert from "node:assert/strict";
import { fakeSecrets, secretFixture } from "./fixtures/brain-mask.mjs";
import { Worker } from "node:worker_threads";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "tg-brain-suggestions-"));
process.env.TIGERAI_DATA_DIR = join(dir, "data");
process.env.TIGERAI_ENABLED = process.env.TIGERAI_BRAIN_ENABLED = "1";
const { closeDb, getDb } = await import("../db/store.ts");
const { createUser, updateUser } = await import("../accounts/service.ts");
const { createEntry, changeEntry } = await import("../knowledge/entries/service.ts");
const { brainRoutes } = await import("../api/brain.ts");
const { decideSuggestion, generateSuggestions, readSuggestions } = await import("../brain/suggestions/service.ts");
after(() => { closeDb(); rmSync(dir, { recursive: true, force: true }); });

function person(name, role = "member") {
  return createUser(null, { email: name + "@test.invalid", name, role, mustChange: false, password: "Test-Pass-12345!" }).user;
}
const reader = person("reader");
const writer = person("writer");
const admin = person("admin", "admin");
const db = getDb();

function joinRoom(room, user) {
  db.prepare("INSERT INTO room_members VALUES (?,?,?,?)").run(room, user.id, writer.id, 1);
}
function leave(room, user) {
  db.prepare("DELETE FROM room_members WHERE room_id=? AND user_id=?").run(room, user.id);
}
function room(id, users = [reader, writer, admin]) {
  db.prepare("INSERT INTO rooms(id,name,owner_id,created_at) VALUES (?,?,?,?)").run(id, id, writer.id, 1);
  for (const user of users) joinRoom(id, user);
}
function message(roomId, text) {
  const seq = Number(db.prepare("INSERT INTO room_messages(room_id,author_id,text,ts) VALUES (?,?,?,?)")
    .run(roomId, writer.id, text, 1).lastInsertRowid);
  return { roomId, seq };
}
function repeated(id) {
  room(id);
  message(id, "進料檢驗要找誰？");
  message(id, "進料檢驗要找誰?");
}
const accept = async (_stage, _system, input) => {
  const { code, kind } = JSON.parse(input);
  return JSON.stringify({ code, kind });
};
const generate = (id, model = accept) => generateSuggestions(reader.id, id, new AbortController().signal, model);
const api = (user, method, path, action) => brainRoutes(method, ["suggestions", ...path],
  new Request("http://localhost"), user.id, async () => ({ action }));
async function responseView(response) {
  return [response.status, response.headers.get("cache-control"), await response.json()];
}

test("checks model selection and rechecks the saved candidate during adoption", async () => {
  repeated("snapshot");
  assert.deepEqual((await generate("snapshot", async () => '{"code":"invented","kind":"brain"}')).cards, []);
  assert.deepEqual((await generate("snapshot", async (...args) =>
    JSON.stringify({ ...JSON.parse(await accept(...args)), kind: "gap" }))).cards, []);
  const { cards: [card] } = await generate("snapshot");
  const before = db.prepare("SELECT selection FROM brain_suggestion_cards WHERE id=?").get(card.id).selection;
  db.prepare("UPDATE brain_suggestion_cards SET selection='null' WHERE id=?").run(card.id);
  const unavailable = await api(reader, "POST", ["snapshot", "cards", card.id], "adopt");
  assert.deepEqual(await responseView(unavailable), [404, "no-store", { error: "Not found" }]);
  assert.deepEqual(readSuggestions(reader.id, "snapshot").cards, []);
  db.prepare("UPDATE brain_suggestion_cards SET selection=? WHERE id=?").run(before, card.id);
  assert.equal((await api(reader, "POST", ["snapshot", "cards", card.id], "dismiss")).status, 200);
  assert.equal((await generate("snapshot")).cards[0].state, "dismissed");
  assert.deepEqual(readSuggestions(reader.id, "snapshot").todos, []);
});

test("concurrent adopters on separate SQLite connections share one to-do", async () => {
  repeated("concurrent");
  const { cards: [card] } = await generate("concurrent");
  const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const adopt = () => new Promise((resolve, reject) => {
    const code = `
      import { parentPort, workerData } from "node:worker_threads";
      import { decideSuggestion } from ${JSON.stringify(new URL("../brain/suggestions/service.ts", import.meta.url).href)};
      const ready = new Int32Array(workerData.barrier);
      if (Atomics.add(ready, 0, 1) === 0) {
        if (Atomics.wait(ready, 0, 1, 5000) === "timed-out") throw new Error("Concurrent adopter did not start");
      } else {
        Atomics.notify(ready, 0);
      }
      parentPort.postMessage(decideSuggestion(workerData.userId, "concurrent", workerData.cardId, "adopt").todoId);
    `;
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(code)}`), {
      workerData: { userId: reader.id, cardId: card.id, barrier },
      execArgv: ["--experimental-transform-types", "--import", new URL("./register.mjs", import.meta.url).href],
    });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (status) => { if (status !== 0) reject(new Error(`Worker exit ${status}`)); });
  });
  const results = await Promise.all([adopt(), adopt()]);
  const { todos, notifications } = readSuggestions(reader.id, "concurrent");
  assert.equal(todos.length, 1);
  assert.equal(todos[0].card.id, card.id);
  assert.deepEqual(results, [todos[0].id, todos[0].id]);
  assert.deepEqual(notifications, todos);
});

test("failed to-do insert rolls back the decision; retry creates one record", async () => {
  repeated("retry");
  const { cards: [card] } = await generate("retry", async () => { throw Error("offline"); })
    .then((panel) => { assert.deepEqual(panel.cards, []); return generate("retry"); });
  db.exec("CREATE TRIGGER todo_failure BEFORE INSERT ON brain_suggestion_todos BEGIN SELECT RAISE(ABORT, 'failed'); END;");
  try {
    assert.throws(() => decideSuggestion(reader.id, "retry", card.id, "adopt"), /failed/);
    const panel = readSuggestions(reader.id, "retry");
    assert.equal(panel.cards[0].state, "pending");
    assert.deepEqual(panel.todos, []);
    assert.deepEqual(panel.notifications, []);
  } finally {
    db.exec("DROP TRIGGER todo_failure");
  }
  const result = decideSuggestion(reader.id, "retry", card.id, "adopt");
  assert.deepEqual(decideSuggestion(reader.id, "retry", card.id, "adopt"), result);
  assert.equal(readSuggestions(reader.id, "retry").todos.length, 1);
});

test("source room revocation hides mixed-source gap, to-do and notification without moving other cards", async () => {
  repeated("origin");
  room("other");
  message("origin", "倉庫開門是幾點？");
  message("origin", "倉庫開門是幾點？");
  const local = message("origin", "請按抽樣要求檢查。");
  const remote = message("other", "抽樣規格已確定。");
  const entry = createEntry(writer.id, {
    type: "fact", content: "進料抽樣規格已確定", scope: { kind: "company" }, sources: [local, remote],
  });
  const confirmed = changeEntry(admin.id, entry.id, { action: "confirm", revision: entry.revision });
  const adminPanel = await generateSuggestions(admin.id, "origin", new AbortController().signal, accept);
  assert.equal(adminPanel.cards.length, 3);
  const gap = adminPanel.cards.find((card) => card.kind === "gap");
  assert.equal(gap.sources.length, 2);
  const { todoId } = decideSuggestion(admin.id, "origin", gap.id, "adopt");
  const visible = adminPanel.cards.filter((card) => card.kind === "brain");
  leave("other", admin);
  assert.deepEqual(readSuggestions(admin.id, "origin"), { cards: visible, todos: [], notifications: [] });
  for (const resource of ["todos", "notifications"]) {
    const lookup = (id) => api(admin, "GET", ["origin", resource, id]);
    assert.deepEqual(await responseView(await lookup(todoId)), await responseView(await lookup("missing")));
  }
  assert.equal((await api(admin, "POST", ["origin", "cards", gap.id], "adopt")).status, 404);
  let calls = 0;
  const afterRevocation = await generateSuggestions(admin.id, "origin", new AbortController().signal, async (...args) => {
    calls++;
    return accept(...args);
  });
  assert.equal(calls, 0);
  assert.deepEqual(afterRevocation, { cards: visible, todos: [], notifications: [] });
  joinRoom("other", admin);
  assert.equal((await api(admin, "GET", ["origin", "todos", todoId])).status, 200);
  changeEntry(admin.id, entry.id, { action: "withdraw", revision: confirmed.revision });
  assert.deepEqual(readSuggestions(admin.id, "origin"), { cards: visible, todos: [], notifications: [] });
});

test("another room member sees neither cards nor to-do references; even an admin needs room membership", async () => {
  repeated("private");
  const { cards: [card] } = await generate("private");
  const { todoId } = decideSuggestion(reader.id, "private", card.id, "adopt");
  for (const user of [writer, admin]) {
    assert.deepEqual(readSuggestions(user.id, "private"), { cards: [], todos: [], notifications: [] });
    assert.equal((await api(user, "POST", ["private", "cards", card.id], "adopt")).status, 404);
    assert.equal((await api(user, "GET", ["private", "notifications", todoId])).status, 404);
  }
  leave("private", admin);
  assert.deepEqual(await responseView(await api(admin, "GET", ["private"])),
    await responseView(await api(admin, "GET", ["missing"])));
});

test("feature shutdown or membership revocation while the model is pending blocks persisted results", async () => {
  repeated("inflight");
  await assert.rejects(generate("inflight", async (...args) => {
    leave("inflight", reader);
    return accept(...args);
  }), { status: 404 });
  joinRoom("inflight", reader);
  assert.deepEqual(readSuggestions(reader.id, "inflight").cards, []);
  try {
    await assert.rejects(generate("inflight", async (...args) => {
      process.env.TIGERAI_BRAIN_ENABLED = "0";
      return accept(...args);
    }), { status: 404 });
  } finally {
    process.env.TIGERAI_BRAIN_ENABLED = "1";
  }
  assert.deepEqual(readSuggestions(reader.id, "inflight").cards, []);
});


test("a revoked session cannot persist a suggestion even when the account is re-enabled", async () => {
  repeated("session-revoked");
  await assert.rejects(generate("session-revoked", async (...args) => {
    updateUser(admin.id, reader.id, { status: "disabled" });
    updateUser(admin.id, reader.id, { status: "active" });
    return accept(...args);
  }), { status: 401 });
  assert.deepEqual(readSuggestions(reader.id, "session-revoked").cards, []);
});

test("suggestion model receives masked subjects and source excerpts", async () => {
  room("mask-boundary");
  const question = "遮罩建議測試能怎麼做？ " + secretFixture;
  message("mask-boundary", question);
  message("mask-boundary", question);
  const inputs = [];
  await generate("mask-boundary", async (stage, system, input) => {
    inputs.push(input);
    return accept(stage, system, input);
  });
  assert.ok(inputs.length);
  for (const input of inputs) {
    assert.match(input, /\[redacted\]/);
    for (const [, marker] of fakeSecrets) assert.doesNotMatch(input, marker);
  }
});
