// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { canReadBrainSession, isBrainSessionId } from "../brain/session";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "../config";
import { getDb } from "../db/store";
import { ServiceError, type Role } from "../accounts/service";
import { audienceScope, mustReset, readRecordedScope } from "./audience";

/**
 * Who may open a pi session. Ownership is a side table (session id -> user),
 * never a change to pi's .jsonl files. No row means "nobody owns it": only an
 * administrator may open it, so sessions that predate this module never leak.
 */

export interface OwnerRow { session_id: string; user_id: string; cwd: string | null; kind: string; room_id: string | null }

export function getOwner(sessionId: string): OwnerRow | null {
  return (getDb().prepare("SELECT session_id,user_id,cwd,kind,room_id FROM session_owner WHERE session_id=?").get(sessionId) as unknown as OwnerRow) ?? null;
}

export function registerOwner(sessionId: string, userId: string, cwd: string | null, kind = "chat", roomId: string | null = null): void {
  // INSERT OR IGNORE: the first registration wins, a later call can never take a session over.
  getDb().prepare("INSERT OR IGNORE INTO session_owner (session_id,user_id,cwd,kind,room_id,created_at) VALUES (?,?,?,?,?,?)")
    .run(sessionId, userId, cwd, kind, roomId, Date.now());
}

export function isRoomMember(roomId: string, userId: string): boolean {
  return !!getDb().prepare("SELECT 1 FROM room_members WHERE room_id=? AND user_id=?").get(roomId, userId);
}

export function recordSessionParent(sessionId: string, parentId: string): void {
  getDb().prepare("INSERT OR IGNORE INTO session_parent VALUES (?,?)").run(sessionId, parentId);
}

let denialKey: Buffer | undefined;

function roomDenialKey(): Buffer {
  if (denialKey) return denialKey;
  // Keep this independent of login-cookie rotation and with the database backup.
  const file = join(dataDir(), "room-revocation.key");
  let key: Buffer;
  try { key = readFileSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT"
        || getDb().prepare("SELECT 1 FROM room_revoked_sessions LIMIT 1").get()) throw error;
    try { writeFileSync(file, randomBytes(32), { flag: "wx", mode: 0o600 }); }
    catch (createError) { if ((createError as NodeJS.ErrnoException).code !== "EEXIST") throw createError; }
    key = readFileSync(file);
  }
  if (key.length !== 32) throw new Error("Invalid channel revocation key");
  return denialKey = key;
}

/** A keyed, ungrouped denial marker for old links after the retry data is erased. */
export function sessionDenialDigest(sessionId: string): string {
  return createHmac("sha256", roomDenialKey()).update("room-purge\0").update(sessionId).digest("hex");
}

function revoked(sessionId: string): boolean {
  const db = getDb();
  if (!db.prepare("SELECT 1 FROM room_revoked_sessions LIMIT 1").get()) return false;
  return !!db.prepare("SELECT 1 FROM room_revoked_sessions WHERE digest=?").get(sessionDenialDigest(sessionId));
}

export function roomBinding(sessionId: string): string | null {
  const row = getDb().prepare(`WITH RECURSIVE ancestry(id) AS (
    VALUES (?) UNION SELECT parent_id FROM session_parent JOIN ancestry ON session_id=id
  ), bindings(room_id) AS (
    SELECT room_id FROM room_purged_sessions WHERE session_id IN ancestry
    UNION SELECT room_id FROM session_owner WHERE session_id IN ancestry AND room_id IS NOT NULL
    UNION SELECT id FROM rooms WHERE bound_session_id IN ancestry
    UNION SELECT room_id FROM room_assistants WHERE session_id IN ancestry
    UNION SELECT room_id FROM room_scope WHERE session_id IN ancestry
    UNION SELECT room_id FROM room_session_roots WHERE session_id IN ancestry
  )
  SELECT bindings.room_id FROM bindings LEFT JOIN room_purges USING(room_id)
    ORDER BY room_purges.room_id IS NULL LIMIT 1`).get(sessionId) as { room_id: string } | undefined;
  return row?.room_id ?? null;
}

export function roomPurgeStarted(roomId: string): boolean {
  return !!getDb().prepare("SELECT 1 FROM room_purges WHERE room_id=?").get(roomId);
}

export function roomSessionReadable(sessionId: string): boolean {
  if (revoked(sessionId)) return false;
  const roomId = roomBinding(sessionId);
  // A binding can outlive the room row. Permanent purge has its own durable marker.
  return roomId === null || !roomPurgeStarted(roomId);
}

/** Shared conversations are mutated through the channel service, including for administrators. */
export function roomSessionWriteAllowed(sessionId: string): boolean {
  return roomSessionReadable(sessionId) && roomBinding(sessionId) === null;
}

export function canAccessSession(user: { id: string; role: Role }, sessionId: string): boolean {
  if (isBrainSessionId(sessionId)) return canReadBrainSession(sessionId, user.id);
  if (!roomSessionReadable(sessionId)) return false;
  if (user.role === "admin") return true;
  const owner = getOwner(sessionId);
  if (!owner) return false;
  const binding = roomBinding(sessionId);
  // A room conversation that was retired because the audience got narrower (rooms/audience.ts) may hold what the new audience may not read.
  if (owner.kind === "room-retired") return false;
  // A room's conversation belongs to the room: whoever started it loses it once removed from the room.
  if (binding !== null) {
    if (!isRoomMember(binding, user.id)) return false;
    // 1.1.3-ce: the transcript may hold what the current audience may not read (a member with less access joined after it was written).
    // Provable only when a scope was recorded; the next @AI retires it for good (rooms/ai.ts), until then it stays closed.
    const rec = readRecordedScope(sessionId);
    // A shared conversation made by the room AI (kind room-ai / room-role) with NO record predates 1.1.3-ce: its content is unknown, so it is
    // closed to members at once (an administrator can still open it); the next @AI retires it and starts a recorded one.
    if (!rec) return !(owner.kind === "room-ai" || owner.kind === "room-role");
    return !mustReset(rec, audienceScope(binding, null));
  }
  return owner.user_id === user.id;
}

export function filterAccessible<T extends string>(user: { id: string; role: Role }, ids: readonly T[]): T[] {
  return ids.filter((id) => canAccessSession(user, id));
}

/** True when a session must run with read-only tools whoever owns it. */
export function sessionIsRestricted(sessionId: string): boolean {
  const owner = getOwner(sessionId);
  if (!owner) return true; // unowned: fail closed
  if (roomBinding(sessionId)) return true; // room-bound sessions are shared, so they stay read-only
  const row = getDb().prepare("SELECT role FROM users WHERE id=?").get(owner.user_id) as { role: string } | undefined;
  return !row || row.role !== "admin";
}

export { ServiceError };

/** Ids (of those given) that are a channel's shared AI conversation: they belong in the channel, not in any sidebar. */
export function roomBoundIds(ids: readonly string[]): Set<string> {
  return new Set(ids.filter((id) => revoked(id) || roomBinding(id) !== null));
}
