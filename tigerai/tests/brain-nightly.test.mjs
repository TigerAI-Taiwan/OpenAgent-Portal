// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import assert from "node:assert/strict";
import { fakeSecrets, secretFixture } from "./fixtures/brain-mask.mjs";
import { addBrainMessage, addBrainRoom, installRoomLocalSequences } from "./fixtures/brain-rooms.mjs";
import { Worker } from "node:worker_threads";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { afterEach, beforeEach, test } from "node:test";

const { closeDb, getDb } = await import("../db/store.ts");
const { brainRoutes } = await import("../api/brain.ts");
const { createEntry, changeEntry } = await import("../knowledge/entries/service.ts");
const { config, saveSettings } = await import("../knowledge/nightly/settings.ts");
const { nightStatus, retryBlocked, runNight } = await import("../knowledge/nightly/run.ts");
const { messageInput, prepareCandidates } = await import("../knowledge/extract/batch.ts");
const { prepareCards, publishCards } = await import("../knowledge/fact-cards/service.ts");
const { resolveSource } = await import("../knowledge/sources.ts");
const { reconcileNightScheduler } = await import("../knowledge/nightly/scheduler.ts");
const { practices } = await import("../knowledge/graph/practice.ts");
const { corpus } = await import("../brain/retrieval.ts");
const { writeConnections } = await import("../provider/settings.ts");

let dir;
const clock = () => Date.parse("2026-12-02T02:00:00+08:00");
function db() { return getDb(); }
function addMember(room, person) {
  db().prepare("INSERT INTO room_members VALUES (?,?,?,?)").run(room, person, "owner", 1);
}
function removeMember(room, person) {
  db().prepare("DELETE FROM room_members WHERE room_id=? AND user_id=?").run(room, person);
}
function message(text, roomId = "r", kind = "human", ts = clock()) {
  const { seq } = addBrainMessage(db(), roomId, "speaker", text, { kind, ts });
  return { roomId, seq, quote: text };
}
function configure(overrides = {}) {
  return saveSettings("owner", { ...config(), ...overrides });
}
function enable(overrides = {}) {
  configure({ extract: true, groups: ["g"], rooms: ["r"], model: "fake", ...overrides });
}
function run(model, now = clock) { return runNight({ model, clock: now }); }
function entries() { return db().prepare("SELECT id,status,content,revision FROM brain_entries ORDER BY id").all(); }
function cursor() { return db().prepare("SELECT seq,pending_to,attempts FROM brain_night_cursor WHERE job='extract' AND room_id='r'").get(); }
const emit = (...items) => async () => JSON.stringify(items);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tg-brain-nightly-"));
  Object.assign(process.env, { TIGERAI_DATA_DIR: dir, TIGERAI_ENABLED: "1", TIGERAI_BRAIN_ENABLED: "1" });
  const insert = db().prepare(`INSERT INTO users(id,email,name,role,pw_hash,pw_salt,pw_iter,dir_name,created_at)
    VALUES (?,?,?,?,'x','x',1,?,1)`);
  for (const [person, role] of [["owner", "admin"], ["speaker", "admin"], ["reader", "member"]]) {
    insert.run(person, person + "@invalid", person, role, person);
  }
  db().prepare("INSERT INTO groups(id,name,dir_name) VALUES ('g','Group','group')").run();
  installRoomLocalSequences(db());
  addBrainRoom(db(), "r", "owner", ["owner", "speaker", "reader"], "g");
  addBrainRoom(db(), "hidden", "owner", ["owner", "speaker"], "g");
  writeConnections([{ id: "test", name: "fake", enabled: true, baseUrl: "http://invalid.invalid", offered: ["fake"] }]);
});

afterEach(() => { closeDb(); rmSync(dir, { recursive: true, force: true }); });

test("defaults, independent fact-card switch and backfill watermark", async () => {
  assert.deepEqual([config().extract, config().facts, config().backfill], [false, false, false]);
  const timerKey = Symbol.for("tigerai:brain-nightly");
  reconcileNightScheduler();
  assert.equal(globalThis[timerKey], undefined);
  const never = async () => assert.fail("disabled model call");
  assert.equal(await run(never), "unavailable");
  const old = message("old");
  enable({ extract: false, facts: true });
  reconcileNightScheduler();
  assert.ok(globalThis[timerKey]);
  const fresh = message("fresh");
  const seen = [];
  await run(async (stage, _, input) => { seen.push([stage, JSON.parse(input).map(({ seq }) => seq)]); return "[]"; });
  configure({ backfill: true });
  await run(async (stage, _, input) => { seen.push([stage, JSON.parse(input).map(({ seq }) => seq)]); return "[]"; });
  assert.deepEqual(seen, [["fact-cards", [fresh.seq]], ["fact-cards", [old.seq, fresh.seq]]]);
  assert.equal((await brainRoutes("GET", ["nightly"], new Request("http://localhost"), "owner", async () => ({}))).status, 200);
  await assert.rejects(brainRoutes("GET", ["nightly"], new Request("http://localhost"), "reader", async () => ({})), { status: 403 });
  configure({ facts: false });
  reconcileNightScheduler();
  assert.equal(globalThis[timerKey], undefined);
});

test("independent worker is excluded; stale lease is fenced after restart", async () => {
  enable();
  const ref = message("確定依單號處理");
  let enter, release;
  const entered = new Promise((resolve) => { enter = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const first = run(async () => { enter(); await gate; return JSON.stringify([{ ...ref, type: "decision" }]); });
  await entered;
  const source = `import { runNight } from "./tigerai/knowledge/nightly/run.ts";
    import { parentPort } from "node:worker_threads";
    parentPort.postMessage(await runNight({ clock: () => ${clock()}, model: () => { throw Error("second worker must not call"); } }));`;
  const worker = new Worker(new URL("data:text/javascript," + encodeURIComponent(source.replace(
    "./tigerai/knowledge/nightly/run.ts", import.meta.resolve("../knowledge/nightly/run.ts")))), {
    execArgv: ["--experimental-transform-types", "--import", import.meta.resolve("./register.mjs")],
  });
  assert.deepEqual(await once(worker, "message"), ["unavailable"]);
  closeDb();
  assert.equal(await run(emit({ ...ref, type: "decision" }), () => clock() + 60_001), "done");
  release();
  assert.equal(await first, "invalidated");
  assert.equal(entries().length, 1);
  assert.equal(cursor().seq, ref.seq);
});

test("stable retries, failed batch keeps cursor, review ceiling and idempotent backfill", async () => {
  enable();
  const first = message("決定採用 Z-001");
  const foreign = message("外部誤引", "hidden");
  const later = message("已確認設備 Z-002");
  const inputs = [];
  for (let i = 0; i < 3; i++) {
    const result = await run(async (_, __, input) => {
      inputs.push(input);
      throw new Error("Service unavailable");
    });
    assert.match(result, /retry|needs_review/);
    assert.equal(cursor().seq, 0);
    assert.equal(entries().length, 0);
  }
  assert.ok(inputs.every((input) => input === inputs[0]));
  assert.equal(nightStatus("owner").needsReview.length, 1);
  assert.equal(await run(emit()), "blocked");
  assert.equal(retryBlocked("owner", "extract", "r"), true);
  closeDb();
  assert.equal(await run(emit({ ...foreign, type: "fact" }, { ...first, type: "decision" },
    { ...later, quote: "不存在", type: "rule" }, { ...later, type: "fact" })), "done");
  assert.equal(cursor().seq, later.seq);
  const candidate = entries().find(({ content }) => content.includes("Z-001"));
  assert.equal(candidate.status, "candidate");
  assert.throws(() => changeEntry("speaker", candidate.id, { action: "confirm", revision: 1 }), { code: "self_confirm" });
  assert.equal(changeEntry("owner", candidate.id, { action: "confirm", revision: 1 }).storedStatus, "confirmed");
  configure({ backfill: true });
  assert.equal(await run(emit({ ...first, type: "decision" })), "done");
  assert.equal(entries().length, 2);
});

test("in-flight revocation, disable/re-enable and total flag reject pending results", async () => {
  enable();
  const ref = message("維持既定時段");
  const card = { ...ref, type: "rule" };
  const seed = createEntry("speaker", { type: "fact", content: "初始條目", scope: { kind: "dept", groupId: "g" }, sources: [ref] });
  const confirmed = changeEntry("owner", seed.id, { revision: seed.revision, action: "confirm" });
  for (const revoke of [
    () => { removeMember("r", "owner"); addMember("r", "owner"); },
    () => { configure({ extract: false }); configure({ extract: true }); },
    () => { changeEntry("owner", confirmed.id, { revision: confirmed.revision, action: "withdraw" }); },
    () => { process.env.TIGERAI_BRAIN_ENABLED = "0"; },
  ]) {
    assert.equal(await run(async () => { revoke(); return JSON.stringify([card]); }), "invalidated");
    assert.equal(cursor().seq, 0);
    assert.equal(entries().length, 1);
  }
  assert.equal(await run(emit(card)), "unavailable");
});

test("corpus enriches both rooms when message sequences collide", () => {
  addMember("hidden", "reader");
  enable({ extract: false, facts: true, rooms: ["r", "hidden"] });
  for (const [roomId, quote, term, content] of [
    ["r", "第一房間的原話 ALPHA-111", "ALPHA-111", "第一房間的已確認事實"],
    ["hidden", "第二房間的原話 BRAVO-222", "BRAVO-222", "第二房間的已確認事實"],
  ]) {
    const ref = message(quote, roomId);
    assert.equal(resolveSource(ref).text, quote);
    const entry = createEntry("speaker", { type: "fact", content, scope: { kind: "dept", groupId: "g" }, sources: [ref] });
    assert.equal(changeEntry("owner", entry.id, { revision: entry.revision, action: "confirm" }).storedStatus, "confirmed");
    publishCards(prepareCards(JSON.stringify([{ terms: [term], sources: [ref] }]), [resolveSource(ref)]));
  }

  assert.deepEqual(corpus("reader").docs, [
    { room_id: "hidden", seq: 1, text: "第二房間的原話 BRAVO-222", terms: "\n第二房間的已確認事實\nBRAVO-222" },
    { room_id: "r", seq: 1, text: "第一房間的原話 ALPHA-111", terms: "\n第一房間的已確認事實\nALPHA-111" },
  ]);
});

test("all fact-card sources required and revoked in-flight cards cannot enrich the corpus", async () => {
  enable({ extract: false, facts: true, rooms: ["r", "hidden"] });
  const one = message("共同單號 A-111");
  const two = message("第二來源 A-111 與 B-222");
  const result = { terms: ["A-111"], sources: [one, two] };
  assert.equal(await run(async () => {
    removeMember("r", "owner"); addMember("r", "owner");
    return JSON.stringify([result]);
  }), "invalidated");
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM brain_fact_cards").get().n, 0);
  assert.equal(await run(emit(result)), "done");
  assert.match(corpus("reader").docs.find((doc) => doc.room_id === two.roomId && doc.seq === two.seq).terms, /A-111/);
  configure({ facts: false });
  assert.equal(corpus("reader").docs.find((doc) => doc.room_id === two.roomId && doc.seq === two.seq).terms, "");
  configure({ facts: true });
  const hidden = message("隱藏來源 A-111", "hidden");
  publishCards(prepareCards(JSON.stringify([{ terms: ["A-111"], sources: [one, hidden] }]),
    [resolveSource(one), resolveSource(hidden)]));
  assert.equal(corpus("reader").docs.find((doc) => doc.room_id === one.roomId && doc.seq === one.seq).terms, "\nA-111");
  addMember("hidden", "reader");
  assert.equal(corpus("reader").docs.find((doc) => doc.room_id === one.roomId && doc.seq === one.seq).terms, "\nA-111\nA-111");
  removeMember("hidden", "reader");
  inPurge(two);
  assert.equal(corpus("reader").docs.find((doc) => doc.room_id === one.roomId && doc.seq === one.seq).terms, "");
});

function inPurge({ roomId, seq }) {
  // Model the CE purge path which temporarily drops the append-only deletion guard.
  db().exec("DROP TRIGGER rm_no_delete");
  db().prepare("DELETE FROM room_messages WHERE room_id=? AND seq=?").run(roomId, seq);
}

test("model request masks input and uses deterministic settings; unsafe quotes are refused", async () => {
  enable();
  const secret = "sk-example123456789";
  const ref = message("設備密碼：" + secret + "，維修流程如下");
  const original = globalThis.fetch;
  let payload;
  globalThis.fetch = async (_url, options) => {
    payload = JSON.parse(options.body);
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify([{ ...ref, type: "fact" }]) } }] });
  };
  try { assert.equal(await run(undefined), "done"); }
  finally { globalThis.fetch = original; }
  assert.equal(payload.temperature, 0);
  assert.equal(payload.seed, 90);
  assert.equal(payload.model, "fake");
  assert.doesNotMatch(payload.messages[1].content, new RegExp(secret));
  assert.match(payload.messages[1].content, /\[redacted\]/);
  assert.equal(entries().length, 0);
});

test("snapshot rechecks reader membership and withdrawal; practices stay out of raw terms", async () => {
  enable();
  const ref = message("依核決流程辦理");
  const candidate = createEntry("speaker", { type: "rule", content: "摘要用規則", effectiveFrom: "2026-12-01",
    scope: { kind: "dept", groupId: "g" }, sources: [ref] });
  const rule = changeEntry("owner", candidate.id, { revision: candidate.revision, action: "confirm" }, clock());
  assert.equal(await run(emit()), "done");
  assert.equal(practices("reader", "2026-12-02", clock())[0].level, "official");
  assert.equal(corpus("reader").docs[0].terms, "");
  removeMember("r", "reader");
  assert.equal(practices("reader", "2026-12-02", clock()).length, 0);
  addMember("r", "reader");
  changeEntry("owner", rule.id, { revision: rule.revision, action: "withdraw" }, clock());
  assert.equal(practices("reader", "2026-12-02", clock()).length, 0);
});

test("endpoint change stops the job until an administrator saves again", async () => {
  enable();
  const ref = message("另一個模型端點");
  writeConnections([{ id: "other", name: "other", enabled: true, baseUrl: "http://other.invalid", offered: ["fake"] }]);
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "[]" } }] });
  };
  try {
    assert.equal(await run(undefined), "unavailable");
    assert.equal(nightStatus("owner").result, "model_changed");
    assert.equal(calls, 0);
    configure();
    assert.equal(await run(undefined), "done");
    assert.equal(calls, 1);
    assert.equal(cursor().seq, ref.seq);
  } finally { globalThis.fetch = original; }
});

test("practice weights and conflicts reflect only each reader's visible evidence", () => {
  const shared = message("對帳步驟");
  const separate = message("對帳另一次", "hidden");
  const create = (type, content, source, extra = {}) => {
    const candidate = createEntry("speaker", { type, content, sources: [source], scope: { kind: "dept", groupId: "g" }, ...extra }, clock());
    return changeEntry("owner", candidate.id, { revision: candidate.revision, action: "confirm" }, clock());
  };
  const anchor = create("decision", "核對訂單", shared, { entities: [{ name: "每月關帳", qualifier: "財務" }] });
  create("decision", "重新核對", separate, { entityRefs: [anchor.entities[0].id] });
  assert.equal(practices("reader", undefined, clock())[0].level, "single");
  assert.equal(practices("owner", undefined, clock())[0].level, "observed");
  const rule = { effectiveFrom: "2026-12-01", entityRefs: [anchor.entities[0].id] };
  create("rule", "每月 3 日關帳", shared, rule);
  create("rule", "每月 5 日關帳", separate, rule);
  assert.equal(practices("reader", undefined, clock())[0].level, "official");
  assert.equal(practices("owner", undefined, clock())[0].level, "conflicted");
});

test("scheduled pass catches up after restart and settles once per Taipei date", async () => {
  enable({ limit: 2 });
  message("first");
  const inputs = [];
  const model = async (_, __, input) => { inputs.push(input); return "[]"; };
  const scheduled = (offset) => runNight({ model, clock: () => clock() + offset, scheduled: true });
  assert.equal(await scheduled(-1), "unavailable");
  assert.equal(await scheduled(4 * 3600_000), "done");
  message("second");
  closeDb();
  assert.equal(await scheduled(8 * 3600_000), "unavailable");
  assert.equal(await scheduled(24 * 3600_000), "done");
  assert.equal(inputs.length, 2);
  assert.equal(nightStatus("owner").used, 1);
});

test("H12 manual trigger publishes sequential batches through the configured model", async () => {
  enable();
  for (let i = 0; i < 10; i++) message("流程步驟 " + i);
  const original = globalThis.fetch;
  const batchSizes = [];
  let active = 0;
  globalThis.fetch = async (_url, options) => {
    active++;
    assert.equal(active, 1);
    const input = JSON.parse(JSON.parse(options.body).messages[1].content);
    batchSizes.push(input.length);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "[]" } }] });
  };
  try {
    const response = await brainRoutes("POST", ["nightly", "run"], new Request("http://localhost"), "owner", async () => ({}));
    assert.equal(response.status, 202);
    assert.equal((await response.json()).status.running, true);
    for (let i = 0; i < 50 && nightStatus("owner").running; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(nightStatus("owner").result, "done");
    assert.deepEqual(batchSizes, [8, 2]);
  } finally { globalThis.fetch = original; }
});

test("both nightly model inputs and messageInput remove all fake credential variants", async () => {
  enable({ facts: true });
  const ref = message("設備配件 CASE-111。\n" + secretFixture);
  const source = resolveSource(ref);
  const inputByJob = new Map();
  assert.equal(await run(async (stage, _system, input) => {
    inputByJob.set(stage, input);
    return "[]";
  }), "done");
  assert.deepEqual([...inputByJob.keys()].sort(), ["extract", "fact-cards"]);
  for (const input of [messageInput([source]), ...inputByJob.values()]) {
    assert.match(input, /CASE-111/);
    for (const [, marker] of fakeSecrets) assert.doesNotMatch(input, marker);
  }
});

test("classification checks surrounding intent and maps normalized quotations back to the original", async () => {
  enable();
  const cases = [
    ["請問要不要決定採用 A-110？", "決定採用 A-110", "decision"],
    ["如果缺料，就必須選 A-120。", "必須選 A-120", "rule"],
    ["建議決定採用 A-130。", "決定採用 A-130", "decision"],
    ["我們尚未決定採用 A-140。", "決定採用 A-140", "decision"],
    ["現場會議：決定採用 Ａ－１５０。明日通知。", "決定採用 A-150", "decision"],
    ["現場會議已結束。", "現場會議已結束", "rule"],
  ];
  const refs = cases.map(([text, quote, type]) => ({ ...message(text), quote, type }));
  const sources = refs.map(resolveSource);
  const prepared = prepareCandidates(JSON.stringify(refs), sources);
  assert.deepEqual(prepared.map(({ type, review }) => [type, review]), [["decision", undefined], ["fact", "rule"]]);
  assert.equal(prepared[0].originalQuote, "決定採用 Ａ－１５０");
  assert.equal(await run(emit(...refs)), "done");
  const published = entries().map(({ content }) => content).join("\n");
  assert.match(published, /現場會議:[\s\S]*Ａ－１５０[\s\S]*明日通知/);
  assert.match(published, /待人工判定是否為規則/);
  assert.doesNotMatch(published, /A-1[1-4]0/);
});

test("a bad fact card is isolated and each accepted term is supported by every cited quote", async () => {
  enable({ extract: false, facts: true });
  const first = message("共同零件 CASE-111,另有 ONLY-222");
  const second = message("同批零件 CASE-111");
  const bad = { terms: ["ONLY-222"], sources: [first, second] };
  const good = { terms: ["CASE-111"], sources: [first, second] };
  assert.equal(await run(emit(bad, good)), "done");
  assert.deepEqual(db().prepare("SELECT terms FROM brain_fact_cards").all().map(({ terms }) => terms), ["CASE-111"]);
  assert.equal(db().prepare("SELECT seq FROM brain_night_cursor WHERE job='facts' AND room_id='r'").get().seq, second.seq);
});

test("non-owner administrators cannot observe global nightly status or start a pass", async () => {
  removeMember("r", "speaker");
  removeMember("hidden", "owner");
  enable();
  const status = (user, verb = "GET", path = ["nightly"]) =>
    brainRoutes(verb, path, new Request("http://localhost"), user, async () => ({}));
  const initial = await (await status("speaker")).json();
  assert.equal(initial.status, null);
  assert.deepEqual(initial.rooms.map(({ id }) => id), ["hidden"]);
  assert.equal((await status("speaker", "POST", ["nightly", "run"])).status, 404);
  const ref = message("確認 CASE-123");
  assert.equal(await run(emit({ ...ref, type: "fact" })), "done");
  assert.deepEqual(await (await status("speaker")).json(), initial);
  assert.equal((await (await status("owner")).json()).status.used, 1);
  saveSettings("speaker", { ...config(), rooms: ["hidden"] });
  assert.equal((await (await status("speaker")).json()).status.used, 0);
  assert.equal((await (await status("speaker")).json()).status.result, null);
  message("另一頻道 CASE-456", "hidden");
  assert.equal(await run(emit()), "done");
  assert.equal((await (await status("speaker")).json()).status.used, 1);
  assert.equal(db().prepare("SELECT used FROM brain_night_state WHERE id=1").get().used, 2);
});
