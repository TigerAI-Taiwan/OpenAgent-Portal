// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
// 1.1.3-ce: shared room memory (audience scope) and switching a person off (running / queued work).
// node --experimental-transform-types --import ./tigerai/tests/register.mjs --test tigerai/tests/ce-113-room-scope.test.mjs
// No test here looks at what a model says: they assert on scopes, which conversation is used, and what was dropped.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "tg-113-"));
process.env.TIGERAI_ENABLED = "1";
process.env.TIGERAI_DATA_DIR = join(dir, "data");
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const acc = await import("../accounts/service.ts");
const n8n = await import("../n8n/service.ts");
const mcp = await import("../n8nmcp/service.ts");
const web = await import("../web/settings.ts");
const { createN8nExtension } = await import("../n8n/extension.ts");
const { createMcpExtension } = await import("../n8nmcp/extension.ts");
const { registerOwner, canAccessSession, getOwner } = await import("../rooms/ownership.ts");
const { setRoomSpeaker, clearRoomSpeaker } = await import("../rooms/speaker.ts");
const aud = await import("../rooms/audience.ts");
const ai = await import("../rooms/ai.ts");
const rooms = await import("../rooms/service.ts");
const { getDb } = await import("../db/store.ts");

const PW = "Test-Pass-12345!";
const mk = (email, name, role = "member") => acc.createUser(null, { email, name, role, password: PW, mustChange: false }).user;
const admin = mk("admin@example.com", "Admin", "admin");
const fin1 = mk("fin1@example.com", "財務甲");
const fin2 = mk("fin2@example.com", "財務乙");
const sales = mk("sales@example.com", "業務丙");        // no finance group
const boss = mk("boss@example.com", "老闆", "admin");
const finance = acc.createGroup(null, { name: "財務部" });
const other = acc.createGroup(null, { name: "業務部" });
acc.setMembership(null, finance.id, fin1.id, true);
acc.setMembership(null, finance.id, fin2.id, true);
acc.setMembership(null, other.id, sales.id, true);

const hook = n8n.saveWebhook(admin.id, { name: "revenue", display_name: "月營收", url: "http://127.0.0.1:9/webhook/x", description: "d", group_ids: [finance.id] });
const srv = mcp.saveMcpServer(admin.id, { name: "fin-n8n", url: "http://127.0.0.1:9/mcp", group_ids: [finance.id], allow_tools: ["*"] });
void hook; void srv;

const db = getDb();
let roomSeq = 0;
function mkRoom(ownerId, memberIds) {
  const id = `r${String(++roomSeq).padStart(12, "0")}`;
  db.prepare("INSERT INTO rooms (id,name,owner_id,created_at) VALUES (?,?,?,?)").run(id, `room ${id}`, ownerId, Date.now());
  for (const m of new Set([ownerId, ...memberIds])) db.prepare("INSERT INTO room_members (room_id,user_id,added_by,added_at) VALUES (?,?,?,?)").run(id, m, ownerId, Date.now());
  return id;
}
const addMember = (roomId, uid) => db.prepare("INSERT OR IGNORE INTO room_members (room_id,user_id,added_by,added_at) VALUES (?,?,?,?)").run(roomId, uid, admin.id, Date.now());
const dropMember = (roomId, uid) => db.prepare("DELETE FROM room_members WHERE room_id=? AND user_id=?").run(roomId, uid);
const audits = (action) => db.prepare("SELECT * FROM audit WHERE action=?").all(action);

// ---- Hole 1a: the scope of a room run is what every member may reach ---------------------------------------------

test("tools in a room use the INTERSECTION of the members' scopes, whoever speaks", async () => {
  const roomA = mkRoom(fin1.id, [fin2.id]);            // finance only
  const roomB = mkRoom(fin1.id, [fin2.id, sales.id]);  // one member without the finance group
  registerOwner("sess-A", fin1.id, join(dir, "rooms/a"), "room-role", roomA);
  registerOwner("sess-B", fin1.id, join(dir, "rooms/b"), "room-role", roomB);
  const handlers = new Map(); const tools = new Map();
  createN8nExtension().factory({ on: (n, f) => handlers.set(n, f), registerTool: (t) => tools.set(t.name, t) });
  const ctx = (sid) => ({ sessionManager: { getSessionId: () => sid }, cwd: dir });
  const call = async (sid) => (await tools.get("n8n_webhook").execute("c", { name: "revenue" }, undefined, undefined, ctx(sid))).content[0].text;
  const origFetch = globalThis.fetch; globalThis.fetch = async () => new Response("{}", { status: 200 });
  try {
    setRoomSpeaker("sess-A", fin1.id);
    assert.doesNotMatch(await call("sess-A"), /No webhook named/, "all members have finance: the webhook works");
    assert.match(String(handlers.get("before_agent_start")({ systemPrompt: "" }, ctx("sess-A"))?.systemPrompt), /revenue/);
    clearRoomSpeaker("sess-A");

    // the speaker HAS the finance group, but a member of the room does not: nothing from n8n, in the prompt or as a call
    setRoomSpeaker("sess-B", fin1.id);
    assert.match(await call("sess-B"), /No webhook named/);
    assert.equal(handlers.get("before_agent_start")({ systemPrompt: "" }, ctx("sess-B")), undefined);
    clearRoomSpeaker("sess-B");

    // the lower-scope speaker gets nothing either way
    setRoomSpeaker("sess-B", sales.id);
    assert.match(await call("sess-B"), /No webhook named/);
    clearRoomSpeaker("sess-B");
  } finally { globalThis.fetch = origFetch; }
});

test("MCP connectors and the web switch follow the same intersection; a personal conversation is untouched", async () => {
  const roomA = mkRoom(fin1.id, [fin2.id]);
  const roomB = mkRoom(fin1.id, [fin2.id, sales.id]);
  const person = { id: fin1.id, role: "member" };
  registerOwner("sess-C", fin1.id, join(dir, "rooms/c"), "room-role", roomA);
  registerOwner("sess-D", fin1.id, join(dir, "rooms/d"), "room-role", roomB);
  setRoomSpeaker("sess-C", fin1.id); setRoomSpeaker("sess-D", fin1.id);
  assert.equal(aud.scopedList("sess-C", person, mcp.mcpServersFor, (s) => s.id).length, 1);
  assert.equal(aud.scopedList("sess-D", person, mcp.mcpServersFor, (s) => s.id).length, 0);
  // personal conversation (nobody speaking): the person's own list
  assert.equal(aud.scopedList("personal-1", person, mcp.mcpServersFor, (s) => s.id).length, 1);

  web.saveWebSettings(admin.id, { searxUrl: "http://127.0.0.1:9", enabled: true, groupIds: [finance.id] });
  assert.equal(aud.mayUseWebInAudience("sess-C", person), true);
  assert.equal(aud.mayUseWebInAudience("sess-D", person), false, "one member outside the web group switches it off for the room");
  assert.equal(aud.mayUseWebInAudience("personal-1", person), true);
  web.saveWebSettings(admin.id, { enabled: false });
  clearRoomSpeaker("sess-C"); clearRoomSpeaker("sess-D");
});

test("the MCP extension registers only the intersection (and drops it again when the audience narrows)", async () => {
  const roomB = mkRoom(fin1.id, [fin2.id]);
  registerOwner("sess-E", fin1.id, join(dir, "rooms/e"), "room-role", roomB);
  const handlers = new Map(); const reg = []; const unreg = [];
  createMcpExtension().factory({ on: (n, f) => handlers.set(n, f), registerTool() {}, registerMcpServer: (n) => reg.push(n), unregisterMcpServer: (n) => unreg.push(n), getAllTools: () => [] });
  const ctx = { sessionManager: { getSessionId: () => "sess-E" }, cwd: dir };
  setRoomSpeaker("sess-E", fin1.id);
  await handlers.get("before_agent_start")({}, ctx);
  assert.equal(reg.length, 1);
  addMember(roomB, sales.id);
  await handlers.get("before_agent_start")({}, ctx);
  assert.equal(unreg.length, 1, "the connector is unregistered once a member without access is in the room");
  clearRoomSpeaker("sess-E");
});

test("a scope that cannot be computed fails closed", () => {
  const person = { id: fin1.id, role: "member" };
  registerOwner("sess-F", fin1.id, dir, "room-role", mkRoom(fin1.id, []));
  setRoomSpeaker("sess-F", fin1.id);
  assert.deepEqual(aud.scopedList("sess-F", person, () => { throw new Error("boom"); }, (x) => x), []);
  assert.equal(aud.everyoneMay("sess-F", person, () => { throw new Error("boom"); }), false);
  clearRoomSpeaker("sess-F");
});

test("mustReset: narrower or unknown resets, equal or wider does not", () => {
  const s = (webhooks, mcpIds, web) => ({ webhooks, mcp: mcpIds, web });
  assert.equal(aud.mustReset(null, s([], [], false)), true, "no record");
  assert.equal(aud.mustReset(s([], [], false), null), true, "not comparable");
  assert.equal(aud.mustReset(s(["a", "b"], ["m"], true), s(["a", "b"], ["m"], true)), false);
  assert.equal(aud.mustReset(s(["a"], [], false), s(["a", "b"], ["m"], true)), false, "wider");
  assert.equal(aud.mustReset(s(["a", "b"], [], false), s(["a"], [], false)), true, "a webhook lost");
  assert.equal(aud.mustReset(s(["a"], ["m"], false), s(["a"], [], false)), true, "a connector lost");
  assert.equal(aud.mustReset(s(["a"], [], true), s(["a"], [], false)), true, "web lost");
  assert.equal(aud.mustReset(s(["a"], [], false), s(["b"], [], false)), true, "different, not wider");
});

// ---- fake runtime for the queue tests ---------------------------------------------------------------------------

const rpc = { sessions: new Map(), made: [], prompts: [], gate: null, aborts: [], destroyed: [], start: null };
globalThis.__testRpc = rpc;
function fakeWrapper(id) {
  const listeners = new Set();
  const w = {
    alive: true, isAlive() { return this.alive; },
    onEvent(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    async send(cmd) {
      if (cmd.type === "prompt") {
        rpc.prompts.push({ id, message: cmd.message });
        const done = () => setTimeout(() => listeners.forEach((l) => l({ type: "prompt_done" })), 0);
        if (rpc.gate) rpc.gate.then(done); else done();
        return {};
      }
      if (cmd.type === "abort") { rpc.aborts.push(id); setTimeout(() => listeners.forEach((l) => l({ type: "prompt_done" })), 0); return {}; }
      if (cmd.type === "get_last_assistant_text") return { text: "ok" };
      return {};
    },
    destroy() { this.alive = false; rpc.destroyed.push(id); },
  };
  rpc.sessions.set(id, w);
  return w;
}
rpc.start = async (tempKey) => { const id = `fake-${rpc.made.length + 1}`; rpc.made.push(id); return { realSessionId: id, session: fakeWrapper(id) }; };
const flush = () => ai.enqueueTask(async () => undefined);
const aiPosts = (roomId) => db.prepare("SELECT text FROM room_messages WHERE room_id=? AND kind='ai' ORDER BY seq").all(roomId).map((r) => r.text);
const ask = async (roomId, uid, text = "@AI hi") => { ai.enqueueAi(roomId, uid, 1000 + Math.floor(Math.random() * 1e6), text); await flush(); };
const boundOf = (roomId) => rooms.getRoom(roomId).bound_session_id;

// ---- Hole 1b: a narrower audience starts a fresh conversation ----------------------------------------------------

test("a shared conversation is retired when the audience gets narrower, kept when equal or wider", async () => {
  const r = mkRoom(fin1.id, [fin2.id]);
  await ask(r, fin1.id);
  const s1 = boundOf(r);
  assert.ok(s1, "first run creates the room conversation");
  assert.ok(aud.readRecordedScope(s1), "the scope it started under is recorded");
  await ask(r, fin2.id);
  assert.equal(boundOf(r), s1, "same audience: same conversation");

  addMember(r, sales.id);                               // narrower: a member without finance access
  assert.equal(canAccessSession({ id: sales.id, role: "member" }, s1), false, "closed to members the moment the audience narrows, before anybody asks again");
  assert.equal(canAccessSession({ id: fin2.id, role: "member" }, s1), false);
  await ask(r, fin1.id);
  const s2 = boundOf(r);
  assert.notEqual(s2, s1, "narrower audience: a new conversation");
  assert.equal(getOwner(s1).kind, "room-retired");
  assert.equal(canAccessSession({ id: sales.id, role: "member" }, s1), false, "a member can no longer open the retired transcript");
  assert.equal(canAccessSession({ id: fin2.id, role: "member" }, s1), false);
  assert.equal(canAccessSession({ id: admin.id, role: "admin" }, s1), true, "an administrator still can (the file is kept)");
  assert.ok(rpc.destroyed.includes(s1), "its live session is closed");
  assert.equal(canAccessSession({ id: fin2.id, role: "member" }, s2), true, "the new conversation is open to members");
  assert.equal(audits("room.session_reset").filter((a) => a.extra.includes(s1)).length, 1);

  await ask(r, sales.id);
  assert.equal(boundOf(r), s2, "no change in the audience: no reset");

  dropMember(r, sales.id);                              // wider again: no reset, just a new record
  await ask(r, fin1.id);
  assert.equal(boundOf(r), s2, "widening needs no reset");
  assert.deepEqual(aud.readRecordedScope(s2).webhooks, ["revenue"], "and the record follows the wider scope");

  addMember(r, sales.id);                               // narrower than the (re-)recorded scope again
  await ask(r, fin2.id);
  assert.notEqual(boundOf(r), s2);
});

test("a role conversation is judged the same way, and a conversation with no record is reset once", async () => {
  const r = mkRoom(fin1.id, [fin2.id]);
  const agent = db.prepare("SELECT id FROM agents LIMIT 1").get();
  if (agent) {
    ai.enqueueAi(r, fin1.id, 5000, "x", agent.id); await flush();
    const first = db.prepare("SELECT session_id FROM room_assistants WHERE room_id=? AND agent_id=?").get(r, agent.id)?.session_id;
    if (first) {
      addMember(r, sales.id);
      ai.enqueueAi(r, fin1.id, 5001, "x", agent.id); await flush();
      assert.notEqual(db.prepare("SELECT session_id FROM room_assistants WHERE room_id=? AND agent_id=?").get(r, agent.id)?.session_id, first);
    }
  }
  // legacy: a bound conversation from before 1.1.3 has no record
  const r2 = mkRoom(fin1.id, [fin2.id]);
  await ask(r2, fin1.id);
  const old = boundOf(r2);
  db.prepare("DELETE FROM room_scope WHERE session_id=?").run(old);
  await ask(r2, fin1.id);
  const fresh = boundOf(r2);
  assert.notEqual(fresh, old, "no record: reset once");
  await ask(r2, fin1.id);
  assert.equal(boundOf(r2), fresh, "and then it is stable");
});

test("(c) the 8-message history feed is the room's own history: removed members' lines stay visible to current members, so nothing is excluded", () => {
  // Documented, not changed: readMessages returns the whole room history to every current member (no join-time cut).
  const src = readFileSync(join(root, "tigerai/rooms/service.ts"), "utf8");
  assert.match(src, /WHERE m\.room_id=\? AND m\.seq>\?/, "no per-member visibility filter exists in readMessages");
  const ai_ = readFileSync(join(root, "tigerai/rooms/ai.ts"), "utf8");
  assert.match(ai_, /m\.room_id=\? AND m\.seq<\?/);
});

// ---- Hole 2: switching a person off stops what runs and what waits ----------------------------------------------

test("a queued request of a person who is switched off is dropped; the running one is aborted and not posted", async () => {
  const r = mkRoom(fin1.id, [fin2.id, sales.id]);
  rpc.prompts.length = 0; rpc.aborts.length = 0;
  let open; rpc.gate = new Promise((res) => { open = res; });
  ai.enqueueAi(r, fin2.id, 2001, "@AI one");   // runs first and blocks on the gate
  ai.enqueueAi(r, sales.id, 2002, "@AI two");  // queued behind it
  ai.enqueueAi(r, sales.id, 2003, "@AI three");
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(rpc.prompts.length, 1, "only the first is running");

  acc.updateUser(admin.id, sales.id, { status: "disabled" });
  open(); rpc.gate = null; await flush();
  assert.equal(rpc.prompts.length, 1, "the two queued requests never reached the model");
  assert.equal(audits("room.ai_dropped").filter((a) => a.actor_id === sales.id).length, 2);
  const stop = audits("member.work_stopped").find((a) => JSON.parse(a.extra).userId === sales.id);
  assert.ok(stop, "audited");
  assert.equal(JSON.parse(stop.extra).queued, "2");
});

test("a run that is in progress when its requester is switched off is aborted and its answer is not posted", async () => {
  const r = mkRoom(fin1.id, [fin2.id]);
  const before = aiPosts(r).length;
  rpc.prompts.length = 0; rpc.aborts.length = 0;
  let open; rpc.gate = new Promise((res) => { open = res; });
  ai.enqueueAi(r, fin2.id, 3001, "@AI go");
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(rpc.prompts.length, 1);
  acc.updateUser(admin.id, fin2.id, { status: "disabled" });
  assert.equal(rpc.aborts.length, 1, "abort was sent to the running room conversation");
  rpc.gate = null; open(); await flush(); await new Promise((res) => setTimeout(res, 20));
  assert.equal(aiPosts(r).length, before, "nothing is posted for a person who is gone");
  assert.ok(audits("room.ai_dropped").some((a) => a.actor_id === fin2.id && a.extra.includes("requester_inactive")));
});

test("a removed member's queued request is dropped too", async () => {
  const r = mkRoom(fin1.id, [boss.id]);
  rpc.prompts.length = 0;
  let open; rpc.gate = new Promise((res) => { open = res; });
  ai.enqueueAi(r, fin1.id, 4001, "@AI a");
  ai.enqueueAi(r, boss.id, 4002, "@AI b");
  await new Promise((res) => setTimeout(res, 50));
  dropMember(r, boss.id);
  open(); rpc.gate = null; await flush();
  assert.equal(rpc.prompts.length, 1);
  assert.ok(audits("room.ai_dropped").some((a) => a.actor_id === boss.id && a.extra.includes("requester_not_member")));
});

test("live personal conversations of the person are shut down", () => {
  const w = fakeWrapper("personal-live");
  registerOwner("personal-live", fin1.id, join(dir, "users", fin1.id), "chat", null);
  const other_ = fakeWrapper("someone-elses");
  registerOwner("someone-elses", admin.id, join(dir, "users", admin.id), "chat", null);
  const res = ai.stopWorkFor(fin1.id, admin.id);
  assert.equal(res.sessions >= 1, true);
  assert.equal(w.alive, false);
  assert.equal(other_.alive, true, "nobody else's conversation is touched");
});

test("a channel whose owner is switched off answers nothing until an administrator hands it over", async () => {
  const owner = mk("owner@example.com", "離職者");
  const r = mkRoom(owner.id, [fin1.id]);
  await ask(r, fin1.id);
  assert.equal(aiPosts(r).at(-1), "ok");
  acc.updateUser(admin.id, owner.id, { status: "disabled" });
  rpc.prompts.length = 0;
  await ask(r, fin1.id);
  assert.equal(rpc.prompts.length, 0, "no model call");
  assert.match(aiPosts(r).at(-1), /AI is paused/);
  assert.ok(audits("room.ai_refused").some((a) => a.extra.includes("owner_inactive")));
  db.prepare("UPDATE rooms SET owner_id=? WHERE id=?").run(fin1.id, r);   // what 離職與交接 does (org/handover.ts)
  await ask(r, fin1.id);
  assert.equal(rpc.prompts.length, 1, "after the hand-over it answers again");
});

test("upgrade: a shared room conversation with no scope record is closed to members at once, open to administrators; after @AI the new one is open", async () => {
  const r = mkRoom(fin1.id, [fin2.id]);
  await ask(r, fin1.id);
  const old = boundOf(r);
  db.prepare("DELETE FROM room_scope WHERE session_id=?").run(old);   // what a pre-1.1.3 conversation looks like
  assert.equal(canAccessSession({ id: fin2.id, role: "member" }, old), false);
  assert.equal(canAccessSession({ id: fin1.id, role: "member" }, old), false, "even the owner");
  assert.equal(canAccessSession({ id: admin.id, role: "admin" }, old), true);
  await ask(r, fin1.id);
  const fresh = boundOf(r);
  assert.notEqual(fresh, old);
  assert.equal(canAccessSession({ id: fin2.id, role: "member" }, fresh), true);
  // a conversation the member bound themselves (kind chat) is not a shared AI conversation and is unaffected
  registerOwner("own-bound", fin1.id, dir, "chat", r);
  assert.equal(canAccessSession({ id: fin1.id, role: "member" }, "own-bound"), true);
});
