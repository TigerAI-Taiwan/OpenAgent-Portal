// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { NextRequest } from "next/server";

const dir = mkdtempSync(join(tmpdir(), "tg-brain-"));
process.env.TIGERAI_DATA_DIR = join(dir, "data");
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.TIGERAI_ENABLED = "1";
after(() => rmSync(dir, { recursive: true, force: true }));

const { proxyGate } = await import("../adapter/index.ts");
const { createUser, updateUser } = await import("../accounts/service.ts");
const route = await import("../../app/api/tg/[...path]/route.ts");
const password = "Test-Pass-12345!";
const admin = createUser(null, { email: "admin@example.com", name: "Admin", role: "admin", password, mustChange: false }).user;
const member = createUser(admin.id, { email: "member@example.com", name: "Member", role: "member", password, mustChange: false }).user;

function request(path, method = "GET", user) {
  return new NextRequest(`http://localhost/api/tg/${path}`, {
    method,
    // The upstream proxy normally supplies this header after authenticating the cookie.
    headers: user ? { "x-tg-uid": user.id, "x-tg-token-version": String(user.token_version ?? 0) } : undefined,
  });
}

function call(path, method = "GET", user) {
  return route[method](request(path, method, user), { params: Promise.resolve({ path: path.split("/") }) });
}

test("brain defaults off and requires both flags to be exactly 1", async () => {
  for (const [moduleFlag, brainFlag] of [["1", undefined], ["1", "0"], ["1", "true"], ["0", "1"]]) {
    process.env.TIGERAI_ENABLED = moduleFlag;
    if (brainFlag === undefined) delete process.env.TIGERAI_BRAIN_ENABLED;
    else process.env.TIGERAI_BRAIN_ENABLED = brainFlag;
    for (const [path, method, user] of [["brain", "GET"], ["brain/entries", "GET", member], ["brain/ask", "POST", member]]) {
      assert.equal((await proxyGate(request(path, method, user))).status, 404);
      assert.equal((await call(path, method, user)).status, 404);
    }
  }
  assert.equal(proxyGate(request("knowledge/roles")), null);
});

test("only active CE accounts reach the enabled API skeleton", async () => {
  process.env.TIGERAI_ENABLED = "1";
  process.env.TIGERAI_BRAIN_ENABLED = "1";
  assert.equal((await call("brain/entries")).status, 401);
  const entries = await call("brain/entries", "GET", member);
  assert.equal(entries.status, 200);
  assert.equal(entries.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await entries.json(), { entries: [] });
  assert.equal((await call("brain/ask", "POST", member)).status, 415);
  updateUser(admin.id, member.id, { status: "disabled" });
  assert.equal((await call("brain/entries", "GET", member)).status, 401);
  assert.equal((await call("me", "GET", member)).status, 401);
});

test("the brain flag only adds its UI capability and preserves CE routes", async () => {
  process.env.TIGERAI_ENABLED = "1";
  for (const path of ["knowledge/roles", "agents", "me"]) {
    process.env.TIGERAI_BRAIN_ENABLED = "0";
    const off = await call(path, "GET", admin);
    assert.equal(off.status, 200, path);
    const original = await off.json();
    assert.equal(original.canUseBrain, undefined);
    process.env.TIGERAI_BRAIN_ENABLED = "1";
    const on = await call(path, "GET", admin);
    assert.equal(on.status, 200, path);
    assert.deepEqual(await on.json(), path === "me" ? { ...original, canUseBrain: true } : original);
  }
});
