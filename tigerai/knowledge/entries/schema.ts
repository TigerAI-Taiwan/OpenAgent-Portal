// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft

// Timestamps are stored as epoch milliseconds. If the enterprise PostgreSQL driver
// shares this schema, change the timestamp columns from INTEGER to BIGINT.
export const BRAIN_SCHEMA = `
CREATE TABLE IF NOT EXISTS brain_entries (
  id TEXT PRIMARY KEY, type TEXT NOT NULL CHECK (type IN ('decision','commitment','rule','fact')),
  content TEXT NOT NULL, group_id TEXT, writer_id TEXT NOT NULL, created_at INTEGER NOT NULL,
  valid_from INTEGER, valid_to INTEGER,
  status TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','confirmed','withdrawn')),
  previous_status TEXT, reviewer_id TEXT, confirmed_at INTEGER, withdrawn_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  CHECK (valid_from IS NULL OR valid_to IS NULL OR valid_from < valid_to)
);
CREATE TABLE IF NOT EXISTS brain_sources (
  entry_id TEXT NOT NULL REFERENCES brain_entries(id) ON DELETE CASCADE,
  room_id TEXT NOT NULL, seq INTEGER NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('entry','completion')),
  PRIMARY KEY (entry_id, room_id, seq, purpose)
);
CREATE INDEX IF NOT EXISTS brain_sources_message ON brain_sources(room_id, seq);
CREATE TABLE IF NOT EXISTS brain_dependencies (
  entry_id TEXT NOT NULL REFERENCES brain_entries(id) ON DELETE CASCADE,
  parent_id TEXT NOT NULL REFERENCES brain_entries(id) ON DELETE CASCADE,
  PRIMARY KEY (entry_id, parent_id)
);
CREATE INDEX IF NOT EXISTS brain_dependencies_parent ON brain_dependencies(parent_id);
CREATE TABLE IF NOT EXISTS brain_rule_versions (
  entry_id TEXT PRIMARY KEY REFERENCES brain_entries(id) ON DELETE CASCADE,
  rule_id TEXT NOT NULL REFERENCES brain_entries(id) ON DELETE CASCADE,
  effective_from INTEGER NOT NULL, published_at INTEGER, publication_order INTEGER UNIQUE
);
CREATE INDEX IF NOT EXISTS brain_rule_series ON brain_rule_versions(rule_id);
CREATE TABLE IF NOT EXISTS brain_completions (
  entry_id TEXT PRIMARY KEY REFERENCES brain_entries(id) ON DELETE CASCADE,
  proposed_by TEXT NOT NULL, proposed_at INTEGER NOT NULL, completed_by TEXT, completed_at INTEGER
);
CREATE TABLE IF NOT EXISTS brain_reports (
  id TEXT PRIMARY KEY, entry_id TEXT NOT NULL REFERENCES brain_entries(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('error','correction')),
  text TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS brain_reports_entry ON brain_reports(entry_id);
CREATE TABLE IF NOT EXISTS brain_entities (
  id TEXT PRIMARY KEY, entry_id TEXT NOT NULL REFERENCES brain_entries(id) ON DELETE CASCADE,
  name TEXT NOT NULL, qualifier TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS brain_entities_entry ON brain_entities(entry_id);
CREATE TABLE IF NOT EXISTS brain_entity_refs (
  entry_id TEXT NOT NULL REFERENCES brain_entries(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES brain_entities(id) ON DELETE CASCADE,
  PRIMARY KEY (entry_id, entity_id)
);
`;
