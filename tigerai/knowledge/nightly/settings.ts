// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { modelTarget } from "../../brain/model";
import { ServiceError } from "../../accounts/service";
import { brainEnabled } from "../../config";
import { getDb, inTransaction, readSnapshot } from "../../db/store";
import { isEmbeddingModel } from "../../provider/model-kind";
import { primaryConnection, effectiveDefaultModel } from "../../provider/settings";
import { activeActor } from "../sources";

export type Job = "extract" | "facts";
export const jobs = ["extract", "facts"] as const;
export type Options = {
  extract: boolean; facts: boolean; backfill: boolean;
  groups: string[]; rooms: string[]; model: string; limit: number;
};
export const MAX_ATTEMPTS = 3;
export type Config = Options & { revision: number; owner: string; modelTarget?: string };
type Channel = { id: string; name: string; groupId: string };
const defaults: Options = { extract: false, facts: false, backfill: false, groups: [], rooms: [], model: "", limit: 160 };

export function requireAdmin(userId: string) {
  if (!brainEnabled() || activeActor(userId)?.role !== "admin") throw new ServiceError("forbidden", "Administrator access required", 403);
}

export function config(): Config {
  const row = getDb().prepare("SELECT revision,owner,config FROM brain_night_config WHERE id=1").get() as
    { revision: number; owner: string; config: string } | undefined;
  return row ? { ...JSON.parse(row.config) as Options & { modelTarget?: string }, revision: row.revision, owner: row.owner } : { ...defaults, revision: 0, owner: "" };
}

function channels(owner: string): Channel[] {
  return getDb().prepare(`
    SELECT r.id,r.name,r.unit_id AS groupId FROM rooms r
    JOIN room_members m ON m.room_id=r.id JOIN groups g ON g.id=r.unit_id
    WHERE m.user_id=? AND r.deleted_at IS NULL AND r.closed_at IS NULL AND g.archived_at IS NULL
    ORDER BY g.name,r.name,r.id
  `).all(owner) as Channel[];
}

export function allowedRooms(c: Config): Channel[] {
  if (activeActor(c.owner)?.role !== "admin") return [];
  return channels(c.owner).filter((room) => c.rooms.includes(room.id) && c.groups.includes(room.groupId));
}

export function modelChoices(): string[] {
  const connection = primaryConnection();
  if (!connection) return [];
  return [...new Set(connection.offered ?? [effectiveDefaultModel()])].filter((id) => !isEmbeddingModel(id));
}

export function settingsView(userId: string) {
  return readSnapshot(() => {
    requireAdmin(userId);
    const available = channels(userId);
    const groups = getDb().prepare("SELECT id,name FROM groups WHERE archived_at IS NULL ORDER BY name").all() as { id: string; name: string }[];
    const { owner, modelTarget: _target, rooms, groups: selected, ...rest } = config();
    return {
      settings: { ...rest, rooms: rooms.filter((id) => available.some((room) => room.id === id)),
        groups: selected.filter((id) => available.some((room) => room.groupId === id)) },
      ownedByYou: owner === userId,
      rooms: available, groups: groups.filter((group) => available.some((room) => room.groupId === group.id)), models: modelChoices(),
    };
  });
}

export function saveSettings(userId: string, input: Record<string, unknown>) {
  return inTransaction(() => {
    requireAdmin(userId);
    const previous = config();
    if (input.revision !== previous.revision) throw new ServiceError("settings_changed", "Settings changed. Reload and retry.", 409);
    const { extract, facts, backfill, groups, rooms, model, limit } = input;
    const available = channels(userId);
    function ids(value: unknown, allowed: string[]): value is string[] {
      return Array.isArray(value) && value.length <= 200 && value.every((id) => typeof id === "string" && allowed.includes(id));
    }
    if (typeof extract !== "boolean" || typeof facts !== "boolean" || typeof backfill !== "boolean" ||
        !ids(groups, available.map((room) => room.groupId)) ||
        !ids(rooms, available.filter((room) => groups.includes(room.groupId)).map((room) => room.id)) ||
        typeof model !== "string" || (model !== "" && !modelChoices().includes(model) && ((extract || facts) || model !== previous.model)) ||
        ((extract || facts) && (!model || !rooms.length)) ||
        typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 2000) {
      throw new ServiceError("invalid_settings", "Invalid scope, model or nightly limit", 400);
    }
    const next: Options = { extract, facts, backfill, groups: [...new Set(groups)], rooms: [...new Set(rooms)], model, limit };
    const db = getDb();
    db.prepare(`INSERT INTO brain_night_config VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET
      revision=excluded.revision,owner=excluded.owner,config=excluded.config`).run(previous.revision + 1, userId, JSON.stringify({ ...next, modelTarget: modelTarget() }));
    if (next.limit < previous.limit) {
      // Administrative changes to the budget may require a smaller pending batch.
      db.prepare("UPDATE brain_night_cursor SET pending_to=NULL WHERE pending_to IS NOT NULL AND attempts<?").run(MAX_ATTEMPTS);
    }
    const max = db.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM room_messages WHERE room_id=?");
    const init = db.prepare("INSERT INTO brain_night_cursor(job,room_id,seq,baseline) VALUES(?,?,?,?) ON CONFLICT DO NOTHING");
    const rewind = db.prepare("UPDATE brain_night_cursor SET seq=0,pending_to=NULL,attempts=0 WHERE job=? AND room_id=?");
    const skipHistory = db.prepare("UPDATE brain_night_cursor SET seq=MAX(seq,baseline),pending_to=NULL,attempts=0 WHERE job=? AND room_id=? AND seq<baseline");
    for (const job of jobs) {
      if (!next[job]) continue;
      for (const room of next.rooms) {
        const baseline = (max.get(room) as { seq: number }).seq;
        init.run(job, room, next.backfill ? 0 : baseline, baseline);
        if (next.backfill && (!previous.backfill || !previous[job] || !previous.rooms.includes(room))) rewind.run(job, room);
        if (!next.backfill) skipHistory.run(job, room);
      }
    }
    return settingsView(userId);
  });
}
