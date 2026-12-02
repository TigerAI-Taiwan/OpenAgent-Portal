// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import type { AgentSessionWrapper } from "../../lib/rpc-manager";
import { canReadBrainSession, isBrainSessionId } from "./session";

type Entry = { owner: string; wrapper: AgentSessionWrapper };
const shared = globalThis as typeof globalThis & { __tgBrainRpcSessions?: Map<string, Entry> };
function sessions(): Map<string, Entry> {
  if (!shared.__tgBrainRpcSessions) {
    const registry = new Map<string, Entry>();
    const shutdown = () => {
      for (const { wrapper } of registry.values()) void wrapper.shutdown().catch(() => wrapper.destroy());
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    shared.__tgBrainRpcSessions = registry;
  }
  return shared.__tgBrainRpcSessions;
}

export function registerBrainRpcSession(owner: string, wrapper: AgentSessionWrapper): void {
  const id = wrapper.sessionId;
  const registry = sessions();
  registry.set(id, { owner, wrapper });
  wrapper.onDestroy(() => registry.delete(id));
}

export function getBrainRpcSession(id: string): AgentSessionWrapper | undefined {
  if (!isBrainSessionId(id)) return;
  const entry = shared.__tgBrainRpcSessions?.get(id);
  if (entry?.wrapper.isAlive() && canReadBrainSession(id, entry.owner)) return entry.wrapper;
}

export function runningBrainRpcIds(owner: string): string[] {
  return [...(shared.__tgBrainRpcSessions ?? [])].filter(([id, entry]) =>
    entry.owner === owner && entry.wrapper.isRunning() && getBrainRpcSession(id)
  ).map(([id]) => id);
}
