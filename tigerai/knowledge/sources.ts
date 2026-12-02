// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { getDb } from "../db/store";

export type SourceRef = { roomId: string; seq: number };
export type Source = SourceRef & { authorId: string; text: string; ts: number; groupId: string | null };
export type BrainActor = { id: string; role: "admin" | "member" };

export { sourceKey, type SourceKey } from "./source-key";

export function activeActor(id: string): BrainActor | undefined {
  return getDb().prepare(
    "SELECT id, role FROM users WHERE id=? AND status='active' AND is_vendor=0 AND must_change_pw=0",
  ).get(id) as BrainActor | undefined;
}

export function resolveSource(ref: SourceRef): Source | undefined {
  return getDb().prepare(`
    SELECT m.room_id AS roomId, m.seq, m.author_id AS authorId, m.text, m.ts, r.unit_id AS groupId
    FROM room_messages m JOIN rooms r ON r.id=m.room_id JOIN users u ON u.id=m.author_id
    WHERE m.room_id=? AND m.seq=? AND m.kind='human' AND r.deleted_at IS NULL AND u.is_vendor=0
  `).get(ref.roomId, ref.seq) as Source | undefined;
}

/** Brain access requires explicit membership, including for CE administrators and heads. */
export function canReadSources(userId: string, sources: readonly SourceRef[]): boolean {
  const membership = getDb().prepare("SELECT 1 FROM room_members WHERE room_id=? AND user_id=?");
  return !!activeActor(userId) && sources.length > 0 && sources.every((source) => membership.get(source.roomId, userId));
}

/** Evidence picker. The caller supplies the error response for unknown or inaccessible rooms. */
export function recentSources(userId: string, roomId: string, before: number): Source[] | undefined {
  if (!activeActor(userId)) return;
  const db = getDb();
  if (!db.prepare(`SELECT 1 FROM rooms r JOIN room_members rm ON rm.room_id=r.id
    WHERE r.id=? AND r.deleted_at IS NULL AND rm.user_id=?`).get(roomId, userId)) return;
  return db.prepare(`
    SELECT m.room_id AS roomId, m.seq, m.author_id AS authorId, m.text, m.ts, r.unit_id AS groupId
    FROM room_messages m JOIN rooms r ON r.id=m.room_id JOIN users u ON u.id=m.author_id
    WHERE r.id=? AND m.seq<? AND m.kind='human' AND u.is_vendor=0 ORDER BY m.seq DESC LIMIT 40
  `).all(roomId, before) as Source[];
}
