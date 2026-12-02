// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
// Regressions from the first run on clean demo data (no server needed):
//   node --experimental-transform-types --import ./tigerai/tests/register.mjs --test tigerai/tests/gen1-fixes.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { roomCommandRefused, ROOM_SESSION_MESSAGE } from "../rooms/room-guard.ts";

test("room-session guard: structure (route hook before any command runs; channel path is in-process, not HTTP)", () => {
  const route = readFileSync(new URL("../../app/api/agent/[id]/route.ts", import.meta.url), "utf8");
  const hook = route.indexOf("await tgAdapter.guardSessionCommand(req, id, body); // TG-HOOK:H13");
  assert.ok(hook > 0, "hook present");
  const refusal = route.indexOf("if (tgRoom) return tgRoom;");
  assert.ok(refusal > hook, "the route returns the guard's refusal");
  for (const dispatch of ["getRpcSession(id)", 'body.type === "set_tools"', "startRpcSession(id,", "existing.send(body)", "session.send(body)"]) {
    assert.ok(route.indexOf(dispatch) > refusal, `guard returns before ${dispatch}`);
  }
  const ai = readFileSync(new URL("../rooms/ai.ts", import.meta.url), "utf8");
  assert.ok(!/\/api\/agent\//.test(ai), "the channel drives the wrapper in-process, so the route guard cannot block it");
  assert.match(ai, /wrapper\.send\(\{ type: "prompt"/);
});

test("room-session guard: POST rejects commands to channel sessions with the 1.2.0-ce response", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tg-room-session-"));
  const env = {
    TIGERAI_ENABLED: "1",
    TIGERAI_BRAIN_ENABLED: "1",
    TIGERAI_DATA_DIR: dir,
    PI_CODING_AGENT_DIR: join(dir, "agent"),
  };
  const previousEnv = Object.keys(env).map((key) => [key, process.env[key]]);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("../../", import.meta.url)) } });
  const { closeDb } = await jiti.import("../db/store.ts");
  const { registerOwner } = await jiti.import("../rooms/ownership.ts");
  const { POST } = await jiti.import("../../app/api/agent/[id]/route.ts");
  try {
    for (const id of ["room-session", "brain-private-room-session"]) {
      registerOwner(id, "member", null, "room-ai", "shared-room");
      for (const type of ["prompt", "steer", "follow_up", "set_tools"]) {
        const req = new Request(`http://localhost/api/agent/${id}`, {
          method: "POST",
          headers: { "x-tg-uid": "member" },
          body: JSON.stringify({ type, message: "channel message" }),
        });
        const res = await POST(req, { params: Promise.resolve({ id }) });
        assert.equal(res.status, 403, `${id}: ${type}`);
        assert.equal(res.headers.get("cache-control"), "no-store");
        assert.deepEqual(await res.json(), {
          error: ROOM_SESSION_MESSAGE, code: "room-session", message: ROOM_SESSION_MESSAGE, accepted: false,
        });
      }
    }
  } finally {
    closeDb();
  }
});

test("room-session guard: every sending command is refused on a room session, reads and ordinary sessions pass", () => {
  assert.equal(ROOM_SESSION_MESSAGE, "這段對話只能從頻道使用");
  for (const type of ["prompt", "steer", "follow_up", "bash", "abort", "set_model", "set_tools", "compact", "navigate_tree", "fork", "extension_ui_response", undefined, 5])
    assert.equal(roomCommandRefused(true, type), true, String(type));
  for (const type of ["get_state", "get_tools", "get_commands", "get_last_assistant_text", "ensure_session"])
    assert.equal(roomCommandRefused(true, type), false, type);
  for (const type of ["prompt", "steer", "bash"]) assert.equal(roomCommandRefused(false, type), false, "ordinary session untouched");
});

// ---- error codes become Chinese on the page; unknown ones keep the server text ----
test("localizeError: known code and codeless message are Chinese, unknown stays as sent", async () => {
  const { localizeError } = await import("../pages/i18n.ts");
  assert.equal(localizeError("not_configured", "No base URL is configured"), "尚未設定 v1 基底網址");
  assert.equal(localizeError(undefined, "Administrator only"), "僅限管理員");
  assert.equal(localizeError("brand_new_code", "Something new"), "Something new");
});
