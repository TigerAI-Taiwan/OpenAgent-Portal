import { readFileSync } from "node:fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export { getAgentDir };
import type { SessionInfo } from "../../../lib/types";
function fixtureSessions(): SessionInfo[] {
  return (globalThis as typeof globalThis & { __testSessionInfos?: SessionInfo[] }).__testSessionInfos ?? [];
}
export async function resolveSessionPath(id: string): Promise<string | null> {
  return fixtureSessions().find((session) => session.id === id)?.path ?? null;
}
export async function listAllSessions(): Promise<SessionInfo[]> { return fixtureSessions(); }
export function mergeSessionLists(...lists: SessionInfo[][]): SessionInfo[] { return lists.flat(); }
export function invalidateSessionPathCache(): void { /* No path cache in the stub. */ }
export function invalidateSessionManagerCache(): void { /* No manager cache in the stub. */ }
export function invalidateSessionListCache(): void { /* No list cache in the stub. */ }
export function readSessionHeader(path: string) {
  const line = readFileSync(path, "utf8").split("\n", 1)[0];
  try {
    const header = JSON.parse(line);
    return header.type === "session" ? header : null;
  } catch {
    return null;
  }
}
