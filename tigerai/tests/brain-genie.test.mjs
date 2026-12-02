// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import assert from "node:assert/strict";
import { fakeSecrets, secretFixture } from "./fixtures/brain-mask.mjs";
import { addBrainMessage, addBrainRoom, installRoomLocalSequences } from "./fixtures/brain-rooms.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { NextRequest } from "next/server";

const dir = mkdtempSync(join(tmpdir(), "tg-brain-genie-"));
process.env.TIGERAI_DATA_DIR = join(dir, "data");
process.env.TIGERAI_ENABLED = process.env.TIGERAI_BRAIN_ENABLED = "1";
const { closeDb, getDb } = await import("../db/store.ts");
const { createUser } = await import("../accounts/service.ts");
const { createEntry, changeEntry } = await import("../knowledge/entries/service.ts");
const { brainRoutes } = await import("../api/brain.ts");
const { ask, packEvidence, supportsNumbers } = await import("../brain/genie.ts");
const { bm25, corpus } = await import("../brain/retrieval.ts");
const { runModel } = await import("../brain/model.ts");
const { estimateTokens } = await import("../knowledge/budget.ts");
const { writeConnections } = await import("../provider/settings.ts");
after(() => { closeDb(); rmSync(dir, { recursive: true, force: true }); });

function person(name, role = "member") {
  return createUser(null, { email: name + "@test.invalid", name, role, mustChange: false, password: "Test-Pass-12345!" }).user;
}
const reader = person("reader");
const author = person("author");
const reviewer = person("reviewer", "admin");
const db = getDb();
function membership(room, user) {
  db.prepare("INSERT INTO room_members VALUES (?,?,?,?)").run(room, user.id, author.id, 1);
}
function message(roomId, text, kind = "human") {
  const { seq } = addBrainMessage(db, roomId, author.id, text, { kind });
  return { roomId, seq };
}
installRoomLocalSequences(db);
addBrainRoom(db, "visible", author.id, [reader.id, author.id, reviewer.id]);
addBrainRoom(db, "hidden", author.id, [author.id, reviewer.id]);
const supported = "急單要先確認庫存，再核准 -15.5 度的 PO-778。";
const a = message("visible", supported);
const b = message("visible", "插單流程須取得主管點頭，門檻 1,250 元。");
message("visible", "急單 AI-only", "ai");
const token = "sampleSensitive987";
message("visible", "密碼：" + token + " 是急單記錄的遮蔽測試。");
const signal = () => new AbortController().signal;
const fail = async () => { throw new Error("offline fake model"); };
const askWith = (question, model) => ask(reader.id, question, signal(), model);
const clarify = (room, seq) => brainRoutes("GET", ["citation", room, String(seq)], new Request("http://localhost"), reader.id, async () => ({}));

test("BM25 ranks term frequency and length after authorization, with stable ties", () => {
  const docs = ["排產 排產", "排產 長句很多其他內容", "急單", "急單"].map((text, seq) => ({ room_id: "r", seq, text, terms: "" }));
  assert.deepEqual(bm25(docs, "排產").map((doc) => doc.seq), [0, 1]);
  assert.deepEqual(bm25(docs, "急單").map((doc) => doc.seq), [2, 3]);
});

test("expands and reranks visible raw evidence; failure in either stage falls back to BM25", async () => {
  const baseline = await askWith("急單", fail);
  const stages = [];
  let firstEvidence;
  const ranked = await askWith("急單", async (stage, _, input) => {
    stages.push(stage);
    if (stage === "expand") return '["插單"]';
    if (stage === "rerank") {
      const { candidates } = JSON.parse(input);
      return JSON.stringify([candidates.find((c) => c.text.includes("插單")).id]);
    }
    firstEvidence = JSON.parse(input).evidence[0].text;
    throw new Error("no answer");
  });
  assert.deepEqual(stages, ["expand", "rerank", "answer"]);
  assert.match(firstEvidence, /插單/);
  assert.equal(ranked.parts[0].citations[0].seq, b.seq);
  assert.deepEqual(await askWith("急單", async (stage) => stage === "expand" ? '["插單"]' : fail()), baseline);
  assert.equal(baseline.mode, "excerpts");
});

test("budget includes serialized quotes and does not cut a numeric or product identifier", () => {
  const docs = Array.from({ length: 10 }, (_, i) => ({
    room_id: "r", seq: i, terms: "must not be sent", text: "原".repeat(880) + " " + "A123456789".repeat(20),
  }));
  const packed = packEvidence(docs);
  assert.ok(packed.length >= 3 && packed.length < docs.length);
  assert.ok(estimateTokens(JSON.stringify(packed.map(({ id, text }) => ({ id, text })))) <= 3000);
  assert.ok(packed.every((p) => p.text.endsWith("…") && !p.text.includes("A123")));
});

test("requires real citations and verifies numbers against each part's actual supplied quotes", async () => {
  const result = await askWith("急單", async (stage, _, input) => {
    if (stage !== "answer") return fail();
    const { evidence } = JSON.parse(input);
    const ref = evidence.find((e) => e.text.includes("PO-778")).id;
    return JSON.stringify([
      { text: supported, refs: [ref] },
      { text: "無效來源", refs: [999] },
    ]);
  });
  assert.deepEqual(result, { mode: "answer", parts: [{ text: supported, citations: [{ room_id: "visible", seq: a.seq }] }] });
  const citation = await clarify("visible", a.seq);
  assert.equal(citation.status, 200);
  assert.deepEqual(await citation.json(), { room_id: "visible", seq: a.seq, text: "急單要先確認庫存，再核准 -15.5 度的 PO-778。" });
  assert.equal((await clarify("hidden", a.seq)).status, 404);
  for (const [claim, quote, valid] of [
    ["-15.5", "15.5", false], ["-.5", "−０．５", true], ["12", "12.5%", false],
    ["9007199254740992", "9007199254740993", false], ["2000cc", "2000 元", false], ["A99B88", "99 88", false], ["A99B88", "a99b88", true],
    ["PO-778", "ＰＯ－７７８", true], ["-778", "甲-778", false], ["1250 元", "１，２５０ 元", true],
    ["30 分鐘", "214c39ba-2876-4441-9a31-333333333330", false],
  ]) assert.equal(supportsNumbers(claim, [quote]), valid, claim);
});

test("wrong numeric fields, units and absent Chinese numbers fall back to cited excerpts", async () => {
  const quote = "測試料件，重量 12 公斤，溫度 30 度";
  const source = message("visible", quote);
  for (const text of ["重量 30 公斤，溫度 12 度", "重量 30 度", "重量十二公斤", "價格三百元"]) {
    const result = await askWith("測試料件", async (stage, _, input) => {
      if (stage !== "answer") return fail();
      const ref = JSON.parse(input).evidence.find((item) => item.text === quote).id;
      return JSON.stringify([{ text, refs: [ref] }]);
    });
    assert.equal(result.mode, "excerpts", text);
    assert.deepEqual(result.parts[0], { text: quote, citations: [{ room_id: "visible", seq: source.seq }] });
  }
  assert.ok(supportsNumbers("價格三百元", ["原報價。價格三百元"]));
});

test("a request admitted by the gate is revoked even after the user is re-enabled", async (t) => {
  const { gate } = await import("../adapter/gate.ts");
  const { handle } = await import("../api/router.ts");
  const { createSessionCookie, SESSION_COOKIE } = await import("../accounts/session.ts");
  const operator = person("revocation-admin", "admin");
  const target = person("revoked-reader");
  membership("visible", target);

  writeConnections([{ id: "tigerai", baseUrl: "https://revocation.test.invalid/v1", enabled: true, defaultModel: "chat" }]);
  const waiting = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const { evidence } = JSON.parse(JSON.parse(options.body).messages[1].content);
    if (!evidence) return new Response(null, { status: 503 });
    waiting.resolve();
    await blocked.promise;
    return Response.json({ choices: [{ finish_reason: "stop", message: {
      content: '[{"text":"急單要先確認庫存。","refs":[1]}]',
    } }] });
  });

  const makeRequest = (user, path, method = "GET", data) => new NextRequest(`http://localhost/api/tg/${path}`, {
    method,
    headers: {
      cookie: `${SESSION_COOKIE}=${createSessionCookie(user.id, user.token_version)}`,
      "content-type": "application/json",
      "x-tg-token-version": "999999",
      "x-tg-token-expiry": "9999999999999",
    },
    body: data && JSON.stringify(data),
  });
  const forward = async (req, path) => {
    const admitted = await gate(req, false);
    if (admitted.status !== 200) return admitted;
    const headers = new Headers();
    for (const [key, value] of admitted.headers) {
      if (key.startsWith("x-middleware-request-")) headers.set(key.slice("x-middleware-request-".length), value);
    }
    if (path === "brain/ask") {
      assert.equal(headers.get("x-tg-token-version"), String(target.token_version));
      assert.ok(Number(headers.get("x-tg-token-expiry")) > Date.now());
      assert.notEqual(headers.get("x-tg-token-expiry"), "9999999999999");
    }
    return handle(new Request(req, { headers }), path.split("/"));
  };
  const pending = forward(makeRequest(target, "brain/ask", "POST", { question: "急單" }), "brain/ask");
  await Promise.race([waiting.promise, pending.then((response) => {
    throw new Error(`Ask ended before reaching the model (${response.status})`);
  })]);
  try {
    const path = `admin/users/${target.id}`;
    for (const status of ["disabled", "active"]) {
      assert.equal((await forward(makeRequest(operator, path, "PATCH", { status }), path)).status, 200);
    }
    assert.equal((await forward(makeRequest(target, "brain/entries"), "brain/entries")).status, 401);
  } finally {
    blocked.resolve();
  }
  assert.equal((await pending).status, 401);
});

test("fact enrichment checks all sources, disappears on withdrawal and stays out of prompts", async () => {
  const secret = message("hidden", "内部紀錄。");
  assert.equal(secret.seq, a.seq);
  const make = (content, sources) => {
    const e = createEntry(author.id, { type: "fact", scope: { kind: "company" }, content, sources });
    return changeEntry(reviewer.id, e.id, { revision: e.revision, action: "confirm" });
  };
  make("隱藏專詞 unseenuniqueterm", [a, secret]);
  const fact = make("inventoryuniqueterm", [a]);
  assert.equal(bm25(corpus(reader.id).docs, "unseenuniqueterm").length, 0);
  let evidence;
  const result = await askWith("inventoryuniqueterm", async (stage, _, input) => {
    if (stage === "answer") evidence = JSON.parse(input).evidence;
    return fail();
  });
  assert.equal(result.parts[0].citations[0].seq, a.seq);
  assert.ok(evidence.length && !evidence.some((e) => e.text.includes("inventoryuniqueterm")));
  changeEntry(reviewer.id, fact.id, { revision: fact.revision, action: "withdraw" });
  assert.equal((await askWith("inventoryuniqueterm", fail)).mode, "empty");
});

test("adding unreadable messages changes neither visible model inputs nor output", async () => {
  const run = async () => {
    const inputs = [];
    const result = await askWith("急單", async (stage, _, input) => {
      inputs.push([stage, input]);
      return stage === "expand" ? '["插單"]' : stage === "rerank" ? "[2,1]" : fail();
    });
    return { inputs, result };
  };
  const before = await run();
  const hidden = message("hidden", "插單 急單 插單 急單 is invisible");
  assert.deepEqual(await run(), before);
  assert.equal((await clarify("hidden", hidden.seq)).status, 404);
  assert.ok(!JSON.stringify(before).includes(token));
  assert.ok(!JSON.stringify(before).includes("AI-only"));
});

test("revocation during answering discards the result and the old index", async () => {
  const result = await askWith("急單", async (stage) => {
    if (stage !== "answer") return fail();
    db.prepare("DELETE FROM room_members WHERE room_id=? AND user_id=?").run("visible", reader.id);
    return '[{"text":"急單要先確認庫存。","refs":[1]}]';
  });
  assert.deepEqual(result, { mode: "empty", parts: [] });
  assert.equal((await clarify("visible", a.seq)).status, 404);
  assert.equal((await askWith("急單", fail)).mode, "empty");
  membership("visible", reader);
  assert.equal((await askWith("急單", fail)).mode, "excerpts");
});

test("model timeouts and cancellation stop waiting, and at most four calls run", async () => {
  const pending = (_, __, ___, sig) => new Promise((resolve) => sig.addEventListener("abort", () => resolve("late"), { once: true }));
  const keepAlive = setTimeout(() => {}, 100);
  try {
    const work = Array.from({ length: 4 }, (_, i) => runModel(i < 2 ? "alice" : "bob", pending, "expand", "", "", signal(), 20));
    assert.equal(await runModel("carol", async () => "unexpected", "expand", "", "", signal()), undefined);
    assert.deepEqual(await Promise.all(work), [undefined, undefined, undefined, undefined]);
    const caller = new AbortController();
    const cancelled = runModel("alice", pending, "expand", "", "", caller.signal);
    caller.abort();
    await assert.rejects(cancelled, { name: "AbortError" });
  } finally {
    clearTimeout(keepAlive);
  }
});

test("one user cannot take the other user's model allowance", async () => {
  let resume;
  const held = new Promise((resolve) => { resume = resolve; });
  const callFor = (user, model) => runModel(user, model, "expand", "", "", signal());
  const pending = [callFor("alice", () => held), callFor("alice", () => held)];
  try {
    assert.equal(await callFor("alice", async () => "unexpected"), undefined);
    assert.equal(await callFor("bob", async () => "available"), "available");
  } finally {
    resume("done");
    await Promise.all(pending);
  }
});

test("POST uses only the CE primary gateway, masks prompts and falls back after gateway failure", async (t) => {
  writeConnections([
    { id: "tigerai", baseUrl: "https://primary.test.invalid/v1", enabled: true, offered: ["chat"], defaultModel: "chat" },
    { id: "tigerai-2", baseUrl: "https://backup.test.invalid/v1", enabled: true, defaultModel: "chat" },
  ]);
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://primary.test.invalid/v1/chat/completions");
    assert.equal(options.redirect, "error");
    assert.ok(!options.body.includes(token));
    const body = JSON.parse(options.body);
    assert.equal(body.model, "chat");
    assert.ok(!("tools" in body));
    return new Response(null, { status: 503 });
  });
  const req = new Request("http://localhost/api/tg/brain/ask", { method: "POST" });
  const result = await brainRoutes("POST", ["ask"], req, reader.id, async () => ({ question: "急單 api_key=" + token }));
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("Cache-Control"), "no-store");
  const answer = await result.json();
  assert.equal(answer.mode, "excerpts");
  assert.ok(!JSON.stringify(answer).includes(token));
  assert.equal(fetch.mock.callCount(), 2);
  for (const call of fetch.mock.calls) await call.result;
});

test("opening a citation and returning model text both mask secrets", async () => {
  const source = message("visible", "遮蔽測試獨有字詞 secretsunique password=" + token);
  const result = await askWith("secretsunique", async (stage) => {
    if (stage !== "answer") return fail();
    return JSON.stringify([{ text: "password=" + token, refs: [1] }]);
  });
  assert.equal(result.mode, "answer");
  assert.match(result.parts[0].text, /\[redacted\]/);
  assert.equal(result.parts[0].citations[0].seq, source.seq);
  const opened = await clarify("visible", source.seq);
  assert.match((await opened.json()).text, /password=\[redacted\]/);
});

test("disabling the feature during a model call prevents publication", async () => {
  try {
    await assert.rejects(askWith("急單", async (stage) => {
      if (stage !== "answer") return fail();
      process.env.TIGERAI_BRAIN_ENABLED = "0";
      return '[{"text":"急單要先確認庫存。","refs":[1]}]';
    }), { status: 404 });
    assert.equal((await clarify("visible", a.seq)).status, 404);
  } finally {
    process.env.TIGERAI_BRAIN_ENABLED = "1";
  }
});

test("question and evidence are masked at every model stage", async () => {
  message("visible", "遮罩邊界測試 " + secretFixture);
  const inputs = new Map();
  await askWith("遮罩邊界測試 " + secretFixture, async (stage, _, input) => {
    inputs.set(stage, input);
    return "[]";
  });
  assert.deepEqual([...inputs.keys()], ["expand", "rerank", "answer"]);
  for (const input of inputs.values()) {
    assert.match(input, /\[redacted\]/);
    for (const [, marker] of fakeSecrets) assert.doesNotMatch(input, marker);
  }
});

test("Genie keeps paraphrased delivery, fixture and price answers", async () => {
  const quotes = [
    "示例精密的 A-1023 軸承座，客戶要求 12 月 18 日前交 300 件，單價 NT$1,250。",
    "決定：A-1023 治具由陳志明負責，12 月 8 日前完成修改。",
    "品保說 A-1023 上一批平面度超差 0.03mm，要先改治具才能量產。",
    "另外 B-77 外殼的報價維持 NT$860，不再降價。",
  ];
  const sources = quotes.map((quote) => message("visible", quote));
  const answers = [
    "A-1023 須於 12 月 18 日前交 300 件，單價 NT$1,250。",
    "治具由陳志明負責，12/8 前改好。",
    "A-1023 平面度超差 0.03 mm，量產前要修改治具。",
    "B-77 外殼報價 NT$860。",
  ];
  const cite = (i) => ({ room_id: "visible", seq: sources[i].seq });
  const query = (question, parts) => askWith(question, async (stage, _, input) => {
    if (stage !== "answer") return fail();
    const { evidence } = JSON.parse(input);
    return JSON.stringify(parts.map(([i, text]) => ({
      text, refs: [evidence.find((item) => item.text === quotes[i]).id],
    })));
  });
  const a1023 = "A-1023 什麼時候要交貨？治具誰負責？";
  const b77 = "B-77 外殼報價多少？";
  for (const [question, indexes] of [[a1023, [0, 1, 2]], [b77, [3]]]) {
    assert.deepEqual(await query(question, indexes.map((i) => [i, answers[i]])), {
      mode: "answer", parts: indexes.map((i) => ({ text: answers[i], citations: [cite(i)] })),
    });
  }
  assert.deepEqual(await query(a1023, [[0, answers[0]], [1, "治具由陳志明負責，12/18 前改好。"]]), {
    mode: "answer", parts: [
      { text: answers[0], citations: [cite(0)] },
      { kind: "excerpt", text: quotes[1], citations: [cite(1)] },
    ],
  });
});

test("claims require a matching literal field, value and unit within the cited clause", () => {
  for (const [claim, quotes, valid] of [
    ["溫度為 30 度、重量為 12 公斤", ["重量 12 公斤，溫度 30 度"], true],
    ["重量為 30 公斤，溫度為 12 度", ["重量 12 公斤，溫度 30 度"], false],
    ["重量為 12 公噸", ["重量 12 公斤"], false],
    ["重量是 30 公斤", ["溫度 30 度"], false],
    ["重量 30 度", ["重量 12 公斤，溫度 30 度"], false],
    ["12 公斤的重量", ["重量 12 公斤"], true],
    ["轉速為 1800", ["轉速 1800"], true],
    ["高度 30 度", ["溫度 30 度"], false],
    ["重量為 30 公斤", ["重量", "30 公斤"], false],
    ["重量為 30 公斤", ["重量，30 公斤"], false],
    ["重量，30 度", ["溫度，30 度"], false],
    ["重量十二公斤", ["重量 13 公斤"], false],
    ["價格三百元", ["價格二百元"], false],
    ["價格為三百元", ["原報價：價格三百元"], true],
    ["良率為 95%", ["良率 95％"], true],
    ["良率為 95%", ["折扣 95%"], false],
    ["B-77 外殼報價 NT$1,250", ["A-1023，報價 NT$1,250。B-77，報價 NT$860。"], false],
    ["B-78 外殼報價 NT$860", ["B-77 外殼報價 NT$860。"], false],
    ["B-77 外殼報價 US$860", ["B-77 外殼報價 NT$860。"], false],
  ]) assert.equal(supportsNumbers(claim, quotes), valid, claim);
});

test("excerpts and opened citations preserve original punctuation, digits and untouched characters", async () => {
  const source = message("visible", "originaldisplayfixture，數量３００件，密碼：ｓａｍｐｌｅ\u200bＳｅｎｓｉｔｉｖｅ９８７，備\u200b註。");
  const text = "originaldisplayfixture，數量３００件，密碼：[redacted]，備\u200b註。";
  const expected = { room_id: "visible", seq: source.seq };
  assert.deepEqual(await askWith("originaldisplayfixture", fail), {
    mode: "excerpts", parts: [{ text, citations: [expected] }],
  });
  assert.deepEqual(await (await clarify("visible", source.seq)).json(), { ...expected, text });
});
