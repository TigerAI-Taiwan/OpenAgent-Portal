// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { homedir } from "node:os";
import { join } from "node:path";

/** The whole module is off unless TIGERAI_ENABLED=1; every hook then passes through. */
export function tgEnabled(): boolean {
  return process.env.TIGERAI_ENABLED === "1";
}

/** The enterprise brain also requires the TigerAI module. */
export function brainEnabled(): boolean {
  return tgEnabled() && process.env.TIGERAI_BRAIN_ENABLED === "1";
}

/** Immutable CE account IDs, separated by commas. Role and status are checked separately. */
export function isBrainComplianceAdmin(userId: string): boolean {
  return (process.env.TIGERAI_BRAIN_COMPLIANCE_ADMINS ?? "").split(",").some((id) => id.trim() === userId);
}

/** Where tigerai.db, the cookie key and the workspace live. */
export function dataDir(): string {
  const fromEnv = process.env.TIGERAI_DATA_DIR;
  if (fromEnv) return fromEnv;
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, "tigerai");
}

/** Root of users/<id>, groups/<id> and rooms/<id> folders. */
export function workspaceRoot(): string {
  return process.env.TIGERAI_WORKSPACE_ROOT || join(dataDir(), "workspace");
}

/** How many background AI orders may run at the same time in this process (the model gateway has few slots). */
export function aiRunConcurrency(): number {
  const n = Number(process.env.TIGERAI_AI_RUN_CONCURRENCY);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 8) : 2;
}
