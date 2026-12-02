// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { addBrainMessage, addBrainRoom, installRoomLocalSequences } from "./fixtures/brain-rooms.mjs";
import { NextRequest } from "next/server";

const dir = mkdtempSync(join(tmpdir(), "tg-brain-extension-"));
process.env.TIGERAI_DATA_DIR = dir;
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.TIGERAI_ENABLED = process.env.TIGERAI_BRAIN_ENABLED = "1";
const { closeDb, getDb } = await import("../db/store.ts");
const { createUser } = await import("../accounts/service.ts");
const { agentsFor } = await import("../agents/service.ts");
const { gate } = await import("../adapter/gate.ts");
const { createSessionCookie, SESSION_COOKIE } = await import("../accounts/session.ts");
const { filterIds, startExtensions, pendingRoleFor, guardSessionCommand } = await import("../adapter/index.ts");
const { ensureGenieRole, GENIE_ROLE_ID } = await import("../brain/genie-role.ts");
const { BRAIN_SESSION_KIND, canReadBrainSession, markLiveBrainSession, newBrainSessionId, rememberBrainEvidence, runAsBrainSpeaker } = await import("../brain/session.ts");
after(() => { closeDb(); rmSync(dir, { recursive: true, force: true }); });

const db = getDb();
ensureGenieRole();
ensureGenieRole();
function person(name, role = "member") {
  return createUser(null, { email: name + "@test.invalid", name, role, mustChange: false, password: "Test-Pass-12345!" }).user;
}
const owner = person("owner", "admin");
const outsider = person("outsider", "admin");
const member = person("member");
function request(who, role = GENIE_ROLE_ID) {
  return new Request("http://localhost", { headers: { "x-tg-uid": who.id, "x-tg-token-version": String(who.token_version ?? 0), "x-tg-token-expiry": String(Date.now() + 60_000), "x-agent-role": role } });
}
const prompt = { type: "prompt", message: "急單" };
const ctx = { owner: owner.id, cwd: dir };
const { createBrainExtension } = await import("../brain/extension.ts");
const { registerOwner } = await import("../rooms/ownership.ts");
const realId = newBrainSessionId();
registerOwner(realId, owner.id, dir, BRAIN_SESSION_KIND);
db.prepare("INSERT INTO session_roles (session_id,agent_id,user_id,created_at) VALUES (?,?,?,?)")
  .run(realId, GENIE_ROLE_ID, owner.id, Date.now());
markLiveBrainSession(realId);
const ext = createBrainExtension(ctx, "Role prompt");
let tool;
let activeTools;
const handlers = new Map();
ext.factory({
  registerTool(definition) { tool = definition; },
  on(name, handler) { handlers.set(name, handler); },
  setActiveTools(names) { activeTools = names; },
});
const toolCtx = { sessionManager: { getSessionId: () => realId, getSessionFile: () => undefined } };
const execute = (context = toolCtx) => tool.execute("t", { question: prompt.message }, undefined, undefined, context);
const asOwner = () => runAsBrainSpeaker(realId, owner.id, execute);

test("only the enabled private Genie role gets its one read-only tool", async () => {
  assert.equal(agentsFor(owner, { room: true }).some(({ id }) => id === GENIE_ROLE_ID), false);
  assert.equal(startExtensions({ sessionId: realId, cwd: dir }).some((e) => e.name === "tigerai-brain"), false);
  handlers.get("session_start")();
  assert.deepEqual(activeTools, ["query_brain"]);
  assert.equal(runAsBrainSpeaker(realId, owner.id, () =>
    handlers.get("tool_call")({ toolName: "bash" }, toolCtx)).block, true);
  db.prepare("UPDATE agents SET tool_names='[]' WHERE id=?").run(GENIE_ROLE_ID);
  try {
    assert.equal((await pendingRoleFor(request(owner), "__new__no-tools", dir, prompt)).status, 404);
    assert.equal((await asOwner()).content[0].text, "Not found");
  } finally {
    db.prepare("UPDATE agents SET tool_names='[\"query_brain\"]' WHERE id=?").run(GENIE_ROLE_ID);
  }
  assert.equal((await asOwner()).content[0].text, "Not found");
});

test("role grants, shared sessions, unrelated admins, disabled accounts and missing speakers fail closed", async () => {
  assert.equal((await pendingRoleFor(request(owner), "__new__room", join(dir, "rooms", "shared"), prompt)).status, 404);
  assert.equal((await guardSessionCommand(request(outsider), realId, prompt)).status, 404);
  assert.equal((await guardSessionCommand(request(outsider), "brain-private-missing", prompt)).status, 404);
  assert.deepEqual(await filterIds(request(outsider), [realId]), []);
  assert.equal((await execute()).content[0].text, "Not found");
  assert.equal(handlers.get("input")({}, toolCtx).action, "handled");
  const update = db.prepare("UPDATE session_owner SET room_id=? WHERE session_id=?");
  update.run("shared", realId);
  assert.equal(canReadBrainSession(realId, owner.id), false);
  update.run(null, realId);
  assert.equal(runAsBrainSpeaker(realId, owner.id, () =>
    handlers.get("tool_call")({ toolName: "query_brain" }, { sessionManager: { getSessionId: () => "unowned", getSessionFile: () => undefined } })).block, true);
  assert.equal((await pendingRoleFor(request(member), "__new__no-grant", dir, prompt)).status, 404);
  db.prepare("UPDATE agents SET group_ids='[\"some-group\"]' WHERE id=?").run(GENIE_ROLE_ID);
  try {
    assert.equal((await pendingRoleFor(request(member), "__new__unauthorized", dir, prompt)).status, 404);
  } finally {
    db.prepare("UPDATE agents SET group_ids='[]' WHERE id=?").run(GENIE_ROLE_ID);
  }
  db.prepare("UPDATE agents SET enabled=0 WHERE id=?").run(GENIE_ROLE_ID);
  try {
    assert.equal((await pendingRoleFor(request(owner), "__new__disabled-role", dir, prompt)).status, 404);
    assert.equal((await asOwner()).content[0].text, "Not found");
  } finally {
    db.prepare("UPDATE agents SET enabled=1 WHERE id=?").run(GENIE_ROLE_ID);
  }
  db.prepare("UPDATE users SET status='disabled' WHERE id=?").run(owner.id);
  try {
    assert.equal((await asOwner()).content[0].text, "Not found");
  } finally {
    db.prepare("UPDATE users SET status='active' WHERE id=?").run(owner.id);
  }
  process.env.TIGERAI_BRAIN_ENABLED = "0";
  try {
    assert.equal(createBrainExtension(ctx, "Role prompt"), undefined);
    assert.equal((await asOwner()).content[0].text, "Not found");
  } finally {
    process.env.TIGERAI_BRAIN_ENABLED = "1";
  }
});

test("the HTTP gate gives the same 404 for private and missing session IDs", async () => {
  const open = (user, id, path = `/api/sessions/${id}`, method = "GET") => gate(new NextRequest(`http://localhost${path}`, {
    method,
    headers: { cookie: `${SESSION_COOKIE}=${createSessionCookie(user.id, user.token_version)}` },
  }), false);
  markLiveBrainSession(realId);
  const readable = await open(owner, realId);
  assert.equal(readable.status, 200);
  assert.equal(readable.headers.get("cache-control"), "no-store");
  const events = `/api/agent/${realId}/events`;
  const stream = await open(owner, realId, events);
  assert.equal(new URL(stream.headers.get("x-middleware-rewrite")).pathname, `/api/tg/brain/session-events/${realId}`);
  assert.equal((await open(outsider, realId, events)).status, 404);
  assert.equal((await open(owner, realId, `/api/sessions/${realId}/fork`, "POST")).status, 404);
  assert.equal((await open(owner, realId, `/api/sessions/${realId}/export`)).status, 404);
  const denied = await open(outsider, realId);
  const missing = await open(outsider, "brain-private-missing");
  assert.equal(denied.status, 404);
  assert.equal(missing.status, 404);
  assert.deepEqual(await denied.json(), await missing.json());
});

test("hidden hits have no effect on the projection and a lost source blocks replay", async () => {
  for (const id of ["visible", "hidden"]) {
    db.prepare("INSERT INTO rooms(id,name,owner_id,created_at) VALUES (?,?,?,1)").run(id, id, member.id);
  }
  db.prepare("INSERT INTO room_members VALUES (?,?,?,1)").run("visible", owner.id, member.id);
  const msg = db.prepare("INSERT INTO room_messages(room_id,author_id,text,ts,kind) VALUES (?,?,?,1,'human')");
  const seq = Number(msg.run("visible", member.id, "急單由品管確認").lastInsertRowid);
  const before = await asOwner();
  msg.run("hidden", member.id, "急單急單機密");
  assert.deepEqual(await asOwner(), before);
  assert.deepEqual(JSON.parse(before.content[0].text), {
    excerpts: [{ text: "急單由品管確認", citations: [{ room_id: "visible", seq }] }],
  });
  assert.equal(canReadBrainSession(realId, owner.id), true);
  db.exec("SAVEPOINT missing_owner");
  try {
    db.prepare("DELETE FROM session_owner WHERE session_id=?").run(realId);
    assert.equal((await asOwner()).content[0].text, "Not found");
  } finally {
    db.exec("ROLLBACK TO missing_owner; RELEASE missing_owner");
  }
  db.prepare("DELETE FROM room_members WHERE room_id='visible' AND user_id=?").run(owner.id);
  assert.equal(canReadBrainSession(realId, owner.id), false);
  assert.equal((await asOwner()).content[0].text, "Not found");
});

test("equal sequences in two rooms retain both evidence refs and losing either denies the session", () => {
  installRoomLocalSequences(db);
  const refs = ["east", "west"].map((roomId) => {
    addBrainRoom(db, roomId, member.id, [owner.id]);
    const { seq } = addBrainMessage(db, roomId, member.id, "共用序號");
    return { roomId, seq };
  });
  assert.equal(refs[0].seq, refs[1].seq);
  const id = newBrainSessionId();
  registerOwner(id, owner.id, dir, BRAIN_SESSION_KIND);
  db.prepare("INSERT INTO session_roles (session_id,agent_id,user_id,created_at) VALUES (?,?,?,?)")
    .run(id, GENIE_ROLE_ID, owner.id, Date.now());
  rememberBrainEvidence(id, refs);
  for (const { roomId } of refs) {
    markLiveBrainSession(id);
    assert.equal(canReadBrainSession(id, owner.id), true);
    db.prepare("DELETE FROM room_members WHERE room_id=? AND user_id=?").run(roomId, owner.id);
    // Reset the generation alone to exercise actual evidence authorization.
    markLiveBrainSession(id);
    assert.equal(canReadBrainSession(id, owner.id), false);
    db.prepare("INSERT INTO room_members VALUES (?,?,?,1)").run(roomId, owner.id, member.id);
  }
});
