// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
export const SUGGESTIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS brain_suggestion_cards (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  candidate_key TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  selection TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','adopted','dismissed')),
  UNIQUE (owner_id, room_id, candidate_key)
);
CREATE TABLE IF NOT EXISTS brain_suggestion_todos (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL UNIQUE REFERENCES brain_suggestion_cards(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS brain_suggestion_cards_room ON brain_suggestion_cards(room_id);
`;
