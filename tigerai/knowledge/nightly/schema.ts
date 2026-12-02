// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
export const NIGHTLY_SCHEMA = `
CREATE TABLE IF NOT EXISTS brain_night_config (
  id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, owner TEXT NOT NULL, config TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS brain_night_state (
  id INTEGER PRIMARY KEY CHECK(id=1), token TEXT, expires INTEGER NOT NULL DEFAULT 0,
  epoch INTEGER NOT NULL DEFAULT 0, day TEXT, config_revision INTEGER, used INTEGER NOT NULL DEFAULT 0,
  result TEXT, updated_at INTEGER, status_owner TEXT, owner_used INTEGER NOT NULL DEFAULT 0
);
INSERT INTO brain_night_state(id) VALUES(1) ON CONFLICT(id) DO NOTHING;
CREATE TABLE IF NOT EXISTS brain_night_cursor (
  job TEXT NOT NULL, room_id TEXT NOT NULL, seq INTEGER NOT NULL, baseline INTEGER NOT NULL,
  pending_to INTEGER, attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(job,room_id)
);
CREATE TABLE IF NOT EXISTS brain_fact_cards (
  id TEXT PRIMARY KEY, terms TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS brain_fact_sources (
  card_id TEXT NOT NULL REFERENCES brain_fact_cards(id) ON DELETE CASCADE,
  room_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(card_id,room_id,seq)
);
CREATE INDEX IF NOT EXISTS brain_fact_source_message ON brain_fact_sources(room_id,seq);
CREATE TABLE IF NOT EXISTS brain_practice_index (
  entry_id TEXT PRIMARY KEY REFERENCES brain_entries(id) ON DELETE CASCADE, revision INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS brain_practice_snapshot_days (
  day TEXT PRIMARY KEY, captured_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS brain_practice_snapshots (
  day TEXT NOT NULL, entry_id TEXT NOT NULL REFERENCES brain_entries(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL, PRIMARY KEY(day,entry_id)
);
CREATE INDEX IF NOT EXISTS brain_practice_snapshots_entry ON brain_practice_snapshots(entry_id);
`;

// Invalidate captured inputs even when an ACL change is reversed before publication.
export const NIGHTLY_SQLITE_GUARDS = Object.entries({
  room_members: ["INSERT", "UPDATE", "DELETE"],
  rooms: ["UPDATE OF unit_id, closed_at, deleted_at", "DELETE"],
  groups: ["UPDATE OF archived_at", "DELETE"],
  memberships: ["INSERT", "UPDATE", "DELETE"],
  users: ["UPDATE OF status, role, is_vendor, must_change_pw, token_version", "DELETE"],
  room_messages: ["DELETE"],
  brain_entries: ["UPDATE OF revision", "DELETE"],
}).flatMap(([table, events]) => events.map((event) => `
CREATE TRIGGER IF NOT EXISTS brain_night_${table}_${event.split(" ")[0].toLowerCase()}
AFTER ${event} ON ${table} BEGIN
  UPDATE brain_night_state SET epoch=epoch+1 WHERE id=1;
END;
`)).join("\n");
