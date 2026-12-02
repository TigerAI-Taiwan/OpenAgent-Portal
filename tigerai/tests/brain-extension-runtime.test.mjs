// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { fakeSecrets, secretFixture } from "./fixtures/brain-mask.mjs";
import { createJiti } from "jiti";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

test("the H06 and H31 runtime keeps live Genie answers in memory and stops publishing after revocation", { timeout: 15_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tg-brain-runtime-"));
  process.env.TIGERAI_DATA_DIR = join(dir, "data");
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  process.env.TIGERAI_ENABLED = process.env.TIGERAI_BRAIN_ENABLED = "1";
  const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("../../", import.meta.url)) } });
  const { closeDb, getDb } = await jiti.import("../db/store.ts");
  const { createGroup, createUser, setMembership } = await jiti.import("../accounts/service.ts");
  const { ensureGenieRole, GENIE_ROLE_ID } = await jiti.import("../brain/genie-role.ts");
  const { POST: create } = await jiti.import("../../app/api/agent/new/route.ts");
  const { POST: command } = await jiti.import("../../app/api/agent/[id]/route.ts");
  const { GET: context } = await jiti.import("../../app/api/sessions/[id]/context/route.ts");
  const { getRpcSession } = await jiti.import("../../lib/rpc-manager.ts");
  const { brainEventResponse } = await jiti.import("../brain/rpc-events.ts");
  const { markdownRemarkPlugins, markdownRehypePlugins } = await jiti.import("../../lib/markdown.ts");
  const { buildDebugSnapshot } = await jiti.import("../../lib/debug-snapshot.ts");
  const wrappers = [];
  t.after(async () => {
    await Promise.all(wrappers.map((wrapper) => wrapper.shutdown()));
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  });

  const user = createUser(null, {
    name: "Genie Reader", email: "reader@test.invalid", role: "member", mustChange: false, password: "Test-Pass-12345!",
  }).user;
  const { ensurePersonalDir } = await jiti.import("../workspace.ts");
  const cwd = ensurePersonalDir(user.id);
  const db = getDb();
  ensureGenieRole();
  const trial = createGroup(user.id, { name: "Brain trial" });
  setMembership(user.id, trial.id, user.id, true);
  db.prepare("UPDATE agents SET group_ids=? WHERE id=?").run(JSON.stringify([trial.id]), GENIE_ROLE_ID);
  db.prepare("INSERT INTO rooms(id,name,owner_id,created_at) VALUES ('room','Room',?,1)").run(user.id);
  db.prepare("INSERT INTO room_members VALUES ('room',?,?,1)").run(user.id, user.id);
  db.prepare("INSERT INTO room_messages(room_id,author_id,text,ts,kind) VALUES ('room',?,'急單由品管確認',1,'human')").run(user.id);

  db.prepare("INSERT INTO room_messages(room_id,author_id,text,ts,kind) VALUES ('room',?,?,1,'human')")
    .run(user.id, "急單模型邊界 " + secretFixture);

  const req = new Request("http://localhost/api/agent/new", {
    method: "POST",
    headers: { "x-tg-uid": user.id, "x-tg-token-version": String(user.token_version ?? 0), "x-tg-token-expiry": String(Date.now() + 60_000), "x-agent-role": GENIE_ROLE_ID },
    body: JSON.stringify({ cwd, type: "ensure_session", toolNames: ["bash"] }),
  });
  const prompt = { type: "prompt", message: "急單\n" + secretFixture };
  const start = () => create(req.clone());
  const started = await start();
  assert.equal(started.status, 200, await started.clone().text());
  const { sessionId: realSessionId } = await started.json();
  const params = { params: Promise.resolve({ id: realSessionId }) };
  const send = (body) => command(new Request(`http://localhost/api/agent/${realSessionId}`, {
    method: "POST", headers: req.headers, body: JSON.stringify(body),
  }), params);
  const read = () => context(new Request(`http://localhost/api/sessions/${realSessionId}/context`, { headers: req.headers }), params);
  const session = getRpcSession(realSessionId);
  assert.ok(session);
  wrappers.push(session);
  assert.equal(session.sessionFile, "");
  assert.equal(session.inner.sessionManager.isPersisted(), false);
  assert.deepEqual((await session.send({ type: "get_tools" })).map((tool) => [tool.name, tool.active]), [["query_brain", true]]);

  const faux = fauxProvider({ models: [{ id: "faux-model" }] });
  session.inner.modelRuntime.registerNativeProvider(faux.provider);
  await session.inner.setModel(faux.getModel("faux-model"));
  const expiry = Date.now() + 10_000;
  const expired = brainEventResponse(req, realSessionId, user.id, user.token_version, expiry).body.getReader();
  await expired.read();
  const now = Date.now;
  const mockedClock = t.mock.method(Date, "now", () => Math.max(now(), expiry));
  await assert.rejects(expired.read(), /Conversation unavailable/);
  mockedClock.mock.restore();

  const reader = brainEventResponse(req, realSessionId, user.id, user.token_version ?? 0, Date.now() + 60_000).body.getReader();
  const events = [];
  const collect = (async () => {
    const decoder = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      events.push(JSON.parse(decoder.decode(value).slice(6)));
    }
  })();
  const ended = assert.rejects(collect, /Conversation unavailable/);
  const debug = buildDebugSnapshot(realSessionId);
  assert.equal(debug.session.wrapper, null);
  assert.equal(debug.sessions.some(({ sessionId }) => sessionId === realSessionId), false);
  assert.equal(debug.server.wrappers.alive, 0);
  assert.equal(debug.server.eventStreams.total, 0);
  const modelInputs = [];
  const renderedMedia = [
    "![photo](https://media.invalid/p.png)", "![sound](https://media.invalid/p.wav)",
    "![reference][picture]\n\n[picture]: //media.invalid/p.png",
    '<img src="https://media.invalid/p.png"><iframe src="https://media.invalid/p"></iframe>',
    '<video src="//media.invalid/p.mp4"></video><audio src="//media.invalid/p.wav"></audio>',
  ].join("\n\n");
  faux.setResponses([
    (input) => {
      modelInputs.push(input);
      return fauxAssistantMessage([fauxToolCall("query_brain", { question: "急單" })], { stopReason: "toolUse" });
    },
    (input) => {
      modelInputs.push(input);
      return fauxAssistantMessage([fauxText("依房間 room 訊息 1，急單由品管確認。\n\n" + renderedMedia)]);
    },
  ]);
  for (const invalid of [{ type: "bash" }, { type: "clone" }, { type: "set_tools" }, { ...prompt, message: " /skill:run" }]) {
    assert.equal((await send(invalid)).status, 404);
  }
  assert.equal((await send(prompt)).status, 200);
  await session.inner.waitForIdle();
  const result = session.inner.agent.state.messages.find(({ role }) => role === "toolResult");
  assert.match(result.content[0].text, /急單由品管確認/);
  assert.equal(session.sessionFile, "");
  assert.equal(readdirSync(dir, { recursive: true }).some((file) => String(file).endsWith(".jsonl")), false);
  assert.match(JSON.stringify(events), /急單由品管確認/);
  const contextResponse = await (await read()).text();
  assert.match(contextResponse, /急單由品管確認/);
  assert.doesNotMatch(contextResponse, /!\[|<(?:img|iframe|video|audio)/i);
  assert.equal(modelInputs.length, 2);
  for (const input of modelInputs) {
    for (const [, marker] of fakeSecrets) assert.doesNotMatch(JSON.stringify(input), marker);
  }
  const reply = events.find((event) => event.type === "message_end" && event.message.role === "assistant" &&
    event.message.content.some((block) => block.type === "text"));
  const rendered = renderToStaticMarkup(React.createElement(ReactMarkdown, {
    remarkPlugins: markdownRemarkPlugins, rehypePlugins: markdownRehypePlugins,
  }, reply.message.content[0].text));
  assert.doesNotMatch(rendered, /<(?:img|video|audio|iframe|source|link)\b|\bsrc(?:set)?="/i);

  // Background code can target the wrapper, but it has no authenticated speaker.
  const before = session.inner.agent.state.messages.length;
  await session.send(prompt);
  await session.inner.waitForIdle();
  assert.equal(session.inner.agent.state.messages.length, before);

  let modelStarted;
  let modelAborted;
  const startedModel = new Promise((resolve) => { modelStarted = resolve; });
  const abortedModel = new Promise((resolve) => { modelAborted = resolve; });
  faux.setResponses([(_input, { signal }) => new Promise((resolve) => {
    signal.addEventListener("abort", () => {
      modelAborted();
      resolve(fauxAssistantMessage([fauxText("此撤權後事件不可發布")]));
    }, { once: true });
    modelStarted();
  })]);
  await send(prompt);
  await startedModel;
  db.prepare("DELETE FROM room_members WHERE room_id='room' AND user_id=?").run(user.id);
  db.prepare("INSERT INTO room_members VALUES ('room',?,?,1)").run(user.id, user.id);
  await abortedModel;
  await session.inner.waitForIdle();
  await ended;
  assert.doesNotMatch(JSON.stringify(events), /此撤權後事件不可發布/);
  assert.equal((await send(prompt)).status, 404);
  assert.equal(brainEventResponse(req, realSessionId, user.id, user.token_version ?? 0, Date.now() + 60_000).status, 404);
  assert.equal(getRpcSession(realSessionId), undefined);
  assert.equal((await read()).status, 404);

  const replacement = await start();
  assert.equal(replacement.status, 200);
  const { sessionId: otherId } = await replacement.json();
  wrappers.push(getRpcSession(otherId));
  const deadlineWrapper = getRpcSession(otherId);
  deadlineWrapper.inner.modelRuntime.registerNativeProvider(faux.provider);
  await deadlineWrapper.inner.setModel(faux.getModel("faux-model"));
  const turnExpiry = Date.now() + 10_000;
  const turnHeaders = new Headers(req.headers);
  turnHeaders.set("x-tg-token-expiry", String(turnExpiry));
  const turnStream = brainEventResponse(req, otherId, user.id, user.token_version, Date.now() + 60_000).body.getReader();
  const turnEvents = (async () => { while (!(await turnStream.read()).done) { /* drain */ } })();
  const turnClosed = assert.rejects(turnEvents, /Conversation unavailable/);
  const entered = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  faux.setResponses([(_input, { signal }) => new Promise((resolve) => {
    signal.addEventListener("abort", () => {
      cancelled.resolve();
      resolve(fauxAssistantMessage("expired turn"));
    }, { once: true });
    entered.resolve();
  })]);
  const deadlineResponse = await command(new Request(`http://localhost/api/agent/${otherId}`, {
    method: "POST", headers: turnHeaders, body: JSON.stringify(prompt),
  }), { params: Promise.resolve({ id: otherId }) });
  assert.equal(deadlineResponse.status, 200);
  await entered.promise;
  const turnClock = t.mock.method(Date, "now", () => Math.max(now(), turnExpiry));
  await Promise.all([cancelled.promise, turnClosed, deadlineWrapper.inner.waitForIdle()]);
  turnClock.mock.restore();

  const versionSession = await start();
  assert.equal(versionSession.status, 200);
  const { sessionId: versionId } = await versionSession.json();
  wrappers.push(getRpcSession(versionId));
  const staleStream = brainEventResponse(req, versionId, user.id, user.token_version, Date.now() + 60_000).body.getReader();
  await staleStream.read();
  db.prepare("UPDATE users SET token_version=token_version+1 WHERE id=?").run(user.id);
  await assert.rejects(staleStream.read(), /Conversation unavailable/);
});
