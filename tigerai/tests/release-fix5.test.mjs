// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { NextRequest } from "next/server";

const temp = mkdtempSync(join(tmpdir(), "tg-fix5-"));
const agent = join(temp, "agent");
process.env.TIGERAI_ENABLED = "1";
process.env.TIGERAI_DATA_DIR = join(temp, "data");
process.env.PI_CODING_AGENT_DIR = agent;
const { createUser } = await import("../accounts/service.ts");
const { closeDb, getDb } = await import("../db/store.ts");
const { createSessionCookie, SESSION_COOKIE } = await import("../accounts/session.ts");
const { gate } = await import("../adapter/gate.ts");
const { checkSessionFork, guardSessionStart } = await import("../adapter/index.ts");
const boundary = await import("../adapter/session-boundary.ts");
const { guardedSearch, guardStream, readWhileAuthorized } = await import("../adapter/guarded-read.ts");
const { registerOwner, roomSessionReadable } = await import("../rooms/ownership.ts");
const rooms = await import("../rooms/service.ts");
const { getAdditionalAllowedRoots } = await import("../../lib/allowed-roots.ts");
const { personalDir } = await import("../workspace.ts");

const admin = createUser(null, { name: "Sample Admin", email: "sample-admin@example.com", role: "admin", password: "Test-Pass-12345!", mustChange: false }).user;
const member = createUser(null, { name: "Sample Member", email: "sample-member@example.com", role: "member", password: "Test-Pass-12345!", mustChange: false }).user;
const actor = { id: admin.id, role: "admin" };
after(() => { closeDb(); rmSync(temp, { recursive: true, force: true }); });

function request(path, user = admin) {
  return new NextRequest(`http://localhost${path}`, { headers: {
    cookie: `${SESSION_COOKIE}=${createSessionCookie(user.id, user.token_version)}`,
    "x-tg-uid": user.id,
    "x-tg-token-version": String(user.token_version),
  } });
}

test("model list defaults to each caller's own allowed cwd, retaining scope and explicit cwd", async () => {
  for (const user of [admin, member]) {
    for (const search of ["", "?scope=all"]) {
      const response = await gate(request(`/api/models${search}`, user), false);
      const rewritten = new URL(response.headers.get("x-middleware-rewrite"));
      assert.equal(rewritten.pathname, "/api/models");
      assert.equal(rewritten.searchParams.get("cwd"), personalDir(user.id));
      assert.equal(rewritten.searchParams.get("scope"), search ? "all" : null);
      assert.ok(getAdditionalAllowedRoots().has(personalDir(user.id)));
    }
    const explicit = await gate(request("/api/models?cwd=%2Fexplicit&scope=all", user), false);
    assert.equal(explicit.headers.get("x-middleware-next"), "1");
    assert.equal(explicit.headers.get("x-middleware-rewrite"), null);
  }
});

test("the upstream model handler serves the provisioned model using the rewritten URL", async () => {
  const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("../../", import.meta.url)) } });
  const { GET } = await jiti.import("../../app/api/models/route.ts");
  const { provisionV1 } = await import("../provider/v1.ts");
  const originalFetch = globalThis.fetch;
  const endpoint = "https://example.com/v1";
  const keyPath = join(temp, "model-fixture-key");
  writeFileSync(keyPath, "synthetic-fixture", { mode: 0o600 });
  process.env.TIGERAI_V1_BASE_URL = endpoint;
  process.env.TIGERAI_V1_API_KEY_FILE = keyPath;
  globalThis.fetch = async (url, options) => String(url) === `${endpoint}/models`
    ? Response.json({ data: [{ id: "fixture-model" }] }) : originalFetch(url, options);
  try {
    assert.deepEqual((await provisionV1()).models, ["fixture-model"]);
    for (const user of [admin, member]) for (const query of ["", "?scope=all"]) {
      const gateResponse = await gate(request(`/api/models${query}`, user), false);
      const rewritten = gateResponse.headers.get("x-middleware-rewrite");
      const response = await GET(new Request(rewritten));
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).modelList.map(({ provider, id }) => [provider, id]), [["tigerai", "fixture-model"]]);
    }
    const other = join(temp, "outside-model-cwd");
    mkdirSync(other);
    assert.equal((await GET(new Request(`http://localhost/api/models?cwd=${encodeURIComponent(other)}`))).status, 403);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.TIGERAI_V1_BASE_URL;
    delete process.env.TIGERAI_V1_API_KEY_FILE;
  }
});

async function forwardedRequest(req, gateResponse) {
  const url = gateResponse.headers.get("x-middleware-rewrite") ?? req.url;
  const headers = new Headers();
  for (const name of gateResponse.headers.get("x-middleware-override-headers").split(",")) {
    headers.set(name, gateResponse.headers.get(`x-middleware-request-${name}`));
  }
  return new Request(url, { method: req.method, headers, body: req.method === "POST" ? await req.text() : undefined });
}

test("the model handler authorizes the default cwd with cold allowed roots", async () => {
  const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("../../", import.meta.url)) } });
  const { GET } = await jiti.import("../../app/api/models/route.ts");
  const resetRoots = () => {
    getAdditionalAllowedRoots().clear();
    globalThis.__piAllowedRootsCache = undefined;
  };
  try {
    for (const user of [admin, member]) for (const query of ["", "?scope=all"]) {
      resetRoots();
      const req = request(`/api/models${query}`, user);
      const gated = await gate(req, false);
      assert.ok(gated.headers.get("x-middleware-rewrite"));
      const forwarded = await forwardedRequest(req, gated);
      // Exercise both the rewrite destination and Next's original request URL.
      for (const url of [forwarded.url, req.url]) {
        resetRoots();
        const response = await GET(new Request(url, { headers: forwarded.headers }));
        assert.equal(response.status, 200, await response.clone().text());
        assert.ok(getAdditionalAllowedRoots().has(personalDir(user.id)));
      }
    }
  } finally {
    resetRoots();
  }
});

test("guarded GET opens a live unpersisted personal or bound channel session", async (t) => {
  const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("../../", import.meta.url)) } });
  const { POST: create } = await jiti.import("../../app/api/agent/new/route.ts");
  const { GET: tgRead, POST: tgPost } = await jiti.import("../../app/api/tg/[...path]/route.ts");
  const { getRpcSession } = await jiti.import("../../lib/rpc-manager.ts");
  const { resolveSessionPath } = await jiti.import("../../lib/session-reader.ts");
  const { ensurePersonalDir } = await import("../workspace.ts");
  const other = createUser(null, { name: "Sample Peer", email: "sample-peer@example.com", role: "member", password: "Test-Pass-12345!", mustChange: false }).user;
  const requestAs = (path, user, body) => new NextRequest(`http://localhost${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      cookie: `${SESSION_COOKIE}=${createSessionCookie(user.id, user.token_version)}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const start = async (user, cwd) => {
    const req = requestAs("/api/agent/new", user, { cwd, type: "ensure_session" });
    const gated = await gate(req, false);
    assert.equal(gated.headers.get("x-middleware-next"), "1", await gated.clone().text());
    const response = await create(await forwardedRequest(req, gated));
    assert.equal(response.status, 200, await response.clone().text());
    const { sessionId } = await response.json();
    const wrapper = getRpcSession(sessionId);
    assert.ok(wrapper?.isAlive());
    t.after(() => wrapper.shutdown());
    assert.ok(wrapper.sessionFile);
    assert.equal(await resolveSessionPath(sessionId), wrapper.sessionFile);
    assert.equal(existsSync(wrapper.sessionFile), false);
    return wrapper;
  };
  const read = async (user, path) => {
    const req = requestAs(path, user);
    const gated = await gate(req, false);
    if (gated.status !== 200) return gated;
    const forwarded = await forwardedRequest(req, gated);
    const parts = new URL(forwarded.url).pathname.split("/").slice(3);
    assert.equal(parts[0], "guarded-read");
    return tgRead(forwarded, { params: Promise.resolve({ path: parts }) });
  };
  const checkRunning = async (user, wrapper) => {
    const response = await read(user, `/api/agent/${wrapper.sessionId}`);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).running, true);
    assert.equal(existsSync(wrapper.sessionFile), false);
  };
  const own = await start(member, ensurePersonalDir(member.id));
  const id = own.sessionId;
  for (const path of [`/api/agent/${id}`, `/api/agent/${id}/events`, `/api/agent/${id}/lease`,
    `/api/sessions/${id}`, `/api/sessions/${id}/context`, `/api/sessions/${id}/state`, `/api/sessions/${id}/export`]) {
    assert.equal((await read(other, path)).status, 403, path);
  }
  await checkRunning(member, own);
  await checkRunning(admin, own);

  const outside = join(temp, "outside-session.jsonl");
  writeFileSync(outside, "outside SDK");
  symlinkSync(outside, own.sessionFile, "file");
  try {
    assert.equal((await read(member, `/api/agent/${id}`)).status, 404);
    rmSync(outside);
    assert.equal((await read(admin, `/api/agent/${id}`)).status, 404, "a dangling link is still a filesystem entry");
  } finally {
    rmSync(own.sessionFile);
  }

  // A missing filename under a symlinked, out-of-library parent is also refused.
  const sdkParent = dirname(own.sessionFile);
  const movedParent = join(temp, "outside-session-parent");
  renameSync(sdkParent, movedParent);
  try {
    symlinkSync(movedParent, sdkParent, "dir");
    assert.equal(existsSync(own.sessionFile), false);
    assert.equal((await read(member, `/api/agent/${id}`)).status, 404);
  } finally {
    rmSync(sdkParent, { force: true });
    renameSync(movedParent, sdkParent);
  }

  const room = rooms.createRoom(actor, "Sample empty channel", [member.id, other.id]);
  const shared = await start(other, rooms.roomDir(room.id));
  const parts = ["rooms", room.id, "bind"];
  const bind = requestAs(`/api/tg/${parts.join("/")}`, other, { sessionId: shared.sessionId });
  const bound = await tgPost(await forwardedRequest(bind, await gate(bind, false)), { params: Promise.resolve({ path: parts }) });
  assert.equal(bound.status, 200, await bound.clone().text());
  await checkRunning(member, shared);
  await checkRunning(admin, shared);
  rooms.deleteRoom(actor, room.id);
  const purge = rooms.purgeRoom(actor, room.id, { typedName: room.name, confirm: true });
  assert.equal((await read(member, `/api/agent/${shared.sessionId}`)).status, 404);
  assert.equal((await purge).sessionPurge, "complete");
  assert.equal((await read(admin, `/api/agent/${shared.sessionId}`)).status, 404);
});

test("admin cross-directory fork rejects a channel alias", () => {
  const room = rooms.createRoom(actor, "Sample fork");
  const alias = join(temp, "fork-alias");
  symlinkSync(rooms.roomDir(room.id), alias, "dir");
  assert.equal(checkSessionFork(request("/"), "historical", alias).status, 403);
});

test("a buffered export completed after revocation is discarded", async () => {
  let finishExport;
  const pending = new Promise((resolve) => { finishExport = resolve; });
  let allowed = true;
  const reading = readWhileAuthorized(() => allowed, () => pending);
  allowed = false;
  finishExport(new Response("<p>sample export</p>"));
  const response = await reading;
  assert.equal(response.status, 404);
  assert.doesNotMatch(await response.text(), /sample export/);
});

test("SSE rechecks on send and purge drops queued chunks and closes the source", async () => {
  let producer;
  let cancelled = 0;
  const id = randomUUID();
  let allowed = true;
  const response = guardStream(new Response(new ReadableStream({
    start(controller) { producer = controller; },
    cancel() { cancelled++; },
  })), id, () => allowed);
  const reader = response.body.getReader();
  producer.enqueue(new Uint8Array([1]));
  assert.deepEqual((await reader.read()).value, new Uint8Array([1]));
  producer.enqueue(new Uint8Array([2]));
  allowed = false;
  boundary.closeProtectedStreams([id]);
  await assert.rejects(reader.read(), /revoked/);
  assert.equal(cancelled, 1);
  assert.equal(boundary.protectedStreams.has(id), false);
});

test("a search spanning purge cannot refill the shared cache or return its old result", async () => {
  const cache = boundary.searchCache();
  let resume;
  const wait = new Promise((resolve) => { resume = resolve; });
  const lookup = guardedSearch(async () => {
    await wait;
    cache.sessions.set("old", {});
    cache.textChars += 1;
    return new Response("old");
  });
  boundary.invalidateSearch();
  resume();
  assert.deepEqual(await (await lookup).json(), { results: [], truncated: true });
  assert.equal(cache.sessions.has("old"), false);
  assert.equal(cache.textChars, 0);
});

const project = join(agent, "sessions", "sample-project");
mkdirSync(project, { recursive: true });
function file(id, cwd, filename = `sample_${id}.jsonl`, parentSession) {
  const path = join(project, filename);
  writeFileSync(path, `${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd, parentSession })}\n`);
  return path;
}

test("purge fences cross-directory history synchronously, removes internal alias and reduces retained data", async () => {
  const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("../../", import.meta.url)) } });
  const { startRpcSession, hasBusyRpcSessionForCwd } = await jiti.import("../../lib/rpc-manager.ts");
  const room = rooms.createRoom(actor, "Sample inventory");
  const root = randomUUID();
  const child = randomUUID();
  const source = file(root, rooms.roomDir(room.id));
  const derived = file(child, temp, undefined, source);
  const alias = join(project, `alias_${child}.jsonl`);
  symlinkSync(derived, alias, "file");
  registerOwner(root, admin.id, rooms.roomDir(room.id), "room-ai", room.id);
  rooms.deleteRoom(actor, room.id);
  const task = rooms.purgeRoom(actor, room.id, { typedName: room.name, confirm: true });
  assert.equal(roomSessionReadable(child), false);
  assert.throws(() => guardSessionStart(child, derived), { status: 404 });
  await assert.rejects(startRpcSession(child, derived, undefined), { status: 404 });
  assert.equal(hasBusyRpcSessionForCwd(temp), false);
  assert.equal((await task).sessionPurge, "complete");
  for (const path of [source, derived, alias]) assert.equal(existsSync(path), false);
  const db = getDb();
  assert.equal(db.prepare("SELECT name FROM room_purges WHERE room_id=?").get(room.id).name, "");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM room_purged_sessions WHERE room_id=?").get(room.id).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM room_purge_manifest WHERE room_id=?").get(room.id).n, 0);
  const extras = db.prepare("SELECT extra FROM audit").all().map(({ extra }) => extra).join(" ");
  assert.ok(!extras.includes(room.name) && !extras.includes(room.id) && !extras.includes(root));
  assert.equal(roomSessionReadable(child), false);
});

test("purge keeps an external project symlink and never deletes its target", async () => {
  const room = rooms.createRoom(actor, "Sample external");
  const dir = join(temp, "outside-sdk");
  mkdirSync(dir);
  const external = join(dir, "sample.jsonl");
  writeFileSync(external, "sealed fixture");
  const alias = join(agent, "sessions", "external-alias");
  symlinkSync(dir, alias, "dir");
  rooms.deleteRoom(actor, room.id);
  const result = await rooms.purgeRoom(actor, room.id, { typedName: room.name, confirm: true });
  assert.equal(result.sessionPurge, "incomplete");
  assert.equal(existsSync(external), true);
  assert.equal(existsSync(alias), true);
  rmSync(alias);
  assert.equal((await rooms.purgeRoom(actor, room.id, { typedName: room.name, confirm: true })).sessionPurge, "complete");
  assert.equal(existsSync(external), true);
});

test("retry leaves a newly reused SDK path and unrelated ID intact", async () => {
  const room = rooms.createRoom(actor, "Sample retry");
  const id = randomUUID();
  const cwd = rooms.roomDir(room.id);
  const entry = file(id, cwd);
  registerOwner(id, admin.id, cwd, "room-ai", room.id);
  const index = join(agent, "pi-web-session-index.json");
  mkdirSync(index);
  rooms.deleteRoom(actor, room.id);
  const purge = () => rooms.purgeRoom(actor, room.id, { typedName: room.name, confirm: true });
  assert.equal((await purge()).sessionPurge, "incomplete");
  assert.equal(existsSync(entry), false);
  rmSync(index, { recursive: true });
  const replacement = randomUUID();
  file(replacement, cwd, `sample_${id}.jsonl`);
  assert.equal((await purge()).sessionPurge, "incomplete");
  assert.equal(existsSync(entry), true);
  assert.equal(roomSessionReadable(replacement), true);
  rmSync(entry);
  assert.equal((await purge()).sessionPurge, "complete");
});


test("duplicate session IDs and a cwd-only historical file are held without deletion", async () => {
  const room = rooms.createRoom(actor, "Sample ambiguous");
  const id = randomUUID();
  const cwd = rooms.roomDir(room.id);
  const original = file(id, cwd);
  const duplicate = file(id, temp, `alternate_${id}.jsonl`);
  const cwdOnly = file(randomUUID(), cwd);
  registerOwner(id, admin.id, cwd, "room-ai", room.id);
  rooms.deleteRoom(actor, room.id);
  assert.equal((await rooms.purgeRoom(actor, room.id, { typedName: room.name, confirm: true })).sessionPurge, "incomplete");
  for (const path of [original, duplicate, cwdOnly]) assert.equal(existsSync(path), true);
});
