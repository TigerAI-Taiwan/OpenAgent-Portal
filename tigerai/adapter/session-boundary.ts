// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { tgEnabled } from "../config";
import { recordSessionParent, roomSessionReadable } from "../rooms/ownership";

export function registerDerivedSession(id: string, parent: string): void {
  if (!tgEnabled()) return;
  if (!roomSessionReadable(parent)) throw new Error("Parent session is unavailable");
  recordSessionParent(id, parent);
}

export { invalidateSearch, searchCache, searchGeneration, withinSearchGeneration } from "./session-search-cache.mjs";

type Close = () => void;
const streamsKey = Symbol.for("tigerai.session-read-streams");
export const protectedStreams = (globalThis as Record<symbol, Map<string, Set<Close>>>)[streamsKey] ??= new Map();

export function closeProtectedStreams(ids: Iterable<string>): void {
  for (const id of ids) for (const close of protectedStreams.get(id) ?? []) close();
}
