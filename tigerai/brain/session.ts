// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { brainEnabled } from "../config";
import { getDb, readSnapshot } from "../db/store";
import { activeActor, canReadSources, resolveSource, sourceKey, type SourceKey, type SourceRef } from "../knowledge/sources";
import { brainAuthorizationGeneration, brainLoginCurrent, brainSessionCurrent, brainSessionVersion } from "./authorization";
import { BRAIN_TOOL, GENIE_ROLE_ID } from "./genie-role";

export const BRAIN_SESSION_KIND = "brain-private";
const SESSION_PREFIX = "brain-private-";

export const newBrainSessionId = () => SESSION_PREFIX + randomUUID();
export const isBrainSessionId = (id: string) => id.startsWith(SESSION_PREFIX);
type Speaker = { sessionId: string; userId: string; tokenVersion: number; expiresAt: number };
type LiveSession = { tokenVersion?: number; generation: number; turnExpiry?: number; revoked?: boolean };
type Evidence = Map<string, Map<SourceKey, SourceRef>>;
const globals = globalThis as typeof globalThis & {
  __tgBrainSpeaker?: AsyncLocalStorage<Speaker>;
  __tgBrainEvidence?: Evidence;
  __tgLiveBrainSessionVersions?: Map<string, LiveSession>;
};
const speaker = (globals.__tgBrainSpeaker ??= new AsyncLocalStorage<Speaker>());
const evidence = (globals.__tgBrainEvidence ??= new Map());
const live = (globals.__tgLiveBrainSessionVersions ??= new Map<string, LiveSession>());

export function markLiveBrainSession(id: string, tokenVersion?: number, generation = brainAuthorizationGeneration()): void {
  live.set(id, { tokenVersion, generation });
}

export function brainTurnActive(id: string): boolean {
  return live.get(id)?.turnExpiry !== undefined;
}

export function trackBrainTurn(id: string, expiresAt: number): (() => void) | undefined {
  const state = live.get(id);
  if (!state || state.turnExpiry !== undefined) return;
  state.turnExpiry = expiresAt;
  return () => {
    if (Date.now() >= expiresAt) state.revoked = true;
    delete state.turnExpiry;
  };
}

export function revokeLiveBrainSession(id: string): void {
  const state = live.get(id);
  if (state) state.revoked = true;
}

export function runAsBrainSpeaker<T>(sessionId: string, userId: string, run: () => T, tokenVersion = brainSessionVersion(userId), expiresAt = Infinity): T {
  return speaker.run({ sessionId, userId, tokenVersion, expiresAt }, run);
}

export function privateBrainCwd(cwd: string): boolean {
  try {
    const room = /(?:^|[\\/])rooms(?:[\\/]|$)/;
    return !room.test(cwd) && !room.test(realpathSync(cwd));
  } catch {
    return false;
  }
}

function parseArray(serialized: string): unknown {
  try { return JSON.parse(serialized); } catch { return undefined; }
}

export function brainRoleAllowed(userId: string): boolean {
  if (!brainEnabled()) return false;
  const actor = activeActor(userId);
  if (!actor) return false;
  const role = getDb().prepare("SELECT enabled, tool_names, group_ids FROM agents WHERE id=?").get(GENIE_ROLE_ID) as
    { enabled: number; tool_names: string | null; group_ids: string } | undefined;
  if (role?.enabled !== 1 || !role.tool_names) return false;
  const tools: unknown = parseArray(role.tool_names);
  const groups: unknown = parseArray(role.group_ids);
  if (!Array.isArray(tools) || !tools.includes(BRAIN_TOOL) || !Array.isArray(groups)) return false;
  if (actor.role === "admin") return true;
  const membership = getDb().prepare("SELECT 1 FROM memberships WHERE user_id=? AND group_id=?");
  return groups.some((id) => typeof id === "string" && membership.get(userId, id));
}

/** Check owner and role together. The join has no fallback for unowned or shared sessions. */
export function canReadBrainSession(sessionId: string, userId: string): boolean {
  if (!live.has(sessionId)) return false;
  try {
    return readSnapshot(() => {
      const state = live.get(sessionId);
      if (!state || state.revoked || Date.now() >= (state.turnExpiry ?? Infinity)) return false;
      if (brainAuthorizationGeneration() !== state.generation) return false;
      const version = state.tokenVersion;
      if (version !== undefined && !brainSessionCurrent(userId, version)) return false;
      if (!brainRoleAllowed(userId)) return false;
      const binding = getDb().prepare(`
        SELECT 1 FROM session_owner o JOIN session_roles r USING (session_id)
        WHERE o.session_id=? AND o.user_id=? AND r.user_id=o.user_id
          AND o.kind=? AND o.room_id IS NULL AND r.agent_id=?
      `).get(sessionId, userId, BRAIN_SESSION_KIND, GENIE_ROLE_ID);
      if (!binding) return false;
      const refs = evidence.get(sessionId);
      if (!refs?.size) return true;
      const sources = [...refs.values()];
      return canReadSources(userId, sources) && sources.every((ref) => !!resolveSource(ref));
    });
  } catch {
    return false;
  }
}

export function brainTurnOwner(sessionId: string, startupOwner: string): string | undefined {
  const turn = speaker.getStore();
  if (turn?.sessionId !== sessionId || turn.userId !== startupOwner) return;
  if (!brainLoginCurrent(turn.userId, turn.tokenVersion, turn.expiresAt)) return;
  return canReadBrainSession(sessionId, turn.userId) ? turn.userId : undefined;
}

export function rememberBrainEvidence(sessionId: string, refs: readonly SourceRef[]): void {
  const used = evidence.get(sessionId) ?? new Map();
  for (const ref of refs) used.set(sourceKey(ref.roomId, ref.seq), ref);
  if (used.size) evidence.set(sessionId, used);
}

export function forgetBrainEvidence(sessionId: string): void {
  evidence.delete(sessionId);
  live.delete(sessionId);
}
