// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { getDb } from "../../db/store";
import { canReadSources, type BrainActor, type Source } from "../sources";

export function groupExists(id: string): boolean {
  return !!getDb().prepare("SELECT 1 FROM groups WHERE id=? AND archived_at IS NULL").get(id);
}

function managers(groupId?: string): BrainActor[] {
  return getDb().prepare(`
    SELECT DISTINCT u.id, u.role FROM memberships m JOIN users u ON u.id=m.user_id JOIN groups g ON g.id=m.group_id
    WHERE m.is_manager=1 AND u.status='active' AND u.is_vendor=0 AND u.must_change_pw=0 AND g.archived_at IS NULL
    ${groupId === undefined ? "" : "AND m.group_id=?"}
  `).all(...(groupId === undefined ? [] : [groupId])) as BrainActor[];
}

export function canManage(actor: BrainActor, groupId: string | null): boolean {
  if (groupId === null) return actor.role === "admin";
  const local = managers(groupId);
  return local.some(({ id }) => id === actor.id) || (local.length === 0 && actor.role === "admin");
}

export function confirmationSet(groupId: string, sources: Source[], excluded: Set<string>) {
  const db = getDb();
  const groups = new Set([groupId, ...sources.flatMap((s) => s.groupId === null ? [] : [s.groupId])]);
  const authorGroups = db.prepare(`SELECT g.id FROM memberships m JOIN groups g ON g.id=m.group_id
    WHERE m.user_id=? AND g.archived_at IS NULL`);
  for (const source of sources) {
    for (const group of authorGroups.all(source.authorId) as { id: string }[]) groups.add(group.id);
  }
  const nonSpeakers = (people: BrainActor[]) => people.filter(({ id }) => !excluded.has(id));
  const readable = (people: BrainActor[]) => people.filter(({ id }) => canReadSources(id, sources));
  const raw = [...groups].flatMap((id) => managers(id));
  const local = nonSpeakers(raw);
  let eligible = readable(local);
  if (!eligible.length) {
    let fallback = local.length > 0;
    const parent = db.prepare("SELECT parent_id FROM groups WHERE id=?");
    for (const start of groups) {
      const seen = new Set([start]);
      let current = start;
      for (;;) {
        const next = (parent.get(current) as { parent_id: string | null } | undefined)?.parent_id;
        if (!next || seen.has(next)) break;
        seen.add(next);
        const candidates = nonSpeakers(managers(next));
        fallback ||= candidates.length > 0;
        const available = readable(candidates);
        if (available.length) {
          eligible.push(...available);
          break;
        }
        current = next;
      }
    }
    if (fallback) eligible = eligible.concat(readable(nonSpeakers(managers().filter((u) => u.role !== "admin"))));
  }
  return { raw, eligible };
}

export function mayConfirm(actor: BrainActor, groupId: string | null, sources: Source[], excluded: Set<string>): boolean {
  if (excluded.has(actor.id)) return false;
  if (groupId === null) return actor.role === "admin";
  const { eligible } = confirmationSet(groupId, sources, excluded);
  return eligible.some(({ id }) => id === actor.id) || (eligible.length === 0 && actor.role === "admin");
}
