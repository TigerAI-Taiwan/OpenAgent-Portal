// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { getDb } from "../db/store";
import { isVendor } from "../accounts/vendor";
import { ServiceError, userById } from "../accounts/service";

export function brainSessionVersion(userId: string): number {
  return userById(userId)?.token_version ?? -1;
}

export function brainSessionCurrent(userId: string, version: number): boolean {
  const user = userById(userId);
  return !!user && user.status === "active" && !user.must_change_pw && !isVendor(userId) && user.token_version === version;
}

export function requireBrainSession(userId: string, version: number): void {
  if (!brainSessionCurrent(userId, version)) throw new ServiceError("session_revoked", "Authentication required", 401);
}

export function brainAuthorizationGeneration(): number {
  return (getDb().prepare("SELECT generation FROM brain_authorization_clock WHERE id=1").get() as { generation: number }).generation;
}

export function brainLoginCurrent(userId: string, version: number, expiresAt: number, now = Date.now()): boolean {
  try { return now < expiresAt && brainSessionCurrent(userId, version); }
  catch { return false; }
}
