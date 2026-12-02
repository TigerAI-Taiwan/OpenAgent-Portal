// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
/**
 * What a shared room conversation may reach is what EVERY current member may reach (1.1.3-ce).
 *
 * Before 1.1.3 the tools of a room run were the speaker's. That did not protect what was already in the
 * conversation: a member with n8n access asks, the answer enters the room's one shared context, and the next
 * member (without that access) asks and gets it repeated with no tool call at all. So inside a room:
 *   - every scope the tools consult (n8n webhooks, n8n MCP connectors, web search) is the INTERSECTION over the
 *     active members, whoever speaks (the speaker is still the actor in the audit trail);
 *   - the scope a shared conversation was run under is recorded; when a later run's scope is narrower than the
 *     record (a member joined, a group changed, a switch was turned off) the conversation is retired and a fresh
 *     one starts, because its context may hold what the new audience may not read.
 * Everything fails closed: a scope that cannot be computed is empty and counts as "not comparable".
 */
import { getDb } from "../db/store";
import { webhooksFor } from "../n8n/service";
import { mcpServersFor } from "../n8nmcp/service";
import { mayUseWeb } from "../web/settings";
import { getOwner } from "./ownership";
import { roomSpeaker } from "./speaker";

export type Person = { id: string; role: "admin" | "member" };

export interface AudienceScope { webhooks: string[]; mcp: string[]; web: boolean }

/** Active members of a room, plus the speaker (a room with no member rows still has the person who is speaking). */
export function audienceOfRoom(roomId: string | null, speaker: Person | null): Person[] {
  const out = new Map<string, Person>();
  if (roomId) {
    const rows = getDb().prepare(
      "SELECT u.id, u.role FROM room_members m JOIN users u ON u.id=m.user_id WHERE m.room_id=? AND u.status='active'",
    ).all(roomId) as unknown as { id: string; role: "admin" | "member" }[];
    for (const r of rows) out.set(r.id, { id: r.id, role: r.role });
  }
  if (speaker) out.set(speaker.id, speaker);
  return [...out.values()];
}

/** The audience of a room conversation while somebody is speaking to it; null for a personal conversation. */
export function audienceOfSession(sessionId: string | undefined): Person[] | null {
  const speaker = roomSpeaker(sessionId);
  if (!speaker) return null;
  let roomId: string | null = null;
  try { roomId = sessionId ? getOwner(sessionId)?.room_id ?? null : null; } catch { roomId = null; }
  return audienceOfRoom(roomId, speaker);
}

/**
 * list(person) restricted to what every person of the audience gets (matched by key). A personal conversation
 * (no speaker) gets list(person) unchanged. Any error gives an empty list.
 */
export function scopedList<T>(sessionId: string | undefined, person: Person, list: (p: Person) => T[], key: (t: T) => string): T[] {
  const audience = audienceOfSession(sessionId);
  if (!audience) return list(person);
  try {
    let keep: T[] | null = null;
    for (const p of audience) {
      const items = list(p);
      if (keep === null) keep = items;
      else { const have = new Set(items.map(key)); keep = keep.filter((t) => have.has(key(t))); }
    }
    return keep ?? [];
  } catch { return []; }
}

/** True when `check` holds for the person and, inside a room, for every member of the audience. */
export function everyoneMay(sessionId: string | undefined, person: Person, check: (p: Person) => boolean): boolean {
  const audience = audienceOfSession(sessionId);
  try { return audience ? audience.length > 0 && audience.every(check) : check(person); } catch { return false; }
}

export const mayUseWebInAudience = (sessionId: string | undefined, person: Person) => everyoneMay(sessionId, person, mayUseWeb);

/** The scope of a room's audience right now, or null when it cannot be computed (callers treat that as "not comparable"). */
export function audienceScope(roomId: string, speaker: Person | null): AudienceScope | null {
  try {
    const audience = audienceOfRoom(roomId, speaker);
    if (audience.length === 0) return null;
    let webhooks = null as Set<string> | null;
    let mcp = null as Set<string> | null;
    let web = true;
    for (const p of audience) {
      const w = new Set(webhooksFor(p).map((h) => h.name));
      const m = new Set(mcpServersFor(p).map((s) => s.id));
      webhooks = webhooks ? new Set([...webhooks].filter((x) => w.has(x))) : w;
      mcp = mcp ? new Set([...mcp].filter((x) => m.has(x))) : m;
      web = web && mayUseWeb(p);
    }
    return { webhooks: [...webhooks!].sort(), mcp: [...mcp!].sort(), web };
  } catch { return null; }
}

/** True when a conversation recorded under `recorded` must not keep running under `now` (narrower, not comparable, or never recorded). */
export function mustReset(recorded: AudienceScope | null, now: AudienceScope | null): boolean {
  if (!recorded || !now) return true;
  const has = (list: string[], x: string) => list.includes(x);
  return recorded.webhooks.some((x) => !has(now.webhooks, x)) || recorded.mcp.some((x) => !has(now.mcp, x)) || (recorded.web && !now.web);
}

export function readRecordedScope(sessionId: string): AudienceScope | null {
  const row = getDb().prepare("SELECT scope FROM room_scope WHERE session_id=?").get(sessionId) as { scope: string } | undefined;
  if (!row) return null;
  try {
    const v = JSON.parse(row.scope) as AudienceScope;
    return Array.isArray(v.webhooks) && Array.isArray(v.mcp) && typeof v.web === "boolean" ? v : null;
  } catch { return null; }
}

export function writeRecordedScope(sessionId: string, roomId: string, scope: AudienceScope): void {
  getDb().prepare("INSERT INTO room_scope (session_id,room_id,scope,updated_at) VALUES (?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET scope=excluded.scope, updated_at=excluded.updated_at")
    .run(sessionId, roomId, JSON.stringify(scope), Date.now());
}
