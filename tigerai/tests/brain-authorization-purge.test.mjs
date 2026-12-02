// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("account purge erases legacy authorization subjects and identifiers from SQLite and WAL", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tg-brain-auth-purge-"));
  const priorDataDir = process.env.TIGERAI_DATA_DIR;
  const priorWorkspace = process.env.TIGERAI_WORKSPACE_ROOT;
  process.env.TIGERAI_DATA_DIR = dir;
  process.env.TIGERAI_WORKSPACE_ROOT = join(dir, "workspace");
  const { closeDb, dbPath, getDb } = await import("../db/store.ts");
  t.after(() => {
    closeDb();
    if (priorDataDir === undefined) delete process.env.TIGERAI_DATA_DIR;
    else process.env.TIGERAI_DATA_DIR = priorDataDir;
    if (priorWorkspace === undefined) delete process.env.TIGERAI_WORKSPACE_ROOT;
    else process.env.TIGERAI_WORKSPACE_ROOT = priorWorkspace;
    rmSync(dir, { recursive: true, force: true });
  });
  const { createUser } = await import("../accounts/service.ts");
  const { purge } = await import("../accounts/purge.ts");
  const { brainAuthorizationGeneration } = await import("../brain/authorization.ts");
  const password = "Test-Pass-12345!";
  const admin = createUser(null, { email: "admin@example.test", name: "Admin", role: "admin", password }).user;
  const member = createUser(null, { email: "legacy-person@example.test", name: "法遵測試人員", role: "member", password }).user;
  const db = getDb();
  db.exec(`
    DROP TRIGGER brain_auth_users_actor_delete;
    CREATE TABLE brain_authorization (
      kind TEXT NOT NULL, subject TEXT NOT NULL, generation INTEGER NOT NULL, PRIMARY KEY(kind,subject)
    );
    INSERT INTO brain_authorization VALUES ('clock','',42);
    CREATE TRIGGER brain_auth_users_actor_delete AFTER DELETE ON users BEGIN
      INSERT OR REPLACE INTO brain_authorization VALUES ('actor',OLD.id,43);
    END;
  `);
  db.prepare("INSERT INTO brain_authorization VALUES ('actor',?,42)").run(member.id);
  db.prepare("UPDATE users SET status='disabled' WHERE id=?").run(member.id);
  const path = dbPath();
  closeDb();

  assert.equal(brainAuthorizationGeneration(), 42);
  assert.equal(getDb().prepare("SELECT 1 FROM sqlite_master WHERE name='brain_authorization'").get(), undefined);
  assert.deepEqual(await purge(admin, member.id, member.email), {
    number: 1, logicalPurge: "complete", mediaPurge: "complete",
  });
  assert.ok(brainAuthorizationGeneration() > 42);
  for (const file of [path, path + "-wal"]) {
    if (file.endsWith("-wal") && !existsSync(file)) continue;
    const bytes = readFileSync(file);
    if (file.endsWith("-wal")) assert.equal(bytes.length, 0, "WAL was truncated");
    for (const identifier of [member.id, member.email, member.name]) {
      assert.equal(bytes.includes(Buffer.from(identifier)), false, `${file} contains ${identifier}`);
    }
  }
});
