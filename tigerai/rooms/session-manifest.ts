// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { resolveExistingPath } from "../../lib/paths";
import { workspaceRoot } from "../config";
import { getDb } from "../db/store";
import { roomBinding } from "./ownership";
import { identity, missing, persistInventory, scanSdkSessions, within, type SessionFile } from "./session-inventory";

export type RoomManifest = {
  root: string; files: SessionFile[]; unsafe: boolean; unverified: string[];
  directory: string; directoryIdentity?: string; workspace: string;
};

export function roomSessionIds(roomId: string): Set<string> {
  const rows = getDb().prepare(`WITH RECURSIVE ids(id) AS (
    SELECT session_id FROM session_owner WHERE room_id=?
    UNION SELECT bound_session_id FROM rooms WHERE id=? AND bound_session_id IS NOT NULL
    UNION SELECT session_id FROM room_assistants WHERE room_id=?
    UNION SELECT session_id FROM room_scope WHERE room_id=?
    UNION SELECT session_id FROM room_purged_sessions WHERE room_id=?
    UNION SELECT session_id FROM room_session_roots WHERE room_id=?
    UNION SELECT session_id FROM session_parent JOIN ids ON parent_id=id
  ) SELECT id FROM ids`).all(roomId, roomId, roomId, roomId, roomId, roomId) as { id: string }[];
  return new Set(rows.map(({ id }) => id));
}

/** Called inside the first purge transaction, before any asynchronous work. */
export function fenceRoomSessions(roomId: string, legacyAttempt: boolean): Set<string> {
  const db = getDb();
  const ids = roomSessionIds(roomId);
  const storeId = db.prepare("INSERT OR IGNORE INTO room_purged_sessions VALUES (?,?)");
  if (db.prepare("SELECT 1 FROM room_purge_manifest WHERE room_id=?").get(roomId)) return ids;
  const workspace = resolveExistingPath(workspaceRoot());
  const directory = join(workspace, "rooms", roomId);
  const manifest: RoomManifest = { root: "", files: [], unsafe: legacyAttempt, unverified: [], directory, workspace };
  try {
    const inventory = scanSdkSessions();
    manifest.root = inventory.root;
    persistInventory(inventory.files);
    const byId = new Map<string, number>();
    for (const file of inventory.files) {
      byId.set(file.id, (byId.get(file.id) ?? 0) + 1);
    }
    const verified = roomSessionIds(roomId);
    for (const file of inventory.files) {
      const linked = verified.has(file.id) || roomBinding(file.id) === roomId;
      const cwdSignal = file.cwd && within(resolveExistingPath(file.cwd), directory);
      // A missing ancestor filename is a signal to pause, never a deletion identity.
      const ancestorSignal = file.parentPath && (!file.parentId || file.unverifiedParent)
        && [...verified].some((id) => file.parentPath!.endsWith(`_${id}.jsonl`));
      if (!linked && !cwdSignal && !ancestorSignal) continue;
      ids.add(file.id);
      if (legacyAttempt || !linked || byId.get(file.id) !== 1 || file.unverifiedParent
          || (file.parentPath && !file.parentId)) manifest.unverified.push(file.path);
      else manifest.files.push(file);
    }
    for (const id of ids) storeId.run(id, roomId);
    for (const id of roomSessionIds(roomId)) ids.add(id);
  } catch { manifest.unsafe = true; }
  try {
    if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) manifest.unsafe = true;
    else manifest.directoryIdentity = identity(directory);
  } catch (error) { if (!missing(error)) manifest.unsafe = true; }
  for (const id of ids) storeId.run(id, roomId);
  db.prepare("INSERT INTO room_purge_manifest VALUES (?,?)").run(roomId, JSON.stringify(manifest));
  return ids;
}

export function readRoomManifest(roomId: string): RoomManifest {
  const row = getDb().prepare("SELECT manifest FROM room_purge_manifest WHERE room_id=?").get(roomId) as { manifest: string } | undefined;
  if (!row) throw new Error("Missing channel purge inventory");
  return JSON.parse(row.manifest) as RoomManifest;
}
