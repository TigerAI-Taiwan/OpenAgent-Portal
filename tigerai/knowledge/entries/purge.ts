// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import type { SqlDb } from "../../db/driver";

// Call inside the CE purge transaction, before deleting or anonymizing the source.
function erase(db: SqlDb, seed: string, ...params: string[]): void {
  db.prepare(`
    WITH RECURSIVE gone(id) AS (
      ${seed}
      UNION
      SELECT d.entry_id FROM brain_dependencies d JOIN gone g ON g.id=d.parent_id
      UNION
      SELECT v.entry_id FROM brain_rule_versions v JOIN gone g ON g.id=v.rule_id
    )
    DELETE FROM brain_entries WHERE id IN (SELECT id FROM gone)
  `).run(...params);
}

export function eraseBrainEntry(db: SqlDb, id: string): void {
  erase(db, "SELECT ?", id);
}

export function eraseRoomEntries(db: SqlDb, roomId: string): void {
  erase(db, "SELECT entry_id FROM brain_sources WHERE room_id=?", roomId);
  db.prepare("DELETE FROM brain_fact_cards WHERE id IN (SELECT card_id FROM brain_fact_sources WHERE room_id=?)").run(roomId);
  db.prepare("DELETE FROM brain_night_cursor WHERE room_id=?").run(roomId);
}

export function eraseAccountEntries(db: SqlDb, userId: string): void {
  erase(db, `
    SELECT id FROM brain_entries WHERE writer_id=? OR reviewer_id=?
    UNION SELECT entry_id FROM brain_sources s JOIN room_messages m ON m.room_id=s.room_id AND m.seq=s.seq WHERE m.author_id=?
    UNION SELECT entry_id FROM brain_completions WHERE proposed_by=? OR completed_by=?
  `, userId, userId, userId, userId, userId);
  db.prepare(`DELETE FROM brain_fact_cards WHERE id IN (
    SELECT s.card_id FROM brain_fact_sources s JOIN room_messages m ON m.room_id=s.room_id AND m.seq=s.seq WHERE m.author_id=?
  )`).run(userId);
  db.prepare("DELETE FROM brain_reports WHERE author_id=?").run(userId);
}
