// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { NextRequest } from "next/server";
import { ROOM_SESSION_MESSAGE } from "../rooms/room-guard.ts";

const temp = mkdtempSync(join(tmpdir(), "tg-release-review-"));
const agentDir = join(temp, "agent");
process.env.TIGERAI_ENABLED = "1";
process.env.TIGERAI_DATA_DIR = join(temp, "data");
process.env.PI_CODING_AGENT_DIR = agentDir;

const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const { createUser } = await import("../accounts/service.ts");
const { createSessionCookie, SESSION_COOKIE } = await import("../accounts/session.ts");
const { closeDb, getDb, dbPath } = await import("../db/store.ts");
const rooms = await import("../rooms/service.ts");
const ai = await import("../rooms/ai.ts");
const { registerOwner } = await import("../rooms/ownership.ts");
const { gate } = await import("../adapter/gate.ts");
const { guardSessionCommand, pendingRoleFor, sidebarRevision } = await import("../adapter/index.ts");
const { handle } = await import("../api/router.ts");
const { listSessionsIncremental, flushSessionScanIndexForTests } = await import("../../lib/session-list-scanner.ts");

after(() => {
  delete globalThis.__testRpc;
  closeDb();
  rmSync(temp, { recursive: true, force: true });
});

function account(name, role = "member") {
  const user = createUser(null, { name, role, email: `${name}@example.com`, mustChange: false, password: "Test-Pass-12345!" }).user;
  return { ...user, token: createSessionCookie(user.id, user.token_version) };
}
const owner = account("ChannelOwner");
const member = account("ChannelMember");
const admin = account("OutsideAdmin", "admin");

function req(who, path, method = "GET", body, forwarded = false) {
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: {
      host: "localhost", cookie: `${SESSION_COOKIE}=${who.token}`, "Content-Type": "application/json",
      ...(forwarded ? { "x-tg-uid": who.id, "x-tg-token-version": String(who.token_version) } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("room AI persists context and remains in service while the generic write paths refuse", async () => {
  const room = rooms.createRoom(owner, "Purged channel", [member.id]);
  const cwd = rooms.roomDir(room.id);
  const wrappers = new Map();
  let stopped = 0;
  globalThis.__testRpc = { sessions: wrappers, async start() {
    const manager = SessionManager.create(cwd);
    const id = manager.getSessionId();
    let listener;
    const wrapper = {
      get sessionFile() { return manager.getSessionFile(); },
      isAlive: () => true, isRunning: () => false,
      onEvent(callback) { listener = callback; return () => { listener = undefined; }; },
      async send({ type, message }) {
        if (type === "get_last_assistant_text") return { text: "Fixture reply" };
        manager.appendMessage({ role: "user", content: message, timestamp: Date.now() });
        manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Fixture reply" }], timestamp: Date.now() });
        listener({ type: "prompt_done" });
      },
      async shutdown() { stopped++; wrappers.delete(id); },
    };
    wrappers.set(id, wrapper);
    return { realSessionId: id, session: wrapper };
  } };

  const marker = "CE synthetic room context marker";
  rooms.postMessage(member, room.id, marker);
  const first = rooms.postMessage(member, room.id, "@AI first question");
  ai.enqueueAi(room.id, member.id, first.seq, first.text);
  await ai.enqueueTask(async () => {});
  const id = rooms.getRoom(room.id).bound_session_id;
  const liveFile = wrappers.get(id).sessionFile;
  assert.match(readFileSync(liveFile, "utf8"), new RegExp(marker));
  assert.equal((await gate(req(member, `/api/sessions/${id}`), false)).headers.get("x-middleware-rewrite")?.includes("/api/tg/guarded-read/"), true);
  for (const actor of [member, admin]) {
    for (const [method, suffix] of [["PATCH", ""], ["DELETE", ""], ["POST", "/auto-name"]]) {
      assert.equal((await gate(req(actor, `/api/sessions/${id}${suffix}`, method), false)).status, 403);
    }
    assert.equal((await guardSessionCommand(req(actor, "/", "GET", undefined, true), id, { type: "prompt" })).status, 403);
    assert.equal((await pendingRoleFor(req(actor, "/", "GET", undefined, true), "__new__test", cwd)).status, 403);
  }
  const again = rooms.postMessage(member, room.id, "@AI second question");
  ai.enqueueAi(room.id, member.id, again.seq, again.text);
  await ai.enqueueTask(async () => {});
  assert.equal(rooms.readMessages(member, room.id).filter((m) => m.kind === "ai" && m.text === "Fixture reply").length, 2);

  const folder = join(agentDir, "sessions", "fixture");
  mkdirSync(folder, { recursive: true });
  const retired = randomUUID();
  const derived = randomUUID();
  const separate = randomUUID();
  registerOwner(retired, owner.id, cwd, "room-retired", room.id);
  const jsonl = (sid, workdir, parentSession, content) =>
    [JSON.stringify({ type: "session", version: 3, id: sid, cwd: workdir, parentSession, timestamp: new Date().toISOString() }),
      JSON.stringify({ type: "message", id: "1234", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content } })].join("\n") + "\n";
  const retiredPath = join(folder, `fixture_${retired}.jsonl`);
  const derivedPath = join(folder, `fixture_${derived}.jsonl`);
  const separatePath = join(folder, `fixture_${separate}.jsonl`);
  writeFileSync(retiredPath, jsonl(retired, cwd, undefined, marker));
  writeFileSync(derivedPath, jsonl(derived, temp, retiredPath, marker));
  writeFileSync(separatePath, jsonl(separate, temp, undefined, "Unrelated"));
  await listSessionsIncremental();
  flushSessionScanIndexForTests();
  const indexPath = join(agentDir, "pi-web-session-index.json");
  assert.ok(readFileSync(indexPath, "utf8").includes(marker));
  assert.equal((await gate(req(admin, `/api/sessions/${id}/export`), false)).headers.get("x-middleware-rewrite")?.includes("/api/tg/guarded-read/"), true);

  rooms.deleteRoom(admin, room.id);
  // A failing directory at the index path exercises a retry after both the
  // initial wrapper/JSONL cleanup and SQLite's independent completion.
  const oldIndex = join(temp, "old-index");
  renameSync(indexPath, oldIndex);
  mkdirSync(indexPath);
  const confirm = { confirm: true, typedName: room.name };
  const purgePath = `/api/tg/admin/rooms/${room.id}/purge`;
  const purge = () => handle(req(admin, purgePath, "POST", confirm, true), ["admin", "rooms", room.id, "purge"]);
  const failed = await (await purge()).json();
  assert.deepEqual(failed, { ok: true, logicalPurge: "complete", mediaPurge: "complete", sessionPurge: "incomplete" });
  assert.equal(rooms.listDeletedRooms(admin)[0].purging, 1);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM room_messages WHERE room_id=?").get(room.id).n, 0);
  assert.ok(!readFileSync(dbPath()).includes(marker));
  for (const sid of [id, retired, derived]) {
    for (const suffix of ["", "/export"]) assert.equal((await gate(req(admin, `/api/sessions/${sid}${suffix}`), false)).status, 404);
  }
  assert.equal(stopped, 1);
  rmSync(indexPath, { recursive: true });
  assert.deepEqual(await (await purge()).json(), { ok: true, logicalPurge: "complete", mediaPurge: "complete", sessionPurge: "complete" });
  assert.equal(rooms.listDeletedRooms(admin).length, 0);
  for (const name of readdirSync(agentDir, { recursive: true })) {
    if (name.endsWith(".jsonl") || name.endsWith("index.json")) assert.ok(!readFileSync(join(agentDir, name)).includes(marker));
  }
  assert.ok(existsSync(separatePath));
});

test("members can initialize, bind and read a channel conversation while generic writes are refused", async (t) => {
  const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("../../", import.meta.url)) } });
  const { POST: create } = await jiti.import("../../app/api/agent/new/route.ts");
  const { GET: read, POST: command } = await jiti.import("../../app/api/agent/[id]/route.ts");
  const room = rooms.createRoom(owner, "Member-bound channel", [member.id]);
  const cwd = rooms.roomDir(room.id);
  const createPath = "/api/agent/new";
  const start = (actor, type) => create(req(actor, createPath, "POST", { cwd, type }, true));
  assert.equal((await start(admin, "ensure_session")).status, 403);
  assert.equal((await start(member, "prompt")).status, 403);
  const made = await start(member, "ensure_session");
  assert.equal(made.status, 200);
  const { sessionId: id } = await made.json();
  assert.ok(id);
  const { getRpcSession } = await jiti.import("../../lib/rpc-manager.ts");
  t.after(async () => { await getRpcSession(id)?.shutdown(); });
  const agentPath = `/api/agent/${id}`;
  const sessionPath = `/api/sessions/${id}`;
  const params = { params: Promise.resolve({ id }) };
  const bindPath = `/api/tg/rooms/${room.id}/bind`;
  assert.equal((await handle(req(member, bindPath, "POST", { sessionId: id }, true), ["rooms", room.id, "bind"])).status, 200);

  const reads = [agentPath, sessionPath, `${sessionPath}/context`, `${agentPath}/events`];
  for (const path of reads) {
    assert.equal((await gate(req(owner, path), false)).headers.get("x-middleware-rewrite")?.includes("/api/tg/guarded-read/"), true);
  }
  assert.equal((await read(req(owner, agentPath), params)).status, 200);
  const { GET: readSession } = await jiti.import("../../app/api/sessions/[id]/route.ts");
  const { GET: readContext } = await jiti.import("../../app/api/sessions/[id]/context/route.ts");
  const { GET: readEvents } = await jiti.import("../../app/api/agent/[id]/events/route.ts");
  assert.equal((await readSession(req(owner, sessionPath), params)).status, 200);
  assert.equal((await readContext(req(owner, `${sessionPath}/context`), params)).status, 200);
  const events = await readEvents(req(owner, `${agentPath}/events`), params);
  try {
    assert.equal(events.status, 200);
    assert.equal(events.headers.get("content-type"), "text/event-stream");
  } finally {
    await events.body?.cancel();
  }
  const tools = await command(req(owner, agentPath, "POST", { type: "get_tools" }, true), params);
  assert.equal(tools.status, 200);
  assert.ok(!(await tools.json()).data.some(({ name }) => name === "bash" || name === "write"));
  for (const actor of [owner, member, admin]) {
    for (const [method, suffix] of [["PATCH", ""], ["DELETE", ""], ["POST", "/auto-name"], ["POST", "/fork"]]) {
      assert.equal((await gate(req(actor, sessionPath + suffix, method), false)).status, 403);
    }
    assert.equal((await command(req(actor, agentPath, "POST", { type: "prompt" }, true), params)).status, 403);
  }
  const outsider = account("ChannelOutsider");
  rooms.removeMember(owner, room.id, member.id);
  for (const actor of [outsider, member]) {
    for (const path of reads) assert.equal((await gate(req(actor, path), false)).status, 403);
  }
});

test("agent POST hides a channel session once permanent purge starts", async () => {
  const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("../../", import.meta.url)) } });
  const { POST } = await jiti.import("../../app/api/agent/[id]/route.ts");
  const room = rooms.createRoom(owner, "Agent purge guard", [member.id]);
  const id = randomUUID();
  registerOwner(id, owner.id, rooms.roomDir(room.id), "room-ai", room.id);
  const path = `/api/agent/${id}`;
  const prompt = () => req(member, path, "POST", { type: "prompt", message: "Fixture prompt" }, true);
  const post = () => POST(prompt(), { params: Promise.resolve({ id }) });

  rooms.deleteRoom(admin, room.id);
  const archived = await post();
  assert.equal(archived.status, 403);
  assert.equal(archived.headers.get("cache-control"), "no-store");
  assert.deepEqual(await archived.json(), {
    error: ROOM_SESSION_MESSAGE, code: "room-session", message: ROOM_SESSION_MESSAGE, accepted: false,
  });

  async function assertHidden() {
    for (const response of [await gate(prompt(), false), await post()]) {
      assert.equal(response.status, 404);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.deepEqual(await response.json(), { error: "Not found" });
    }
  }

  const { promise: sessionStart, resolve: finishStart } = Promise.withResolvers();
  const starting = ai.withRoomSessionStart(room.id, () => sessionStart);
  const purge = rooms.purgeRoom(admin, room.id, { confirm: true, typedName: room.name });
  try {
    assert.ok(rooms.getRoom(room.id), "the room row still exists when the purge marker is written");
    await assertHidden();
  } finally {
    finishStart();
    await starting;
    assert.equal((await purge).logicalPurge, "complete");
  }
  assert.equal(rooms.getRoom(room.id), null);
  await assertHidden();
});

test("bulk deletion authorizes the expanded targets before touching any file", async (t) => {
  const room = rooms.createRoom(owner, "Batch guard", [member.id]);
  const parent = randomUUID();
  const child = randomUUID();
  const cwd = rooms.roomDir(room.id);
  const parentPath = join(cwd, "parent.jsonl");
  const childPath = join(cwd, "child.jsonl");
  const timestamp = new Date().toISOString();
  for (const [id, file] of [[parent, parentPath], [child, childPath]]) {
    writeFileSync(file, JSON.stringify({ type: "session", id, cwd, timestamp }) + "\n");
  }
  registerOwner(child, owner.id, cwd, "room-ai", room.id);
  globalThis.__testSessionInfos = [
    { id: parent, path: parentPath, cwd },
    { id: child, path: childPath, cwd, relation: { kind: "side", parentSessionId: parent } },
  ];
  t.after(() => { delete globalThis.__testSessionInfos; });
  const path = "/api/tg/sidebar-delete";
  const call = (actor, ids) => handle(req(actor, path, "POST", { ids }, true), ["sidebar-delete"]);
  assert.equal((await call(member, [parent])).status, 403);
  assert.equal((await call(admin, [child])).status, 403);
  assert.equal((await call(admin, [parent])).status, 403);
  assert.ok(existsSync(parentPath));
  assert.ok(existsSync(childPath));
});

test("sidebar state and polling revisions are isolated by authenticated account", async () => {
  const root = (await import("../workspace.ts")).ensurePersonalDir(member.id);
  const sid = randomUUID();
  registerOwner(sid, member.id, root);
  const path = "/api/tg/sidebar-state";
  const call = (actor, body) => handle(req(actor, path, body ? "POST" : "GET", body, true), ["sidebar-state"]);
  const state = async (actor, body) => {
    const result = await call(actor, body);
    assert.equal(result.status, 200);
    return (await result.json()).state;
  };
  const legacy = join(agentDir, "pi-web-session-state.json");
  writeFileSync(legacy, JSON.stringify({ version: 1, revision: 27, sessions: { [sid]: { pinnedAt: 10 } }, projects: {}, projectNames: { [root]: "Legacy anonymous name" } }));
  assert.equal((await state(member)).sessions[sid], undefined);
  const pin = await state(member, { action: "pin-project", projectKey: root, root, pinned: true });
  assert.equal(pin.projects[root].root, root);
  await state(member, { action: "rename-project", projectKey: root, name: "Only one account" });
  const pinned = await state(member, { action: "set", ids: [sid], pinned: true });
  assert.equal((await sidebarRevision(req(member, path, "GET", undefined, true), () => -1)), pinned.revision);
  const untouched = await state(owner);
  assert.equal(untouched.projects[root], undefined);
  assert.equal(untouched.projectNames[root], undefined);
  assert.equal(untouched.revision, 0);
  for (const change of [
    { action: "set", ids: [sid], archived: true },
    { action: "read", ids: [sid] },
    { action: "restore", entries: [{ id: sid, pinnedAt: null, archivedAt: null }] },
    { action: "pin-project", projectKey: root, root, pinned: false },
    { action: "move-project", projectKey: root, anchorKey: untouched.projectOrder?.[0] ?? temp, position: "before", add: [] },
    { action: "rename-project", projectKey: root, name: "Injected" },
  ]) assert.equal((await call(owner, change)).status, 403);
  assert.deepEqual(await state(member), pinned);
  assert.equal((await gate(req(owner, "/api/sessions/ui-state"), false)).headers.get("x-middleware-rewrite"), `http://localhost${path}`);
});
