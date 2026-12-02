// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { mask } from "../../brain/retrieval";
import { getDb, readSnapshot } from "../../db/store";
import { listEntries, type EntryView } from "../entries/service";

export type EntityKind = "project" | "product" | "customer" | "equipment" | "material" | "other";
const kinds = new Map<string, EntityKind>([
  ["project", "project"], ["專案", "project"], ["product", "product"], ["產品", "product"],
  ["customer", "customer"], ["客戶", "customer"], ["equipment", "equipment"], ["設備", "equipment"],
  ["material", "material"], ["材料", "material"],
]);

type Entity = EntryView["entities"][number] & { kind: EntityKind };
export type Quote = { roomId: string; seq: number; text: string };
export type MapEntry = {
  id: string; type: EntryView["type"]; groupId: string | null; time: number;
  entityIds: string[]; quotes: Quote[];
};

/** Optional in-process integration. Support must enumerate every necessary confirmed entry. */
export type AliasDecision = {
  members: readonly [string, string];
  supportEntryIds: readonly string[];
  action: "merge" | "split";
};

const authorized = Symbol("authorized map");
export type AuthorizedMap = {
  [authorized]: true;
  entries: MapEntry[];
  entities: ReadonlyMap<string, Entity>;
  departments: ReadonlyMap<string, string>;
  decisions: readonly AliasDecision[];
};

export function readAuthorizedMap(userId: string, decisions: readonly AliasDecision[] = []): AuthorizedMap {
  return readSnapshot(() => {
    const entries = listEntries(userId).filter((entry) => entry.storedStatus === "confirmed");
    const db = getDb();
    const anchor = db.prepare("SELECT entry_id FROM brain_entities WHERE id=?");
    const confirmedAt = db.prepare("SELECT confirmed_at FROM brain_entries WHERE id=?");
    const group = db.prepare("SELECT name FROM groups WHERE id=?");
    const visible = new Set(entries.map((entry) => entry.id));
    const entities = new Map<string, Entity>();
    const departments = new Map<string, string>();
    const projected = entries.map((entry): MapEntry => {
      const entityIds = entry.entities.flatMap((entity) => {
        const owner = anchor.get(entity.id) as { entry_id: string } | undefined;
        if (!owner || !visible.has(owner.entry_id)) return [];
        const kind = kinds.get(entity.qualifier.trim().toLowerCase()) ?? "other";
        entities.set(entity.id, { ...entity, kind });
        return [entity.id];
      });
      const groupId = entry.scope.kind === "dept" ? entry.scope.groupId : null;
      if (groupId !== null && !departments.has(groupId)) {
        const department = group.get(groupId) as { name: string } | undefined;
        if (department) departments.set(groupId, department.name);
      }
      const time = (confirmedAt.get(entry.id) as { confirmed_at: number | null }).confirmed_at ?? entry.createdAt;
      return {
        id: entry.id, type: entry.type, groupId, time, entityIds,
        quotes: entry.sources.map(({ roomId, seq, text }) => ({ roomId, seq, text: mask(text) })),
      };
    });
    return {
      [authorized]: true, entries: projected, entities, departments,
      decisions: decisions.filter((decision) =>
        decision.members[0] !== decision.members[1] && decision.members.every((id) => entities.has(id)) &&
        decision.supportEntryIds.length > 0 && decision.supportEntryIds.every((id) => visible.has(id))),
    };
  });
}
