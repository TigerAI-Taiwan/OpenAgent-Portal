// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import type { AuthorizedMap, EntityKind, MapEntry } from "./authorized";

export const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export const part = (name: string) => /^(?:\d+號機\s*)?([A-Z]+\d{2,4})(?!\d)/i.exec(name)?.[1].toUpperCase();
export type Alias = { id: string; name: string; qualifier: string; kind: EntityKind; spellings: string[]; provisional: boolean };
export type AliasHint = { members: [string, string]; names: [string, string]; state: "possible" | "conflict" | "split" };
export const entityKey = (id: string) => `entity:${id}`;
export const groupKey = (id: string | null) => id === null ? "company" : `department:${id}`;
export const typeKey = (type: MapEntry["type"]) => `type:${type}`;

export function projectAliases(map: AuthorizedMap) {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.has(root)) root = parent.get(root)!;
    return root;
  };
  const merge = (a: string, b: string) => {
    const first = find(a);
    const second = find(b);
    if (first !== second) parent.set(second, first);
  };
  const entities = [...map.entities.values()].sort((a, b) => compare(a.id, b.id));
  const counts = new Map<string, number>();
  for (const entry of map.entries) for (const id of entry.entityIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  const parts = new Map<string, string[]>();
  const customers = entities.filter((entity) => entity.kind === "customer");
  const pairKey = (a: string, b: string) => JSON.stringify([a, b].sort(compare));
  const votes = new Map<string, Set<string>>();
  for (const decision of map.decisions) {
    const key = pairKey(...decision.members);
    const actions = votes.get(key) ?? new Set<string>();
    actions.add(decision.action);
    votes.set(key, actions);
  }

  for (const entity of entities) {
    const key = entity.kind === "product" && part(entity.name);
    if (key) parts.set(key, [...(parts.get(key) ?? []), entity.id]);
  }
  const provisional = new Set<string>();
  const hints: AliasHint[] = [];
  const hint = (a: string, b: string, state: AliasHint["state"]) => {
    hints.push({ members: [a, b], names: [map.entities.get(a)!.name, map.entities.get(b)!.name], state });
  };
  for (const ids of parts.values()) {
    if (ids.length < 2) continue;
    // A split applies to the whole proposed cluster so a third spelling cannot bypass it.
    let blocked = false;
    let allConfirmed = true;
    for (const [index, a] of ids.entries()) for (const b of ids.slice(index + 1)) {
      const actions = votes.get(pairKey(a, b));
      if (actions?.has("split")) {
        blocked = true;
        hint(a, b, actions.size > 1 ? "conflict" : "split");
      }
      if (!actions?.has("merge")) allConfirmed = false;
    }
    if (!blocked) {
      for (const id of ids.slice(1)) merge(ids[0], id);
      if (!allConfirmed) provisional.add(ids[0]);
    }
  }

  const pairs = customers.flatMap((short) => customers.flatMap((full) => (
    short.name.length >= 2 && full.name.length > short.name.length && full.name.startsWith(short.name)
      ? [{ a: short.id, b: full.id, actions: votes.get(pairKey(short.id, full.id)) }] : []
  )));
  const confirmed = new Map<string, number>();
  for (const { a, b, actions } of pairs) if (actions?.has("merge")) {
    for (const id of [a, b]) confirmed.set(id, (confirmed.get(id) ?? 0) + 1);
  }
  for (const { a, b, actions } of pairs) {
    if (actions?.has("merge")) {
      if (actions.size > 1 || confirmed.get(a)! > 1 || confirmed.get(b)! > 1) hint(a, b, "conflict");
      else merge(a, b);
    } else hint(a, b, actions?.has("split") ? "split" : "possible");
  }

  const clusters = new Map<string, typeof entities>();
  for (const entity of entities) {
    const root = find(entity.id);
    const members = clusters.get(root) ?? [];
    members.push(entity);
    clusters.set(root, members);
  }
  const aliases = new Map<string, Alias>();
  const canonical = new Map<string, string>();
  for (const [root, members] of clusters) {
    members.sort((a, b) => counts.get(b.id)! - counts.get(a.id)! || compare(a.name, b.name) || compare(a.id, b.id));
    const main = members[0];
    for (const member of members) canonical.set(member.id, main.id);
    aliases.set(main.id, {
      ...main, spellings: [...new Set(members.map((member) => member.name))], provisional: provisional.has(root),
    });
  }
  const entries = map.entries.map((entry) => ({
    ...entry, entityIds: [...new Set(entry.entityIds.map((id) => canonical.get(id)!))],
  }));
  return { aliases, canonical, entries, hints, departments: map.departments };
}
export type Relations = ReturnType<typeof projectAliases>;
