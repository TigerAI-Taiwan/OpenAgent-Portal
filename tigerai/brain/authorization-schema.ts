// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft

// Record revocation even when access is restored between two server reads.
export const BRAIN_AUTHORIZATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS brain_authorization_clock (
  id INTEGER PRIMARY KEY CHECK (id=1),
  generation INTEGER NOT NULL
);
INSERT OR IGNORE INTO brain_authorization_clock VALUES(1,0);
`;

const changes = [
  ["agents", "role", ["UPDATE OF id, enabled, tool_names, group_ids", "DELETE"], "OLD.id='builtin-genie-brain'"],
  ["users", "actor", ["UPDATE OF id, status, role, is_vendor, must_change_pw, token_version", "DELETE"], ""],
  ["users", "author", ["UPDATE OF id, is_vendor", "DELETE"], ""],
  ["memberships", "actor", ["UPDATE OF user_id, group_id", "DELETE"], ""],
  ["room_members", "actor", ["UPDATE OF room_id, user_id", "DELETE"], ""],
  ["rooms", "room", ["UPDATE OF id, deleted_at", "DELETE"], ""],
  ["room_messages", "room", ["DELETE"], ""],
  ["session_owner", "session", ["UPDATE OF session_id, user_id, kind, room_id", "DELETE"], "OLD.session_id LIKE 'brain-private-%'"],
  ["session_roles", "session", ["UPDATE OF session_id, user_id, agent_id", "DELETE"], "OLD.session_id LIKE 'brain-private-%'"],
] as const;

const triggers = changes.flatMap(([table, kind, events, scope]) => events.map((event) => {
  const name = `brain_auth_${table}_${kind}_${event.split(" ")[0].toLowerCase()}`;
  const changed = event.startsWith("UPDATE OF ")
    ? event.slice(10).split(", ").map((column) => `OLD.${column} IS NOT NEW.${column}`).join(" OR ")
    : "";
  const filter = [scope, changed && `(${changed})`].filter(Boolean).join(" AND ");
  return { name, sql: `
CREATE TRIGGER IF NOT EXISTS ${name}
AFTER ${event} ON ${table} ${filter && `WHEN ${filter}`}
BEGIN
  UPDATE brain_authorization_clock SET generation=generation+1 WHERE id=1;
END;
` };
}));

export const BRAIN_AUTHORIZATION_GUARDS = triggers.map(({ sql }) => sql).join("\n");

// Run with the replacement guards in one SQLite transaction.
export const BRAIN_AUTHORIZATION_MIGRATION = `
${triggers.map(({ name }) => `DROP TRIGGER IF EXISTS ${name};`).join("\n")}
UPDATE brain_authorization_clock
SET generation=MAX(generation, COALESCE((SELECT generation FROM brain_authorization WHERE kind='clock' AND subject=''), 0))
WHERE id=1;
DROP TABLE brain_authorization;
`;
