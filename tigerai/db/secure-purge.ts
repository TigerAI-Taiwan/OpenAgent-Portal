// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { registeredStoreDriver } from "./driver";
import { getDb } from "./store";

export type PurgeStatus = { logicalPurge: "complete"; mediaPurge: "complete" | "incomplete" };

/** Run synchronous logical deletion with SQLite zeroing enabled on this connection. */
export function securePurge<T>(erase: () => T): T {
  if (registeredStoreDriver()) return erase();
  const db = getDb();
  const prior = (db.prepare("PRAGMA secure_delete").get() as { secure_delete: number }).secure_delete;
  db.exec("PRAGMA secure_delete=ON");
  try {
    return erase();
  } finally {
    db.exec(`PRAGMA secure_delete=${prior}`);
  }
}

/** Compact old free pages and verify that the active WAL was truncated. */
export async function finishSecurePurge(): Promise<PurgeStatus> {
  const status: PurgeStatus = { logicalPurge: "complete", mediaPurge: "incomplete" };
  if (registeredStoreDriver()) return status;
  const db = getDb();
  const prior = (db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout;
  let compacted = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    db.exec("PRAGMA busy_timeout=100");
    try {
      const truncated = securePurge(() => {
        if (!compacted) {
          db.exec("VACUUM");
          compacted = true;
        }
        const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number; log: number; checkpointed: number } | undefined;
        return row?.busy === 0 && row.log === 0 && row.checkpointed === 0;
      });
      if (truncated) return { ...status, mediaPurge: "complete" };
    } catch { /* Retry after releasing the connection to other work. */ }
    finally { db.exec(`PRAGMA busy_timeout=${prior}`); }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return status;
}
