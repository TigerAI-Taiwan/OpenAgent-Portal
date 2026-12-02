// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "tg-brain-map-"));
process.env.TIGERAI_DATA_DIR = join(dir, "data");
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.TIGERAI_ENABLED = "1";
process.env.TIGERAI_BRAIN_ENABLED = "1";
const { closeDb } = await import("../db/store.ts");
const accounts = await import("../accounts/service.ts");
const rooms = await import("../rooms/service.ts");
const entries = await import("../knowledge/entries/service.ts");
const { handle } = await import("../api/router.ts");
const { readAuthorizedMap } = await import("../knowledge/map/authorized.ts");
const { projectAliases } = await import("../knowledge/map/relations.ts");
after(() => { closeDb(); rmSync(dir, { recursive: true, force: true }); });

const person = (name, role = "member") => accounts.createUser(null, {
  name, role, email: `${name}@map.test`, password: "Test-Pass-12345!", mustChange: false,
}).user;
const admin = person("admin", "admin");
const author = person("author");
const reader = person("reader");
const observer = person("observer", "admin");
const manager = person("manager");
const group = accounts.createGroup(admin.id, { name: "Manufacturing" });
const other = accounts.createGroup(admin.id, { name: "Private department" });
accounts.setMembership(admin.id, other.id, manager.id, true, true);
const shared = rooms.createRoom(admin, "Shared", [author.id, reader.id, observer.id, manager.id]);
const privateRoom = rooms.createRoom(admin, "Private", [author.id], other.id);
const sharedSource = rooms.postMessage(author, shared.id, "Authorized original quote");
const project = (name, qualifier) => ({ name, qualifier });
const ref = (entry, n = 0) => "entity:" + entry.entities[n].id;
const record = (sources, input, confirm = true) => {
  const draft = entries.createEntry(author.id, {
    type: "fact", content: "Entry summary is not a quote", scope: { kind: "company" },
    sources: sources.map((source) => ({ roomId: source.room_id, seq: source.seq })), ...input,
  });
  return confirm ? entries.changeEntry(admin.id, draft.id, { action: "confirm", revision: draft.revision }) : draft;
};

async function request(user, path, query = {}, method = "GET") {
  const segments = ["brain", ...path.split("/")];
  const response = await handle(new Request(`http://localhost/api/tg/${segments.join("/")}?${new URLSearchParams(query)}`, {
    method, headers: user ? { "x-tg-uid": user.id, "x-tg-token-version": String(user.token_version ?? 0) } : {},
  }), segments);
  return { status: response.status, cache: response.headers.get("Cache-Control"), text: await response.text() };
}
async function json(user, path, query = {}) {
  const response = await request(user, path, query);
  assert.equal(response.status, 200, response.text);
  assert.equal(response.cache, "no-store");
  return JSON.parse(response.text);
}

test("ACL-first graph and matrix remain byte-identical for member and admin outside the hidden room", async () => {
  const anchor = record([sharedSource], { entities: [project("Solo", "專案")] });
  const product = record([sharedSource], {
    entities: [project("A100", "Product"), project("鋁材", "材料")], scope: { kind: "dept", groupId: group.id },
  });
  record([sharedSource], { entities: [project("Candidate", "Project")] }, false);
  const center = ref(anchor);
  const paths = [
    ["map/summary", {}], ["map/matrix", {}], ["graph/radial", { center }],
    ["graph/evidence", { center, target: center }],
    ["map/evidence", { center: ref(product), target: `department:${group.id}` }],
  ];
  const snapshot = (person) => Promise.all(paths.map(([path, query]) => request(person, path, query)));
  const before = await snapshot(reader);
  assert.deepEqual(await snapshot(observer), before);
  assert.deepEqual(await snapshot(manager), before);
  const solo = JSON.parse(before[2].text);
  assert.equal(solo.nodes.filter((node) => node.id.startsWith("entity:")).length, 1);
  assert.ok(solo.edges.every((edge) => edge.kind === "formal"));
  assert.equal(JSON.parse(before[0].text).entryCount, 2);
  const matrix = JSON.parse(before[1].text);
  assert.equal(matrix.products.items[0].count, 1);
  assert.equal(matrix.materials.items[0].label, "鋁材");

  const privateSource = rooms.postMessage(author, privateRoom.id, "Hidden original quote");
  const hidden = record([sharedSource, privateSource], {
    entityRefs: [anchor.entities[0].id, ...product.entities.map(({ id }) => id)],
    entities: [project("A100 Hidden Alias", "Product")], scope: { kind: "dept", groupId: other.id },
  });
  const hiddenId = hidden.entities.find(({ name }) => name === "A100 Hidden Alias").id;
  for (const person of [reader, observer, manager]) {
    assert.deepEqual(await snapshot(person), before);
    assert.deepEqual(
      await request(person, "graph/radial", { center: "entity:" + hiddenId }),
      await request(person, "graph/radial", { center: "entity:missing" }),
    );
    assert.deepEqual(
      await request(person, "map/evidence", { center: ref(product), target: `department:${other.id}` }),
      await request(person, "map/evidence", { center: ref(product), target: "department:missing" }),
    );
  }
  const full = await json(admin, "graph/radial", { center });
  const peer = full.nodes.find((node) => node.alias?.spellings.includes("A100 Hidden Alias"));
  assert.ok(peer.alias.spellings.includes("A100"));
  const edge = full.edges.find((edge) => edge.to === peer.id);
  assert.equal(edge.kind, "cooccurrence");
  const quotes = await json(admin, "graph/evidence", { center, target: edge.id });
  assert.deepEqual(quotes.items.map(({ text }) => text), ["Hidden original quote", "Authorized original quote"]);
  assert.deepEqual(
    await request(reader, "graph/evidence", { center, target: edge.id }),
    await request(reader, "graph/evidence", { center, target: "edge:missing" }),
  );

  rooms.deleteRoom(admin, privateRoom.id);
  assert.deepEqual(await snapshot(admin), before);
  await rooms.purgeRoom(admin, privateRoom.id, { confirm: true, typedName: "Private" });
  assert.deepEqual(await snapshot(admin), before);
  assert.deepEqual(
    await request(admin, "graph/evidence", { center, target: edge.id }),
    await request(admin, "graph/evidence", { center, target: "edge:missing" }),
  );
});

test("only fully authorized alias decisions participate, and conflicting customer targets stay separate", async () => {
  const a = record([sharedSource], { entities: [project("華新", "客戶")] });
  const b = record([sharedSource], { entities: [project("華新甲", "Customer")] });
  const c = record([sharedSource], { entities: [project("華新乙", "Customer")] });
  const supportRoom = rooms.createRoom(admin, "Alias support", [author.id]);
  const secret = record([rooms.postMessage(author, supportRoom.id, "Second candidate decision")], {});
  const merge = (entry, supportEntryIds) => ({ members: [a.entities[0].id, entry.entities[0].id], supportEntryIds, action: "merge" });
  const safe = merge(b, [a.id, b.id]);
  const hidden = merge(c, [a.id, c.id, secret.id]);
  const asReader = (decisions) => projectAliases(readAuthorizedMap(reader.id, decisions));
  const baseline = asReader([safe]);
  assert.deepEqual(asReader([safe, hidden]), baseline);
  assert.equal(baseline.aliases.get(baseline.canonical.get(a.entities[0].id)).spellings.length, 2);
  const full = projectAliases(readAuthorizedMap(admin.id, [hidden, safe]));
  assert.equal(full.hints.filter(({ state }) => state === "conflict").length, 2);
  for (const item of [a, b, c]) assert.equal(full.canonical.get(item.entities[0].id), item.entities[0].id);
  const noDecisions = await json(reader, "graph/radial", { center: ref(a) });
  assert.equal(noDecisions.hints.filter(({ state }) => state === "possible").length, 2);
  assert.deepEqual(noDecisions.nodes[0].alias.spellings, ["華新"]);
});

test("evidence and matrix pages use distinct visible records and reject invalid or unavailable requests", async () => {
  const a = record([sharedSource], { entities: [project("Paging", "Product")] });
  const center = ref(a);
  const target = "company";
  for (let number = 0; number < 17; number++) {
    const message = rooms.postMessage(author, shared.id, `Page witness ${number}`);
    record([message], { entityRefs: [a.entities[0].id], entities: [project(`Product ${number}`, "Product")] });
  }
  const first = await json(reader, "map/evidence", { center, target });
  const next = await json(reader, "map/evidence", { center, target, page: 1 });
  assert.equal(first.count, 18);
  assert.equal(first.items.length, 16);
  assert.equal(first.hasMore, true);
  assert.equal(next.items.length, 2);
  assert.equal(next.hasMore, false);
  assert.equal(new Set([...first.items, ...next.items].map((item) => item.seq)).size, 18);
  assert.equal((await request(reader, "map/evidence", { center, target, page: 2 })).status, 404);

  const matrix = await json(reader, "map/matrix");
  assert.equal(matrix.products.items.find((row) => row.id === center).cells.company, 18);
  assert.equal(matrix.products.items.length, 16);
  assert.equal(matrix.products.hasMore, true);
  assert.equal((await json(reader, "map/matrix", { page: 1 })).products.items.length, 3);
  const graph = await json(reader, "graph/radial", { center, ringPage: 1 });
  assert.ok(graph.nodes.length > 1 && graph.edges.every(({ kind }) => kind === "cooccurrence"));
  assert.equal((await request(reader, "graph/evidence", { center, target: graph.edges[0].id })).status, 404);
  assert.equal((await json(reader, "graph/evidence", { center, target: graph.edges[0].id, ringPage: 1 })).count, 2);
  assert.equal((await request(reader, "map/summary", { page: -1 })).status, 400);
  assert.equal((await request(reader, "graph/radial", { center }, "POST")).status, 404);
  assert.equal((await request(null, "map/summary")).status, 401);
  process.env.TIGERAI_BRAIN_ENABLED = "0";
  try {
    assert.equal((await request(reader, "map/summary")).status, 404);
  } finally {
    process.env.TIGERAI_BRAIN_ENABLED = "1";
  }
});
