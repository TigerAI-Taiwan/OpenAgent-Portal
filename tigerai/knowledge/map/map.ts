// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import type { MapEntry } from "./authorized";
import { compare, entityKey, groupKey, part, typeKey, type Alias, type Relations } from "./relations";

const PAGE_SIZE = 16;
const RING_SIZE = 12;
const typeLabels = { decision: "decision", commitment: "commitment", rule: "rule", fact: "fact" };
type Target = { id: string; label: string; kind: Alias["kind"] | "department" | "type"; alias?: Alias };
type Bucket = { target: Target; entries: MapEntry[] };
type Node = Target & { count: number; x: number; y: number; radius: number };

function paginate<T>(items: T[], page: number, size = PAGE_SIZE) {
  const end = (page + 1) * size;
  return { items: items.slice(page * size, end), hasMore: items.length > end };
}

function department(relations: Relations, id: string | null): Target {
  return { id: groupKey(id), label: id === null ? "company" : relations.departments.get(id)!, kind: "department" };
}

function entity(alias: Alias): Target {
  return { id: entityKey(alias.id), label: alias.name, kind: alias.kind, alias };
}

function lookup(relations: Relations, ref: string) {
  return ref.startsWith("entity:") ? relations.canonical.get(ref.slice("entity:".length)) : undefined;
}

function add(buckets: Map<string, Bucket>, target: Target, entry: MapEntry) {
  const bucket = buckets.get(target.id) ?? { target, entries: [] };
  bucket.entries.push(entry);
  buckets.set(target.id, bucket);
}

export function mapSummary(relations: Relations, page: number) {
  const counts = new Map<string, number>();
  const types = { decision: 0, commitment: 0, rule: 0, fact: 0 };
  for (const entry of relations.entries) {
    types[entry.type]++;
    for (const id of entry.entityIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const centers = [...relations.aliases.values()].map((alias) => ({ ...entity(alias), count: counts.get(alias.id)! }))
    .sort((a, b) => Number(b.kind === "project") - Number(a.kind === "project") ||
      b.count - a.count || compare(a.label, b.label) || compare(a.id, b.id));
  return { entryCount: relations.entries.length, types, centers: paginate(centers, page) };
}

function radialBuckets(relations: Relations, ref: string, page: number) {
  const id = lookup(relations, ref);
  if (!id) return null;
  const entries = relations.entries.filter((entry) => entry.entityIds.includes(id));
  const center = { target: entity(relations.aliases.get(id)!), entries };
  const buckets = new Map<string, Bucket>();
  for (const entry of entries) {
    add(buckets, department(relations, entry.groupId), entry);
    add(buckets, { id: typeKey(entry.type), label: typeLabels[entry.type], kind: "type" }, entry);
    for (const peer of entry.entityIds) {
      if (peer !== id) add(buckets, entity(relations.aliases.get(peer)!), entry);
    }
  }
  const ranked = [...buckets.values()].sort((a, b) =>
    Number(!!a.target.alias) - Number(!!b.target.alias) || b.entries.length - a.entries.length ||
    compare(a.target.label, b.target.label) || compare(a.target.id, b.target.id));
  const neighbors = paginate(ranked, page, RING_SIZE);
  return neighbors.items.length || page === 0 ? { center, ...neighbors } : null;
}

function edgeKey(a: Target, b: Target) {
  return `edge:${a.id}>${b.id}`;
}

export function radial(relations: Relations, ref: string, page: number) {
  const graph = radialBuckets(relations, ref, page);
  if (!graph) return null;
  const center = graph.center.target;
  const nodes: Node[] = [{ ...center, count: graph.center.entries.length, x: 400, y: 300, radius: 52 }];
  const edges = graph.items.map(({ target, entries }, index) => {
    const angle = -Math.PI / 2 + index * 2 * Math.PI / graph.items.length;
    const radius = Math.min(31, 15 + Math.sqrt(entries.length) * 4);
    nodes.push({
      ...target, count: entries.length, radius,
      x: Math.round(400 + Math.cos(angle) * 267), y: Math.round(300 + Math.sin(angle) * 214),
    });
    return {
      id: edgeKey(center, target), from: center.id, to: target.id,
      kind: target.alias ? "cooccurrence" as const : "formal" as const, count: entries.length,
    };
  });
  return {
    center: center.id, nodes, edges, hasMore: graph.hasMore,
    hints: relations.hints.filter(({ members }) => members.some((id) => entityKey(relations.canonical.get(id)!) === center.id)),
  };
}

function evidence(entries: MapEntry[], page: number) {
  const ordered = [...entries].sort((a, b) => b.time - a.time || compare(a.id, b.id));
  const quotes = new Map<string, MapEntry["quotes"][number]>();
  for (const entry of ordered) for (const quote of [...entry.quotes].sort((a, b) => b.seq - a.seq || compare(a.roomId, b.roomId))) {
    const key = JSON.stringify([quote.roomId, quote.seq]);
    if (!quotes.has(key)) quotes.set(key, quote);
  }
  const result = paginate([...quotes.values()], page);
  return result.items.length ? { ...result, count: quotes.size } : null;
}

export function radialEvidence(relations: Relations, center: string, target: string, ringPage: number, page: number) {
  const graph = radialBuckets(relations, center, ringPage);
  if (!graph) return null;
  if (graph.center.target.id === target) return evidence(graph.center.entries, page);
  const bucket = graph.items.find(({ target: node }) => node.id === target || edgeKey(graph.center.target, node) === target);
  return bucket ? evidence(bucket.entries, page) : null;
}

function matrixSection(alias: Alias): "products" | "materials" | undefined {
  if (alias.kind === "equipment" || alias.kind === "material") return "materials";
  if (alias.kind !== "product") return;
  return !part(alias.name) && /號機|刀具|鋁材|鋁料|包材|CNC|切削液|表面處理料|電池|飲水機/i.test(alias.name)
    ? "materials" : "products";
}

export function matrix(relations: Relations, productPage: number, materialPage: number) {
  const columns = new Map<string, Target>();
  const rows = new Map<string, { alias: Alias; count: number; cells: Map<string, number> }>();
  const max = new Map<string, number>();
  for (const entry of relations.entries) for (const id of entry.entityIds) {
    const alias = relations.aliases.get(id)!;
    if (!matrixSection(alias)) continue;
    const column = department(relations, entry.groupId);
    columns.set(column.id, column);
    const row = rows.get(id) ?? { alias, count: 0, cells: new Map<string, number>() };
    row.count++;
    const count = (row.cells.get(column.id) ?? 0) + 1;
    row.cells.set(column.id, count);
    max.set(column.id, Math.max(max.get(column.id) ?? 0, count));
    rows.set(id, row);
  }
  const ranked = [...rows.values()].sort((a, b) => b.cells.size - a.cells.size || b.count - a.count ||
    compare(a.alias.name, b.alias.name) || compare(a.alias.id, b.alias.id));
  const pageOf = (section: "products" | "materials", page: number) => {
    const result = paginate(ranked.filter(({ alias }) => matrixSection(alias) === section), page);
    return { ...result, items: result.items.map(({ alias, count, cells }) => ({ ...entity(alias), count, cells: Object.fromEntries(cells) })) };
  };
  return {
    columns: [...columns.values()].sort((a, b) => Number(a.id === "company") - Number(b.id === "company") ||
      compare(a.label, b.label) || compare(a.id, b.id)).map((column) => ({ ...column, max: max.get(column.id)! })),
    products: pageOf("products", productPage), materials: pageOf("materials", materialPage),
  };
}

export function matrixEvidence(relations: Relations, center: string, column: string, page: number) {
  const id = lookup(relations, center);
  if (!id || !matrixSection(relations.aliases.get(id)!)) return null;
  return evidence(relations.entries.filter((entry) => groupKey(entry.groupId) === column && entry.entityIds.includes(id)), page);
}
